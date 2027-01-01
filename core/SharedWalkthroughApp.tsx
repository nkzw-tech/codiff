import { Button } from '@nkzw/design';
import { Path } from '@nkzw/design/path';
import { ArrowSquareOutIcon as ArrowSquareOut } from '@phosphor-icons/react/ArrowSquareOut';
import { ChatCircleIcon as ChatCircle } from '@phosphor-icons/react/ChatCircle';
import { ClockCounterClockwiseIcon as ClockCounterClockwise } from '@phosphor-icons/react/ClockCounterClockwise';
import { PathIcon } from '@phosphor-icons/react/Path';
import { TreeStructureIcon as TreeStructure } from '@phosphor-icons/react/TreeStructure';
import type { SearchPanelState } from '@pierre/diffs';
import { Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { countHumanComments } from './app/components/BotComments.tsx';
import { CommandBar } from './app/components/CommandBar.tsx';
import { DiffSummaryFooter } from './app/components/DiffSummaryFooter.tsx';
import { ReviewFileTree } from './app/components/FileTree.tsx';
import { HistorySidebar } from './app/components/HistorySidebar.tsx';
import { KeyboardShortcutsHelp } from './app/components/KeyboardShortcutsHelp.tsx';
import {
  MergeRequestCommentsView,
  SidebarGeneralCommentList,
  type ReviewCommenting,
} from './app/components/merge-request/GeneralComments.tsx';
import { PullRequestMergePanel } from './app/components/MergePanel.tsx';
import {
  isPullRequestReviewActionDisabled,
  PullRequestMergeStatusBadge,
  RepositoryChangeBanner,
  ReviewSourceLoading,
} from './app/components/Panels.tsx';
import {
  publishedReviewComments,
  SnapshotReviewPanel,
} from './app/components/review/SnapshotReviewPanel.tsx';
import { PanelPendingContext } from './app/components/review/useOperation.tsx';
import {
  PullRequestSourceDescription,
  ReviewCodeView,
  SourceDescriptionTitle,
  type ReviewDiffBlock,
} from './app/components/ReviewCodeView.tsx';
import type { ReviewModeItem } from './app/components/ReviewModeControl.tsx';
import { SettingsButton } from './app/components/ReviewSettings.tsx';
import { ReviewSourceLink, ReviewTopBar } from './app/components/ReviewTopBar.tsx';
import {
  ReviewNavigation,
  ReviewActions,
  WorkspaceControls,
} from './app/components/ReviewWorkspace.tsx';
import { RightPanelProvider } from './app/components/Sheet.tsx';
import { SidebarSearch } from './app/components/SidebarSearch.tsx';
import { NarrativeSidebar } from './app/components/walkthrough/NarrativeSidebar.tsx';
import {
  NarrativeWalkthroughView,
  type WalkthroughBlockScrollTarget,
  type WalkthroughReviewTarget,
} from './app/components/walkthrough/NarrativeWalkthroughView.tsx';
import { useNarrativeNavigation } from './app/components/walkthrough/useNarrativeNavigation.ts';
import { WalkthroughDiffSurface } from './app/components/walkthrough/WalkthroughDiffSurface.tsx';
import { WalkthroughProgress } from './app/components/walkthrough/WalkthroughProgress.tsx';
import { useAppKeyboardShortcuts } from './app/hooks/useAppKeyboardShortcuts.ts';
import {
  getCodeFontLineHeight,
  normalizeCodeFontSizePreference,
  useDocumentAppearance,
} from './app/hooks/useDocumentAppearance.ts';
import { usePendingReviewDraft } from './app/hooks/usePendingReviewDraft.ts';
import { useResizableSidebar } from './app/hooks/useResizableSidebar.ts';
import { useReviewCommentDrafts } from './app/hooks/useReviewCommentDrafts.ts';
import {
  useReviewContentLoader,
  type ReviewContentLoader,
} from './app/hooks/useReviewContentLoader.ts';
import { useReviewFileState } from './app/hooks/useReviewState.ts';
import { createDefaultConfig } from './config/defaults.ts';
import { getAgentLabel } from './lib/app-constants.ts';
import type {
  CodeViewInstance,
  ReviewComment,
  ReviewScrollTarget,
  ReviewSearchRequest,
} from './lib/app-types.ts';
import type { Command } from './lib/command-registry.ts';
import { fileHasVisibleDiff } from './lib/diff.ts';
import { fuzzyMatches, nextUnviewedPath, sortFiles } from './lib/files.ts';
import {
  getPendingPullRequestReviewComments,
  getReviewCommentsFromState,
  isDraftFromEarlierRevision,
  mergeReviewComments,
  toSubmittedReviewComment,
  toPullRequestReviewComment,
} from './lib/review-comments.ts';
import { getFileReviewIdentity, isReviewIdentityViewed } from './lib/review-identity.ts';
import { getSelectedPathFromScroll } from './lib/review-scroll.ts';
import {
  SIDEBAR_COLLAPSE_THRESHOLD,
  SIDEBAR_DEFAULT_WIDTH,
  readSidebarWidth,
  writeSidebarWidth,
} from './lib/sidebar-width.ts';
import { getEmptySourceTitle, getSourceLabel, getSourceKey } from './lib/source.ts';
import type {
  CommitMetadata,
  GitIdentity,
  HistoryEntry,
  PullRequestMergeOptions,
  PullRequestGeneralComment,
  PullRequestGeneralCommentThread,
  PullRequestExistingReviewComment,
  PullRequestReviewComment,
  PullRequestReviewEvent,
  RepositoryState,
  ReviewSource,
  SharedWalkthroughSnapshot,
  WalkthroughCommitMessageResult,
  WalkthroughCommitResult,
} from './types.ts';

export {
  ReadOnlyGeneralCommentCard,
  type ReviewCommenting,
} from './app/components/merge-request/GeneralComments.tsx';

const emptyReviewComments: ReadonlyArray<ReviewComment> = [];
const emptyGeneralCommentThreads: ReadonlyArray<PullRequestGeneralCommentThread> = [];
const emptyWalkthroughNotes = new Map();
const reviewSurfacePreferencesKey = 'codiff:web-review-surface-preferences:v1';
const getLocationHashTarget = () => {
  const hash = window.location.hash.slice(1);
  if (!hash) {
    return null;
  }
  try {
    return decodeURIComponent(hash);
  } catch {
    return hash;
  }
};
const commentMatchesHashTarget = (
  comment: { id: string; threadId?: string; url?: string },
  target: string,
) =>
  comment.id === target ||
  comment.threadId === target ||
  comment.url?.slice(comment.url.lastIndexOf('#') + 1) === target;
const readSharedSidebarWidth = () =>
  typeof localStorage === 'undefined' ? SIDEBAR_DEFAULT_WIDTH : readSidebarWidth();

const writeSharedSidebarWidth = (width: number) => {
  if (typeof localStorage !== 'undefined') {
    writeSidebarWidth(width);
  }
};

const readStoredSidebarCollapsed = (): boolean | null => {
  if (typeof localStorage === 'undefined') {
    return null;
  }
  try {
    const stored = JSON.parse(localStorage.getItem(reviewSurfacePreferencesKey) ?? '{}') as unknown;
    if (
      stored &&
      typeof stored === 'object' &&
      'sidebarCollapsed' in stored &&
      typeof stored.sidebarCollapsed === 'boolean'
    ) {
      return stored.sidebarCollapsed;
    }
  } catch {
    // Ignore unavailable or invalid browser storage and use the viewport default.
  }
  return null;
};

const writeStoredSidebarCollapsed = (sidebarCollapsed: boolean) => {
  if (typeof localStorage === 'undefined') {
    return;
  }
  try {
    localStorage.setItem(reviewSurfacePreferencesKey, JSON.stringify({ sidebarCollapsed }));
  } catch {
    // Ignore unavailable or full browser storage; the preference remains in memory.
  }
};

export type ReviewWalkthroughStatus = 'failed' | 'generating' | 'idle' | 'ready';
export type ReviewMode = 'comments' | 'history' | 'tree' | 'walkthrough';
export type { ReviewContentLoader };

const getSnapshotReviewComments = (
  snapshot: SharedWalkthroughSnapshot,
): ReadonlyArray<ReviewComment> => {
  if (!snapshot.reviewComments?.length) {
    return emptyReviewComments;
  }

  return getReviewCommentsFromState({
    branch: snapshot.branch,
    files: snapshot.files,
    generatedAt: Date.parse(snapshot.exportedAt) || Date.now(),
    launchPath: snapshot.repository.root,
    reviewComments: snapshot.reviewComments as ReadonlyArray<PullRequestExistingReviewComment>,
    root: snapshot.repository.root,
    source: snapshot.repository.source,
  } satisfies RepositoryState);
};

const noop = () => {};

const disabledCommit = async (): Promise<WalkthroughCommitResult> => ({
  reason: 'Shared walkthroughs are read-only.',
  status: 'failed',
});

const disabledCommitMessage = async (): Promise<WalkthroughCommitMessageResult> => ({
  reason: 'Shared walkthroughs are read-only.',
  status: 'unavailable',
});

export type ReviewHistory = {
  entries: ReadonlyArray<HistoryEntry>;
  hasMore: boolean;
  loading: boolean;
  onLoadMore: () => void;
  onSelectSource: (source: ReviewSource) => void;
  // The comparison whose commits are listed; it stays put while one of them is reviewed.
  source: ReviewSource;
};

export type ReviewSurfaceProps = {
  commenting?: ReviewCommenting;
  commitMetadata?: CommitMetadata | null;
  comparisonLoading?: boolean;
  /** Loads deferred sections, full-file context and image previews on demand. */
  contentLoader?: ReviewContentLoader;
  /** Resolve the copied file path without changing the relative path shown in the tree. */
  copyPath?: (path: string) => string;
  deletingShare?: boolean;
  externalUrl?: string;
  gitIdentity?: GitIdentity | null;
  history?: ReviewHistory;
  initialMode?: ReviewMode;
  /** Select and reveal this file immediately on mount. */
  initialPath?: string;
  interactive?: {
    onCancelAutoMerge?: () => Promise<void> | void;
    onClosePullRequest?: () => Promise<void> | void;
    onGenerateWalkthrough: () => Promise<void> | void;
    onHome: () => void;
    onMarkPullRequestReady?: () => Promise<void> | void;
    onMergePullRequest?: (
      options: PullRequestMergeOptions & { autoMerge: boolean },
    ) => Promise<void> | void;
    onRefresh?: () => Promise<void> | void;
    onResolveDiscussion?: (discussionId: string, resolved: boolean) => Promise<void>;
    onSubmitComment: (
      comment: PullRequestReviewComment,
    ) => Promise<PullRequestExistingReviewComment>;
    onSubmitGeneralComment: (body: string, threadId?: string) => Promise<void>;
    onSubmitReview: (
      event: PullRequestReviewEvent,
      comments: ReadonlyArray<PullRequestReviewComment>,
      body?: string,
    ) => Promise<void>;
    onUpdateComment: (commentId: string, body: string) => Promise<void>;
    onUpdateDescription?: (body: string) => Promise<void> | void;
    onUpdateGeneralComment: (commentId: string, body: string) => Promise<void>;
    onUpdateTitle?: (title: string) => Promise<void> | void;
    onUploadDescriptionAsset?: (file: File) => Promise<string> | string;
    walkthroughError?: string | null;
    walkthroughStatus: ReviewWalkthroughStatus;
  };
  onDeleteShare?: () => Promise<void> | void;
  onModeChange?: (mode: ReviewMode) => void;
  providerLabel?: string;
  refresh?: { changesDetected: boolean; onRefresh: () => void };
  repositoryUrl?: string;
  reviewers?: ReactNode;
  settingsBar?: ReactNode;
  signInLabel?: string;
  snapshot: SharedWalkthroughSnapshot;
  title?: string;
  /** Embed a file tree and diff without the walkthrough and mode picker. */
  treeOnly?: boolean;
};

const mobileSidebarMediaQuery = '(max-width: 720px)';

const shouldCollapseSidebarInitially = () =>
  readStoredSidebarCollapsed() ??
  (typeof window !== 'undefined' && window.matchMedia(mobileSidebarMediaQuery).matches);

function ReviewSettingsSlot({ children, request }: { children: ReactNode; request: boolean }) {
  return (
    <div className={request ? 'review-top-bar-settings ib-toolbar' : 'review-top-bar-settings'}>
      {children}
    </div>
  );
}

function ReviewWorkspaceControls({ onHome }: { onHome: () => void }) {
  return (
    <WorkspaceControls
      mode="review"
      onModeChange={(mode) => {
        if (mode === 'inbox') {
          onHome();
        }
      }}
    />
  );
}

const inactive = () => {};

export function ReviewLoadingBar({
  onHome,
  repository,
}: {
  onHome?: () => void;
  repository: ReactNode;
}) {
  return (
    <ReviewTopBar
      actions={
        <>
          {onHome && (
            <ReviewActions commentCount={0} disabled onMerge={inactive} onReview={inactive} />
          )}
          <ReviewSettingsSlot request={!!onHome}>
            <SettingsButton />
          </ReviewSettingsSlot>
        </>
      }
      repository={repository}
      sidebarPending
      workspaceControls={onHome && <ReviewWorkspaceControls onHome={onHome} />}
    />
  );
}

export function ReviewSurface({
  commenting,
  commitMetadata = null,
  comparisonLoading = false,
  contentLoader,
  copyPath,
  deletingShare,
  externalUrl,
  gitIdentity = null,
  history,
  initialMode,
  initialPath,
  interactive,
  onDeleteShare,
  onModeChange,
  providerLabel = 'provider',
  refresh,
  repositoryUrl,
  reviewers,
  settingsBar,
  signInLabel = 'Sign in to comment',
  snapshot,
  title,
  treeOnly = false,
}: ReviewSurfaceProps) {
  const source = snapshot.repository.source;
  const request = interactive && source.type === 'pull-request' ? source : null;
  const [panelBusy, setPanelBusy] = useState(false);
  const [panel, setPanel] = useState<'merge' | 'review' | null>(
    initialMode === 'comments' && request ? 'review' : null,
  );
  const [draft, setDraft] = useState<Pick<ReviewComment, 'body' | 'reviewedBase' | 'reviewedHead'>>(
    { body: '' },
  );
  const changeReviewBody = useCallback(
    (body: string) => {
      setDraft({ body, reviewedBase: request?.baseSha, reviewedHead: request?.headSha });
    },
    [request?.baseSha, request?.headSha],
  );
  const earlier = Boolean(
    draft.body.trim() && isDraftFromEarlierRevision(draft, request?.headSha, request?.baseSha),
  );
  const revisionChanged = Boolean(
    request?.headSha && request.mergeState && request.mergeState.sha !== request.headSha,
  );
  const closePanel = useCallback(() => setPanel(null), []);
  const canComment = commenting?.canComment ?? Boolean(interactive);
  const deleteShare = useCallback(async () => {
    if (
      !onDeleteShare ||
      !window.confirm('Delete this shared walkthrough? This cannot be undone.')
    ) {
      return;
    }
    try {
      await onDeleteShare();
    } catch (error: unknown) {
      window.alert(error instanceof Error ? error.message : String(error));
    }
  }, [onDeleteShare]);
  const submitReviewComment = commenting?.onSubmitComment ?? interactive?.onSubmitComment;
  const submitGeneralDiscussion =
    commenting?.onSubmitGeneralComment ?? interactive?.onSubmitGeneralComment;
  const updateReviewComment = commenting?.onUpdateComment ?? interactive?.onUpdateComment;
  const updateGeneralDiscussion =
    commenting?.onUpdateGeneralComment ?? interactive?.onUpdateGeneralComment;
  const resolveDiscussion = commenting?.onResolveDiscussion ?? interactive?.onResolveDiscussion;
  const sharedWalkthrough = useMemo(
    () => ({
      ...snapshot.walkthrough,
      commit: undefined,
    }),
    [snapshot.walkthrough],
  );
  const navigation = useNarrativeNavigation(
    sharedWalkthrough,
    snapshot.files,
    `${snapshot.repository.root}:${getSourceKey(snapshot.repository.source)}`,
  );
  const keymap = useMemo(() => createDefaultConfig().keymap, []);
  const [fileSearchQuery, setFileSearchQuery] = useState('');
  const [historySearchQuery, setHistorySearchQuery] = useState('');
  const [uncontrolledSidebarMode, setUncontrolledSidebarMode] = useState<ReviewMode>(
    () => initialMode ?? (interactive ? 'tree' : 'walkthrough'),
  );
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() =>
    treeOnly
      ? window.matchMedia(mobileSidebarMediaQuery).matches
      : shouldCollapseSidebarInitially(),
  );
  useEffect(() => {
    if (!treeOnly) {
      return;
    }
    const query = window.matchMedia(mobileSidebarMediaQuery);
    const update = () => setSidebarCollapsed(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, [treeOnly]);
  const updateSidebarCollapsed = useCallback(
    (value: boolean) => {
      setSidebarCollapsed(value);
      if (!treeOnly) {
        writeStoredSidebarCollapsed(value);
      }
    },
    [treeOnly],
  );
  const toggleSidebar = useCallback(() => {
    updateSidebarCollapsed(!sidebarCollapsed);
  }, [sidebarCollapsed, updateSidebarCollapsed]);
  const isSidebarModeControlled = Boolean(initialMode && onModeChange);
  const requestedMode =
    isSidebarModeControlled && initialMode ? initialMode : uncontrolledSidebarMode;
  // Incoming discussion links open over the tree without replacing the diff.
  const sidebarMode =
    treeOnly || (request && requestedMode === 'comments') ? 'tree' : requestedMode;
  const discussionRoute = Boolean(!treeOnly && request && requestedMode === 'comments');
  const [previousDiscussionRoute, setPreviousDiscussionRoute] = useState(discussionRoute);
  if (previousDiscussionRoute !== discussionRoute) {
    setPreviousDiscussionRoute(discussionRoute);
    if (!panelBusy) {
      setPanel(discussionRoute ? 'review' : null);
    }
  }
  const [startPath] = useState(() =>
    initialPath && snapshot.files.some((file) => file.path === initialPath) ? initialPath : null,
  );
  const [treeScrollTarget, setTreeScrollTarget] = useState<ReviewScrollTarget | null>(
    startPath ? { behavior: 'instant', path: startPath, request: 1 } : null,
  );
  const {
    bumpItemVersion,
    collapsed,
    expandedReviewKeys,
    itemVersionByKey,
    selectedPath,
    setSelectedPath,
    toggleCollapsed,
    toggleViewed,
    viewed,
  } = useReviewFileState({
    initialSelectedPath: startPath ?? snapshot.files[0]?.path ?? null,
  });
  const { files, loadingSectionIds, onLoadImageContent, onLoadSection, onLoadSectionContents } =
    useReviewContentLoader({ contentLoader, onSectionChange: bumpItemVersion, snapshot });
  const { gridTemplateColumns, resizeSidebar } = useResizableSidebar({
    collapseThreshold: SIDEBAR_COLLAPSE_THRESHOLD,
    onCollapse: () => {
      updateSidebarCollapsed(true);
    },
    onWidthCommit: writeSharedSidebarWidth,
    readWidth: readSharedSidebarWidth,
  });
  const snapshotReviewComments = useMemo(() => getSnapshotReviewComments(snapshot), [snapshot]);
  const [editedReviewCommentBodies, setEditedReviewCommentBodies] = useState<
    Readonly<Record<string, string>>
  >({});
  const visibleSnapshotReviewComments = useMemo(
    () =>
      snapshotReviewComments.map((comment) =>
        editedReviewCommentBodies[comment.id] != null &&
        editedReviewCommentBodies[comment.id] !== comment.body
          ? { ...comment, body: editedReviewCommentBodies[comment.id] }
          : comment,
      ),
    [editedReviewCommentBodies, snapshotReviewComments],
  );
  const [localReviewComments, setLocalReviewComments] =
    useState<ReadonlyArray<ReviewComment>>(emptyReviewComments);
  const reviewComments = useMemo(
    () => mergeReviewComments(visibleSnapshotReviewComments, localReviewComments),
    [localReviewComments, visibleSnapshotReviewComments],
  );
  const {
    activeReviewCommentDraftRef,
    activeReviewCommentDraftState,
    clearCommentFocus,
    createComment: addComment,
    deleteComment: deleteLocalComment,
    focusComment,
    focusCommentId,
    focusCommentRequest,
    reviewCommentsRef,
    updateActiveReviewCommentDraft,
    updateComment,
  } = useReviewCommentDrafts({
    canCreateComment: canComment,
    comments: reviewComments,
    onCommentFileChange: bumpItemVersion,
    setComments: setLocalReviewComments,
  });
  const createComment = useCallback(
    (comment: Omit<ReviewComment, 'body' | 'id'>) => {
      addComment(
        request?.headSha
          ? { ...comment, reviewedBase: request.baseSha, reviewedHead: request.headSha }
          : comment,
      );
    },
    [addComment, request],
  );
  const generalCommentThreads = snapshot.repository.generalComments ?? emptyGeneralCommentThreads;
  const generalComments = useMemo(
    () =>
      (snapshot.repository.generalComments ?? emptyGeneralCommentThreads).flatMap(
        (thread) => thread.comments,
      ),
    [snapshot.repository.generalComments],
  );
  const generalCommentCount = generalComments.length;
  const published = useMemo(
    () => publishedReviewComments(snapshot.reviewComments, reviewComments),
    [snapshot.reviewComments, reviewComments],
  );
  const commentCount = useMemo(
    () => countHumanComments(generalComments) + countHumanComments(published),
    [generalComments, published],
  );
  const showCommentsTab = !request && Boolean(commenting || generalCommentCount > 0);
  const [generalCommentDraft, setGeneralCommentDraft] = useState('');
  const [generalCommentEditDraft, setGeneralCommentEditDraft] = useState('');
  const [editingGeneralCommentId, setEditingGeneralCommentId] = useState<string | null>(null);
  const [generalCommentEditError, setGeneralCommentEditError] = useState<string | null>(null);
  const [generalCommentEditSubmitting, setGeneralCommentEditSubmitting] = useState(false);
  const [generalCommentError, setGeneralCommentError] = useState<string | null>(null);
  const [focusedGeneralCommentId, setFocusedGeneralCommentId] = useState<string | null>(null);
  const [generalCommentScrollRequest, setGeneralCommentScrollRequest] = useState(0);
  const [generalCommentSubmitting, setGeneralCommentSubmitting] = useState(false);
  usePendingReviewDraft(
    Boolean(draft.body.trim()) ||
      Boolean(generalCommentDraft.trim()) ||
      (editingGeneralCommentId !== null &&
        generalCommentEditDraft !==
          generalComments.find((comment) => comment.id === editingGeneralCommentId)?.body) ||
      localReviewComments.some(
        (comment) =>
          !comment.isReadOnly &&
          Boolean(
            activeReviewCommentDraftState?.id === comment.id
              ? activeReviewCommentDraftState.body
              : comment.body.trim(),
          ),
      ),
  );
  const [pullRequestReviewSubmitting, setPullRequestReviewSubmitting] =
    useState<PullRequestReviewEvent | null>(null);
  const [walkthroughRequestPending, setWalkthroughRequestPending] = useState(false);
  const walkthroughRequestPendingRef = useRef(false);
  const [walkthroughRequestId, setWalkthroughRequestId] = useState(0);
  const interactiveRef = useRef(interactive);
  const handledHashTargetRef = useRef<string | null>(null);

  const productionFirst = snapshot.preferences.productionFirst ?? Boolean(request);
  const orderedFiles = useMemo(() => sortFiles(files, productionFirst), [files, productionFirst]);
  const visibleFiles = useMemo(
    () =>
      orderedFiles.filter(
        (file) =>
          fuzzyMatches(file.path, fileSearchQuery) &&
          fileHasVisibleDiff(file, snapshot.preferences.showWhitespace),
      ),
    [fileSearchQuery, orderedFiles, snapshot.preferences.showWhitespace],
  );
  const [searchRequest, setSearchRequest] = useState<ReviewSearchRequest | null>(null);
  const visibleSelectedPath =
    selectedPath && visibleFiles.some((file) => file.path === selectedPath)
      ? selectedPath
      : (visibleFiles[0]?.path ?? null);
  const filter = useRef<HTMLInputElement>(null);
  const activeBlock = useRef<WalkthroughReviewTarget | null>(null);
  const updateActiveBlock = useCallback((target: WalkthroughReviewTarget | null) => {
    activeBlock.current = target;
  }, []);
  const justViewed = useRef<string | null>(null);
  const [hunkNavigation, setHunkNavigation] = useState<{
    direction: 1 | -1;
    request: number;
  } | null>(null);

  useDocumentAppearance({
    codeFontFamily: snapshot.preferences.codeFontFamily,
    codeFontSize: snapshot.preferences.codeFontSize,
    theme: snapshot.preferences.theme,
  });

  const closeSearch = useCallback(() => {
    setSearchRequest((current) => ({ action: 'close', request: (current?.request ?? 0) + 1 }));
  }, []);
  const handleSearchStateChange = useCallback((nextState: SearchPanelState | undefined) => {
    if (!nextState) {
      setSearchRequest((current) => (current?.action === 'open' ? null : current));
    }
  }, []);
  const changeSidebarMode = useCallback(
    (mode: ReviewMode) => {
      justViewed.current = null;
      setHunkNavigation(null);
      if (mode === 'walkthrough' || mode === 'comments') {
        closeSearch();
      }
      setUncontrolledSidebarMode(mode);
      onModeChange?.(mode);
    },
    [closeSearch, onModeChange],
  );

  const activateGeneralComment = useCallback(
    (commentId: string) => {
      if (request) {
        if (panelBusy) {
          return;
        }
        setPanel('review');
      } else {
        changeSidebarMode('comments');
      }
      setFocusedGeneralCommentId(commentId);
      setGeneralCommentScrollRequest((current) => current + 1);
    },
    [changeSidebarMode, panelBusy, request],
  );
  const navigateGeneralComment = useCallback(
    (direction: 1 | -1) => {
      if (generalComments.length === 0) {
        return;
      }

      const currentIndex = focusedGeneralCommentId
        ? generalComments.findIndex((comment) => comment.id === focusedGeneralCommentId)
        : -1;
      const nextIndex =
        currentIndex === -1
          ? direction > 0
            ? 0
            : generalComments.length - 1
          : Math.min(generalComments.length - 1, Math.max(0, currentIndex + direction));
      const nextComment = generalComments[nextIndex];

      if (nextComment) {
        activateGeneralComment(nextComment.id);
      }
    },
    [activateGeneralComment, focusedGeneralCommentId, generalComments],
  );
  const updateExistingReviewComment = useCallback(
    async (commentId: string, body: string) => {
      if (!updateReviewComment) {
        return;
      }
      const comment = reviewCommentsRef.current.find((candidate) => candidate.id === commentId);
      await updateReviewComment(commentId, body);
      setEditedReviewCommentBodies((current) => ({ ...current, [commentId]: body }));
      if (comment) {
        bumpItemVersion(comment.filePath);
      }
    },
    [bumpItemVersion, reviewCommentsRef, updateReviewComment],
  );
  const deleteComment = useCallback(
    (commentId: string) => {
      const comment = reviewCommentsRef.current.find((candidate) => candidate.id === commentId);
      if (comment?.isReadOnly && comment.canDelete && commenting?.onDeleteComment) {
        updateActiveReviewCommentDraft(null);
        setLocalReviewComments((current) =>
          current.filter((candidate) => candidate.id !== commentId),
        );
        void commenting.onDeleteComment(commentId).catch((error: unknown) => {
          window.alert(error instanceof Error ? error.message : String(error));
        });
        return;
      }
      deleteLocalComment(commentId);
    },
    [commenting, deleteLocalComment, reviewCommentsRef, updateActiveReviewCommentDraft],
  );
  const submitComment = useCallback(
    (commentId: string) => {
      const comment = reviewCommentsRef.current.find((candidate) => candidate.id === commentId);
      if (
        !submitReviewComment ||
        !comment ||
        comment.isReadOnly ||
        !comment.body.trim() ||
        comment.remoteSubmit?.status === 'submitting'
      ) {
        return;
      }

      if (
        revisionChanged ||
        (request && isDraftFromEarlierRevision(comment, request.headSha, request.baseSha))
      ) {
        setPanel('review');
        return;
      }
      updateActiveReviewCommentDraft(null);
      setLocalReviewComments((current) =>
        current.map((candidate) =>
          candidate.id === commentId
            ? { ...candidate, remoteSubmit: { status: 'submitting' } }
            : candidate,
        ),
      );
      void submitReviewComment(
        toPullRequestReviewComment(comment, { includeSectionId: commenting != null }),
      )
        .then((submittedComment) => {
          clearCommentFocus(commentId);
          setLocalReviewComments((current) =>
            current.flatMap((candidate) => {
              if (candidate.id !== commentId) {
                return [candidate];
              }
              return [toSubmittedReviewComment(submittedComment, candidate)];
            }),
          );
          bumpItemVersion(comment.filePath);
        })
        .catch((error: unknown) => {
          setLocalReviewComments((current) =>
            current.map((candidate) =>
              candidate.id === commentId
                ? {
                    ...candidate,
                    remoteSubmit: {
                      error: error instanceof Error ? error.message : String(error),
                      status: 'error',
                    },
                  }
                : candidate,
            ),
          );
          bumpItemVersion(comment.filePath);
        });
    },
    [
      bumpItemVersion,
      clearCommentFocus,
      commenting,
      request,
      revisionChanged,
      reviewCommentsRef,
      submitReviewComment,
      updateActiveReviewCommentDraft,
    ],
  );
  const submitReview = useCallback(
    (event: PullRequestReviewEvent, body?: string) => {
      const source = snapshot.repository.source;
      if (
        !interactive ||
        pullRequestReviewSubmitting ||
        (source.type === 'pull-request' &&
          isPullRequestReviewActionDisabled(source.reviewStatus, event))
      ) {
        return;
      }

      const pendingComments = getPendingPullRequestReviewComments(
        reviewCommentsRef.current,
        activeReviewCommentDraftRef.current,
      );
      if (
        revisionChanged ||
        earlier ||
        (request &&
          pendingComments.some((comment) =>
            isDraftFromEarlierRevision(comment, request.headSha, request.baseSha),
          ))
      ) {
        return;
      }
      if (event === 'COMMENT' && pendingComments.length === 0 && !body?.trim()) {
        return;
      }
      const pendingIds = new Set(pendingComments.map((comment) => comment.id));
      setPullRequestReviewSubmitting(event);
      const formattedComments = pendingComments.map((comment) =>
        toPullRequestReviewComment(comment),
      );
      const submission = body
        ? interactive.onSubmitReview(event, formattedComments, body)
        : interactive.onSubmitReview(event, formattedComments);
      return submission
        .then(() => {
          updateActiveReviewCommentDraft(null);
          setLocalReviewComments((current) =>
            current.filter((comment) => !pendingIds.has(comment.id)),
          );
        })
        .finally(() => setPullRequestReviewSubmitting(null));
    },
    [
      earlier,
      interactive,
      request,
      revisionChanged,
      pullRequestReviewSubmitting,
      snapshot.repository.source,
      activeReviewCommentDraftRef,
      reviewCommentsRef,
      updateActiveReviewCommentDraft,
    ],
  );
  useEffect(() => {
    interactiveRef.current = interactive;
  }, [interactive]);

  useEffect(() => {
    if (!walkthroughRequestPending || walkthroughRequestId === 0) {
      return;
    }

    let cancelled = false;
    void Promise.resolve(interactiveRef.current?.onGenerateWalkthrough())
      .catch(() => {})
      .finally(() => {
        if (cancelled) {
          return;
        }
        walkthroughRequestPendingRef.current = false;
        setWalkthroughRequestPending(false);
      });
    return () => {
      cancelled = true;
    };
  }, [walkthroughRequestId, walkthroughRequestPending]);

  const startWalkthroughGeneration = useCallback(() => {
    if (
      !interactive ||
      interactive.walkthroughStatus === 'generating' ||
      walkthroughRequestPendingRef.current
    ) {
      return;
    }

    walkthroughRequestPendingRef.current = true;
    setWalkthroughRequestPending(true);
    setWalkthroughRequestId((current) => current + 1);
  }, [interactive]);
  useEffect(() => {
    if (sidebarMode === 'walkthrough' && interactive?.walkthroughStatus === 'idle') {
      startWalkthroughGeneration();
    }
  }, [interactive?.walkthroughStatus, sidebarMode, startWalkthroughGeneration]);
  const submitGeneralComment = useCallback(() => {
    const body = generalCommentDraft.trim();
    if (!submitGeneralDiscussion || !body || generalCommentSubmitting) {
      return;
    }

    setGeneralCommentError(null);
    setGeneralCommentSubmitting(true);
    void Promise.resolve(submitGeneralDiscussion(body))
      .then(() => setGeneralCommentDraft(''))
      .catch((error: unknown) => {
        setGeneralCommentError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => setGeneralCommentSubmitting(false));
  }, [generalCommentDraft, generalCommentSubmitting, submitGeneralDiscussion]);
  const startEditGeneralComment = useCallback((comment: PullRequestGeneralComment) => {
    if (!comment.canEdit) {
      return;
    }

    setEditingGeneralCommentId(comment.id);
    setGeneralCommentEditDraft(comment.body);
    setGeneralCommentEditError(null);
  }, []);
  const cancelEditGeneralComment = useCallback(() => {
    if (generalCommentEditSubmitting) {
      return;
    }

    setEditingGeneralCommentId(null);
    setGeneralCommentEditDraft('');
    setGeneralCommentEditError(null);
  }, [generalCommentEditSubmitting]);
  const saveGeneralCommentEdit = useCallback(() => {
    const commentId = editingGeneralCommentId;
    const body = generalCommentEditDraft.trim();
    if (!updateGeneralDiscussion || !commentId || !body || generalCommentEditSubmitting) {
      return;
    }

    setGeneralCommentEditError(null);
    setGeneralCommentEditSubmitting(true);
    void Promise.resolve(updateGeneralDiscussion(commentId, body))
      .then(() => {
        setEditingGeneralCommentId(null);
        setGeneralCommentEditDraft('');
      })
      .catch((error: unknown) => {
        setGeneralCommentEditError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => setGeneralCommentEditSubmitting(false));
  }, [
    editingGeneralCommentId,
    generalCommentEditDraft,
    generalCommentEditSubmitting,
    updateGeneralDiscussion,
  ]);
  const activateTreePath = useCallback(
    (path: string, behavior: 'instant' | 'smooth' = 'smooth') => {
      setSelectedPath(path);
      setTreeScrollTarget((current) => ({
        behavior,
        path,
        request: (current?.request ?? 0) + 1,
      }));
    },
    [setSelectedPath],
  );
  const activateReviewComment = useCallback(
    (comment: ReviewComment) => {
      changeSidebarMode('tree');
      setSelectedPath(comment.filePath);
      focusComment(comment.id);
      setTreeScrollTarget((current) => ({
        behavior: 'smooth',
        commentId: comment.id,
        path: comment.filePath,
        request: (current?.request ?? 0) + 1,
      }));
    },
    [changeSidebarMode, focusComment, setSelectedPath],
  );
  const activateHashTarget = useCallback(() => {
    const target = getLocationHashTarget();
    if (!target || handledHashTargetRef.current === target) {
      return;
    }

    const reviewComment = reviewComments.find((comment) =>
      commentMatchesHashTarget(comment, target),
    );
    if (reviewComment) {
      handledHashTargetRef.current = target;
      activateReviewComment(reviewComment);
      return;
    }

    for (const thread of generalCommentThreads) {
      const generalComment =
        thread.comments.find((comment) => commentMatchesHashTarget(comment, target)) ??
        (thread.id === target ? thread.comments[0] : undefined);
      if (generalComment) {
        handledHashTargetRef.current = target;
        activateGeneralComment(generalComment.id);
        return;
      }
    }
  }, [activateGeneralComment, activateReviewComment, generalCommentThreads, reviewComments]);
  useEffect(() => {
    const timeout = window.setTimeout(activateHashTarget, 0);
    return () => window.clearTimeout(timeout);
  }, [activateHashTarget]);
  useEffect(() => {
    const handleHashChange = () => {
      handledHashTargetRef.current = null;
      activateHashTarget();
    };
    window.addEventListener('hashchange', handleHashChange);
    return () => window.removeEventListener('hashchange', handleHashChange);
  }, [activateHashTarget]);
  const updateSelectedPathFromScroll = useCallback(
    (viewer: CodeViewInstance) => {
      const nextPath = getSelectedPathFromScroll(
        viewer,
        visibleFiles,
        snapshot.preferences.showWhitespace,
      );

      if (nextPath) {
        setSelectedPath((current) => (current === nextPath ? current : nextPath));
      }
    },
    [setSelectedPath, snapshot.preferences.showWhitespace, visibleFiles],
  );

  const diffLineHeight = getCodeFontLineHeight(
    normalizeCodeFontSizePreference(snapshot.preferences.codeFontSize),
  );
  const commonReviewProps = {
    agentId: snapshot.walkthrough.agent,
    agentLabel: getAgentLabel(snapshot.walkthrough.agent),
    codeQualityFindings: snapshot.codeQualityFindings,
    collapsed,
    comments: reviewComments,
    commitMetadata,
    compactSourceDescription: Boolean(request),
    copyPath,
    diffLineHeight,
    diffStyle: snapshot.preferences.diffStyle,
    diffView: snapshot.preferences.diffView,
    disableWorkerPool: true,
    expandedReviewKeys,
    focusCommentId,
    focusCommentRequest,
    gitIdentity,
    hunkNavigation: sidebarMode === 'tree' || sidebarMode === 'history' ? hunkNavigation : null,
    isReadOnly: !canComment,
    itemVersionByKey,
    keymap,
    loadingSectionIds,
    onCommentDraftChange: updateActiveReviewCommentDraft,
    onCreateComment: createComment,
    onDeleteComment: deleteComment,
    onLoadImageContent,
    onLoadSection,
    onLoadSectionContents,
    onResolveThread: resolveDiscussion ?? noop,
    onSaveCommentEdit: updateExistingReviewComment,
    onSearchStateChange: handleSearchStateChange,
    onSelectPathFromScroll: noop,
    onSubmitComment: submitComment,
    onToggleCollapsed: toggleCollapsed,
    onToggleViewed: toggleViewed,
    onUpdateComment: updateComment,
    onUpdateSourceDescription: interactive?.onUpdateDescription,
    onUpdateSourceTitle: interactive?.onUpdateTitle,
    onUploadSourceDescriptionAsset: interactive?.onUploadDescriptionAsset,
    renderMarkdownAs: snapshot.preferences.renderMarkdownAs,
    searchRequest,
    showWhitespace: snapshot.preferences.showWhitespace,
    source: snapshot.repository.source,
    supportsReviewCommentActions: submitReviewComment != null,
    theme: snapshot.preferences.theme,
    viewed,
    wordWrap: snapshot.preferences.wordWrap,
  };
  const mergeState = source.type === 'pull-request' ? source.mergeState : undefined;
  const terminal =
    mergeState?.status === 'closed' || mergeState?.status === 'merged'
      ? mergeState.status
      : request?.merged
        ? 'merged'
        : undefined;
  const sourceDescriptionActions =
    !request && mergeState && terminal ? (
      <PullRequestMergeStatusBadge mergeState={mergeState} />
    ) : undefined;
  const sourceDescription =
    source.type === 'pull-request' ? (
      <PullRequestSourceDescription
        actions={sourceDescriptionActions}
        compactSourceDescription={Boolean(request)}
        keymap={keymap}
        onUpdateDescription={interactive?.onUpdateDescription}
        onUpdateTitle={interactive?.onUpdateTitle}
        onUploadDescriptionAsset={interactive?.onUploadDescriptionAsset}
        source={source}
      />
    ) : null;

  const renderWalkthroughDiffBlocks = (
    blocks: ReadonlyArray<ReviewDiffBlock>,
    blockScrollTarget: WalkthroughBlockScrollTarget | null,
    onActiveBlockChange: (blockId: string) => void,
  ) => {
    return (
      <WalkthroughDiffSurface
        allowViewedToggle
        blocks={blocks}
        onActiveBlockChange={onActiveBlockChange}
        reviewProps={commonReviewProps}
        scrollTarget={blockScrollTarget}
        sourceDescriptionActions={sourceDescriptionActions}
      />
    );
  };

  const sourceLabel = getSourceLabel(source);
  const sourceExternalUrl = source.type === 'pull-request' ? (externalUrl ?? source.url) : null;
  const repositoryLinkUrl = repositoryUrl ?? sourceExternalUrl;
  const walkthroughStatus =
    walkthroughRequestPending && interactive?.walkthroughStatus !== 'ready'
      ? 'generating'
      : interactive?.walkthroughStatus;
  const [walkthroughProgressRevision, setWalkthroughProgressRevision] = useState(0);
  const previousWalkthroughStatusRef = useRef(walkthroughStatus);
  useEffect(() => {
    if (
      walkthroughStatus === 'generating' &&
      previousWalkthroughStatusRef.current !== 'generating'
    ) {
      setWalkthroughProgressRevision((current) => current + 1);
    }
    previousWalkthroughStatusRef.current = walkthroughStatus;
  }, [walkthroughStatus]);
  const walkthroughReady = !interactive || walkthroughStatus === 'ready';
  const walkthroughFailed = walkthroughStatus === 'failed';
  const walkthroughStatusTitle = walkthroughFailed
    ? 'Walkthrough unavailable'
    : 'Generating walkthrough…';
  const walkthroughStatusDescription = walkthroughFailed
    ? (interactive?.walkthroughError ?? 'Fix the generation issue, then try again.')
    : null;
  const shellTheme =
    snapshot.preferences.theme === 'system' ? undefined : snapshot.preferences.theme;
  const requestWalkthrough = () => {
    startWalkthroughGeneration();
  };
  const availableModes = [
    {
      icon: <PathIcon aria-hidden size={14} weight="bold" />,
      label: 'Walkthrough',
      value: 'walkthrough',
    },
    {
      icon: <TreeStructure aria-hidden size={14} weight="bold" />,
      label: 'Tree',
      value: 'tree',
    },
    ...(history
      ? [
          {
            icon: <ClockCounterClockwise aria-hidden size={14} weight="bold" />,
            label: 'History',
            value: 'history' as const,
          },
        ]
      : []),
    ...(showCommentsTab
      ? [
          {
            ariaLabel: generalCommentCount > 0 ? `Comments (${generalCommentCount})` : 'Comments',
            icon: <ChatCircle aria-hidden size={14} weight="bold" />,
            indicator:
              generalCommentCount > 0 ? (
                <span aria-hidden className="review-mode-count">
                  {generalCommentCount}
                </span>
              ) : undefined,
            label: 'Comments',
            title:
              generalCommentCount > 0
                ? `${generalCommentCount} ${generalCommentCount === 1 ? 'comment' : 'comments'}`
                : 'Comments',
            value: 'comments' as const,
          },
        ]
      : []),
  ] satisfies ReadonlyArray<ReviewModeItem<ReviewMode>>;
  const reviewModes = treeOnly ? [] : availableModes;
  const focusFilter = () => {
    if (sidebarCollapsed) {
      toggleSidebar();
    }
    requestAnimationFrame(() => {
      filter.current?.focus();
      filter.current?.select();
    });
  };
  const openSearch = () => {
    if (sidebarMode === 'walkthrough' || sidebarMode === 'comments') {
      changeSidebarMode('tree');
    }
    setSearchRequest((current) => ({ action: 'open', request: (current?.request ?? 0) + 1 }));
  };
  const walkthrough = sidebarMode === 'walkthrough';
  const toggleCurrentFile = () => {
    if (comparisonLoading || sidebarMode === 'comments') {
      return;
    }
    const block = walkthrough ? activeBlock.current : null;
    const file = walkthrough
      ? block?.file
      : visibleFiles.find((file) => file.path === visibleSelectedPath);
    if (!file) {
      return;
    }
    const identity = block?.reviewIdentity ?? getFileReviewIdentity(file);
    const wasViewed = isReviewIdentityViewed(viewed, identity);
    justViewed.current = !wasViewed && !walkthrough ? file.path : null;
    toggleViewed(file, wasViewed, identity);
    if (justViewed.current) {
      activateTreePath(file.path, 'instant');
    }
  };
  const shortcuts = useAppKeyboardShortcuts({
    keymap,
    navigateHunks(direction) {
      const path = justViewed.current;
      justViewed.current = null;
      if (sidebarMode === 'comments') {
        navigateGeneralComment(direction);
        return;
      }
      if (
        direction === 1 &&
        path &&
        path === visibleSelectedPath &&
        visibleFiles.some((file) => file.path === path && viewed[path] === file.fingerprint)
      ) {
        const next = nextUnviewedPath(visibleFiles, viewed, path);
        if (next) {
          activateTreePath(next, 'instant');
          return;
        }
      }
      setHunkNavigation((current) => ({ direction, request: (current?.request ?? 0) + 1 }));
    },
    onFocusFileFilter: focusFilter,
    onOpenDiffSearch: openSearch,
    onToggleSidebar: toggleSidebar,
    onToggleViewed: toggleCurrentFile,
    shouldDeferHunkNavigation: () => walkthrough,
    sidebarCollapsed,
    web: true,
  });
  const commands: Array<Command> = [
    { execute: openSearch, id: 'find', keymapAction: 'diffSearch', title: 'Find in diffs' },
    { execute: focusFilter, id: 'filter', keymapAction: 'fileFilter', title: 'Filter files' },
    {
      execute: toggleSidebar,
      id: 'sidebar',
      keymapAction: 'toggleSidebar',
      title: 'Toggle sidebar',
    },
    ...reviewModes.map(({ label, value }) => ({
      execute: () => changeSidebarMode(value),
      id: value,
      title: label,
    })),
    ...(sidebarMode === 'comments'
      ? []
      : [
          {
            execute: toggleCurrentFile,
            id: 'viewed',
            keymapAction: 'toggleViewed' as const,
            title: 'Toggle viewed',
          },
        ]),
    ...(request && interactive
      ? [{ execute: interactive.onHome, id: 'inbox', title: 'Inbox' }]
      : []),
    ...(request && !panelBusy
      ? [
          {
            execute: () => setPanel('review'),
            id: 'review',
            title: terminal ? 'Discuss' : 'Review & discuss',
          },
        ]
      : []),
    ...(request && !panelBusy && mergeState && !terminal
      ? [{ execute: () => setPanel('merge'), id: 'merge', title: 'Merge' }]
      : []),
  ];

  const topBarActions =
    onDeleteShare || settingsBar || request ? (
      <>
        {request && (
          <ReviewActions
            commentCount={commentCount}
            disabled={panelBusy || pullRequestReviewSubmitting != null}
            onMerge={mergeState ? () => setPanel('merge') : undefined}
            onReview={() => setPanel('review')}
            queued={mergeState?.autoMergeEnabled}
            terminal={terminal}
          />
        )}
        {onDeleteShare ? (
          <Button
            action={deleteShare}
            aria-busy={deletingShare || undefined}
            aria-label="Delete shared walkthrough"
            disabled={deletingShare}
            icon={<Trash2 aria-hidden size={16} />}
            iconOnly
            title="Delete shared walkthrough"
            tone="danger"
            type="button"
          />
        ) : null}
        {settingsBar ? (
          <ReviewSettingsSlot request={!!request}>{settingsBar}</ReviewSettingsSlot>
        ) : null}
      </>
    ) : undefined;

  return (
    <div
      className={`app-shell share-shell${interactive ? ' merge-request-shell' : ''}${
        sidebarCollapsed ? ' sidebar-collapsed' : ''
      }`}
      data-density="compact"
      data-nkzw={snapshot.preferences.theme === 'system' ? 'auto' : snapshot.preferences.theme}
      data-theme={shellTheme}
      style={sidebarCollapsed ? undefined : { gridTemplateColumns }}
    >
      <ReviewTopBar
        actions={topBarActions}
        context={
          request ? undefined : (
            <>
              {snapshot.branch ? (
                <span className="review-top-bar-branch" title={snapshot.branch}>
                  {snapshot.branch}
                </span>
              ) : null}
              {source.type !== 'working-tree' ? (
                sourceExternalUrl ? (
                  <a
                    aria-label={`Open ${sourceLabel} in ${providerLabel}`}
                    className="review-top-bar-source"
                    href={sourceExternalUrl}
                    rel="noreferrer"
                    target="_blank"
                    title={`Open ${sourceLabel} in ${providerLabel}`}
                  >
                    <span>{sourceLabel}</span>
                    <ArrowSquareOut aria-hidden size={14} weight="bold" />
                  </a>
                ) : (
                  <span className="review-top-bar-source">{sourceLabel}</span>
                )
              ) : null}
            </>
          )
        }
        mode={sidebarMode}
        modes={treeOnly || (request && !sidebarCollapsed) ? undefined : reviewModes}
        onModeChange={(mode) => {
          if (request && sidebarCollapsed) {
            toggleSidebar();
          }
          changeSidebarMode(mode);
        }}
        onToggleSidebar={toggleSidebar}
        repository={
          request ? (
            <div className="ib ib-row review-source-title">
              <ReviewSourceLink
                ariaLabel={`Open ${sourceLabel} in ${providerLabel}`}
                label={
                  request.number
                    ? (request.provider === 'gitlab' ? '!' : '#') + request.number
                    : sourceLabel
                }
                url={sourceExternalUrl ?? request.url}
              />
              <SourceDescriptionTitle
                canEdit={request.canEditTitle === true || request.canEditDescription === true}
                label={sourceLabel}
                onUpdateTitle={interactive?.onUpdateTitle}
                title={request.title || title || ''}
              />
            </div>
          ) : repositoryLinkUrl ? (
            <a
              className="review-top-bar-repository"
              href={repositoryLinkUrl}
              rel="noreferrer"
              target={repositoryUrl ? undefined : '_blank'}
            >
              <Path
                abbreviateHome={!repositoryUrl}
                focusable={false}
                inline
                path={snapshot.repository.root}
              />
            </a>
          ) : (
            <Path className="review-top-bar-repository" path={snapshot.repository.root} />
          )
        }
        repositoryTooltip={snapshot.repository.root}
        sidebarCollapsed={sidebarCollapsed}
        toggleTitle={`${sidebarCollapsed ? 'Expand' : 'Collapse'} sidebar`}
        workspaceControls={
          interactive && request ? (
            <ReviewWorkspaceControls onHome={interactive.onHome} />
          ) : undefined
        }
      />
      {refresh ? (
        <RepositoryChangeBanner
          onRefresh={refresh.onRefresh}
          visible={
            refresh.changesDetected &&
            (source.type === 'working-tree' || source.type === 'branch-working-tree')
          }
        />
      ) : null}
      <CommandBar
        commands={commands}
        keymap={keymap}
        onClose={shortcuts.closeCommandBar}
        visible={shortcuts.commandBarVisible}
      />
      <KeyboardShortcutsHelp
        keymap={keymap}
        visible={shortcuts.shortcutsHelpVisible}
        walkthrough={walkthrough}
        web
      />
      <aside className="squircle sidebar">
        {request && !sidebarCollapsed && (
          <ReviewNavigation
            baseRef={request.baseRef}
            branch={request.baseRef ?? snapshot.branch}
            mode={sidebarMode}
            modes={reviewModes}
            onModeChange={changeSidebarMode}
            repository={request.projectPath || snapshot.repository.root}
            repositoryUrl={repositoryUrl}
          />
        )}
        <SidebarSearch
          keymap={keymap}
          label={sidebarMode === 'history' ? 'Filter history' : 'Filter changed files'}
          onChange={sidebarMode === 'history' ? setHistorySearchQuery : setFileSearchQuery}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              (sidebarMode === 'history' ? setHistorySearchQuery : setFileSearchQuery)('');
              event.currentTarget.blur();
            }
          }}
          placeholder={sidebarMode === 'history' ? 'Filter history' : 'Filter files'}
          ref={filter}
          value={sidebarMode === 'history' ? historySearchQuery : fileSearchQuery}
        />
        {sidebarMode === 'history' && history ? (
          <HistorySidebar
            currentSource={source}
            entries={history.entries}
            hasMore={history.hasMore}
            historySource={history.source}
            loading={history.loading}
            onLoadMore={history.onLoadMore}
            onSelectSource={history.onSelectSource}
            searchQuery={historySearchQuery}
            showPullRequestWorkingTree={false}
          />
        ) : sidebarMode === 'tree' ? (
          <ReviewFileTree
            files={visibleFiles}
            onActivatePath={
              treeOnly
                ? (path) => {
                    activateTreePath(path, 'instant');
                    if (window.matchMedia(mobileSidebarMediaQuery).matches) {
                      setSidebarCollapsed(true);
                    }
                  }
                : activateTreePath
            }
            productionFirst={productionFirst}
            selectedPath={visibleSelectedPath}
            showWhitespace={snapshot.preferences.showWhitespace}
          />
        ) : sidebarMode === 'comments' ? (
          <SidebarGeneralCommentList
            comments={generalComments}
            focusedCommentId={focusedGeneralCommentId}
            onActivateComment={activateGeneralComment}
          />
        ) : walkthroughReady ? (
          <NarrativeSidebar
            allowCommit={false}
            files={visibleFiles}
            navigation={navigation}
            showWhitespace={snapshot.preferences.showWhitespace}
            walkthrough={sharedWalkthrough}
          />
        ) : (
          <div className="sidebar-walkthrough-status-shell">
            <div
              className={`sidebar-walkthrough-status${walkthroughFailed ? '' : ' codex'}`}
              title={walkthroughStatusDescription ?? undefined}
            >
              {walkthroughFailed ? (
                <strong>{walkthroughStatusTitle}</strong>
              ) : (
                <WalkthroughProgress
                  phase={null}
                  responseLabelIndex={0}
                  stageRevision={walkthroughProgressRevision}
                />
              )}
              {walkthroughStatusDescription ? <span>{walkthroughStatusDescription}</span> : null}
            </div>
          </div>
        )}
        {sidebarMode !== 'comments' ? (
          <DiffSummaryFooter
            files={visibleFiles}
            showWhitespace={snapshot.preferences.showWhitespace}
          />
        ) : null}
      </aside>
      <div aria-hidden className="sidebar-resizer" onPointerDown={resizeSidebar} />
      <main className="review codiff-web-review">
        {comparisonLoading ? (
          <ReviewSourceLoading />
        ) : sidebarMode === 'comments' ? (
          <MergeRequestCommentsView
            canComment={canComment}
            commenting={commenting}
            draft={generalCommentDraft}
            editDraft={generalCommentEditDraft}
            editError={generalCommentEditError}
            editingCommentId={editingGeneralCommentId}
            editSubmitting={generalCommentEditSubmitting}
            error={generalCommentError}
            focusedCommentId={focusedGeneralCommentId}
            focusedCommentRequest={generalCommentScrollRequest}
            gitIdentity={gitIdentity}
            keymap={keymap}
            onCancelEdit={cancelEditGeneralComment}
            onChangeDraft={setGeneralCommentDraft}
            onChangeEditDraft={setGeneralCommentEditDraft}
            onResolveDiscussion={resolveDiscussion}
            onSaveEdit={saveGeneralCommentEdit}
            onStartEdit={startEditGeneralComment}
            onSubmit={submitGeneralComment}
            signInLabel={signInLabel}
            sourceDescription={sourceDescription}
            submitting={generalCommentSubmitting}
            threads={generalCommentThreads}
          />
        ) : sidebarMode === 'tree' || sidebarMode === 'history' ? (
          visibleFiles.length === 0 ? (
            <div className="empty-state">
              <div className="empty-panel squircle">
                <strong>
                  {snapshot.files.length === 0 ? getEmptySourceTitle(source) : 'No matching files'}
                </strong>
                <span>{fileSearchQuery}</span>
              </div>
            </div>
          ) : (
            <ReviewCodeView
              {...commonReviewProps}
              allowViewedToggle
              files={visibleFiles}
              onSelectPathFromScroll={updateSelectedPathFromScroll}
              scrollTarget={treeScrollTarget}
              selectedPath={visibleSelectedPath}
              sourceDescriptionActions={sourceDescriptionActions}
              walkthroughNotes={emptyWalkthroughNotes}
            />
          )
        ) : (
          <NarrativeWalkthroughView
            allowCommit={false}
            files={files}
            keymap={keymap}
            navigation={navigation}
            onActiveReviewTargetChange={updateActiveBlock}
            onCommit={disabledCommit}
            onUpdateCommitMessage={disabledCommitMessage}
            renderDiffBlocks={renderWalkthroughDiffBlocks}
            showWhitespace={snapshot.preferences.showWhitespace}
            status={
              walkthroughReady
                ? null
                : {
                    content: walkthroughFailed ? (
                      <div className="empty-state walkthrough-status" role="status">
                        <div className="empty-panel squircle">
                          <strong>{walkthroughStatusTitle}</strong>
                          <p>{walkthroughStatusDescription}</p>
                          <div className="empty-panel-actions">
                            <Button onClick={requestWalkthrough} type="button">
                              Try again
                            </Button>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div className="loading codex walkthrough-status" role="status">
                        <WalkthroughProgress
                          phase={null}
                          responseLabelIndex={0}
                          stageRevision={walkthroughProgressRevision}
                        />
                      </div>
                    ),
                    key: `${walkthroughStatus}:${walkthroughProgressRevision}:${walkthroughStatusDescription ?? ''}`,
                  }
            }
            walkthrough={sharedWalkthrough}
          />
        )}
      </main>
      {request && interactive && panel && (
        <PanelPendingContext value={setPanelBusy}>
          <RightPanelProvider>
            {panel === 'review' ? (
              <SnapshotReviewPanel
                body={draft.body}
                close={closePanel}
                comments={published}
                discard={deleteLocalComment}
                earlier={earlier}
                edit={updateComment}
                focusedCommentId={focusedGeneralCommentId}
                focusedCommentRequest={generalCommentScrollRequest}
                generalComments={generalCommentThreads}
                keymap={keymap}
                locate={(path, lineNumber) => {
                  changeSidebarMode('tree');
                  setFileSearchQuery('');
                  setSelectedPath(path);
                  setTreeScrollTarget((current) => ({
                    behavior: 'smooth',
                    lineNumber,
                    path,
                    request: (current?.request ?? 0) + 1,
                  }));
                  if (window.matchMedia(mobileSidebarMediaQuery).matches) {
                    closePanel();
                  }
                }}
                onChange={changeReviewBody}
                onRefresh={interactive.onRefresh}
                onResolveDiscussion={interactive.onResolveDiscussion}
                onSubmitComment={interactive.onSubmitComment}
                onSubmitGeneralComment={interactive.onSubmitGeneralComment}
                onUpdateComment={updateExistingReviewComment}
                onUpdateGeneralComment={interactive.onUpdateGeneralComment}
                pending={getPendingPullRequestReviewComments(localReviewComments)}
                reviewers={reviewers}
                source={request}
                submit={submitReview}
                submitting={pullRequestReviewSubmitting != null}
              />
            ) : (
              <PullRequestMergePanel
                close={closePanel}
                disabled={pullRequestReviewSubmitting != null}
                onCancelAutoMerge={interactive.onCancelAutoMerge}
                onClosePullRequest={interactive.onClosePullRequest}
                onMarkPullRequestReady={interactive.onMarkPullRequestReady}
                onMergePullRequest={interactive.onMergePullRequest}
                onRefresh={interactive.onRefresh}
                source={request}
              />
            )}
          </RightPanelProvider>
        </PanelPendingContext>
      )}
    </div>
  );
}
