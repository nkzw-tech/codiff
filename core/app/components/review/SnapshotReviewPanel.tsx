import { useMemo, type ReactNode } from 'react';
import type { CodiffKeymap } from '../../../config/types.ts';
import type { PullRequestSource, ReviewComment } from '../../../lib/app-types.ts';
import {
  isDraftFromEarlierRevision,
  toPullRequestReviewComment,
} from '../../../lib/review-comments.ts';
import type {
  PullRequestExistingReviewComment,
  PullRequestGeneralCommentThread,
  PullRequestReviewComment,
  PullRequestReviewEvent,
} from '../../../types.ts';
import { RequestHeading } from './RequestHeading.tsx';
import { MergeTargetWarning } from './ReviewNotices.tsx';
import { ReviewPanel } from './ReviewPanel.tsx';
import type { TimelineEntry } from './ReviewTimeline.tsx';
import { usePanelClose } from './useOperation.tsx';

type Props = {
  body: string;
  close: () => void;
  comments: ReadonlyArray<PullRequestExistingReviewComment>;
  discard: (id: string) => void;
  earlier?: boolean;
  edit: (id: string, body: string) => void;
  focusedCommentId?: string | null;
  focusedCommentRequest?: number;
  generalComments: ReadonlyArray<PullRequestGeneralCommentThread>;
  keymap: CodiffKeymap;
  locate: (file: string, line?: number) => void;
  onChange: (body: string) => void;
  onRefresh?: () => Promise<void> | void;
  onResolveDiscussion?: (discussionId: string, resolved: boolean) => Promise<void>;
  onSubmitComment: (comment: PullRequestReviewComment) => Promise<PullRequestExistingReviewComment>;
  onSubmitGeneralComment: (body: string, threadId?: string) => Promise<void>;
  onUpdateComment: (commentId: string, body: string) => Promise<void>;
  onUpdateGeneralComment: (commentId: string, body: string) => Promise<void>;
  pending: ReadonlyArray<ReviewComment>;
  reviewers?: ReactNode;
  source: PullRequestSource;
  submit: (event: PullRequestReviewEvent, body?: string) => Promise<void> | void;
  submitting: boolean;
};

const stamp = (entry: TimelineEntry) => Date.parse(entry.submittedAt ?? '') || 0;

export function publishedReviewComments(
  existingComments: ReadonlyArray<PullRequestExistingReviewComment> | undefined,
  comments: ReadonlyArray<ReviewComment>,
) {
  // The diff only includes notes anchored to a currently visible file. Retain
  // older threads in the timeline, preferring local edits and newly posted replies.
  const published = new Map<string, PullRequestExistingReviewComment>();
  for (const comment of existingComments ?? []) {
    published.set(comment.id, comment);
  }
  for (const comment of comments) {
    if (comment.isReadOnly && comment.author) {
      published.set(comment.id, { ...comment, author: comment.author });
    }
  }
  return [...published.values()];
}

function useSnapshotEntries({
  comments,
  generalComments,
  onResolveDiscussion,
  onSubmitComment,
  onSubmitGeneralComment,
  onUpdateComment,
  onUpdateGeneralComment,
}: Props) {
  return useMemo(() => {
    const entries: Array<TimelineEntry> = [];
    for (const thread of generalComments) {
      for (const [index, comment] of thread.comments.entries()) {
        entries.push({
          ...comment,
          reply: thread.canReply ? (body) => onSubmitGeneralComment(body, thread.id) : undefined,
          resolve:
            thread.canResolve && onResolveDiscussion
              ? () => onResolveDiscussion(thread.id, !thread.isResolved)
              : undefined,
          thread: { id: thread.id, resolved: !!thread.isResolved, root: index === 0 },
          update: comment.canEdit ? (body) => onUpdateGeneralComment(comment.id, body) : undefined,
        });
      }
    }
    const seen = new Set<string>();
    for (const comment of comments) {
      const { filePath, lineNumber, threadId } = comment;
      entries.push({
        ...comment,
        inline: { filePath, line: lineNumber, outdated: !!comment.isOutdated },
        reply:
          threadId && comment.canReplyThread !== false
            ? async (body) => {
                await onSubmitComment({
                  body,
                  filePath,
                  threadId,
                  ...(comment.anchor === 'file'
                    ? { anchor: 'file' }
                    : { lineNumber, side: comment.side }),
                });
              }
            : undefined,
        resolve:
          threadId && comment.canResolveThread && onResolveDiscussion
            ? () => onResolveDiscussion(threadId, !comment.isThreadResolved)
            : undefined,
        thread: threadId
          ? { id: threadId, resolved: !!comment.isThreadResolved, root: !seen.has(threadId) }
          : undefined,
        update: comment.canEdit ? (body) => onUpdateComment(comment.id, body) : undefined,
      });
      if (threadId) {
        seen.add(threadId);
      }
    }
    return entries.sort((a, b) => stamp(a) - stamp(b));
  }, [
    comments,
    generalComments,
    onResolveDiscussion,
    onSubmitComment,
    onSubmitGeneralComment,
    onUpdateComment,
    onUpdateGeneralComment,
  ]);
}

export function SnapshotReviewPanel(props: Props) {
  const {
    body,
    discard,
    earlier,
    edit,
    focusedCommentId,
    focusedCommentRequest,
    keymap,
    locate,
    onChange,
    onRefresh,
    onSubmitComment,
    onSubmitGeneralComment,
    pending,
    reviewers,
    source,
    submit,
    submitting,
  } = props;
  const close = usePanelClose(props.close);
  const entries = useSnapshotEntries(props);
  const gitlab = source.provider === 'gitlab';
  const stale =
    source.headSha != null && source.mergeState != null && source.headSha !== source.mergeState.sha;
  const earlierPending = pending.some((comment) =>
    isDraftFromEarlierRevision(comment, source.headSha, source.baseSha),
  );
  const closed =
    source.merged ||
    source.mergeState?.status === 'merged' ||
    source.mergeState?.status === 'closed';
  const send = async (event: PullRequestReviewEvent, text?: string) => {
    if (event === 'COMMENT' && gitlab) {
      // GitLab's review command requires a verdict. Publish ordinary comments
      // individually and retire each successful draft before attempting the next.
      for (const comment of pending) {
        await onSubmitComment(toPullRequestReviewComment(comment));
        discard(comment.id);
      }
      if (text) {
        await onSubmitGeneralComment(text);
      }
    } else {
      const result = submit(event, text);
      if (!result) {
        throw new Error('This review is unavailable. Refresh and try again.');
      }
      await result;
    }
    onChange('');
    close();
  };
  return (
    <ReviewPanel
      base={source.baseSha}
      body={body}
      close={close}
      discussion={!!focusedCommentId}
      earlier={earlier}
      focusedCommentId={focusedCommentId}
      focusedCommentRequest={focusedCommentRequest}
      head={source.headSha ?? ''}
      heading={
        <>
          <RequestHeading item={source} />
          {reviewers}
        </>
      }
      keymap={keymap}
      pending={pending}
      refreshRevision={stale && onRefresh ? async () => onRefresh() : undefined}
      saveError={
        earlierPending
          ? 'Copy or discard pending comments from an earlier revision before submitting.'
          : undefined
      }
      side
      stale={stale}
      status={
        closed
          ? {
              ...source.reviewStatus,
              approve: { disabled: true },
              requestChanges: { disabled: true },
            }
          : source.reviewStatus
      }
      submit={send}
      submitting={submitting}
      targetWarning={
        <MergeTargetWarning
          baseRef={source.baseRef}
          closed={closed}
          defaultBranch={source.defaultBranch}
        />
      }
      terminal={closed}
      timeline={{
        discard,
        edit,
        entries,
        locate,
        reload: stale ? undefined : onRefresh,
      }}
      update={onChange}
    />
  );
}
