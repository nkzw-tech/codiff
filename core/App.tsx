import { ArrowSquareOutIcon as ArrowSquareOut } from '@phosphor-icons/react/ArrowSquareOut';
import { ChatCircleIcon as ChatCircle } from '@phosphor-icons/react/ChatCircle';
import { ClockCounterClockwiseIcon as ClockCounterClockwise } from '@phosphor-icons/react/ClockCounterClockwise';
import { GitPullRequestIcon as GitPullRequest } from '@phosphor-icons/react/GitPullRequest';
import { PathIcon as Path } from '@phosphor-icons/react/Path';
import { TreeStructureIcon as TreeStructure } from '@phosphor-icons/react/TreeStructure';
import type { FileDiffLoadedFiles } from '@pierre/diffs';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from './app/components/Button.tsx';
import { CommandBar } from './app/components/CommandBar.tsx';
import { KeyboardShortcutsHelp } from './app/components/KeyboardShortcutsHelp.tsx';
import { OpenReviewSourceDialog } from './app/components/OpenReviewSourceDialog.tsx';
import { OpenReviewSourceMenu } from './app/components/OpenReviewSourceMenu.tsx';
import {
  AgentUnavailablePanel,
  CopyCommentsButton,
  DiffSearchPanel,
  FirstRunPanel,
  isPullRequestReviewActionDisabled,
  PullRequestReviewButtons,
  RepositoryChangeBanner,
  RepositoryLoadErrorPanel,
  ReviewSourceLoading,
  UpdatePill,
  WalkthroughOutdatedBanner,
} from './app/components/Panels.tsx';
import { ReviewChatPane } from './app/components/ReviewChatPane.tsx';
import {
  preloadReviewMarkdown,
  PullRequestSourceDescription,
  ReviewCodeView,
  type ReviewDiffBlock,
} from './app/components/ReviewCodeView.tsx';
import type { ReviewModeItem } from './app/components/ReviewModeControl.tsx';
import { ReviewRequestSidebar } from './app/components/ReviewRequestSidebar.tsx';
import { ReviewTopBar } from './app/components/ReviewTopBar.tsx';
import { Sidebar } from './app/components/Sidebar.tsx';
import { CommitView } from './app/components/walkthrough/CommitView.tsx';
import {
  NarrativeWalkthroughView,
  type WalkthroughBlockScrollTarget,
} from './app/components/walkthrough/NarrativeWalkthroughView.tsx';
import { WalkthroughDiffSurface } from './app/components/walkthrough/WalkthroughDiffSurface.tsx';
import { WalkthroughProgress } from './app/components/walkthrough/WalkthroughProgress.tsx';
import { useAppCommands } from './app/hooks/useAppCommands.ts';
import { useAppKeyboardShortcuts } from './app/hooks/useAppKeyboardShortcuts.ts';
import { useAppReviewComments } from './app/hooks/useAppReviewComments.ts';
import { useAppWalkthrough } from './app/hooks/useAppWalkthrough.ts';
import { createCodeEditingStore, useUnsavedCodeEditsGuard } from './app/hooks/useCodeEditing.ts';
import { useDiffSearch } from './app/hooks/useDiffSearch.ts';
import {
  getCodeFontLineHeight,
  normalizeCodeFontSizePreference,
  useDocumentAppearance,
} from './app/hooks/useDocumentAppearance.ts';
import { useInitialWindowReveal } from './app/hooks/useInitialWindowReveal.ts';
import { usePullRequestViewedSync } from './app/hooks/usePullRequestViewedSync.ts';
import { useResizableSidebar } from './app/hooks/useResizableSidebar.ts';
import {
  getReviewChatKey,
  useIsReviewChatReplying,
  useReviewChatStore,
  type ReviewChatContext,
} from './app/hooks/useReviewChat.ts';
import { useReviewProjects } from './app/hooks/useReviewProjects.ts';
import { useReviewFileState } from './app/hooks/useReviewState.ts';
import { createDefaultConfig } from './config/defaults.ts';
import { getShortcutLabel } from './config/keymap.ts';
import type { CodiffConfig } from './config/types.ts';
import {
  defaultAgentSkillStatus,
  defaultLaunchOptions,
  defaultTerminalHelperStatus,
  getAgentLabel,
  HISTORY_PAGE_SIZE,
  unavailableAgentByCode,
} from './lib/app-constants.ts';
import type {
  CodeViewInstance,
  RepositoryLoadError,
  ReviewComment,
  ReviewIdentity,
  ReviewScrollBehavior,
  ReviewScrollTarget,
  SourceSession,
  WalkthroughNote,
} from './lib/app-types.ts';
import { getCodeHighlighterOptions, getCodeThemeStyle } from './lib/code-view-options.ts';
import {
  getFailedSectionLoadState,
  shouldLoadDiffSectionContents,
  shouldPreloadSectionContentsForSearch,
  updateDiffSection,
} from './lib/diff.ts';
import { sortFiles, splitRepositoryPath } from './lib/files.ts';
import {
  consumeReloadSelection,
  getChangedPaths,
  getReloadDeltaPaths,
  getReloadHistorySource,
  getReloadMainMode,
  getReloadSelectionPath,
  haveChangedFiles,
  haveReloadedFilesChanged,
  writeReloadSelection,
} from './lib/reload-selection.ts';
import type { RepositoryFileLink } from './lib/review-chat-links.ts';
import { resolveReviewCommandTarget } from './lib/review-command-target.ts';
import {
  buildReviewCommentsMarkdown,
  getRefreshedReviewComments,
  getReviewCommentRangeProps,
  getReviewCommentsFromState,
  getVisibleReviewComments,
} from './lib/review-comments.ts';
import { getFileReviewIdentity, updateReviewIdentityViewed } from './lib/review-identity.ts';
import { getSelectedPathFromScroll } from './lib/review-scroll.ts';
import {
  SIDEBAR_COLLAPSE_THRESHOLD,
  readSidebarWidth,
  writeSidebarWidth,
} from './lib/sidebar-width.ts';
import {
  getEmptySourceDetail,
  getEmptySourceTitle,
  getHistorySource,
  getRefreshSource,
  getRepositoryLoadError,
  getSourceKey,
  getSourceLabel,
  shouldStartInHistoryWhenEmpty,
  supportsDiffSearchContentPreload,
  supportsLazyDiffContent,
  usesViewedFileState,
} from './lib/source.ts';
import { readViewedForState, writeViewed } from './lib/viewed.ts';
import type {
  ChangedFile,
  AgentSkillStatus,
  CodiffLaunchOptions,
  CodiffMarkdownDocument,
  CodiffPreferences,
  CodiffUpdateStatus,
  DefinitionCandidate,
  GitIdentity,
  HistoryEntry,
  OpenReviewSourceKind,
  RepositoryState,
  ReviewSource,
  TerminalHelperStatus,
  DiffSection,
} from './types.ts';

const emptyReviewComments: ReadonlyArray<ReviewComment> = [];
const emptyWalkthroughNotes = new Map<string, WalkthroughNote>();
const disableCodeViewWorkerPool = process.env.NODE_ENV === 'test';
const PlanEditorView = lazy(async () => ({
  default: (await import('./app/components/PlanEditorView.tsx')).PlanEditorView,
}));

const getPreferencesFromConfig = ({ settings }: CodiffConfig): CodiffPreferences => ({
  ...settings,
});

const defaultPreferences = getPreferencesFromConfig(createDefaultConfig());

const getCollapsedViewedPaths = (
  files: ReadonlyArray<ChangedFile>,
  viewedFiles: Readonly<Record<string, string>>,
) =>
  new Set(
    files.filter((file) => viewedFiles[file.path] === file.fingerprint).map((file) => file.path),
  );

const getReloadSourceForLaunch = (
  reloadSelection: ReturnType<typeof consumeReloadSelection>,
  launchOptions: CodiffLaunchOptions,
) => {
  if (!reloadSelection) {
    return undefined;
  }

  if (!launchOptions.source) {
    return reloadSelection.source;
  }

  return getSourceKey(reloadSelection.source) === getSourceKey(launchOptions.source)
    ? reloadSelection.source
    : undefined;
};

/** A design choice: wide enough for a paragraph, narrow enough to keep the diff readable. */
/** The chat pane's starting width, wide enough for a line of prose beside the diff. A design choice. */
const REVIEW_CHAT_DEFAULT_WIDTH = 380;

export default function App({
  initialConfig,
  initialLaunchOptions,
}: {
  initialConfig?: CodiffConfig;
  initialLaunchOptions?: CodiffLaunchOptions;
} = {}) {
  const initialPreferences = initialConfig
    ? getPreferencesFromConfig(initialConfig)
    : defaultPreferences;
  const [loadError, setLoadError] = useState<RepositoryLoadError | null>(null);
  const [gitIdentity, setGitIdentity] = useState<GitIdentity | null>(null);
  const [historyEntries, setHistoryEntries] = useState<ReadonlyArray<HistoryEntry>>([]);
  const [historyHasMore, setHistoryHasMore] = useState(true);
  const [historyLimit, setHistoryLimit] = useState(HISTORY_PAGE_SIZE);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyNeedsLoad, setHistoryNeedsLoad] = useState(false);
  const [historySource, setHistorySource] = useState<ReviewSource | null>(null);
  const [localChangesDetected, setLocalChangesDetected] = useState(false);
  const [updateStatus, setUpdateStatus] = useState<CodiffUpdateStatus | null>(null);
  const [launchOptions, setLaunchOptions] = useState<CodiffLaunchOptions>(
    initialLaunchOptions ?? defaultLaunchOptions,
  );
  const [codiffConfig, setCodiffConfig] = useState<CodiffConfig>(
    initialConfig ?? createDefaultConfig,
  );
  const [agentSkillInstalling, setAgentSkillInstalling] = useState(false);
  const [agentSkillStatus, setAgentSkillStatus] =
    useState<AgentSkillStatus>(defaultAgentSkillStatus);
  const [preferences, setPreferences] = useState<CodiffPreferences>(initialPreferences);
  const [configLoaded, setConfigLoaded] = useState(initialConfig != null);
  const [reloadDeltaPaths, setReloadDeltaPaths] = useState<ReadonlySet<string>>(() => new Set());
  const [scrollTarget, setScrollTarget] = useState<ReviewScrollTarget | null>(null);
  const [fileSearchQuery, setFileSearchQuery] = useState('');
  const [historySearchQuery, setHistorySearchQuery] = useState('');
  const [isWindowFullScreen, setIsWindowFullScreen] = useState(false);
  const [pendingSource, setPendingSource] = useState<ReviewSource | null>(null);
  const [browserReviewError, setBrowserReviewError] = useState<{
    message: string;
    source: ReviewSource;
  } | null>(null);
  const [planDocument, setPlanDocument] = useState<CodiffMarkdownDocument | null>(null);
  const [codeEditingStore] = useState(createCodeEditingStore);
  useUnsavedCodeEditsGuard(codeEditingStore);
  const [planLoadError, setPlanLoadError] = useState<string | null>(null);
  const [loadingSectionIds, setLoadingSectionIds] = useState<ReadonlySet<string>>(() => new Set());
  const [openReviewSourceKind, setOpenReviewSourceKind] = useState<OpenReviewSourceKind | null>(
    null,
  );
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(false);
  const [state, setState] = useState<RepositoryState | null>(null);
  const reviewProjects = useReviewProjects(state?.root);
  const [terminalHelperInstalling, setTerminalHelperInstalling] = useState(false);
  const [terminalHelperStatus, setTerminalHelperStatus] = useState<TerminalHelperStatus>(
    defaultTerminalHelperStatus,
  );
  const [sharePlanEnabled, setSharePlanEnabled] = useState(false);
  const historyRequestRef = useRef(0);
  const historySourceRef = useRef<ReviewSource | null>(null);
  const loadingSectionKeysRef = useRef<Set<string>>(new Set());
  const programmaticScrollPathRef = useRef<string | null>(null);
  const programmaticScrollTimerRef = useRef<number | null>(null);
  const sourceSessionsRef = useRef<Map<string, SourceSession>>(new Map());
  const stateRef = useRef<RepositoryState | null>(null);
  const collapsedRef = useRef<Set<string>>(new Set());
  const expandedReviewKeysRef = useRef<Set<string>>(new Set());
  const preferencesRef = useRef<CodiffPreferences>(initialPreferences);
  const selectedPathRef = useRef<string | null>(null);
  const sourceRequestRef = useRef(0);
  const stateGenerationRef = useRef(0);
  const markdownRefreshQueueRef = useRef<Promise<void>>(Promise.resolve());
  const viewedRef = useRef<Record<string, string>>({});
  const persistViewed = useCallback((nextViewed: Record<string, string>) => {
    const currentState = stateRef.current;
    if (currentState && usesViewedFileState(currentState.source)) {
      writeViewed(currentState.root, nextViewed);
    }
  }, []);
  const {
    bumpItemVersion,
    collapsed,
    expandedReviewKeys,
    itemVersionByKey,
    selectedPath,
    setCollapsed,
    setExpandedReviewKeys,
    setItemVersionByKey,
    setSelectedPath,
    setViewed,
    toggleCollapsed,
    toggleViewed: toggleReviewViewed,
    viewed,
  } = useReviewFileState({ onViewedChange: persistViewed });
  const { getRepositoryState, syncViewed } = usePullRequestViewedSync({
    setViewed,
    stateRef,
    viewedRef,
  });
  const toggleViewed = useCallback(
    (file: ChangedFile, isViewed: boolean, reviewIdentity?: ReviewIdentity) => {
      if (!stateRef.current) {
        return;
      }
      const previous = viewedRef.current;
      const next = updateReviewIdentityViewed(
        previous,
        reviewIdentity ?? getFileReviewIdentity(file),
        isViewed,
      );
      viewedRef.current = next;
      syncViewed(file, previous, next);
      if (reviewIdentity) {
        toggleReviewViewed(file, isViewed, reviewIdentity);
      } else {
        toggleReviewViewed(file, isViewed);
      }
    },
    [syncViewed, toggleReviewViewed],
  );
  const {
    activeReviewCommentDraftRef,
    createComment,
    deleteComment,
    focusCommentId,
    focusCommentRequest,
    hasPendingReviewComments,
    pullRequestReviewSubmitting,
    resetCommentFocus,
    reviewComments,
    reviewCommentsRef,
    setReviewComments,
    submitPullRequestComment,
    submitPullRequestReview,
    updateActiveReviewCommentDraft,
    updateComment,
  } = useAppReviewComments({
    isReviewActionDisabled: isPullRequestReviewActionDisabled,
    onCommentFileChange: bumpItemVersion,
    stateRef,
  });
  const collapseSidebar = useCallback(() => {
    setSidebarCollapsed(true);
  }, []);
  const { resizeSidebar, sidebarWidth } = useResizableSidebar({
    collapseThreshold: SIDEBAR_COLLAPSE_THRESHOLD,
    onCollapse: collapseSidebar,
    onWidthCommit: writeSidebarWidth,
    position: preferences.sidebarPosition,
    readWidth: readSidebarWidth,
  });
  const {
    activeReviewCommandTargetRef,
    changeSidebarMode,
    closeCommitView,
    commitWalkthrough,
    enabledShareWalkthrough,
    mainModeRef,
    narrativeNavigation,
    narrativeWalkthrough,
    narrativeWalkthroughRef,
    openCommitView,
    plainCommitModel,
    refreshWalkthroughForState,
    setMainMode,
    setNarrativeWalkthrough,
    setShareWalkthroughEnabled,
    setSidebarMode,
    setWalkthroughError,
    setWalkthroughFileError,
    setWalkthroughLoading,
    setWalkthroughUnread,
    showNarrativeWalkthrough,
    showPlainCommitView,
    sidebarMode,
    sidebarModeRef,
    startWalkthroughLoading,
    subscribeToCommitOutput,
    updateActiveWalkthroughReviewTarget,
    updateWalkthroughCommitMessage,
    walkthroughError,
    walkthroughErrorRef,
    walkthroughFileError,
    walkthroughLoading,
    walkthroughProgress,
    walkthroughSharing,
    walkthroughUnread,
  } = useAppWalkthrough({
    preferencesRef,
    state,
    stateGenerationRef,
    stateRef,
  });
  const [reviewChatOpen, setReviewChatOpen] = useState(false);
  // The chat pane sits on the far side of the review from the sidebar, and
  // resizes the same way the sidebar does.
  const { resizeSidebar: resizeReviewChat, sidebarWidth: reviewChatWidth } = useResizableSidebar({
    position: preferences.sidebarPosition === 'right' ? 'left' : 'right',
    readWidth: () => REVIEW_CHAT_DEFAULT_WIDTH,
  });
  const reviewChatStore = useReviewChatStore();
  const walkthroughStopIdOnScreen =
    showNarrativeWalkthrough && narrativeNavigation.mode === 'stop'
      ? narrativeNavigation.walkthroughView?.sequence[narrativeNavigation.index]?.id
      : undefined;
  const reviewChatContext = useMemo<ReviewChatContext | null>(
    () =>
      state
        ? {
            agentId: codiffConfig.settings.agentBackend,
            state,
            walkthrough: narrativeWalkthrough,
            walkthroughStopId: walkthroughStopIdOnScreen,
          }
        : null,
    [codiffConfig.settings.agentBackend, narrativeWalkthrough, state, walkthroughStopIdOnScreen],
  );
  const reviewChatKey = state ? getReviewChatKey(state) : null;
  const reviewChatReplying = useIsReviewChatReplying(reviewChatStore, reviewChatKey);
  // Asking from a note moves it into the chat: the question is for the agent,
  // so it shouldn't stay behind as a review comment.
  const askAboutComment = useCallback(
    (commentId: string) => {
      const comment = reviewCommentsRef.current.find((candidate) => candidate.id === commentId);
      if (!comment || !reviewChatContext) {
        return;
      }

      setReviewChatOpen(true);
      const asked = reviewChatStore.ask(reviewChatContext, comment.body, {
        filePath: comment.filePath,
        ...(comment.lineNumber != null ? { lineNumber: comment.lineNumber } : {}),
        sectionId: comment.sectionId,
        ...(comment.side ? { side: comment.side } : {}),
        ...getReviewCommentRangeProps(comment),
      });
      if (asked) {
        deleteComment(commentId);
      }
    },
    [deleteComment, reviewChatContext, reviewChatStore, reviewCommentsRef],
  );
  const [hunkNavigation, setHunkNavigation] = useState<{
    direction: 1 | -1;
    request: number;
  } | null>(null);
  const showWhitespace = preferences.showWhitespace;
  const orderedFiles = useMemo(() => (state ? sortFiles(state.files) : []), [state]);
  const {
    activeMatch: activeDiffSearchMatch,
    activeMatchIndex: effectiveActiveDiffSearchMatchIndex,
    closeSearch: closeDiffSearch,
    fileFilteredFiles,
    focusRequest: diffSearchFocusRequest,
    hasQuery: hasDiffSearchQuery,
    matches: diffSearchMatches,
    matchPathSet: diffSearchMatchPathSet,
    moveMatch: moveDiffSearchMatch,
    openSearch: openDiffSearch,
    query: diffSearchQuery,
    resetSearch: resetDiffSearch,
    updateQuery: updateDiffSearchQuery,
    visible: diffSearchVisible,
    visibleFiles,
  } = useDiffSearch({
    files: orderedFiles,
    fileSearchQuery,
    showWhitespace,
  });

  const navigateHunks = useCallback((direction: 1 | -1) => {
    setHunkNavigation((current) => ({
      direction,
      request: (current?.request ?? 0) + 1,
    }));
  }, []);

  const loadDiffSection = useCallback(
    (file: ChangedFile, section: DiffSection, repositoryState = stateRef.current) => {
      const currentState = repositoryState;
      if (
        !currentState ||
        !supportsLazyDiffContent(currentState.source) ||
        !shouldLoadDiffSectionContents(section)
      ) {
        return;
      }

      const sourceKey = getSourceKey(currentState.source);
      const stateGeneration = stateGenerationRef.current;
      const key = `${currentState.root}:${sourceKey}:${section.id}`;
      if (loadingSectionKeysRef.current.has(key)) {
        return;
      }

      loadingSectionKeysRef.current.add(key);
      setLoadingSectionIds((current) => new Set(current).add(section.id));

      window.codiff
        .getDiffSectionContent({
          force: true,
          kind: section.kind,
          path: file.path,
          showWhitespace: preferencesRef.current.showWhitespace,
          source: currentState.source,
        })
        .then((loadedSection) => {
          setState((current) => {
            if (
              stateGenerationRef.current !== stateGeneration ||
              !current ||
              current.root !== currentState.root ||
              getSourceKey(current.source) !== sourceKey
            ) {
              return current;
            }

            return {
              ...current,
              files: updateDiffSection(current.files, file.path, section.id, () => loadedSection),
            };
          });
          bumpItemVersion(file.path);
        })
        .catch(() => {
          setState((current) => {
            if (
              stateGenerationRef.current !== stateGeneration ||
              !current ||
              current.root !== currentState.root ||
              getSourceKey(current.source) !== sourceKey
            ) {
              return current;
            }

            return {
              ...current,
              files: updateDiffSection(
                current.files,
                file.path,
                section.id,
                getFailedSectionLoadState,
              ),
            };
          });
          bumpItemVersion(file.path);
        })
        .finally(() => {
          loadingSectionKeysRef.current.delete(key);
          setLoadingSectionIds((current) => {
            const next = new Set(current);
            next.delete(section.id);
            return next;
          });
        });
    },
    [bumpItemVersion],
  );

  // Fetches full file contents for a patch-only section so the CodeView
  // `loadDiffFiles` option can hydrate the rendered diff in place. Unlike
  // `loadDiffSection`, this must not touch React state: replacing the section
  // would reset the hydrated diff object's identity.
  const loadDiffSectionContents = useCallback(
    async (file: ChangedFile, section: DiffSection): Promise<FileDiffLoadedFiles> => {
      const currentState = stateRef.current;
      if (!currentState || !supportsLazyDiffContent(currentState.source)) {
        // Walkthrough focusing strips the contents a pull-request section already has.
        const loaded = currentState?.files
          .find((candidate) => candidate.path === file.path)
          ?.sections.find((candidate) => candidate.id === section.id);
        if (loaded?.newFile) {
          return { newFile: loaded.newFile, oldFile: loaded.oldFile ?? null };
        }
        throw new Error(`Cannot load diff contents for '${file.path}'.`);
      }

      const loadedSection = await window.codiff.getDiffSectionContent({
        force: true,
        kind: section.kind,
        path: file.path,
        showWhitespace: preferencesRef.current.showWhitespace,
        source: currentState.source,
      });
      if (!loadedSection.newFile) {
        throw new Error(`No file contents available for '${file.path}'.`);
      }

      return {
        newFile: loadedSection.newFile,
        oldFile: loadedSection.oldFile ?? null,
      };
    },
    [],
  );

  const refreshMarkdownFile = useCallback(
    (file: ChangedFile) => {
      const refresh = async () => {
        const currentState = stateRef.current;
        if (
          !currentState ||
          (currentState.source.type !== 'working-tree' &&
            currentState.source.type !== 'branch-working-tree')
        ) {
          return true;
        }
        const sourceRequest = sourceRequestRef.current;
        const stateGeneration = stateGenerationRef.current;
        const sourceKey = getSourceKey(currentState.source);

        try {
          const nextState = await getRepositoryState(currentState.source);
          const orderedState = {
            ...nextState,
            files: sortFiles(nextState.files),
          };
          if (
            sourceRequestRef.current !== sourceRequest ||
            stateGenerationRef.current !== stateGeneration ||
            stateRef.current?.root !== currentState.root ||
            getSourceKey(stateRef.current.source) !== sourceKey
          ) {
            return false;
          }

          const changedPaths = getChangedPaths(currentState.files, orderedState.files);
          const walkthroughNeedsRefresh = haveChangedFiles(currentState.files, orderedState.files);
          stateGenerationRef.current += 1;
          stateRef.current = orderedState;
          setState(orderedState);
          setLocalChangesDetected(false);
          setReviewComments((current) => getRefreshedReviewComments(orderedState, current));
          if (walkthroughNeedsRefresh) {
            refreshWalkthroughForState(orderedState);
          }
          setCollapsed((current) => {
            const next = new Set(current);
            for (const path of changedPaths) {
              next.delete(path);
            }
            return next;
          });
          setSelectedPath((current) =>
            current && orderedState.files.some((candidate) => candidate.path === current)
              ? current
              : (orderedState.files[0]?.path ?? null),
          );
          if (changedPaths.size === 0) {
            bumpItemVersion(file.path);
          } else {
            for (const path of changedPaths) {
              bumpItemVersion(path);
            }
          }
          return true;
        } catch {
          setLocalChangesDetected(true);
          return false;
        }
      };

      const result = markdownRefreshQueueRef.current.then(refresh, refresh);
      markdownRefreshQueueRef.current = result.then(
        () => {},
        () => {},
      );
      return result;
    },
    [
      bumpItemVersion,
      getRepositoryState,
      refreshWalkthroughForState,
      setCollapsed,
      setReviewComments,
      setSelectedPath,
    ],
  );

  const scrollPathIntoReview = useCallback((path: string, behavior: ReviewScrollBehavior) => {
    setScrollTarget((current) => ({
      behavior,
      path,
      request: (current?.request ?? 0) + 1,
    }));
    programmaticScrollPathRef.current = path;
    if (programmaticScrollTimerRef.current != null) {
      window.clearTimeout(programmaticScrollTimerRef.current);
    }

    programmaticScrollTimerRef.current = window.setTimeout(() => {
      programmaticScrollPathRef.current = null;
      programmaticScrollTimerRef.current = null;
    }, 1200);
  }, []);

  const saveCurrentSourceSession = useCallback(() => {
    const currentState = stateRef.current;
    if (!currentState) {
      return;
    }

    sourceSessionsRef.current.set(getSourceKey(currentState.source), {
      collapsed: new Set(collapsedRef.current),
      expandedReviewKeys: new Set(expandedReviewKeysRef.current),
      narrativeWalkthrough: narrativeWalkthroughRef.current,
      reviewComments: reviewCommentsRef.current,
      selectedPath: selectedPathRef.current,
      viewed: viewedRef.current,
      walkthroughError: walkthroughErrorRef.current,
      walkthroughFiles: currentState.files.map(({ fingerprint, path, status }) => ({
        fingerprint,
        path,
        status,
      })),
    });
  }, [narrativeWalkthroughRef, reviewCommentsRef, walkthroughErrorRef]);

  useEffect(() => {
    let canceled = false;
    let loadingPlan = false;

    const load = async () => {
      const reloadSelection = consumeReloadSelection();
      const nextLaunchOptions = initialLaunchOptions ?? (await window.codiff.getLaunchOptions());
      if (canceled) {
        return;
      }
      setLaunchOptions(nextLaunchOptions);

      if (nextLaunchOptions.planFile) {
        loadingPlan = true;
        const nextPlanDocument = await window.codiff.getMarkdownDocument({
          kind: 'plan',
          path: nextLaunchOptions.planFile,
        });
        if (!canceled) {
          setPlanDocument(nextPlanDocument);
          setPlanLoadError(null);
        }
        return;
      }

      void window.codiff
        .getTerminalHelperStatus()
        .catch(() => defaultTerminalHelperStatus)
        .then((status) => {
          if (!canceled) {
            setTerminalHelperStatus(status);
          }
        });

      const nextState = await getRepositoryState(
        getReloadSourceForLaunch(reloadSelection, nextLaunchOptions),
      );

      if (canceled) {
        return;
      }

      const orderedState = {
        ...nextState,
        files: sortFiles(nextState.files),
      };
      if (
        orderedState.files.some(
          (file) =>
            /\.md$/i.test(file.path) && (file.status === 'added' || file.status === 'untracked'),
        )
      ) {
        void preloadReviewMarkdown().catch(() => {});
      }
      const nextHistorySource: ReviewSource | null =
        getReloadHistorySource(reloadSelection, orderedState) ??
        getHistorySource(orderedState.source) ??
        null;
      const historyRequest = ++historyRequestRef.current;
      const sourceRequest = sourceRequestRef.current;
      setHistoryNeedsLoad(false);
      setHistoryLoading(true);
      setHistorySource(nextHistorySource);
      const isCurrentHistory = () => !canceled && historyRequestRef.current === historyRequest;
      const loadHistory = () => {
        void window.codiff
          .getRepositoryHistory(HISTORY_PAGE_SIZE, nextHistorySource ?? undefined)
          .then((history) => {
            if (isCurrentHistory()) {
              setHistoryEntries(history.entries);
              setHistoryHasMore(history.entries.length >= HISTORY_PAGE_SIZE);
              setHistoryLimit(HISTORY_PAGE_SIZE);
            }
          })
          .catch(() => {
            if (isCurrentHistory()) {
              setHistoryHasMore(false);
            }
          })
          .finally(() => {
            if (isCurrentHistory()) {
              setHistoryLoading(false);
            }
          });
      };

      const filesPresent = orderedState.files.length > 0;
      const reloadSelectedPath = getReloadSelectionPath(reloadSelection, orderedState);
      const nextReloadDeltaPaths = getReloadDeltaPaths(reloadSelection, orderedState);
      const reloadFilesChanged = haveReloadedFilesChanged(reloadSelection, orderedState);
      // A pre-authored `--walkthrough-file` is an explicit request to open in
      // walkthrough mode, even without the `-w` flag. Treat it like `walkthrough`
      // so the file is actually loaded instead of being silently ignored.
      const walkthroughFilePath = nextLaunchOptions.walkthroughFile ?? null;
      const shouldLoadNarrative =
        (nextLaunchOptions.walkthrough || walkthroughFilePath != null) && filesPresent;
      const shouldStartInHistory =
        shouldStartInHistoryWhenEmpty(orderedState.source) && orderedState.files.length === 0;

      setLaunchOptions(nextLaunchOptions);
      setSidebarMode(
        shouldLoadNarrative ? 'walkthrough' : shouldStartInHistory ? 'history' : 'tree',
      );
      if (shouldLoadNarrative) {
        startWalkthroughLoading();
      } else {
        setWalkthroughLoading(false);
      }

      // Always consult the main process for a pre-authored walkthrough file, even
      // when the diff is empty, so it can diagnose *why* (e.g. the changes were
      // committed) rather than us guessing in the renderer.
      const shouldFetchNarrative = shouldLoadNarrative || walkthroughFilePath != null;
      const narrativePromise = shouldFetchNarrative
        ? reloadFilesChanged && walkthroughFilePath == null
          ? window.codiff.getNarrativeWalkthrough(orderedState.source, { force: true })
          : window.codiff.getNarrativeWalkthrough(orderedState.source)
        : null;
      // Publish the diff before history or walkthrough generation finishes.
      const nextViewed = readViewedForState(orderedState);
      const restoreCommitView =
        getReloadMainMode(reloadSelection, orderedState) === 'commit' &&
        orderedState.source.type === 'working-tree' &&
        orderedState.files.length > 0;
      if (restoreCommitView) {
        setSidebarMode('tree');
        setMainMode('commit');
      }

      stateGenerationRef.current += 1;
      stateRef.current = orderedState;
      setState(orderedState);
      setLoadError(null);
      setCollapsed(getCollapsedViewedPaths(orderedState.files, nextViewed));
      setExpandedReviewKeys(new Set());
      setItemVersionByKey({});
      resetCommentFocus();
      setReloadDeltaPaths(nextReloadDeltaPaths);
      setReviewComments(getReviewCommentsFromState(orderedState));
      setViewed(nextViewed);
      const nextSelectedPath = reloadSelectedPath ?? orderedState.files[0]?.path ?? null;
      setSelectedPath(nextSelectedPath);
      if (reloadSelectedPath) {
        scrollPathIntoReview(reloadSelectedPath, 'instant');
      }

      loadHistory();

      const narrativeResult = await narrativePromise;
      if (canceled) {
        return;
      }
      if (sourceRequestRef.current !== sourceRequest) {
        return;
      }
      const loadedNarrative =
        narrativeResult?.status === 'ready' ? narrativeResult.walkthrough : null;
      setNarrativeWalkthrough(loadedNarrative);

      if (narrativeResult?.status === 'unavailable') {
        setWalkthroughError(narrativeResult);
      } else {
        setWalkthroughError(null);
      }

      // When a walkthrough file was explicitly passed but did not anchor, drop
      // the reviewer into the history view and float a dismissible banner
      // explaining that the diff has moved on, rather than blocking with a modal.
      if (walkthroughFilePath != null && loadedNarrative == null) {
        setSidebarMode('history');
        setWalkthroughFileError({
          path: walkthroughFilePath,
          reason:
            narrativeResult?.status === 'unavailable'
              ? narrativeResult.reason
              : !filesPresent
                ? 'No changed files were found for this diff, so the walkthrough file has nothing to anchor to.'
                : 'The walkthrough file could not be loaded.',
        });
      } else {
        setWalkthroughFileError(null);
      }

      setWalkthroughLoading(false);
    };

    load().catch((error: unknown) => {
      if (canceled) {
        return;
      }

      if (loadingPlan) {
        setPlanLoadError(error instanceof Error ? error.message : String(error));
      } else {
        setLoadError(getRepositoryLoadError(error));
      }
      setWalkthroughLoading(false);
    });

    return () => {
      canceled = true;
    };
  }, [
    getRepositoryState,
    initialLaunchOptions,
    resetCommentFocus,
    scrollPathIntoReview,
    setCollapsed,
    setExpandedReviewKeys,
    setItemVersionByKey,
    setMainMode,
    setNarrativeWalkthrough,
    setReviewComments,
    setSelectedPath,
    setSidebarMode,
    setViewed,
    setWalkthroughError,
    setWalkthroughFileError,
    setWalkthroughLoading,
    startWalkthroughLoading,
  ]);

  useEffect(
    () =>
      window.codiff.onRepositoryChanged(() => {
        setLocalChangesDetected(true);
      }),
    [],
  );

  useEffect(() => {
    let canceled = false;

    window.codiff
      .getUpdateStatus()
      .then((status) => {
        if (!canceled) {
          setUpdateStatus(status);
        }
      })
      .catch(() => {});

    const unsubscribe = window.codiff.onUpdateStatusChanged(setUpdateStatus);
    return () => {
      canceled = true;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    let canceled = false;

    window.codiff
      .getGitIdentity()
      .then((identity) => {
        if (!canceled) {
          setGitIdentity(identity);
        }
      })
      .catch(() => {
        if (!canceled) {
          setGitIdentity(null);
        }
      });

    return () => {
      canceled = true;
    };
  }, []);

  useEffect(() => {
    if (!state || !supportsLazyDiffContent(state.source) || !selectedPath) {
      return;
    }

    const selectedFile = state.files.find((file) => file.path === selectedPath);
    if (!selectedFile) {
      return;
    }

    const loadableSections = selectedFile.sections.filter(shouldLoadDiffSectionContents);

    if (!loadableSections.length) {
      return;
    }

    for (const section of loadableSections) {
      loadDiffSection(selectedFile, section, state);
    }
  }, [loadDiffSection, selectedPath, state]);

  useEffect(() => {
    if (!state || !supportsDiffSearchContentPreload(state.source) || !diffSearchQuery.trim()) {
      return;
    }

    const requests = fileFilteredFiles.flatMap((file) =>
      file.sections.filter(shouldPreloadSectionContentsForSearch).map((section) => ({
        file,
        section,
      })),
    );

    if (!requests.length) {
      return;
    }

    let canceled = false;
    let cursor = 0;
    const sourceKey = getSourceKey(state.source);
    const stateGeneration = stateGenerationRef.current;

    const loadNext = async (): Promise<void> => {
      if (canceled) {
        return;
      }

      const request = requests[cursor];
      cursor += 1;
      if (!request) {
        return;
      }

      const key = `${state.root}:${sourceKey}:${request.section.id}`;
      if (loadingSectionKeysRef.current.has(key)) {
        return loadNext();
      }

      loadingSectionKeysRef.current.add(key);

      try {
        const loadedSection = await window.codiff.getDiffSectionContent({
          force: true,
          kind: request.section.kind,
          path: request.file.path,
          showWhitespace: preferences.showWhitespace,
          source: state.source,
        });

        if (!canceled) {
          setState((current) => {
            if (
              stateGenerationRef.current !== stateGeneration ||
              !current ||
              current.root !== state.root ||
              getSourceKey(current.source) !== sourceKey
            ) {
              return current;
            }

            return {
              ...current,
              files: updateDiffSection(
                current.files,
                request.file.path,
                request.section.id,
                () => loadedSection,
              ),
            };
          });
          bumpItemVersion(request.file.path);
        }
      } catch {
        if (!canceled) {
          setState((current) => {
            if (
              stateGenerationRef.current !== stateGeneration ||
              !current ||
              current.root !== state.root ||
              getSourceKey(current.source) !== sourceKey
            ) {
              return current;
            }

            return {
              ...current,
              files: updateDiffSection(
                current.files,
                request.file.path,
                request.section.id,
                getFailedSectionLoadState,
              ),
            };
          });
          bumpItemVersion(request.file.path);
        }
      } finally {
        loadingSectionKeysRef.current.delete(key);
      }

      return loadNext();
    };

    void Promise.all(Array.from({ length: Math.min(3, requests.length) }, () => loadNext()));

    return () => {
      canceled = true;
    };
  }, [bumpItemVersion, diffSearchQuery, fileFilteredFiles, preferences.showWhitespace, state]);

  useEffect(() => {
    let canceled = false;

    void window.codiff.getFeatureFlags().then(
      (flags) => {
        if (!canceled) {
          setSharePlanEnabled(flags.planSharing);
          setShareWalkthroughEnabled(flags.walkthroughSharing);
        }
      },
      () => {},
    );

    if (!initialConfig) {
      window.codiff.getConfig().then(
        (nextConfig) => {
          if (!canceled) {
            const nextPreferences = getPreferencesFromConfig(nextConfig);
            preferencesRef.current = nextPreferences;
            setCodiffConfig(nextConfig);
            setPreferences(nextPreferences);
            setConfigLoaded(true);
          }
        },
        () => {
          if (!canceled) {
            setConfigLoaded(true);
          }
        },
      );
    }

    const removeConfigListener = window.codiff.onConfigChanged((nextConfig) => {
      const previousShowWhitespace = preferencesRef.current.showWhitespace;
      const nextPreferences = getPreferencesFromConfig(nextConfig);
      preferencesRef.current = nextPreferences;
      setCodiffConfig(nextConfig);
      setPreferences(nextPreferences);

      if (previousShowWhitespace === nextPreferences.showWhitespace) {
        return;
      }

      const currentState = stateRef.current;
      if (!currentState) {
        return;
      }

      const request = sourceRequestRef.current + 1;
      sourceRequestRef.current = request;
      stateGenerationRef.current += 1;
      loadingSectionKeysRef.current.clear();
      setLoadingSectionIds(new Set());

      getRepositoryState(currentState.source)
        .then((nextState) => {
          if (sourceRequestRef.current !== request) {
            return;
          }

          const orderedState = {
            ...nextState,
            files: sortFiles(nextState.files),
          };
          const nextSelectedPath =
            selectedPathRef.current &&
            orderedState.files.some((file) => file.path === selectedPathRef.current)
              ? selectedPathRef.current
              : (orderedState.files[0]?.path ?? null);
          const nextViewed = readViewedForState(orderedState, viewedRef.current);
          const walkthroughNeedsRefresh = haveChangedFiles(currentState.files, orderedState.files);

          stateRef.current = orderedState;
          setState(orderedState);
          if (walkthroughNeedsRefresh) {
            refreshWalkthroughForState(orderedState);
          }
          setSelectedPath(nextSelectedPath);
          setReloadDeltaPaths(new Set());
          setItemVersionByKey({});
          setReviewComments(getReviewCommentsFromState(orderedState));
          setViewed(nextViewed);
          setCollapsed(getCollapsedViewedPaths(orderedState.files, nextViewed));
          setExpandedReviewKeys(new Set());
          setLoadError(null);
        })
        .catch((error: unknown) => {
          if (sourceRequestRef.current !== request) {
            return;
          }
          setLoadError(getRepositoryLoadError(error));
        });
    });

    return () => {
      canceled = true;
      removeConfigListener();
    };
  }, [
    getRepositoryState,
    initialConfig,
    setCollapsed,
    setExpandedReviewKeys,
    setItemVersionByKey,
    refreshWalkthroughForState,
    setReviewComments,
    setShareWalkthroughEnabled,
    setSelectedPath,
    setViewed,
  ]);

  useDocumentAppearance({
    cleanupCodeFontProperties: true,
    clearEmptyCodeFontFamily: true,
    codeFontFamily: preferences.codeFontFamily,
    codeFontSize: preferences.codeFontSize,
    theme: preferences.theme,
  });

  useEffect(
    () => () => {
      if (programmaticScrollTimerRef.current != null) {
        window.clearTimeout(programmaticScrollTimerRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    historySourceRef.current = historySource;
  }, [historySource]);

  useEffect(() => {
    collapsedRef.current = collapsed;
  }, [collapsed]);

  useEffect(() => {
    expandedReviewKeysRef.current = expandedReviewKeys;
  }, [expandedReviewKeys]);

  useEffect(() => {
    preferencesRef.current = preferences;
  }, [preferences]);

  useEffect(() => {
    const removeListener = window.codiff.onCopyPendingCommentsRequest(() => {
      const currentState = stateRef.current;
      if (!currentState) {
        return '';
      }

      return buildReviewCommentsMarkdown(
        currentState.files,
        reviewCommentsRef.current,
        preferencesRef.current.showWhitespace,
        preferencesRef.current.reviewCommentsPrefix,
      );
    });
    return removeListener;
  }, [reviewCommentsRef]);

  useEffect(() => {
    void window.codiff.isWindowFullScreen().then(setIsWindowFullScreen, () => {});
    return window.codiff.onWindowFullScreenChanged(setIsWindowFullScreen);
  }, []);

  useEffect(() => {
    selectedPathRef.current = selectedPath;
  }, [selectedPath]);

  useEffect(() => {
    viewedRef.current = viewed;
  }, [viewed]);

  const showOutdated = preferences.showOutdated;
  const diffStyle = preferences.diffStyle;
  const wordWrap = preferences.wordWrap;
  const visibleReviewComments = useMemo(
    () => getVisibleReviewComments(reviewComments, showOutdated),
    [reviewComments, showOutdated],
  );
  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((current) => !current);
  }, []);

  const toggleWordWrap = useCallback(() => {
    void window.codiff.setWordWrap(!preferencesRef.current.wordWrap).catch(() => {});
  }, []);

  const expandSidebar = useCallback(() => {
    setSidebarCollapsed(false);
  }, []);

  const focusFileFilter = useCallback(() => {
    expandSidebar();
    requestAnimationFrame(() => {
      const input = document.querySelector<HTMLInputElement>('.sidebar-search');
      input?.focus();
      input?.select();
    });
  }, [expandSidebar]);

  const openFile = useCallback((file: ChangedFile) => {
    // Deleted files are still shown in diffs, but there is no current file to open.
    if (file.status === 'deleted') {
      return;
    }

    void window.codiff.openFile(file.path).catch(() => {});
  }, []);

  const getReviewCommandTarget = useCallback(() => {
    const currentState = stateRef.current;
    if (!currentState) {
      return null;
    }

    return resolveReviewCommandTarget({
      activeTarget: activeReviewCommandTargetRef.current,
      files: currentState.files,
      selectedPath: selectedPathRef.current,
      source: currentState.source,
      useActiveTarget:
        mainModeRef.current === 'review' &&
        sidebarModeRef.current === 'walkthrough' &&
        narrativeWalkthroughRef.current != null,
    });
  }, [activeReviewCommandTargetRef, mainModeRef, narrativeWalkthroughRef, sidebarModeRef]);

  const openSelectedFile = useCallback(() => {
    const target = getReviewCommandTarget();

    if (target) {
      openFile(target.file);
    }
  }, [getReviewCommandTarget, openFile]);

  const shouldDeferHunkNavigation = useCallback(
    () => sidebarModeRef.current === 'walkthrough' && narrativeWalkthroughRef.current != null,
    [narrativeWalkthroughRef, sidebarModeRef],
  );
  const { closeCommandBar, commandBarVisible, shortcutsHelpVisible } = useAppKeyboardShortcuts({
    keymap: codiffConfig.keymap,
    navigateHunks,
    onFocusFileFilter: focusFileFilter,
    onOpenDiffSearch: openDiffSearch,
    onOpenSelectedFile: openSelectedFile,
    onToggleSidebar: toggleSidebar,
    onToggleWordWrap: toggleWordWrap,
    shouldDeferHunkNavigation,
    sidebarCollapsed,
  });

  useEffect(() => window.codiff.onFindInDiffs(openDiffSearch), [openDiffSearch]);

  const loadHistoryPage = useCallback((source: ReviewSource | null, nextLimit: number) => {
    const request = historyRequestRef.current + 1;
    historyRequestRef.current = request;
    setHistoryLoading(true);
    window.codiff
      .getRepositoryHistory(nextLimit, source ?? undefined)
      .then((history) => {
        if (historyRequestRef.current !== request) {
          return;
        }

        setHistoryEntries(history.entries);
        setHistoryLimit(nextLimit);
        setHistoryHasMore(history.entries.length >= nextLimit);
      })
      .catch(() => {
        if (historyRequestRef.current === request) {
          setHistoryHasMore(false);
        }
      })
      .finally(() => {
        if (historyRequestRef.current === request) {
          setHistoryLoading(false);
        }
      });
  }, []);

  useEffect(() => {
    if (sidebarMode === 'history' && historyNeedsLoad && !pendingSource) {
      const timer = window.setTimeout(() => {
        setHistoryNeedsLoad(false);
        loadHistoryPage(historySource, HISTORY_PAGE_SIZE);
      }, 0);
      return () => window.clearTimeout(timer);
    }
  }, [historyNeedsLoad, historySource, loadHistoryPage, pendingSource, sidebarMode]);

  const loadMoreHistory = useCallback(() => {
    if (!historyNeedsLoad && !historyLoading && historyHasMore) {
      loadHistoryPage(historySource, historyLimit + HISTORY_PAGE_SIZE);
    }
  }, [
    historyHasMore,
    historyLimit,
    historyLoading,
    historyNeedsLoad,
    historySource,
    loadHistoryPage,
  ]);

  const activatePath = useCallback(
    (path: string) => {
      setMainMode('review');
      setSelectedPath(path);
      scrollPathIntoReview(path, 'smooth');
    },
    [scrollPathIntoReview, setMainMode, setSelectedPath],
  );

  // A file the chat points at is shown where the reader already is: at its
  // walkthrough stop, or in the diff. A file outside the change has no place
  // in the review, so it opens in the editor.
  const openReviewChatFile = useCallback(
    ({ lineNumber, path }: RepositoryFileLink) => {
      // A file can be spread over several stops, so the stop that holds the
      // linked line wins over the first stop that touches the file.
      const stops = showNarrativeWalkthrough
        ? (narrativeNavigation.walkthroughView?.sequence ?? [])
        : [];
      const stopWithLine = stops.findIndex((stop) =>
        stop.hunks.some(
          (hunk) =>
            hunk.path === path &&
            lineNumber != null &&
            hunk.additionStart != null &&
            hunk.additionEnd != null &&
            lineNumber >= hunk.additionStart &&
            lineNumber <= hunk.additionEnd,
        ),
      );
      const stopIndex =
        stopWithLine !== -1
          ? stopWithLine
          : stops.findIndex((stop) => stop.hunks.some((hunk) => hunk.path === path));
      if (stopIndex !== -1) {
        narrativeNavigation.goStop(stopIndex);
      } else if (
        !showNarrativeWalkthrough &&
        stateRef.current?.files.some((file) => file.path === path)
      ) {
        activatePath(path);
      } else {
        void window.codiff.openFile(path, lineNumber).catch(() => {});
      }
    },
    [activatePath, narrativeNavigation, showNarrativeWalkthrough],
  );

  // Refresh the current review in place.
  // Unlike a window reload, this keeps all review UI state (selection, scroll,
  // search, walkthrough navigation, commit drafts, pending comments) and only
  // re-renders the files whose fingerprints actually moved.
  const refreshRepository = useCallback(() => {
    const previousState = stateRef.current;
    if (!previousState || pendingSource) {
      return;
    }

    const request = sourceRequestRef.current + 1;
    sourceRequestRef.current = request;
    getRepositoryState(getRefreshSource(previousState.source))
      .then((nextState) => {
        if (sourceRequestRef.current !== request) {
          return;
        }

        const orderedState = {
          ...nextState,
          files: sortFiles(nextState.files),
        };
        const changedPaths = getChangedPaths(previousState.files, orderedState.files);
        const walkthroughNeedsRefresh = haveChangedFiles(previousState.files, orderedState.files);

        stateGenerationRef.current += 1;
        stateRef.current = orderedState;
        setState(orderedState);
        setReloadDeltaPaths(changedPaths);
        if (walkthroughNeedsRefresh) {
          refreshWalkthroughForState(orderedState);
        }
        for (const path of changedPaths) {
          bumpItemVersion(path);
        }
        const nextViewed = readViewedForState(orderedState, viewedRef.current);
        const viewedChangedPaths = new Set(
          orderedState.files
            .filter(
              (file) =>
                (viewedRef.current[file.path] === file.fingerprint) !==
                (nextViewed[file.path] === file.fingerprint),
            )
            .map((file) => file.path),
        );
        viewedRef.current = nextViewed;
        setViewed(nextViewed);
        setCollapsed((current) => {
          const next = new Set(current);
          for (const path of changedPaths) {
            next.delete(path);
          }
          for (const path of viewedChangedPaths) {
            if (nextViewed[path]) {
              next.add(path);
            } else {
              next.delete(path);
            }
          }
          return next;
        });
        setExpandedReviewKeys(
          (current) => new Set([...current].filter((key) => !viewedChangedPaths.has(key))),
        );
        setReviewComments((current) => getRefreshedReviewComments(orderedState, current));
        const nextHistorySource = getHistorySource(orderedState.source) ?? historySourceRef.current;
        setHistorySource(nextHistorySource);
        setHistoryNeedsLoad(false);
        loadHistoryPage(nextHistorySource && getRefreshSource(nextHistorySource), historyLimit);
        setSelectedPath((current) =>
          current != null && orderedState.files.some((file) => file.path === current)
            ? current
            : (orderedState.files[0]?.path ?? null),
        );
        if (
          mainModeRef.current === 'commit' &&
          (orderedState.source.type !== 'working-tree' || orderedState.files.length === 0)
        ) {
          setMainMode('review');
        }
        setLocalChangesDetected(false);
      })
      .catch((error: unknown) => {
        if (sourceRequestRef.current === request) {
          window.alert(`Could not refresh changes.\n\n${getRepositoryLoadError(error).message}`);
        }
      });
  }, [
    bumpItemVersion,
    getRepositoryState,
    historyLimit,
    loadHistoryPage,
    mainModeRef,
    pendingSource,
    refreshWalkthroughForState,
    setCollapsed,
    setExpandedReviewKeys,
    setMainMode,
    setReviewComments,
    setSelectedPath,
    setViewed,
  ]);

  // ⌘R / the View menu's "Refresh Changes" item route here from the main
  // process instead of reloading the window.
  useEffect(() => window.codiff.onRefreshRequest(refreshRepository), [refreshRepository]);

  useEffect(() => {
    const writeCurrentReloadSelection = () => {
      writeReloadSelection(
        stateRef.current,
        selectedPathRef.current,
        historySourceRef.current,
        mainModeRef.current,
      );
    };

    window.addEventListener('beforeunload', writeCurrentReloadSelection);
    return () => window.removeEventListener('beforeunload', writeCurrentReloadSelection);
  }, [mainModeRef]);

  const selectSource = useCallback(
    (
      source: ReviewSource,
      {
        fromBrowser = false,
        throwOnError = false,
      }: { fromBrowser?: boolean; throwOnError?: boolean } = {},
    ): Promise<void> => {
      const currentState = stateRef.current;
      const sourceKey = getSourceKey(source);
      const currentDisplaySource = pendingSource ?? currentState?.source ?? source;
      setBrowserReviewError(null);
      if (
        getSourceKey(currentDisplaySource) === sourceKey ||
        (source.type === 'pull-request' &&
          currentDisplaySource.type === 'pull-request' &&
          source.url.toLowerCase() === currentDisplaySource.url.toLowerCase())
      ) {
        return Promise.resolve();
      }

      const draft = activeReviewCommentDraftRef.current;
      if (draft) {
        updateComment(draft.id, draft.body);
        updateActiveReviewCommentDraft(null);
      }
      saveCurrentSourceSession();
      const request = sourceRequestRef.current + 1;
      sourceRequestRef.current = request;
      setPendingSource(source);
      setLoadError(null);
      resetCommentFocus();
      setReloadDeltaPaths(new Set());
      resetDiffSearch();
      if (fromBrowser) {
        setFileSearchQuery('');
      }
      setScrollTarget(null);
      setMainMode('review');

      return getRepositoryState(source)
        .then((nextState) => {
          if (sourceRequestRef.current !== request) {
            return;
          }

          const orderedState = {
            ...nextState,
            files: sortFiles(nextState.files),
          };
          const session = sourceSessionsRef.current.get(getSourceKey(orderedState.source));
          const nextViewed = readViewedForState(orderedState, session?.viewed);
          const nextSelectedPath =
            session?.selectedPath &&
            orderedState.files.some((file) => file.path === session.selectedPath)
              ? session.selectedPath
              : (orderedState.files[0]?.path ?? null);
          const nextCollapsed = new Set(
            session?.collapsed ?? getCollapsedViewedPaths(orderedState.files, nextViewed),
          );
          const nextExpandedReviewKeys = new Set(session?.expandedReviewKeys);
          if (session && orderedState.viewedFiles) {
            for (const file of orderedState.files) {
              const wasViewed = session.viewed[file.path] === file.fingerprint;
              const isViewed = nextViewed[file.path] === file.fingerprint;
              if (wasViewed !== isViewed) {
                nextExpandedReviewKeys.delete(file.path);
                if (isViewed) {
                  nextCollapsed.add(file.path);
                } else {
                  nextCollapsed.delete(file.path);
                }
              }
            }
          }
          const sessionWalkthroughIsCurrent =
            session?.narrativeWalkthrough != null &&
            !haveChangedFiles(session.walkthroughFiles, orderedState.files);
          const nextNarrativeWalkthrough = sessionWalkthroughIsCurrent
            ? (session?.narrativeWalkthrough ?? null)
            : null;

          stateGenerationRef.current += 1;
          stateRef.current = orderedState;
          setState(orderedState);
          const nextHistorySource = getHistorySource(orderedState.source) ?? historySource;
          setHistorySource(nextHistorySource);
          if (
            nextHistorySource &&
            (nextHistorySource.type === 'pull-request' || historySource?.type === 'pull-request') &&
            (!historySource || getSourceKey(historySource) !== getSourceKey(nextHistorySource))
          ) {
            historyRequestRef.current += 1;
            setHistoryEntries([]);
            setHistoryHasMore(false);
            setHistoryLoading(false);
            setHistoryNeedsLoad(true);
          }
          setCollapsed(nextCollapsed);
          setExpandedReviewKeys(nextExpandedReviewKeys);
          setItemVersionByKey({});
          setReviewComments(
            session && orderedState.source.type === 'pull-request'
              ? getRefreshedReviewComments(orderedState, session.reviewComments)
              : (session?.reviewComments ?? getReviewCommentsFromState(orderedState)),
          );
          setReloadDeltaPaths(new Set());
          setViewed(nextViewed);
          setSelectedPath(nextSelectedPath);
          setNarrativeWalkthrough(nextNarrativeWalkthrough);
          setWalkthroughError(
            sessionWalkthroughIsCurrent ? (session.walkthroughError ?? null) : null,
          );
          setWalkthroughLoading(false);
          setWalkthroughUnread(false);
          setLocalChangesDetected(false);
          setPendingSource(null);
          if (
            !sessionWalkthroughIsCurrent &&
            (!fromBrowser || sidebarModeRef.current === 'walkthrough')
          ) {
            refreshWalkthroughForState(orderedState, session?.narrativeWalkthrough ?? null);
          }
        })
        .catch((error: unknown) => {
          if (sourceRequestRef.current === request) {
            if (fromBrowser) {
              setBrowserReviewError({ message: getRepositoryLoadError(error).message, source });
            } else if (!throwOnError) {
              setLoadError(getRepositoryLoadError(error));
            }
            setWalkthroughLoading(false);
            setPendingSource(null);
          }
          if (throwOnError) {
            throw error;
          }
        });
    },
    [
      activeReviewCommentDraftRef,
      getRepositoryState,
      historySource,
      pendingSource,
      refreshWalkthroughForState,
      resetCommentFocus,
      resetDiffSearch,
      saveCurrentSourceSession,
      setCollapsed,
      setExpandedReviewKeys,
      setItemVersionByKey,
      setMainMode,
      setNarrativeWalkthrough,
      setReviewComments,
      setSelectedPath,
      setViewed,
      setWalkthroughError,
      setWalkthroughLoading,
      setWalkthroughUnread,
      sidebarModeRef,
      updateActiveReviewCommentDraft,
      updateComment,
    ],
  );

  const openReviewSource = useCallback(
    async (kind: OpenReviewSourceKind, value: string) => {
      if (kind === 'pull-request') {
        const url = await window.codiff.resolvePullRequestUrl(value);
        await selectSource({ type: 'pull-request', url }, { throwOnError: true });
        return;
      }

      await selectSource(
        kind === 'branch'
          ? { ref: value, type: 'branch-working-tree' }
          : { ref: value, type: 'commit' },
        { throwOnError: true },
      );
    },
    [selectSource],
  );

  const showOpenReviewSourceDialog = useCallback((kind: OpenReviewSourceKind) => {
    setOpenReviewSourceKind(kind);
  }, []);

  const openRepositoryFolder = useCallback(() => {
    void window.codiff.openRepositoryFolder().catch(() => {});
  }, []);

  useEffect(
    () => window.codiff.onOpenReviewSource(showOpenReviewSourceDialog),
    [showOpenReviewSourceDialog],
  );

  const changeReviewMode = useCallback(
    (mode: typeof sidebarMode) => {
      if (mode === 'pull-requests') {
        expandSidebar();
      }
      changeSidebarMode(mode);
    },
    [changeSidebarMode, expandSidebar],
  );

  const commandBarCommands = useAppCommands({
    changeSidebarMode: changeReviewMode,
    focusFileFilter,
    getReviewCommandTarget,
    onOpenDiffSearch: openDiffSearch,
    onOpenReviewSource: showOpenReviewSourceDialog,
    onOpenSelectedFile: openSelectedFile,
    onRefreshRepository: refreshRepository,
    onToggleSidebar: toggleSidebar,
    onToggleViewed: toggleViewed,
    onToggleWordWrap: toggleWordWrap,
    preferencesRef,
    reviewCommentsRef,
    stateRef,
    viewedRef,
  });

  const updateSelectedPathFromScroll = useCallback(
    (viewer: CodeViewInstance) => {
      const nextPath = getSelectedPathFromScroll(viewer, visibleFiles, showWhitespace);
      if (!nextPath) {
        return;
      }

      const programmaticScrollPath = programmaticScrollPathRef.current;
      if (programmaticScrollPath && nextPath !== programmaticScrollPath) {
        return;
      }

      if (programmaticScrollPath) {
        programmaticScrollPathRef.current = null;
        if (programmaticScrollTimerRef.current != null) {
          window.clearTimeout(programmaticScrollTimerRef.current);
          programmaticScrollTimerRef.current = null;
        }
      }

      setSelectedPath((current) => (current === nextPath ? current : nextPath));
    },
    [setSelectedPath, showWhitespace, visibleFiles],
  );

  const installTerminalHelper = useCallback(() => {
    setTerminalHelperInstalling(true);
    window.codiff
      .installTerminalHelper()
      .then((status) => setTerminalHelperStatus(status))
      .catch(() => {
        setTerminalHelperStatus(defaultTerminalHelperStatus);
      })
      .finally(() => {
        setTerminalHelperInstalling(false);
      });
  }, []);

  const installAgentSkill = useCallback(() => {
    setAgentSkillInstalling(true);
    window.codiff
      .installAgentSkill()
      .then((status) => setAgentSkillStatus(status))
      .catch(() => {
        setAgentSkillStatus(defaultAgentSkillStatus);
      })
      .finally(() => {
        setAgentSkillInstalling(false);
      });
  }, []);

  const activeAgentBackend = codiffConfig.settings.agentBackend;
  useEffect(() => {
    if (launchOptions.planFile) {
      return;
    }
    let canceled = false;
    void window.codiff
      .getAgentSkillStatus()
      .catch(() => defaultAgentSkillStatus)
      .then((status) => {
        if (!canceled) {
          setAgentSkillStatus(status);
        }
      });
    return () => {
      canceled = true;
    };
  }, [activeAgentBackend, launchOptions.planFile]);
  const unavailableAgent = walkthroughError?.code && unavailableAgentByCode[walkthroughError.code];
  const showAgentUnavailablePanel =
    sidebarMode === 'walkthrough' &&
    !narrativeWalkthrough &&
    !walkthroughLoading &&
    unavailableAgent;
  const markInitialContentReady = useInitialWindowReveal(
    configLoaded &&
      Boolean(
        loadError ||
        planLoadError ||
        (state &&
          (state.files.length === 0 ||
            visibleFiles.length === 0 ||
            showPlainCommitView ||
            showAgentUnavailablePanel ||
            showNarrativeWalkthrough)),
      ),
  );
  const agentLabel = getAgentLabel(activeAgentBackend);
  const agentSkillLabel = `${agentLabel} Skill`;

  if (launchOptions.planFile) {
    if (planLoadError) {
      return (
        <main className="empty-state">
          <div className="empty-panel squircle">
            <strong>Could not open plan</strong>
            <span>{planLoadError}</span>
          </div>
        </main>
      );
    }
    return planDocument && configLoaded ? (
      <Suspense fallback={<main className="loading">Loading…</main>}>
        <PlanEditorView
          document={planDocument}
          onReady={markInitialContentReady}
          shareEnabled={sharePlanEnabled}
        />
      </Suspense>
    ) : (
      <main className="loading">Loading…</main>
    );
  }

  if (loadError) {
    const showFirstRun =
      loadError.kind === 'not-a-repository' &&
      !launchOptions.repositoryPathProvided &&
      !terminalHelperStatus.installed;

    return (
      <main className="empty-state">
        <div className="empty-panel squircle">
          {showFirstRun ? (
            <FirstRunPanel
              agentSkillInstalled={agentSkillStatus.installed}
              agentSkillInstalling={agentSkillInstalling}
              agentSkillLabel={agentSkillLabel}
              installing={terminalHelperInstalling}
              onInstallAgentSkill={installAgentSkill}
              onInstallTerminalHelper={installTerminalHelper}
            />
          ) : (
            <RepositoryLoadErrorPanel error={loadError} />
          )}
        </div>
      </main>
    );
  }

  if (!state || !configLoaded) {
    return (
      <main className={`loading${launchOptions.walkthrough ? ' codex' : ' pulse'}`}>
        {launchOptions.walkthrough ? (
          <WalkthroughProgress
            phase={walkthroughProgress.phase}
            responseLabelIndex={walkthroughProgress.responseLabelIndex}
            stageRevision={walkthroughProgress.stageRevision}
          />
        ) : (
          <span className="startup-loading-message">Thinking…</span>
        )}
      </main>
    );
  }

  const selectedOrSearchPath = activeDiffSearchMatch?.filePath ?? selectedPath;
  const visibleSelectedPath =
    selectedOrSearchPath && visibleFiles.some((file) => file.path === selectedOrSearchPath)
      ? selectedOrSearchPath
      : (visibleFiles[0]?.path ?? null);
  const isPullRequest = state.source.type === 'pull-request';
  const isSwitchingSource = pendingSource != null;

  const repositoryPathParts = splitRepositoryPath(state.root);
  const sidebarSourceLabel =
    state.source.type !== 'working-tree' ? getSourceLabel(state.source) : null;
  const pullRequestUrl = state.source.type === 'pull-request' ? state.source.url : null;
  const emptySourceDetail = getEmptySourceDetail(state.source, state.root);

  const diffLineHeight = getCodeFontLineHeight(
    normalizeCodeFontSizePreference(preferences.codeFontSize),
  );
  const commitMetadata =
    state.source.type === 'commit' && state.commitMetadata
      ? (() => {
          const historyAvatarUrl = historyEntries.find(
            (entry) => entry.ref === state.commitMetadata?.ref,
          )?.gravatarUrl;
          return historyAvatarUrl
            ? {
                ...state.commitMetadata,
                author: {
                  ...state.commitMetadata.author,
                  gravatarUrl: historyAvatarUrl,
                },
              }
            : state.commitMetadata;
        })()
      : null;
  // Props shared by the full review and the per-stop scoped diffs, so the two
  // render paths can't drift apart.
  const commonReviewProps = {
    activeSearchMatch: activeDiffSearchMatch,
    agentId: activeAgentBackend,
    agentLabel,
    codeEditingStore,
    codeQualityFindings: state.codeQualityFindings,
    collapsed,
    comments: visibleReviewComments,
    commitMetadata,
    diffLineHeight,
    diffStyle,
    disableWorkerPool: disableCodeViewWorkerPool,
    expandedReviewKeys,
    expandUnchanged: preferences.expandUnchanged,
    focusCommentId,
    focusCommentRequest,
    gitIdentity,
    highlighterOptions: getCodeHighlighterOptions(codiffConfig.codeTheme),
    hunkNavigation,
    itemVersionByKey,
    keymap: codiffConfig.keymap,
    loadingSectionIds,
    // One question runs at a time, so a note can't be asked while a reply is being written.
    onAskAgent: reviewChatReplying ? undefined : askAboutComment,
    onCommentDraftChange: updateActiveReviewCommentDraft,
    onCreateComment: createComment,
    onDeleteComment: deleteComment,
    onFindDefinitions: window.codiff.findDefinitions,
    onLoadImageContent: window.codiff.getDiffImageContent,
    onLoadSection: loadDiffSection,
    onLoadSectionContents: loadDiffSectionContents,
    onOpenDefinition: (candidate: DefinitionCandidate) => {
      void window.codiff.openFile(candidate.path, candidate.lineNumber).catch(() => {});
    },
    onOpenFile: openFile,
    onReady: markInitialContentReady,
    onRefreshMarkdown: refreshMarkdownFile,
    onSaveCommentEdit: updateComment,
    onSelectPathFromScroll: updateSelectedPathFromScroll,
    onSubmitComment: submitPullRequestComment,
    onToggleCollapsed: toggleCollapsed,
    onToggleViewed: toggleViewed,
    onUpdateComment: updateComment,
    renderMarkdownAs: preferences.renderMarkdownAs,
    searchQuery: diffSearchQuery,
    showWhitespace,
    source: state.source,
    sourceDescriptionActions: isPullRequest ? (
      <PullRequestReviewButtons
        disabled={pullRequestReviewSubmitting != null}
        hasPendingComments={hasPendingReviewComments}
        onSubmitReview={submitPullRequestReview}
        reviewStatus={state.source.type === 'pull-request' ? state.source.reviewStatus : undefined}
        showCommentReview={
          state.source.type === 'pull-request' &&
          (state.source.provider === 'github' || state.source.host === 'github.com')
        }
      />
    ) : undefined,
    sourceDescriptionAssetUrls: state.descriptionAssetUrls,
    supportsReviewCommentActions: isPullRequest,
    theme: preferences.theme,
    viewed,
    wordWrap,
  };
  const renderWalkthroughDiffBlocks = (
    blocks: ReadonlyArray<ReviewDiffBlock>,
    blockScrollTarget: WalkthroughBlockScrollTarget | null,
    onActiveBlockChange: (blockId: string) => void,
  ) => {
    return (
      <WalkthroughDiffSurface
        blocks={blocks}
        forceExpandedPaths={diffSearchMatchPathSet}
        onActiveBlockChange={onActiveBlockChange}
        reviewProps={commonReviewProps}
        scrollTarget={blockScrollTarget}
      />
    );
  };
  const reviewModes = [
    {
      icon: <Path aria-hidden size={14} weight="bold" />,
      indicator: walkthroughUnread ? <span aria-hidden className="review-mode-dot" /> : undefined,
      label: 'Walkthrough',
      value: 'walkthrough',
    },
    {
      icon: <TreeStructure aria-hidden size={14} weight="bold" />,
      label: 'Tree',
      value: 'tree',
    },
    {
      icon: <ClockCounterClockwise aria-hidden size={14} weight="bold" />,
      label: 'History',
      value: 'history',
    },
    {
      icon: <GitPullRequest aria-hidden size={14} weight="bold" />,
      label:
        (reviewProjects.project?.provider ??
          (state.source.type === 'pull-request' ? state.source.provider : undefined)) === 'gitlab'
          ? 'MRs'
          : 'PRs',
      value: 'pull-requests',
    },
  ] satisfies ReadonlyArray<ReviewModeItem<typeof sidebarMode>>;

  return (
    <div
      className={`app-shell${sidebarCollapsed ? ' sidebar-collapsed' : ''}${
        commandBarVisible ? ' command-bar-open' : ''
      }${isWindowFullScreen ? ' window-fullscreen' : ''}`}
      data-sidebar-position={preferences.sidebarPosition}
      style={{
        ...getCodeThemeStyle(codiffConfig.codeTheme),
        gridTemplateColumns: sidebarCollapsed
          ? undefined
          : preferences.sidebarPosition === 'right'
            ? `minmax(0, 1fr) 0 ${sidebarWidth}px`
            : `${sidebarWidth}px 0 minmax(0, 1fr)`,
      }}
    >
      <div aria-hidden className="window-drag-region" />
      <ReviewTopBar
        actions={
          <>
            <CopyCommentsButton
              comments={isSwitchingSource ? emptyReviewComments : reviewComments}
              files={orderedFiles}
              reviewCommentsPrefix={preferences.reviewCommentsPrefix}
              showWhitespace={showWhitespace}
            />
            <button
              aria-label={`${reviewChatOpen ? 'Close' : 'Open'} chat with ${agentLabel}`}
              aria-pressed={reviewChatOpen}
              className="review-top-bar-icon-button"
              onClick={() => setReviewChatOpen((open) => !open)}
              title={`Ask ${agentLabel} about this change`}
              type="button"
            >
              <ChatCircle aria-hidden size={18} weight={reviewChatOpen ? 'fill' : 'bold'} />
            </button>
          </>
        }
        context={
          <>
            {state.branch ? (
              <span className="review-top-bar-branch" title={state.branch}>
                {state.branch}
              </span>
            ) : null}
            {sidebarSourceLabel ? (
              pullRequestUrl ? (
                <a
                  className="review-top-bar-source"
                  href={pullRequestUrl}
                  rel="noreferrer"
                  target="_blank"
                >
                  <span className="review-top-bar-source-label">{sidebarSourceLabel}</span>
                  <ArrowSquareOut aria-hidden size={14} weight="bold" />
                </a>
              ) : (
                <span className="review-top-bar-source">
                  <span className="review-top-bar-source-label">{sidebarSourceLabel}</span>
                </span>
              )
            ) : null}
          </>
        }
        mode={sidebarMode}
        modes={reviewModes}
        onModeChange={changeReviewMode}
        onToggleSidebar={toggleSidebar}
        repository={
          <span className="review-top-bar-repository review-top-bar-repository-path">
            <span className="review-top-bar-repository-head">{repositoryPathParts.head}</span>
            <span className="review-top-bar-repository-tail">{repositoryPathParts.tail}</span>
          </span>
        }
        repositoryTooltip={state.root}
        sidebarCollapsed={sidebarCollapsed}
        sidebarPosition={preferences.sidebarPosition}
        sourceMenu={
          <OpenReviewSourceMenu
            onOpen={showOpenReviewSourceDialog}
            onOpenFolder={openRepositoryFolder}
          />
        }
        toggleTitle={`${sidebarCollapsed ? 'Expand' : 'Collapse'} sidebar (${getShortcutLabel(
          codiffConfig.keymap,
          'toggleSidebar',
        )})`}
      />
      <RepositoryChangeBanner
        onRefresh={refreshRepository}
        visible={
          localChangesDetected &&
          ((pendingSource ?? state.source).type === 'working-tree' ||
            (pendingSource ?? state.source).type === 'branch-working-tree')
        }
      />
      <WalkthroughOutdatedBanner
        onDismiss={() => setWalkthroughFileError(null)}
        reason={walkthroughFileError?.reason ?? null}
      />
      <DiffSearchPanel
        activeIndex={effectiveActiveDiffSearchMatchIndex}
        focusRequest={diffSearchFocusRequest}
        keymap={codiffConfig.keymap}
        matchCount={diffSearchMatches.length}
        onChange={updateDiffSearchQuery}
        onClose={closeDiffSearch}
        onNext={() => moveDiffSearchMatch(1)}
        onPrevious={() => moveDiffSearchMatch(-1)}
        query={diffSearchQuery}
        visible={diffSearchVisible}
      />
      <CommandBar
        commands={commandBarCommands}
        keymap={codiffConfig.keymap}
        onClose={closeCommandBar}
        visible={commandBarVisible}
      />
      {openReviewSourceKind ? (
        <OpenReviewSourceDialog
          kind={openReviewSourceKind}
          onClose={() => setOpenReviewSourceKind(null)}
          onOpen={(value) => openReviewSource(openReviewSourceKind, value)}
        />
      ) : null}
      <KeyboardShortcutsHelp keymap={codiffConfig.keymap} visible={shortcutsHelpVisible} />
      <aside className="squircle sidebar">
        {sidebarMode === 'pull-requests' ? null : (
          <Sidebar
            commitFiles={state.files}
            commitViewOpen={showPlainCommitView}
            currentSource={pendingSource ?? state.source}
            files={visibleFiles}
            historyEntries={historyEntries}
            historyHasMore={historyHasMore}
            historyLoading={historyLoading}
            historySource={historySource}
            keymap={codiffConfig.keymap}
            mode={sidebarMode}
            narrativeNavigation={narrativeNavigation}
            narrativeWalkthrough={narrativeWalkthrough}
            onActivatePath={activatePath}
            onLoadMoreHistory={loadMoreHistory}
            onRetryWalkthrough={
              walkthroughError?.agentId && !walkthroughError.code
                ? () => changeSidebarMode('walkthrough')
                : undefined
            }
            onSearchQueryChange={
              sidebarMode === 'history' ? setHistorySearchQuery : setFileSearchQuery
            }
            onSelectSource={selectSource}
            onShareWalkthrough={enabledShareWalkthrough}
            onToggleCommitView={showPlainCommitView ? closeCommitView : openCommitView}
            reloadDeltaPaths={reloadDeltaPaths}
            searchQuery={sidebarMode === 'history' ? historySearchQuery : fileSearchQuery}
            selectedPath={visibleSelectedPath}
            shareWalkthroughDisabled={walkthroughSharing}
            showWhitespace={showWhitespace}
            summaryLoading={isSwitchingSource}
            viewed={viewed}
            walkthroughError={walkthroughError}
            walkthroughLoading={walkthroughLoading}
            walkthroughProgress={walkthroughProgress}
          />
        )}
        <ReviewRequestSidebar
          active={sidebarMode === 'pull-requests'}
          currentSource={pendingSource ?? state.source}
          key={state.root}
          keymap={codiffConfig.keymap}
          onSelect={(source) => void selectSource(source, { fromBrowser: true })}
          reviewProjects={reviewProjects}
          root={state.root}
        />
        {updateStatus ? (
          <UpdatePill
            onApply={() => {
              window.codiff.applyUpdate().then(setUpdateStatus, () => {});
            }}
            onDismiss={() => {
              window.codiff.dismissUpdate().then(setUpdateStatus, () => {});
            }}
            status={updateStatus}
          />
        ) : null}
      </aside>
      <div aria-hidden className="sidebar-resizer" onPointerDown={resizeSidebar} />
      <main className="review">
        <div className="review-content">
          {isSwitchingSource ? (
            <ReviewSourceLoading />
          ) : browserReviewError && sidebarMode === 'pull-requests' ? (
            <div className="empty-state">
              <div className="empty-panel squircle" role="alert">
                <strong>Could not open {getSourceLabel(browserReviewError.source)}</strong>
                <p>
                  {browserReviewError.message.replace(
                    /^Error invoking remote method '[^']+': Error: /,
                    '',
                  )}
                </p>
                <div className="empty-panel-actions">
                  <Button
                    onClick={() =>
                      void selectSource(browserReviewError.source, { fromBrowser: true })
                    }
                    type="button"
                  >
                    Retry
                  </Button>
                  <Button onClick={() => setBrowserReviewError(null)} type="button">
                    Dismiss
                  </Button>
                </div>
              </div>
            </div>
          ) : showPlainCommitView ? (
            <CommitView
              branch={state.branch}
              draft={narrativeNavigation}
              model={plainCommitModel}
              onCommit={commitWalkthrough}
              onCommitOutput={subscribeToCommitOutput}
              onUpdateMessage={updateWalkthroughCommitMessage}
            />
          ) : showNarrativeWalkthrough && narrativeWalkthrough ? (
            <NarrativeWalkthroughView
              files={state.files}
              navigation={narrativeNavigation}
              onActiveReviewTargetChange={updateActiveWalkthroughReviewTarget}
              onCommit={commitWalkthrough}
              onCommitOutput={subscribeToCommitOutput}
              onShareWalkthrough={enabledShareWalkthrough}
              onUpdateCommitMessage={updateWalkthroughCommitMessage}
              renderDiffBlocks={renderWalkthroughDiffBlocks}
              shareWalkthroughDisabled={walkthroughSharing}
              showWhitespace={showWhitespace}
              walkthrough={narrativeWalkthrough}
            />
          ) : showAgentUnavailablePanel ? (
            <div className="empty-state">
              <div className="empty-panel squircle">
                <AgentUnavailablePanel
                  agentLabel={getAgentLabel(unavailableAgent)}
                  onRetry={() => changeSidebarMode('walkthrough')}
                  onShowFiles={() => setSidebarMode('tree')}
                  reason={walkthroughError?.reason}
                />
              </div>
            </div>
          ) : state.source.type === 'pull-request' && visibleFiles.length === 0 ? (
            <div className="review-request-empty">
              <PullRequestSourceDescription
                actions={commonReviewProps.sourceDescriptionActions}
                descriptionAssetUrls={state.descriptionAssetUrls}
                key={state.source.url}
                keymap={codiffConfig.keymap}
                source={state.source}
              />
              <p>
                {state.files.length === 0
                  ? getEmptySourceTitle(state.source)
                  : hasDiffSearchQuery
                    ? 'No matches in diffs'
                    : fileSearchQuery
                      ? 'No matching files'
                      : 'Whitespace-only changes hidden'}
              </p>
            </div>
          ) : state.files.length === 0 ? (
            <div className="empty-state">
              <div className="empty-panel squircle">
                <strong>{getEmptySourceTitle(state.source)}</strong>
                {emptySourceDetail.kind === 'code' ? (
                  <code className="walkthrough-inline-code" title={emptySourceDetail.title}>
                    {emptySourceDetail.text}
                  </code>
                ) : (
                  <span>{emptySourceDetail.text}</span>
                )}
              </div>
            </div>
          ) : visibleFiles.length === 0 ? (
            <div className="empty-state">
              <div className="empty-panel squircle">
                <strong>{hasDiffSearchQuery ? 'No matches in diffs' : 'No matching files'}</strong>
                <span>
                  {diffSearchQuery ||
                    fileSearchQuery ||
                    (showWhitespace ? state.root : 'Whitespace-only changes hidden')}
                </span>
              </div>
            </div>
          ) : (
            <ReviewCodeView
              {...commonReviewProps}
              files={visibleFiles}
              forceExpandedPaths={diffSearchMatchPathSet}
              scrollTarget={scrollTarget}
              selectedPath={visibleSelectedPath}
              walkthroughNotes={emptyWalkthroughNotes}
            />
          )}
        </div>
        {reviewChatOpen && reviewChatContext && reviewChatKey ? (
          <div
            aria-hidden
            className="sidebar-resizer review-chat-resizer"
            onPointerDown={resizeReviewChat}
          />
        ) : null}
        {reviewChatOpen && reviewChatContext && reviewChatKey ? (
          <ReviewChatPane
            agentLabel={agentLabel}
            context={reviewChatContext}
            isReplying={reviewChatReplying}
            // A half-typed question belongs to the review it was typed in.
            key={reviewChatKey}
            onClose={() => setReviewChatOpen(false)}
            onOpenFile={openReviewChatFile}
            reviewKey={reviewChatKey}
            store={reviewChatStore}
            width={reviewChatWidth}
          />
        ) : null}
      </main>
    </div>
  );
}
