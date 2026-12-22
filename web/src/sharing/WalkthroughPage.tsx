import type {
  PullRequestExistingReviewComment,
  PullRequestGeneralCommentThread,
  PullRequestReviewComment,
  SharedWalkthroughSnapshot,
} from '@nkzw/codiff-core';
import {
  CodiffSettingsBar,
  PendingReviewDraftContext,
  useOnlineCodiffPreferences,
} from '@nkzw/codiff-core/react';
import {
  resolveSubmittedShareReply,
  resolveSubmittedShareThread,
  SharedWalkthroughApp,
  type SharedWalkthroughCommenting,
} from '@nkzw/codiff-service/react';
import type { Walkthrough } from '@nkzw/codiff-service/views';
import { useConfirmLeave, useRouter } from '@void/react';
import { use, useCallback, useEffect, useEffectEvent, useState, type ReactNode } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import {
  type ViewRef,
  useFateAction,
  useFateClient,
  useView,
  useRefetch,
  useRequest,
  view,
} from 'react-fate';
import { auth } from 'void/client/react';
import {
  ShareComments,
  ShareCommentMessageView,
  ShareCommentThreadConnectionView,
  ShareCommentThreadView,
  type ShareCommentMessageValue,
  type ShareCommentThreadValue,
} from './ShareComments.tsx';
import { useShareRefresh } from './useShareRefresh.ts';
import {
  errorMessage,
  sessionUsername,
  signInWithGitHub,
  toISOString,
  usePageTitle,
} from './utils.ts';
import ViewerError from './ViewerError.tsx';

const WalkthroughPageView = view<Walkthrough>()({
  canDelete: true,
  canResolveComments: true,
  commentThreads: ShareCommentThreadConnectionView,
  id: true,
  slug: true,
});

const requestFor = (slug: string) => ({
  walkthroughBySlug: { args: { slug }, view: WalkthroughPageView },
});

const manifests = new Map<string, Promise<SharedWalkthroughSnapshot>>();
const getManifest = (slug: string) => {
  let request = manifests.get(slug);
  if (!request) {
    request = fetch(`/api/walkthroughs/${encodeURIComponent(slug)}/manifest`, {
      signal: AbortSignal.timeout(10_000),
    }).then(async (response) => {
      if (!response.ok) {
        throw new Error(`Unable to load walkthrough (${response.status}).`);
      }
      return (await response.json()) as SharedWalkthroughSnapshot;
    });
    manifests.set(slug, request);
  }
  return request;
};

const reviewAuthor = (message: ShareCommentMessageValue) => ({
  ...(message.authorImage ? { avatarUrl: message.authorImage } : {}),
  login: message.authorUsername ?? message.authorName,
  name: message.authorName,
});

const reviewComments = (
  threads: ReadonlyArray<ShareCommentThreadValue>,
  signedIn: boolean,
  canResolve: boolean,
): ReadonlyArray<PullRequestExistingReviewComment> =>
  threads.flatMap((thread) => {
    if (thread.kind !== 'walkthrough-diff' || !thread.filePath) {
      return [];
    }
    const fileComment = thread.lineNumber == null && thread.side == null;
    if (!fileComment && (thread.lineNumber == null || thread.side == null)) {
      return [];
    }
    return thread.messages.map((message) => ({
      ...(fileComment
        ? { anchor: 'file' as const }
        : {
            lineNumber: thread.lineNumber!,
            ...(thread.sectionId ? { sectionId: thread.sectionId } : {}),
            side: thread.side!,
            ...(thread.startLineNumber ? { startLineNumber: thread.startLineNumber } : {}),
            ...(thread.startSide ? { startSide: thread.startSide } : {}),
          }),
      author: reviewAuthor(message),
      body: message.body,
      ...(message.canEdit ? { canDelete: true, canEdit: true } : {}),
      ...(signedIn ? {} : { canReplyThread: false }),
      ...(canResolve ? { canResolveThread: true } : {}),
      filePath: thread.filePath!,
      id: message.id,
      ...(thread.status === 'resolved' ? { isThreadResolved: true } : {}),
      submittedAt: toISOString(message.createdAt),
      threadId: thread.id,
    }));
  });

const generalComments = (
  threads: ReadonlyArray<ShareCommentThreadValue>,
  signedIn: boolean,
  canResolve: boolean,
): ReadonlyArray<PullRequestGeneralCommentThread> =>
  threads.flatMap((thread) =>
    thread.kind === 'walkthrough-general'
      ? [
          {
            ...(signedIn ? { canReply: true } : {}),
            ...(canResolve ? { canResolve: true } : {}),
            comments: thread.messages.map((message) => ({
              author: reviewAuthor(message),
              body: message.body,
              ...(message.canEdit ? { canDelete: true, canEdit: true } : {}),
              id: message.id,
              submittedAt: toISOString(message.createdAt),
            })),
            id: thread.id,
            ...(thread.status === 'resolved' ? { isResolved: true } : {}),
          },
        ]
      : [],
  );

const commentTarget = (comment: PullRequestReviewComment) => {
  if (comment.anchor === 'file') {
    return {
      anchor: 'file' as const,
      filePath: comment.filePath,
      kind: 'walkthrough-diff' as const,
    };
  }
  if (comment.lineNumber == null || !comment.side) {
    throw new Error('A walkthrough line comment requires a line number and side.');
  }
  return {
    ...(comment.anchor ? { anchor: comment.anchor } : {}),
    filePath: comment.filePath,
    kind: 'walkthrough-diff' as const,
    lineNumber: comment.lineNumber,
    ...(comment.sectionId ? { sectionId: comment.sectionId } : {}),
    side: comment.side,
    ...(comment.startLineNumber ? { startLineNumber: comment.startLineNumber } : {}),
    ...(comment.startSide ? { startSide: comment.startSide } : {}),
  };
};

const Viewer = ({ walkthrough: walkthroughRef }: { walkthrough: ViewRef<'Walkthrough'> }) => {
  const router = useRouter();
  const fate = useFateClient();
  const walkthrough = useView(WalkthroughPageView, walkthroughRef);
  const refetch = useRefetch(requestFor(walkthrough.slug));
  const refreshComments = useShareRefresh(walkthrough.id, refetch);
  const [manifest] = useState(() => getManifest(walkthrough.slug));
  const snapshot = use(manifest);
  usePageTitle(snapshot.walkthrough.title);
  const [preferences, setPreferences] = useOnlineCodiffPreferences(snapshot.preferences ?? {});
  const { data: session } = auth.useSession();
  const username = sessionUsername(session?.user);
  const [deleted, deleteShare, deletingShare] = useFateAction(async () => {
    try {
      const response = await fate.mutations.walkthrough.delete({
        input: { id: walkthrough.id },
        view: WalkthroughPageView,
      });
      if (response.error) {
        throw response.error;
      }
      manifests.delete(walkthrough.slug);
      return true;
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }, null);
  const returnHome = useEffectEvent(() => {
    void router
      .visit('/', { confirmLeave: false, replace: true })
      .catch((error) => window.alert(errorMessage(error)));
  });
  useEffect(() => {
    if (deleted === true) {
      returnHome();
    } else if (deleted) {
      window.alert(deleted.error);
    }
  }, [deleted]);
  const deleteComment = async (id: string) => {
    const response = await fate.mutations.shareComment.deleteMessage({
      delete: true,
      input: { id },
      view: ShareCommentMessageView,
    });
    if (response.error) {
      throw new Error(errorMessage(response.error));
    }
    refreshComments();
  };
  const updateComment = async (messageId: string, body: string) => {
    const response = await fate.mutations.shareComment.updateMessage({
      input: { body, messageId },
      optimistic: { body, id: messageId, updatedAt: new Date() },
      view: ShareCommentMessageView,
    });
    if (response.error) {
      throw new Error(errorMessage(response.error));
    }
    refreshComments();
  };
  const commenting: SharedWalkthroughCommenting = {
    canComment: Boolean(session?.user.id),
    onDeleteComment: deleteComment,
    onDeleteGeneralComment: deleteComment,
    onReplyGeneralComment: async (threadId, body) => {
      const now = new Date();
      const response = await fate.mutations.shareComment.reply({
        input: { body, threadId },
        optimistic: {
          authorImage: session?.user.image ?? null,
          authorName: session?.user.name ?? 'You',
          authorUsername: username,
          body,
          canEdit: true,
          createdAt: now,
          id: `optimistic:${crypto.randomUUID()}`,
          threadId,
          updatedAt: now,
        },
        view: ShareCommentMessageView,
      });
      if (response.error) {
        throw new Error(errorMessage(response.error));
      }
      refreshComments();
    },
    onResolveDiscussion: async (threadId, resolved) => {
      const response = await fate.mutations.shareComment.resolveThread({
        input: { resolved, threadId },
        optimistic: {
          id: threadId,
          resolvedAt: resolved ? new Date() : null,
          status: resolved ? 'resolved' : 'open',
          updatedAt: new Date(),
        },
        view: ShareCommentThreadView,
      });
      if (response.error) {
        throw new Error(errorMessage(response.error));
      }
      refreshComments();
    },
    onSignIn: signInWithGitHub,
    onSubmitComment: async (comment) => {
      const now = new Date();
      if (comment.threadId) {
        const optimisticMessageId = `optimistic:${crypto.randomUUID()}`;
        const response = await fate.mutations.shareComment.reply({
          input: { body: comment.body, threadId: comment.threadId },
          optimistic: {
            authorImage: session?.user.image ?? null,
            authorName: session?.user.name ?? 'You',
            authorUsername: username,
            body: comment.body,
            canEdit: true,
            createdAt: now,
            id: optimisticMessageId,
            threadId: comment.threadId,
            updatedAt: now,
          },
          view: ShareCommentMessageView,
        });
        if (response.error) {
          throw new Error(errorMessage(response.error));
        }
        refreshComments();
        return resolveSubmittedShareReply({
          canResolveThread: walkthrough.canResolveComments,
          comment: { ...comment, threadId: comment.threadId },
          result: response.result,
        });
      } else {
        const optimisticThreadId = `optimistic:${crypto.randomUUID()}`;
        const target = commentTarget(comment);
        const fileComment = target.anchor === 'file';
        const response = await fate.mutations.shareComment.createThread({
          input: {
            body: comment.body,
            shareId: walkthrough.id,
            target,
          },
          optimistic: {
            createdAt: now,
            filePath: comment.filePath,
            id: optimisticThreadId,
            kind: 'walkthrough-diff',
            lineNumber: fileComment ? null : target.lineNumber,
            messages: [
              {
                authorImage: session?.user.image ?? null,
                authorName: session?.user.name ?? 'You',
                authorUsername: username,
                body: comment.body,
                canEdit: true,
                createdAt: now,
                id: `optimistic:${crypto.randomUUID()}`,
                threadId: optimisticThreadId,
                updatedAt: now,
              },
            ],
            resolvedAt: null,
            sectionId: fileComment ? null : (target.sectionId ?? null),
            side: fileComment ? null : target.side,
            startLineNumber: fileComment ? null : (target.startLineNumber ?? null),
            startSide: fileComment ? null : (target.startSide ?? null),
            status: 'open',
            updatedAt: now,
            walkthroughId: walkthrough.id,
          },
          view: ShareCommentThreadView,
        });
        if (response.error) {
          throw new Error(errorMessage(response.error));
        }
        refreshComments();
        return resolveSubmittedShareThread({
          canResolveThread: walkthrough.canResolveComments,
          comment,
          result: response.result,
        });
      }
    },
    onSubmitGeneralComment: async (body) => {
      const now = new Date();
      const optimisticThreadId = `optimistic:${crypto.randomUUID()}`;
      const response = await fate.mutations.shareComment.createThread({
        input: {
          body,
          shareId: walkthrough.id,
          target: { kind: 'walkthrough-general' },
        },
        optimistic: {
          createdAt: now,
          filePath: null,
          id: optimisticThreadId,
          kind: 'walkthrough-general',
          lineNumber: null,
          messages: [
            {
              authorImage: session?.user.image ?? null,
              authorName: session?.user.name ?? 'You',
              authorUsername: username,
              body,
              canEdit: true,
              createdAt: now,
              id: `optimistic:${crypto.randomUUID()}`,
              threadId: optimisticThreadId,
              updatedAt: now,
            },
          ],
          resolvedAt: null,
          side: null,
          startLineNumber: null,
          startSide: null,
          status: 'open',
          updatedAt: now,
          walkthroughId: walkthrough.id,
        },
        view: ShareCommentThreadView,
      });
      if (response.error) {
        throw new Error(errorMessage(response.error));
      }
      refreshComments();
    },
    onUpdateComment: updateComment,
    onUpdateGeneralComment: updateComment,
  };

  return (
    <ShareComments connection={walkthrough.commentThreads}>
      {(threads) => (
        <SharedWalkthroughApp
          commenting={commenting}
          deletingShare={deletingShare}
          gitIdentity={
            session?.user
              ? {
                  email: session.user.email,
                  ...(session.user.image ? { gravatarUrl: session.user.image } : {}),
                  name: session.user.name,
                  ...(username ? { username } : {}),
                }
              : null
          }
          onDeleteShare={walkthrough.canDelete ? deleteShare : undefined}
          providerLabel="GitHub"
          settingsBar={
            <CodiffSettingsBar preferences={preferences} setPreferences={setPreferences} />
          }
          snapshot={{
            ...snapshot,
            preferences,
            repository: {
              ...snapshot.repository,
              generalComments: generalComments(
                threads,
                Boolean(session?.user.id),
                walkthrough.canResolveComments,
              ),
            },
            reviewComments: reviewComments(
              threads,
              Boolean(session?.user.id),
              walkthrough.canResolveComments,
            ),
          }}
        />
      )}
    </ShareComments>
  );
};

function DraftGuard({ children }: { children: ReactNode }) {
  const [drafts, setDrafts] = useState(0);
  const register = useCallback(() => {
    setDrafts((count) => count + 1);
    return () => setDrafts((count) => count - 1);
  }, []);
  const { asking, leave, stay } = useConfirmLeave(drafts > 0);
  useEffect(() => {
    if (asking) {
      if (window.confirm('Leave this walkthrough and discard unsent comments?')) {
        leave();
      } else {
        stay();
      }
    }
  }, [asking, leave, stay]);

  return <PendingReviewDraftContext value={register}>{children}</PendingReviewDraftContext>;
}

const Screen = ({ slug }: { slug: string }) => {
  const { walkthroughBySlug } = useRequest(requestFor(slug));
  return walkthroughBySlug ? (
    <DraftGuard key={slug}>
      <Viewer walkthrough={walkthroughBySlug} />
    </DraftGuard>
  ) : (
    <ViewerError
      detail={new Error('Unable to load walkthrough (404).')}
      title="Shared walkthrough unavailable"
    />
  );
};

export default function WalkthroughPage({ slug }: { slug: string }) {
  const client = useFateClient();
  return (
    <ErrorBoundary
      fallbackRender={({ error, resetErrorBoundary }) => (
        <ViewerError
          detail={error}
          onRetry={() => resetErrorBoundary()}
          title="Shared walkthrough unavailable"
        />
      )}
      onError={() => manifests.delete(slug)}
      onReset={() => client.clearFailedReads()}
      resetKeys={[slug]}
    >
      <Screen slug={slug} />
    </ErrorBoundary>
  );
}
