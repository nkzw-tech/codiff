import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { CodiffAgentBackend } from '../../config/types.ts';
import type { ReviewComment } from '../../lib/app-types.ts';
import {
  getPendingPullRequestReviewComments,
  getReviewDraftLineText,
  getReviewCommentRangeProps,
  mergeSavedReviewDrafts,
  isDraftFromEarlierRevision,
  toPullRequestReviewComment,
} from '../../lib/review-comments.ts';
import type {
  PullRequestReviewEvent,
  PullRequestReviewStatus,
  RepositoryState,
  ReviewAssistantRequest,
  ReviewSummaryDraft,
} from '../../types.ts';
import { ReviewDraftWriter } from '../data/review-drafts.ts';
import { useReviewComments } from '../data/useReviewData.ts';
import { useReviewCommentDrafts } from './useReviewCommentDrafts.ts';

const staleDraftMessage =
  'This draft belongs to an earlier revision. Open “Drafts from an earlier revision” to copy or discard it before submitting.';

type UseAppReviewCommentsOptions = {
  agentId: CodiffAgentBackend;
  isReviewActionDisabled: (
    reviewStatus: PullRequestReviewStatus | undefined,
    event: PullRequestReviewEvent,
  ) => boolean;
  onCommentFileChange: (filePath: string) => void;
  reviewUrl?: string;
  stateRef: RefObject<RepositoryState | null>;
};

export function useAppReviewComments({
  agentId,
  isReviewActionDisabled,
  onCommentFileChange,
  reviewUrl,
  stateRef,
}: UseAppReviewCommentsOptions) {
  const [reviewComments, setReviewComments] = useReviewComments();
  const [discussionVersion, refreshDiscussion] = useState(0);
  const [submissions, setSubmissions] = useState<ReadonlyMap<string, PullRequestReviewEvent>>(
    new Map(),
  );
  const pullRequestReviewSubmitting = submissions.get(reviewUrl ?? '') ?? null;
  const commentDrafts = useReviewCommentDrafts({
    comments: reviewComments,
    onCommentFileChange,
    setComments: setReviewComments,
  });
  const {
    activeReviewCommentDraftRef,
    activeReviewCommentDraftState,
    clearCommentFocus,
    createComment: addComment,
    deleteComment: deleteLocalComment,
    reviewCommentsRef,
    updateActiveReviewCommentDraft,
    updateComment: updateLocalComment,
  } = commentDrafts;

  const createComment = useCallback(
    (comment: Omit<ReviewComment, 'body' | 'id'>) => {
      const state = stateRef.current;
      const source = state?.source;
      if (state?.draftScope && !comment.threadId) {
        comment = { ...comment, lineText: getReviewDraftLineText(state, comment) };
      }
      addComment(
        source?.type === 'pull-request' && source.headSha
          ? { ...comment, reviewedBase: source.baseSha, reviewedHead: source.headSha }
          : comment,
      );
    },
    [addComment, stateRef],
  );

  // A pointer gesture can defer one editor's blur until another has saved.
  const editing = useRef(new Map<string, ReviewDraftWriter>());
  useEffect(() => {
    const reload = () => {
      const scope = stateRef.current?.draftScope;
      if (
        !scope ||
        !window.codiff.readReviewDrafts ||
        pullRequestReviewSubmitting ||
        activeReviewCommentDraftRef.current
      ) {
        return;
      }
      let saved;
      try {
        saved = window.codiff.readReviewDrafts(scope);
      } catch {
        // Keep the current review usable if its background refresh fails.
        return;
      }
      if (!saved) {
        return;
      }
      const before = reviewCommentsRef.current;
      const after = mergeSavedReviewDrafts(saved, before);
      const prior = new Set(before);
      const next = new Set(after);
      const paths = new Set(
        [...before.filter((c) => !next.has(c)), ...after.filter((c) => !prior.has(c))].map(
          (c) => c.filePath,
        ),
      );
      if (!paths.size) {
        return;
      }
      editing.current.clear();
      reviewCommentsRef.current = after;
      setReviewComments(after);
      for (const path of paths) {
        onCommentFileChange(path);
      }
    };
    window.addEventListener('focus', reload);
    return () => window.removeEventListener('focus', reload);
  }, [
    stateRef,
    activeReviewCommentDraftRef,
    reviewCommentsRef,
    onCommentFileChange,
    pullRequestReviewSubmitting,
    setReviewComments,
  ]);

  const persist = useCallback(
    (id: string, body: string) => {
      const scope = stateRef.current?.draftScope;
      const comment = reviewCommentsRef.current.find((candidate) => candidate.id === id);
      if (
        !scope ||
        !window.codiff.changeReviewDraft ||
        !comment ||
        comment.isReadOnly ||
        comment.threadId
      ) {
        return;
      }
      let writer = editing.current.get(id);
      if (writer?.scope !== scope) {
        writer = new ReviewDraftWriter(scope, id, comment);
      }
      if ((writer.saved?.body ?? null) === (body.trim() ? body : null)) {
        return;
      }
      const {
        filePath,
        lineNumber,
        lineText,
        reviewedBase,
        reviewedHead,
        sectionId,
        side,
        startLineNumber,
        startSide,
      } = comment;
      writer.write({
        body,
        filePath,
        lineNumber,
        lineText,
        reviewedBase,
        reviewedHead,
        sectionId,
        side,
        startLineNumber,
        startSide,
      });
      if (body === comment.body) {
        editing.current.delete(id);
      } else {
        editing.current.set(id, writer);
      }
    },
    [stateRef, reviewCommentsRef],
  );

  const onDraftChange = useCallback(
    (draft: Pick<ReviewComment, 'body' | 'id'> | null) => {
      if (draft) {
        try {
          persist(draft.id, draft.body);
        } catch (error) {
          window.alert(String(error));
        }
      }
      updateActiveReviewCommentDraft(draft);
    },
    [persist, updateActiveReviewCommentDraft],
  );

  const savePendingComment = useCallback(
    (id: string, body: string) => {
      persist(id, body);
      updateLocalComment(id, body);
      editing.current.delete(id);
    },
    [persist, updateLocalComment],
  );
  const updateComment = useCallback(
    (id: string, body: string) => {
      try {
        savePendingComment(id, body);
      } catch (error) {
        window.alert(String(error));
      }
    },
    [savePendingComment],
  );

  const deleteComment = useCallback(
    (id: string) => {
      try {
        persist(id, '');
      } catch (error) {
        window.alert(String(error));
        return;
      }
      deleteLocalComment(id);
      editing.current.delete(id);
    },
    [persist, deleteLocalComment],
  );

  const updateCodexReply = useCallback(
    (commentId: string, filePath: string, codexReply: NonNullable<ReviewComment['codexReply']>) => {
      setReviewComments((current) =>
        current.map((comment) =>
          comment.id === commentId
            ? {
                ...comment,
                codexReply,
              }
            : comment,
        ),
      );
      onCommentFileChange(filePath);
    },
    [onCommentFileChange, setReviewComments],
  );

  const updateRemoteSubmit = useCallback(
    (commentId: string, remoteSubmit: ReviewComment['remoteSubmit']) => {
      setReviewComments((current) =>
        current.map((comment) =>
          comment.id === commentId
            ? {
                ...comment,
                remoteSubmit,
              }
            : comment,
        ),
      );
      const comment = reviewCommentsRef.current.find((candidate) => candidate.id === commentId);
      if (comment) {
        onCommentFileChange(comment.filePath);
      }
    },
    [onCommentFileChange, reviewCommentsRef, setReviewComments],
  );

  const askCodex = useCallback(
    (commentId: string) => {
      const currentState = stateRef.current;
      const comment = reviewCommentsRef.current.find((candidate) => candidate.id === commentId);
      if (
        !currentState ||
        !comment ||
        comment.body.trim().length === 0 ||
        comment.codexReply?.status === 'loading'
      ) {
        return;
      }

      const request: ReviewAssistantRequest = {
        comment: {
          body: comment.body,
          filePath: comment.filePath,
          ...(comment.lineNumber != null ? { lineNumber: comment.lineNumber } : {}),
          sectionId: comment.sectionId,
          ...(comment.side ? { side: comment.side } : {}),
          ...getReviewCommentRangeProps(comment),
        },
        source: currentState.source,
      };

      updateCodexReply(comment.id, comment.filePath, { agentId, status: 'loading' });
      void window.codiff
        .askReviewAssistant(request)
        .then((result) => {
          updateCodexReply(
            comment.id,
            comment.filePath,
            result.status === 'ready'
              ? {
                  agentId: result.agentId,
                  body: result.reply,
                  status: 'ready',
                }
              : {
                  agentId: result.agentId,
                  error: result.reason,
                  status: 'error',
                },
          );
        })
        .catch((error: unknown) => {
          updateCodexReply(comment.id, comment.filePath, {
            agentId,
            error: error instanceof Error ? error.message : String(error),
            status: 'error',
          });
        });
    },
    [agentId, reviewCommentsRef, stateRef, updateCodexReply],
  );

  const submitPullRequestComment = useCallback(
    (commentId: string) => {
      const currentState = stateRef.current;
      const comment = reviewCommentsRef.current.find((candidate) => candidate.id === commentId);
      if (
        currentState?.source.type !== 'pull-request' ||
        !comment ||
        comment.body.trim().length === 0 ||
        comment.remoteSubmit?.status === 'submitting'
      ) {
        return;
      }

      if (
        isDraftFromEarlierRevision(
          comment,
          currentState.source.headSha,
          currentState.source.baseSha,
        )
      ) {
        updateRemoteSubmit(comment.id, { error: staleDraftMessage, status: 'error' });
        return;
      }
      updateRemoteSubmit(comment.id, { status: 'submitting' });
      updateActiveReviewCommentDraft(null);
      void window.codiff
        .submitPullRequestComment({
          ...(currentState.draftScope && !comment.threadId
            ? { drafts: [{ body: comment.body, id: comment.id }] }
            : {}),
          comment: toPullRequestReviewComment(comment),
          source: currentState.source,
        })
        .then((submittedComment) => {
          refreshDiscussion((version) => version + 1);
          editing.current.delete(comment.id);
          clearCommentFocus(comment.id);
          setReviewComments((current) =>
            current.map((candidate) =>
              candidate.id === comment.id
                ? {
                    author: submittedComment.author,
                    body: submittedComment.body,
                    filePath: submittedComment.filePath,
                    id: submittedComment.id,
                    isReadOnly: true,
                    ...(submittedComment.anchor === 'file' ? { anchor: 'file' as const } : {}),
                    ...(submittedComment.lineNumber != null
                      ? { lineNumber: submittedComment.lineNumber }
                      : {}),
                    sectionId: comment.sectionId,
                    ...(submittedComment.side ? { side: submittedComment.side } : {}),
                    ...getReviewCommentRangeProps(submittedComment),
                    submittedAt: submittedComment.submittedAt,
                    url: submittedComment.url,
                  }
                : candidate,
            ),
          );
          onCommentFileChange(comment.filePath);
        })
        .catch((error: unknown) => {
          updateRemoteSubmit(comment.id, {
            error: error instanceof Error ? error.message : String(error),
            status: 'error',
          });
        });
    },
    [
      clearCommentFocus,
      onCommentFileChange,
      reviewCommentsRef,
      setReviewComments,
      stateRef,
      updateActiveReviewCommentDraft,
      updateRemoteSubmit,
    ],
  );

  const submitPullRequestReview = useCallback(
    (event: PullRequestReviewEvent, body?: string, summary?: ReviewSummaryDraft) => {
      const currentState = stateRef.current;
      if (
        currentState?.source.type !== 'pull-request' ||
        pullRequestReviewSubmitting ||
        isReviewActionDisabled(currentState.source.reviewStatus, event)
      ) {
        return;
      }

      const pendingComments = getPendingPullRequestReviewComments(
        reviewCommentsRef.current,
        activeReviewCommentDraftRef.current,
      );
      if (event === 'COMMENT' && pendingComments.length === 0 && !body?.trim()) {
        return;
      }
      const { baseSha: base, headSha: head } = currentState.source;
      if (pendingComments.some((comment) => isDraftFromEarlierRevision(comment, head, base))) {
        if (!window.codiff.inbox) {
          window.alert(staleDraftMessage);
        }
        return Promise.reject(new Error(staleDraftMessage));
      }
      const url = currentState.source.url;
      const sent = new Map(pendingComments.map(({ body, id }) => [id, body]));
      const original = new Map(reviewCommentsRef.current.map(({ body, id }) => [id, body]));
      setSubmissions((current) => new Map(current).set(url, event));
      return window.codiff
        .submitPullRequestReview({
          ...(body ? { body } : {}),
          ...(currentState.draftScope
            ? {
                drafts: [
                  ...pendingComments.map(({ body, id }) => ({ body, id })),
                  ...(summary ? [summary] : []),
                ],
              }
            : {}),
          comments: pendingComments.map((comment) => toPullRequestReviewComment(comment)),
          event,
          source: currentState.source,
        })
        .then(() => {
          const source = stateRef.current?.source;
          if (source?.type !== 'pull-request' || source.url !== url) {
            return;
          }
          refreshDiscussion((version) => version + 1);
          // A reviewer can already be writing the next comment on this PR.
          const active = activeReviewCommentDraftRef.current;
          if (active && sent.has(active.id)) {
            if (sent.get(active.id) === active.body) {
              updateActiveReviewCommentDraft(null);
            } else {
              sent.delete(active.id);
            }
          }
          for (const { body, id } of reviewCommentsRef.current) {
            if (sent.has(id) && body !== original.get(id) && body !== sent.get(id)) {
              sent.delete(id);
            }
          }
          for (const id of sent.keys()) {
            editing.current.delete(id);
          }
          setReviewComments((current) => current.filter(({ id }) => !sent.has(id)));
        })
        .catch((error: unknown) => {
          if (!window.codiff.inbox) {
            window.alert(error instanceof Error ? error.message : String(error));
          }
          throw error;
        })
        .finally(() => {
          setSubmissions((current) => {
            const next = new Map(current);
            next.delete(url);
            return next;
          });
        });
    },
    [
      activeReviewCommentDraftRef,
      isReviewActionDisabled,
      pullRequestReviewSubmitting,
      reviewCommentsRef,
      setReviewComments,
      stateRef,
      updateActiveReviewCommentDraft,
    ],
  );

  const pendingReviewComments = getPendingPullRequestReviewComments(
    reviewComments,
    activeReviewCommentDraftState,
  );
  const hasPendingReviewComments = pendingReviewComments.length > 0;

  return {
    ...commentDrafts,
    askCodex,
    createComment,
    deleteComment,
    discussionVersion,
    hasPendingReviewComments,
    pendingReviewComments,
    pullRequestReviewSubmitting,
    reviewComments,
    savePendingComment,
    setReviewComments,
    submitPullRequestComment,
    submitPullRequestReview,
    updateActiveReviewCommentDraft: onDraftChange,
    updateComment,
  };
}
