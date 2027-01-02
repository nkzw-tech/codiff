import { Button } from '@nkzw/design';
import { Path } from '@nkzw/design/path';
import { ClockCounterClockwiseIcon as ClockCounterClockwise } from '@phosphor-icons/react/ClockCounterClockwise';
import { GitPullRequestIcon as GitPullRequest } from '@phosphor-icons/react/GitPullRequest';
import { PathIcon } from '@phosphor-icons/react/Path';
import { TreeStructureIcon as TreeStructure } from '@phosphor-icons/react/TreeStructure';
import type { FileDiffLoadedFiles, SearchPanelState } from '@pierre/diffs';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CommandBar } from './app/components/CommandBar.tsx';
import { currentPR } from './app/components/inbox/model.ts';
import { Sheet } from './app/components/inbox/Parts.tsx';
import { useInboxWorkspace } from './app/components/inbox/Workspace.tsx';
import { KeyboardShortcutsHelp } from './app/components/KeyboardShortcutsHelp.tsx';
import { OpenReviewSourceDialog } from './app/components/OpenReviewSourceDialog.tsx';
import { OpenReviewSourceMenu } from './app/components/OpenReviewSourceMenu.tsx';
import {
  AgentUnavailablePanel,
  CopyCommentsButton,
  EarlierReviewDrafts,
  FirstRunPanel,
  isPullRequestReviewActionDisabled,
  PullRequestReviewButtons,
  RepositoryChangeBanner,
  RepositoryLoadErrorPanel,
  ReviewSourceLoading,
  SendCommentsButton,
  UpdatePill,
  WalkthroughOutdatedBanner,
} from './app/components/Panels.tsx';
import {
  preloadReviewMarkdown,
  PullRequestSourceDescription,
  ReviewCodeView,
  type ReviewDiffBlock,
} from './app/components/ReviewCodeView.tsx';
import type { ReviewModeItem } from './app/components/ReviewModeControl.tsx';
import { ReviewRequestSidebar } from './app/components/ReviewRequestSidebar.tsx';
import { ReviewSourceLink, ReviewTopBar } from './app/components/ReviewTopBar.tsx';
import { ReviewNavigation } from './app/components/ReviewWorkspace.tsx';
import { Sidebar } from './app/components/Sidebar.tsx';
import { CommitView } from './app/components/walkthrough/CommitView.tsx';
import {
  NarrativeWalkthroughView,
  type WalkthroughBlockScrollTarget,
} from './app/components/walkthrough/NarrativeWalkthroughView.tsx';
import { WalkthroughDiffSurface } from './app/components/walkthrough/WalkthroughDiffSurface.tsx';
import { WalkthroughProgress } from './app/components/walkthrough/WalkthroughProgress.tsx';
import { CodiffProvider } from './app/data/Provider.tsx';
import { type DesktopInitial, historySourceKey, type HistoryState } from './app/data/review.ts';
import {
  useDesktopData,
  useReviewDocument,
  useReviewHistory,
  useViewedFiles,
} from './app/data/useReviewData.ts';
import { useAppCommands } from './app/hooks/useAppCommands.ts';
import { useAppKeyboardShortcuts } from './app/hooks/useAppKeyboardShortcuts.ts';
import { useAppReviewComments } from './app/hooks/useAppReviewComments.ts';
import { useAppWalkthrough } from './app/hooks/useAppWalkthrough.ts';
import { createCodeEditingStore, useUnsavedCodeEditsGuard } from './app/hooks/useCodeEditing.ts';
import {
  getCodeFontLineHeight,
  normalizeCodeFontSizePreference,
  useDocumentAppearance,
} from './app/hooks/useDocumentAppearance.ts';
import { useInitialWindowReveal } from './app/hooks/useInitialWindowReveal.ts';
import { usePullRequestViewedSync } from './app/hooks/usePullRequestViewedSync.ts';
import { useResizableSidebar } from './app/hooks/useResizableSidebar.ts';
import { useReviewProjects } from './app/hooks/useReviewProjects.ts';
import { useReviewFileControls } from './app/hooks/useReviewState.ts';
import { getShortcutLabel } from './config/keymap.ts';
import {
  defaultAgentSkillStatus,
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
  ReviewSearchRequest,
  WalkthroughNote,
} from './lib/app-types.ts';
import { getCodeHighlighterOptions, getCodeThemeStyle } from './lib/code-view-options.ts';
import {
  fileHasVisibleDiff,
  getFailedSectionLoadState,
  shouldLoadDiffSectionContents,
  shouldPreloadSectionContentsForSearch,
  updateDiffSection,
} from './lib/diff.ts';
import { fuzzyMatches, nextUnviewedPath, sortFiles } from './lib/files.ts';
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
import { resolveReviewCommandTarget } from './lib/review-command-target.ts';
import {
  buildReviewCommentsMarkdown,
  getPendingPullRequestReviewComments,
  getRefreshedReviewComments,
  isDraftFromEarlierRevision,
  isDraftHiddenFromDiff,
  getReviewCommentsFromState,
  getVisibleReviewComments,
} from './lib/review-comments.ts';
import {
  getFileReviewIdentity,
  isReviewIdentityViewed,
  updateReviewIdentityViewed,
} from './lib/review-identity.ts';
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
import { readViewedForState, reviewProgressChange, writeViewed } from './lib/viewed.ts';
import type {
  ChangedFile,
  CodiffLaunchOptions,
  CodiffPreferences,
  DefinitionCandidate,
  OpenReviewSourceKind,
  RepositoryState,
  ReviewSource,
  DiffSection,
} from './types.ts';

const emptyReviewComments: ReadonlyArray<ReviewComment> = [];
const emptyWalkthroughNotes = new Map<string, WalkthroughNote>();
const disableCodeViewWorkerPool = process.env.NODE_ENV === 'test';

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

type HistoryTab = {
  anchor?: ReviewScrollTarget['anchor'];
  fileQuery: string;
  history: HistoryState;
  listTop: number;
  query: string;
  selection: ReviewSource;
};

export default function App(initial: DesktopInitial = {}) {
  return (
    <CodiffProvider {...initial}>
      <DesktopApp {...initial} />
    </CodiffProvider>
  );
}

function DesktopApp({ initialConfig, initialLaunchOptions }: DesktopInitial) {
  const webPanel = window.codiff.webPanel;
  const {
    agentSkillStatus,
    codiffConfig,
    configLoaded,
    configure,
    gitIdentity,
    launchOptions,
    terminalHelperStatus,
    updateDesktop,
    updateStatus,
  } = useDesktopData();
  const preferences = codiffConfig.settings;
  const {
    pendingSource,
    readPendingSource,
    readSession,
    saveSession,
    setPendingSource,
    setState,
    state,
  } = useReviewDocument();
  const {
    history: {
      entries: historyEntries,
      hasMore: historyHasMore,
      limit: historyLimit,
      loading: historyLoading,
      needsLoad: historyNeedsLoad,
      source: historySource,
    },
    setHistory,
  } = useReviewHistory();
  const [loadError, setLoadError] = useState<RepositoryLoadError | null>(null);
  const [localChangesDetected, setLocalChangesDetected] = useState(false);
  const [agentSkillInstalling, setAgentSkillInstalling] = useState(false);
  const [reloadDeltaPaths, setReloadDeltaPaths] = useState<ReadonlySet<string>>(() => new Set());
  const [scrollTarget, setScrollTarget] = useState<ReviewScrollTarget | null>(null);
  const scrollRequest = useRef(0);
  const [fileSearchQuery, setFileSearchQuery] = useState('');
  const [historySearchQuery, setHistorySearchQuery] = useState('');
  const [otherHistoryTab, setOtherHistoryTab] = useState<HistoryTab | null>(null);
  const [switchingHistory, setSwitchingHistory] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const historyListRef = useRef<HTMLDivElement>(null);
  const captureAnchorRef = useRef<() => ReviewScrollTarget['anchor']>(null);
  const restoreHistoryTop = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (restoreHistoryTop.current !== null && historyListRef.current) {
      historyListRef.current.scrollTop = restoreHistoryTop.current;
    }
    restoreHistoryTop.current = null;
  }, [otherHistoryTab]);
  const [isWindowFullScreen, setIsWindowFullScreen] = useState(false);
  const [browserReviewError, setBrowserReviewError] = useState<{
    message: string;
    source: ReviewSource;
  } | null>(null);
  const [codeEditingStore] = useState(createCodeEditingStore);
  useUnsavedCodeEditsGuard(codeEditingStore);
  const [loadingSectionIds, setLoadingSectionIds] = useState<ReadonlySet<string>>(() => new Set());
  const [openReviewSourceKind, setOpenReviewSourceKind] = useState<OpenReviewSourceKind | null>(
    null,
  );
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() =>
    Boolean(webPanel && window.innerWidth <= 720),
  );
  const reviewProjects = useReviewProjects(state?.root);
  const [terminalHelperInstalling, setTerminalHelperInstalling] = useState(false);
  const historyRequestRef = useRef(0);
  const historySourceRef = useRef<ReviewSource | null>(null);
  const loadingSectionKeysRef = useRef<Set<string>>(new Set());
  const programmaticScrollPathRef = useRef<string | null>(null);
  const programmaticScrollTimerRef = useRef<number | null>(null);
  const stateRef = useRef<RepositoryState | null>(null);
  const collapsedRef = useRef<Set<string>>(new Set());
  const expandedReviewKeysRef = useRef<Set<string>>(new Set());
  const preferencesRef = useRef<CodiffPreferences>(preferences);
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
  } = useReviewFileControls(useViewedFiles(), { onViewedChange: persistViewed });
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
      if (stateRef.current.source.type !== 'pull-request' && file.reviewFingerprint) {
        const change = reviewProgressChange(
          stateRef.current.root,
          file,
          next,
          reviewIdentity?.coverage?.hunkIds,
        );
        if (change) {
          void window.codiff.saveReviewProgress?.(change).catch(() => {});
        }
      }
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
    askCodex,
    createComment,
    deleteComment,
    discussionVersion,
    focusCommentId,
    focusCommentRequest,
    hasPendingReviewComments,
    pendingReviewComments,
    pullRequestReviewSubmitting,
    resetCommentFocus,
    reviewComments,
    reviewCommentsRef,
    savePendingComment,
    setReviewComments,
    submitPullRequestComment,
    submitPullRequestReview,
    updateActiveReviewCommentDraft,
    updateComment,
  } = useAppReviewComments({
    agentId: codiffConfig.settings.agentBackend,
    isReviewActionDisabled: isPullRequestReviewActionDisabled,
    onCommentFileChange: bumpItemVersion,
    reviewUrl: state?.source.type === 'pull-request' ? state.source.url : undefined,
    stateRef,
  });
  const collapseSidebar = useCallback(() => {
    setSidebarCollapsed(true);
  }, []);
  const sidebar = useResizableSidebar({
    collapseThreshold: SIDEBAR_COLLAPSE_THRESHOLD,
    minContentWidth: 360,
    onCollapse: collapseSidebar,
    onWidthCommit: writeSidebarWidth,
    readWidth: readSidebarWidth,
  });
  const {
    activeReviewCommandTargetRef,
    beginWalkthroughRequest,
    cancelWalkthroughRequest,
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
    stateRef,
  });
  const [hunkNavigation, setHunkNavigation] = useState<{
    direction: 1 | -1;
    request: number;
  } | null>(null);
  const showWhitespace = preferences.showWhitespace;
  const orderedFiles = useMemo(
    () => (state ? sortFiles(state.files, preferences.productionFirst ?? true) : []),
    [state, preferences.productionFirst],
  );
  const visibleFiles = useMemo(
    () =>
      orderedFiles.filter(
        (file) =>
          fuzzyMatches(file.path, fileSearchQuery) && fileHasVisibleDiff(file, showWhitespace),
      ),
    [fileSearchQuery, orderedFiles, showWhitespace],
  );
  const [hasDiffSearchQuery, setHasDiffSearchQuery] = useState(false);
  const [diffSearchRequest, setDiffSearchRequest] = useState<ReviewSearchRequest | null>(null);
  const openDiffSearch = useCallback(() => {
    setDiffSearchRequest((current) => ({ action: 'open', request: (current?.request ?? 0) + 1 }));
  }, []);
  const resetDiffSearch = useCallback(() => {
    setHasDiffSearchQuery(false);
    setDiffSearchRequest((current) => ({ action: 'close', request: (current?.request ?? 0) + 1 }));
  }, []);
  const handleDiffSearchStateChange = useCallback((nextState: SearchPanelState | undefined) => {
    setHasDiffSearchQuery(Boolean(nextState?.text.trim()));
    if (!nextState) {
      setDiffSearchRequest((current) => (current?.action === 'open' ? null : current));
    }
  }, []);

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
    [bumpItemVersion, setState],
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
            files: sortFiles(nextState.files, preferencesRef.current.productionFirst ?? true),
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
      setState,
      bumpItemVersion,
      getRepositoryState,
      refreshWalkthroughForState,
      setCollapsed,
      setReviewComments,
      setSelectedPath,
    ],
  );

  const scrollPathIntoReview = useCallback(
    (path: string, behavior: ReviewScrollBehavior, lineNumber?: number) => {
      setScrollTarget({ behavior, lineNumber, path, request: ++scrollRequest.current });
      programmaticScrollPathRef.current = path;
      if (programmaticScrollTimerRef.current != null) {
        window.clearTimeout(programmaticScrollTimerRef.current);
      }

      programmaticScrollTimerRef.current = window.setTimeout(() => {
        programmaticScrollPathRef.current = null;
        programmaticScrollTimerRef.current = null;
      }, 1200);
    },
    [],
  );

  const saveCurrentSourceSession = useCallback(() => {
    const currentState = stateRef.current;
    if (!currentState) {
      return;
    }

    saveSession(currentState, {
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
  }, [narrativeWalkthroughRef, reviewCommentsRef, saveSession, walkthroughErrorRef]);

  useEffect(() => {
    let canceled = false;

    const launchRequest = sourceRequestRef.current;
    let isCurrent = () => launchRequest === sourceRequestRef.current;
    const load = async () => {
      const reloadSelection = consumeReloadSelection();
      const nextLaunchOptions = initialLaunchOptions ?? (await window.codiff.getLaunchOptions());
      if (canceled) {
        return;
      }
      if (!initialLaunchOptions) {
        updateDesktop({ launchOptions: nextLaunchOptions });
      }

      void window.codiff
        .getTerminalHelperStatus()
        .catch(() => defaultTerminalHelperStatus)
        .then((status) => {
          if (!canceled) {
            updateDesktop({ terminalHelperStatus: status });
          }
        });

      const nextState = await getRepositoryState(
        getReloadSourceForLaunch(reloadSelection, nextLaunchOptions),
      );

      if (canceled || !isCurrent()) {
        return;
      }

      const orderedState = {
        ...nextState,
        files: sortFiles(nextState.files, preferencesRef.current.productionFirst ?? true),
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
      isCurrent = beginWalkthroughRequest();
      setHistory({ loading: true, needsLoad: false, source: nextHistorySource });
      const isCurrentHistory = () => !canceled && historyRequestRef.current === historyRequest;
      const loadHistory = () => {
        void window.codiff
          .getRepositoryHistory(HISTORY_PAGE_SIZE, nextHistorySource ?? undefined)
          .then((history) => {
            if (isCurrentHistory()) {
              setHistory({
                entries: history.entries,
                hasMore: history.entries.length >= HISTORY_PAGE_SIZE,
                limit: HISTORY_PAGE_SIZE,
              });
            }
          })
          .catch(() => {
            if (isCurrentHistory()) {
              setHistory({ hasMore: false });
            }
          })
          .finally(() => {
            if (isCurrentHistory()) {
              setHistory({ loading: false });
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
        !webPanel &&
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
      if (canceled || !isCurrent()) {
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
      if (canceled || !isCurrent()) {
        return;
      }

      setLoadError(getRepositoryLoadError(error));
      setWalkthroughLoading(false);
    });

    return () => {
      canceled = true;
    };
  }, [
    beginWalkthroughRequest,
    getRepositoryState,
    initialLaunchOptions,
    updateDesktop,
    setHistory,
    setState,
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
    webPanel,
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
          updateDesktop({ updateStatus: status });
        }
      })
      .catch(() => {});

    const unsubscribe = window.codiff.onUpdateStatusChanged((updateStatus) => {
      // A live notification takes precedence over the initial snapshot.
      canceled = true;
      updateDesktop({ updateStatus });
    });
    return () => {
      canceled = true;
      unsubscribe();
    };
  }, [updateDesktop]);

  useEffect(() => {
    let canceled = false;

    window.codiff
      .getGitIdentity()
      .then((identity) => {
        if (!canceled) {
          updateDesktop({ gitIdentity: identity });
        }
      })
      .catch(() => {
        if (!canceled) {
          updateDesktop({ gitIdentity: null });
        }
      });

    return () => {
      canceled = true;
    };
  }, [updateDesktop]);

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
    if (!state || !supportsDiffSearchContentPreload(state.source) || !hasDiffSearchQuery) {
      return;
    }
    // The query text doesn't affect the file contents. Keep reads alive as
    // the user types, and publish one batch instead of restarting the effect
    // (and re-sorting/re-searching the entire review) for every section.
    const sourceKey = getSourceKey(state.source);
    const generation = stateGenerationRef.current;
    const keys = loadingSectionKeysRef.current;
    const batch: Array<{ file: ChangedFile; key: string; section: DiffSection }> = [];
    for (const file of visibleFiles) {
      for (const section of file.sections) {
        if (!shouldPreloadSectionContentsForSearch(section)) {
          continue;
        }
        const key = `${state.root}:${sourceKey}:${section.id}`;
        if (!keys.has(key)) {
          keys.add(key);
          batch.push({ file, key, section });
        }
      }
      if (batch.length >= 12) {
        break;
      }
    }
    if (!batch.length) {
      return;
    }

    let canceled = false;
    let cursor = 0;
    const loaded = new Map<DiffSection, DiffSection>();
    const read = async () => {
      while (!canceled && cursor < batch.length) {
        const { file, section } = batch[cursor++];
        try {
          const result = await window.codiff.getDiffSectionContent({
            force: true,
            kind: section.kind,
            path: file.path,
            showWhitespace: preferences.showWhitespace,
            source: state.source,
          });
          loaded.set(section, result);
        } catch {
          loaded.set(section, getFailedSectionLoadState(section));
        }
      }
    };
    void Promise.all(Array.from({ length: Math.min(3, batch.length) }, read)).then(() => {
      if (canceled || generation !== stateGenerationRef.current) {
        return;
      }
      const paths = new Set(batch.map(({ file }) => file.path));
      setState((current) => {
        if (!current || current.root !== state.root || getSourceKey(current.source) !== sourceKey) {
          return current;
        }
        const files = current.files.map((file) =>
          paths.has(file.path)
            ? {
                ...file,
                sections: file.sections.map((section) => loaded.get(section) ?? section),
              }
            : file,
        );
        return { ...current, files };
      });
      setItemVersionByKey((current) => {
        const next = { ...current };
        for (const path of paths) {
          next[path] = (current[path] ?? 0) + 1;
        }
        return next;
      });
    });
    return () => {
      canceled = true;
      for (const { key } of batch) {
        keys.delete(key);
      }
    };
  }, [
    hasDiffSearchQuery,
    visibleFiles,
    preferences.showWhitespace,
    state,
    setState,
    setItemVersionByKey,
  ]);

  useEffect(() => {
    let canceled = false;

    void window.codiff.getFeatureFlags().then(
      (flags) => {
        if (!canceled) {
          setShareWalkthroughEnabled(flags.walkthroughSharing);
        }
      },
      () => {},
    );

    let configured = !!initialConfig;
    if (!initialConfig) {
      window.codiff.getConfig().then(
        (nextConfig) => {
          if (!canceled && !configured) {
            preferencesRef.current = nextConfig.settings;
            configure(nextConfig);
          }
        },
        () => {
          if (!canceled) {
            configure();
          }
        },
      );
    }

    const removeConfigListener = window.codiff.onConfigChanged((nextConfig) => {
      configured = true;
      const previousShowWhitespace = preferencesRef.current.showWhitespace;
      const nextPreferences = nextConfig.settings;
      preferencesRef.current = nextPreferences;
      configure(nextConfig);

      // The requested source wins over refreshing the old checkout.
      if (previousShowWhitespace === nextPreferences.showWhitespace || readPendingSource()) {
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
            files: sortFiles(nextState.files, preferencesRef.current.productionFirst ?? true),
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
          setReviewComments((current) => getRefreshedReviewComments(orderedState, current));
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
    readPendingSource,
    configure,
    setState,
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
  const hiddenDrafts = useMemo(
    () =>
      webPanel && state
        ? getPendingPullRequestReviewComments(reviewComments).filter((comment) =>
            isDraftHiddenFromDiff(state, comment),
          )
        : emptyReviewComments,
    [reviewComments, state, webPanel],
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
        sidebarModeRef.current === 'walkthrough' && narrativeWalkthroughRef.current != null,
    });
  }, [activeReviewCommandTargetRef, narrativeWalkthroughRef, sidebarModeRef]);

  const openSelectedFile = useCallback(() => {
    const target = getReviewCommandTarget();

    if (target) {
      openFile(target.file);
    }
  }, [getReviewCommandTarget, openFile]);

  const visibleSelectedPath =
    selectedPath && visibleFiles.some((file) => file.path === selectedPath)
      ? selectedPath
      : (visibleFiles[0]?.path ?? null);
  const justViewed = useRef<ChangedFile | null>(null);
  const lastOrder = useRef(preferences.productionFirst);
  useEffect(() => {
    if (lastOrder.current !== preferences.productionFirst) {
      lastOrder.current = preferences.productionFirst;
      const path = selectedPathRef.current;
      if (path && visibleFiles.some((file) => file.path === path)) {
        scrollPathIntoReview(path, 'instant');
      }
    }
  }, [preferences.productionFirst, visibleFiles, scrollPathIntoReview]);

  const shouldDeferHunkNavigation = useCallback(
    () => sidebarModeRef.current === 'walkthrough' && narrativeWalkthroughRef.current != null,
    [narrativeWalkthroughRef, sidebarModeRef],
  );
  const { closeCommandBar, commandBarVisible, shortcutsHelpVisible } = useAppKeyboardShortcuts({
    keymap: codiffConfig.keymap,
    navigateHunks: (direction) => {
      const file = justViewed.current;
      justViewed.current = null;
      if (
        direction === 1 &&
        file &&
        file.path === visibleSelectedPath &&
        visibleFiles.includes(file) &&
        viewedRef.current[file.path] === file.fingerprint
      ) {
        const path = nextUnviewedPath(visibleFiles, viewedRef.current, file.path);
        if (path) {
          setSelectedPath(path);
          scrollPathIntoReview(path, 'instant');
          return;
        }
      }
      navigateHunks(direction);
    },
    onFocusFileFilter: focusFileFilter,
    onOpenDiffSearch: openDiffSearch,
    onOpenSelectedFile: webPanel ? undefined : openSelectedFile,
    onToggleSidebar: toggleSidebar,
    onToggleViewed: () => {
      if (pendingSource) {
        return;
      }
      const walkthrough = shouldDeferHunkNavigation();
      const target = walkthrough ? getReviewCommandTarget() : null;
      const file = walkthrough
        ? target?.file
        : visibleFiles.find((file) => file.path === visibleSelectedPath);
      if (!file) {
        return;
      }
      const identity = target?.reviewIdentity ?? getFileReviewIdentity(file);
      const isViewed = isReviewIdentityViewed(viewedRef.current, identity);
      justViewed.current = !isViewed && !walkthrough ? file : null;
      toggleViewed(file, isViewed, identity);
      if (justViewed.current) {
        scrollPathIntoReview(file.path, 'instant');
      }
    },
    onToggleWordWrap: toggleWordWrap,
    shouldDeferHunkNavigation,
    sidebarCollapsed,
    web: webPanel,
  });

  useEffect(() => window.codiff.onFindInDiffs(openDiffSearch), [openDiffSearch]);

  const loadHistoryPage = useCallback(
    (source: ReviewSource | null, nextLimit: number) => {
      const request = historyRequestRef.current + 1;
      historyRequestRef.current = request;
      setHistory({ loading: true });
      window.codiff
        .getRepositoryHistory(nextLimit, source ?? undefined)
        .then((history) => {
          if (historyRequestRef.current !== request) {
            return;
          }

          setHistory({
            entries: history.entries,
            hasMore: history.entries.length >= nextLimit,
            limit: nextLimit,
          });
        })
        .catch(() => {
          if (historyRequestRef.current === request) {
            setHistory({ hasMore: false });
          }
        })
        .finally(() => {
          if (historyRequestRef.current === request) {
            setHistory({ loading: false });
          }
        });
    },
    [setHistory],
  );

  useEffect(() => {
    if (sidebarMode === 'history' && historyNeedsLoad && !pendingSource) {
      const timer = window.setTimeout(() => {
        setHistory({ needsLoad: false });
        loadHistoryPage(historySource, HISTORY_PAGE_SIZE);
      }, 0);
      return () => window.clearTimeout(timer);
    }
  }, [historyNeedsLoad, historySource, loadHistoryPage, pendingSource, sidebarMode, setHistory]);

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
      justViewed.current = null;
      setSelectedPath(path);
      scrollPathIntoReview(path, 'smooth');
    },
    [scrollPathIntoReview, setSelectedPath],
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
    return getRepositoryState(getRefreshSource(previousState.source))
      .then((nextState) => {
        if (sourceRequestRef.current !== request) {
          return;
        }

        const orderedState = {
          ...nextState,
          files: sortFiles(nextState.files, preferencesRef.current.productionFirst ?? true),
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
        setHistory({ needsLoad: false, source: nextHistorySource });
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
        return orderedState.source;
      })
      .catch((error: unknown) => {
        if (sourceRequestRef.current === request) {
          window.alert(`Could not refresh changes.\n\n${getRepositoryLoadError(error).message}`);
        }
        return undefined;
      });
  }, [
    bumpItemVersion,
    getRepositoryState,
    historyLimit,
    loadHistoryPage,
    mainModeRef,
    setHistory,
    setState,
    pendingSource,
    refreshWalkthroughForState,
    setCollapsed,
    setExpandedReviewKeys,
    setMainMode,
    setReviewComments,
    setSelectedPath,
    setViewed,
  ]);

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
        force = false,
        fromBrowser = false,
        historySwitch,
        throwOnError = false,
      }: {
        force?: boolean;
        fromBrowser?: boolean;
        historySwitch?: { from: HistoryTab; to: HistoryTab };
        throwOnError?: boolean;
      } = {},
    ): Promise<void> => {
      const currentState = stateRef.current;
      const sourceKey = getSourceKey(source);
      const currentDisplaySource = readPendingSource() ?? currentState?.source;
      setBrowserReviewError(null);
      setHistoryError(null);
      if (
        !force &&
        currentDisplaySource &&
        (getSourceKey(currentDisplaySource) === sourceKey ||
          (source.type === 'pull-request' &&
            currentDisplaySource.type === 'pull-request' &&
            source.url.toLowerCase() === currentDisplaySource.url.toLowerCase()))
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
      if (currentState) {
        setLoadError(null);
      }
      resetCommentFocus();
      setReloadDeltaPaths(new Set());
      resetDiffSearch();
      if (fromBrowser) {
        setFileSearchQuery('');
      }
      setScrollTarget(null);
      setMainMode('review');

      const loadSource = async (): Promise<RepositoryState> => {
        const { showWhitespace } = preferencesRef.current;
        const nextState = await getRepositoryState(source);
        return sourceRequestRef.current === request &&
          showWhitespace !== preferencesRef.current.showWhitespace
          ? loadSource()
          : nextState;
      };
      return loadSource()
        .then((nextState) => {
          if (sourceRequestRef.current !== request) {
            return;
          }

          const orderedState = {
            ...nextState,
            files: sortFiles(nextState.files, preferencesRef.current.productionFirst ?? true),
          };
          const session = readSession(orderedState);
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
          setLoadError(null);
          const targetHistory = historySwitch ? historySwitch.to.history.source : historySource;
          const nextHistorySource = getHistorySource(orderedState.source) ?? targetHistory;
          const resetHistory =
            nextHistorySource &&
            (nextHistorySource.type === 'pull-request' || targetHistory?.type === 'pull-request') &&
            (!targetHistory ||
              historySourceKey(targetHistory) !== historySourceKey(nextHistorySource));
          if (historySwitch || resetHistory) {
            // A response for the previous list must never overwrite the newly selected tab.
            historyRequestRef.current += 1;
            const restore = resetHistory ? undefined : historySwitch?.to;
            restoreHistoryTop.current = restore?.listTop ?? null;
            setOtherHistoryTab(historySwitch?.from ?? null);
            setHistorySearchQuery(restore?.query ?? '');
            if (historySwitch) {
              setFileSearchQuery(restore?.fileQuery ?? '');
            }
            setHistory(
              restore
                ? { ...restore.history, source: nextHistorySource }
                : {
                    entries: [],
                    hasMore: false,
                    limit: HISTORY_PAGE_SIZE,
                    loading: false,
                    needsLoad: true,
                    source: nextHistorySource,
                  },
            );
            if (restore?.anchor) {
              setScrollTarget({ anchor: restore.anchor, request: ++scrollRequest.current });
            }
          } else {
            if (nextHistorySource && nextHistorySource.type !== 'pull-request') {
              setOtherHistoryTab(null);
            }
            setHistory({ source: nextHistorySource });
          }
          setCollapsed(nextCollapsed);
          setExpandedReviewKeys(nextExpandedReviewKeys);
          setItemVersionByKey({});
          setReviewComments(
            session && (orderedState.savedDrafts || orderedState.source.type === 'pull-request')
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
          cancelWalkthroughRequest();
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
            if (historySwitch) {
              setHistoryError(getRepositoryLoadError(error).message);
              if (historySwitch.from.anchor) {
                setScrollTarget({
                  anchor: historySwitch.from.anchor,
                  request: ++scrollRequest.current,
                });
              }
            } else if (fromBrowser) {
              setBrowserReviewError({ message: getRepositoryLoadError(error).message, source });
            } else if (!throwOnError) {
              setLoadError(getRepositoryLoadError(error));
            }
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
      readPendingSource,
      setPendingSource,
      refreshWalkthroughForState,
      resetCommentFocus,
      resetDiffSearch,
      saveCurrentSourceSession,
      setHistory,
      setState,
      readSession,
      setCollapsed,
      setExpandedReviewKeys,
      setItemVersionByKey,
      setMainMode,
      setNarrativeWalkthrough,
      setReviewComments,
      setSelectedPath,
      setViewed,
      setWalkthroughError,
      cancelWalkthroughRequest,
      setWalkthroughUnread,
      sidebarModeRef,
      updateActiveReviewCommentDraft,
      updateComment,
    ],
  );

  const historyPR =
    historySource?.type === 'pull-request'
      ? historySource
      : otherHistoryTab?.history.source?.type === 'pull-request'
        ? otherHistoryTab.history.source
        : null;

  const switchHistory = async () => {
    if (!state || !historyPR || switchingHistory || readPendingSource()) {
      return;
    }
    const request = sourceRequestRef.current;
    const from: HistoryTab = {
      anchor: captureAnchorRef.current?.(),
      fileQuery: fileSearchQuery,
      history: {
        entries: historyEntries,
        hasMore: historyHasMore,
        limit: historyLimit,
        loading: false,
        needsLoad: historyNeedsLoad || (historyLoading && !historyEntries.length),
        source: historySource,
      },
      listTop: historyListRef.current?.scrollTop ?? 0,
      query: historySearchQuery,
      selection: state.source,
    };
    setHistoryError(null);
    setSwitchingHistory(true);
    try {
      let to = otherHistoryTab;
      if (historySource?.type === 'pull-request') {
        // Read HEAD each time. The checkout may have advanced while the PR was open.
        const limit = to?.history.limit ?? HISTORY_PAGE_SIZE;
        const { entries } = await window.codiff.getRepositoryHistory(limit);
        if (request !== sourceRequestRef.current) {
          return;
        }
        const previous = to?.selection;
        const resume =
          previous?.type === 'working-tree' ||
          (previous?.type === 'commit' && entries.some((entry) => entry.ref === previous.ref));
        to = {
          anchor: resume ? to?.anchor : undefined,
          fileQuery: to?.fileQuery ?? '',
          history: {
            entries,
            hasMore: entries.length >= limit,
            limit,
            loading: false,
            needsLoad: false,
            source: null,
          },
          listTop: resume && to ? to.listTop : 0,
          query: to?.query ?? '',
          selection: resume
            ? previous
            : entries.length
              ? { ref: entries[0].ref, type: 'commit' }
              : { type: 'working-tree' },
        };
      }
      if (to) {
        await selectSource(to.selection, {
          force: true,
          historySwitch: { from, to },
        });
      }
    } catch (error) {
      if (request === sourceRequestRef.current) {
        setHistoryError(getRepositoryLoadError(error).message);
      }
    } finally {
      setSwitchingHistory(false);
    }
  };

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
      if (mode === 'pull-requests' || (webPanel && mode === 'history')) {
        expandSidebar();
      }
      changeSidebarMode(mode);
    },
    [changeSidebarMode, expandSidebar, webPanel],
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
      .then((status) => updateDesktop({ terminalHelperStatus: status }))
      .catch(() => {
        updateDesktop({ terminalHelperStatus: defaultTerminalHelperStatus });
      })
      .finally(() => {
        setTerminalHelperInstalling(false);
      });
  }, [updateDesktop]);

  const installAgentSkill = useCallback(() => {
    setAgentSkillInstalling(true);
    window.codiff
      .installAgentSkill()
      .then((status) => updateDesktop({ agentSkillStatus: status }))
      .catch(() => {
        updateDesktop({ agentSkillStatus: defaultAgentSkillStatus });
      })
      .finally(() => {
        setAgentSkillInstalling(false);
      });
  }, [updateDesktop]);

  const activeAgentBackend = codiffConfig.settings.agentBackend;
  useEffect(() => {
    let canceled = false;
    void window.codiff
      .getAgentSkillStatus()
      .catch(() => defaultAgentSkillStatus)
      .then((status) => {
        if (!canceled) {
          updateDesktop({ agentSkillStatus: status });
        }
      });
    return () => {
      canceled = true;
    };
  }, [activeAgentBackend, updateDesktop]);
  const unavailableAgent = walkthroughError?.code && unavailableAgentByCode[walkthroughError.code];
  const showAgentUnavailablePanel =
    sidebarMode === 'walkthrough' &&
    !narrativeWalkthrough &&
    !walkthroughLoading &&
    unavailableAgent;
  const [commitBusy, setCommitBusy] = useState(false);
  const reviewNavigation = useMemo(
    () => ({ ...narrativeNavigation, enterCommit: openCommitView }),
    [narrativeNavigation, openCommitView],
  );
  const workspace = useInboxWorkspace({
    commitPanel:
      showPlainCommitView && state
        ? (active, notify) => (
            <CommitView
              branch={state.branch}
              draft={narrativeNavigation}
              key={state.root}
              model={plainCommitModel}
              onCommit={async (request) => {
                setCommitBusy(true);
                const generation = sourceRequestRef.current;
                try {
                  const result = await commitWalkthrough(request);
                  if (result.status === 'committed' && generation === sourceRequestRef.current) {
                    closeCommitView();
                    if (!request.amendHead) {
                      narrativeNavigation.setCommitSubject('');
                      narrativeNavigation.setCommitBody('');
                    }
                    notify(
                      (request.amendHead ? 'Amended ' : 'Committed ') + result.hash.slice(0, 8),
                    );
                    await refreshRepository();
                  }
                  return result;
                } finally {
                  setCommitBusy(false);
                }
              }}
              onCommitOutput={subscribeToCommitOutput}
              onUpdateMessage={updateWalkthroughCommitMessage}
              panel={{
                active,
                getPreviousCommit: window.codiff.getPreviousCommit,
                render: (content, busy, amendHead) => (
                  <div hidden={!active}>
                    <Sheet
                      busy={busy || !active}
                      close={closeCommitView}
                      kind="ib-commit-panel"
                      side
                      title={amendHead ? 'Amend ' + amendHead.slice(0, 8) : 'Commit'}
                    >
                      {content}
                    </Sheet>
                  </div>
                ),
              }}
            />
          )
        : undefined,
    config: codiffConfig,
    fullscreen: isWindowFullScreen,
    launch: !!launchOptions.inbox,
    launchPath: state?.launchPath,
    onLocate: (item, finding) => {
      // Opening from Inbox can finish before React renders the new review.
      const review = stateRef.current;
      const pr = currentPR(review?.source);
      if (!review || !pr || pr.id.toLowerCase() !== item.id.toLowerCase() || !finding.path) {
        return false;
      }
      const path = finding.path.replace(/^\.\//, '');
      const file =
        review.files.find((file) => file.path === path) ??
        review.files.find((file) => file.oldPath === path);
      if (!file || !fileHasVisibleDiff(file, preferencesRef.current.showWhitespace)) {
        return false;
      }
      resetDiffSearch();
      setFileSearchQuery('');
      setSidebarMode('tree');
      setMainMode('review');
      toggleCollapsed(file, true);
      setSelectedPath(file.path);
      scrollPathIntoReview(
        file.path,
        'instant',
        pr.headSha === item.headSha ? finding.line : undefined,
      );
      return true;
    },
    onOpen: async (url) => {
      await selectSource(
        { type: 'pull-request', url },
        { force: true, fromBrowser: true, throwOnError: true },
      );
      if (sidebarMode !== 'walkthrough') {
        setSidebarMode('tree');
      }
    },
    onRefresh: refreshRepository,
    review: {
      discard: deleteComment,
      discussionKey: `${state?.generatedAt}:${discussionVersion}`,
      draftScope: state?.draftScope,
      edit: savePendingComment,
      pending: pendingReviewComments,
      resolve: (ids) => {
        if (stateRef.current?.source !== state?.source) {
          return;
        }
        setReviewComments((comments) =>
          comments.filter((comment) => !comment.isReadOnly || !ids.has(comment.id)),
        );
      },
      status: state?.source.type === 'pull-request' ? state.source.reviewStatus : undefined,
      submit: submitPullRequestReview,
      submitting: pullRequestReviewSubmitting != null,
    },
    sidebar,
    source: pendingSource ?? state?.source,
  });
  const refreshWorkspace = workspace.visible ? workspace.refresh : refreshRepository;
  useEffect(() => window.codiff.onRefreshRequest(refreshWorkspace), [refreshWorkspace]);

  const markInitialContentReady = useInitialWindowReveal(
    configLoaded &&
      Boolean(
        workspace.controls ||
        loadError ||
        (state &&
          (state.files.length === 0 ||
            visibleFiles.length === 0 ||
            showAgentUnavailablePanel ||
            showNarrativeWalkthrough)),
      ),
  );
  const agentLabel = getAgentLabel(activeAgentBackend);
  const agentSkillLabel = `${agentLabel} Skill`;

  const startupBar = workspace.controls && (
    <div
      className={'app-shell ib-fallback' + (isWindowFullScreen ? ' window-fullscreen' : '')}
      inert={workspace.visible}
    >
      <ReviewTopBar actions={workspace.toolbar} workspaceControls={workspace.controls} />
    </div>
  );

  if (loadError) {
    const showFirstRun =
      loadError.kind === 'not-a-repository' &&
      !launchOptions.repositoryPathProvided &&
      !terminalHelperStatus.installed;

    return (
      <>
        {startupBar}
        <main className="empty-state" inert={workspace.visible}>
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
              <RepositoryLoadErrorPanel
                error={loadError}
                onOpen={(url) => selectSource({ provider: 'github', type: 'pull-request', url })}
              />
            )}
          </div>
        </main>
        {workspace.view}
      </>
    );
  }

  if (!state || !configLoaded) {
    return (
      <>
        {startupBar}
        <main
          className={`loading${launchOptions.walkthrough ? ' codex' : ' pulse'}`}
          inert={workspace.visible}
        >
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
        {workspace.view}
      </>
    );
  }

  const isPullRequest = state.source.type === 'pull-request';
  const reviewedBase = state.source.type === 'pull-request' ? state.source.baseSha : undefined;
  const reviewedHead = state.source.type === 'pull-request' ? state.source.headSha : undefined;
  const isSwitchingSource = pendingSource != null;

  const reviewHeader = isSwitchingSource ? null : workspace.reviewHeader;
  const source = pendingSource ?? state.source;
  const repository = reviewHeader?.repository ?? state.root;
  const baseRef =
    source.type === 'pull-request' ? (reviewHeader?.baseRef ?? source.baseRef) : undefined;
  const branch = source.type === 'pull-request' ? baseRef : state.branch;
  const sourceLabel = source.type === 'working-tree' ? 'Local changes' : getSourceLabel(source);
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
    agentId: activeAgentBackend,
    agentLabel,
    codeEditingStore,
    codeQualityFindings: state.codeQualityFindings,
    collapsed,
    comments: visibleReviewComments,
    commitMetadata,
    compactSourceDescription: !!reviewHeader,
    diffLineHeight,
    diffStyle,
    diffView: preferences.diffView,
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
    onAskCodex: askCodex,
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
    onOpenFile: webPanel ? undefined : openFile,
    onReady: markInitialContentReady,
    onRefreshMarkdown: webPanel ? undefined : refreshMarkdownFile,
    onSaveCommentEdit: updateComment,
    onSearchStateChange: handleDiffSearchStateChange,
    onSelectPathFromScroll: updateSelectedPathFromScroll,
    onSubmitComment: submitPullRequestComment,
    onToggleCollapsed: toggleCollapsed,
    onToggleViewed: toggleViewed,
    onUpdateComment: updateComment,
    renderMarkdownAs: preferences.renderMarkdownAs,
    searchRequest: diffSearchRequest,
    showWhitespace,
    source: state.source,
    sourceDescriptionActions:
      isPullRequest && !workspace.reviewHeader ? (
        <PullRequestReviewButtons
          disabled={pullRequestReviewSubmitting != null}
          draftScope={state.draftScope}
          hasPendingComments={hasPendingReviewComments}
          key={state.draftScope}
          onSubmitReview={submitPullRequestReview}
          reviewedBase={reviewedBase}
          reviewedHead={reviewedHead}
          reviewStatus={
            state.source.type === 'pull-request' ? state.source.reviewStatus : undefined
          }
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
        onActiveBlockChange={onActiveBlockChange}
        reviewProps={commonReviewProps}
        scrollTarget={blockScrollTarget}
      />
    );
  };
  const reviewModes = (
    [
      {
        icon: <PathIcon aria-hidden size={14} weight="bold" />,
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
    ] satisfies ReadonlyArray<ReviewModeItem<typeof sidebarMode>>
  ).filter((mode) => !webPanel || mode.value !== 'pull-requests');

  const reviewShell = (
    <div
      className={`app-shell${sidebarCollapsed ? ' sidebar-collapsed' : ''}${
        commandBarVisible ? ' command-bar-open' : ''
      }${isWindowFullScreen ? ' window-fullscreen' : ''}`}
      data-web-panel={webPanel || undefined}
      inert={workspace.visible}
      style={{
        ...getCodeThemeStyle(codiffConfig.codeTheme),
        gridTemplateColumns: sidebarCollapsed ? undefined : sidebar.gridTemplateColumns,
      }}
    >
      <div aria-hidden className="window-drag-region" />
      <ReviewTopBar
        actions={
          <>
            {reviewHeader?.actions}
            {!webPanel &&
              !isSwitchingSource &&
              source.type === 'working-tree' &&
              state.files.length > 0 && (
                <Button
                  aria-expanded={showPlainCommitView}
                  className="review-commit-button"
                  disabled={commitBusy}
                  onClick={showPlainCommitView ? closeCommitView : openCommitView}
                >
                  Commit
                </Button>
              )}
            {!isSwitchingSource && window.codiff.sendFeedback && (
              <SendCommentsButton
                disabled={!pendingReviewComments.some((c) => c.feedback?.body !== c.body)}
                send={async () => {
                  const comments = getPendingPullRequestReviewComments(
                    reviewCommentsRef.current,
                    activeReviewCommentDraftRef.current,
                  ).filter((c) => c.feedback?.body !== c.body);
                  if (!comments.length) {
                    return;
                  }
                  const versions = comments.map(({ body, id }) => ({ body, id }));
                  const markdown = buildReviewCommentsMarkdown(
                    orderedFiles,
                    comments,
                    showWhitespace,
                    preferences.reviewCommentsPrefix,
                  );
                  const status = await window.codiff.sendFeedback!(markdown, versions);
                  if (stateRef.current?.draftScope === state.draftScope) {
                    const sent = new Map(versions.map(({ body, id }) => [id, { body, status }]));
                    setReviewComments((current) =>
                      current.map((c) => (sent.has(c.id) ? { ...c, feedback: sent.get(c.id) } : c)),
                    );
                    for (const path of new Set(comments.map((c) => c.filePath))) {
                      bumpItemVersion(path);
                    }
                  }
                  return status;
                }}
              />
            )}
            <CopyCommentsButton
              comments={isSwitchingSource ? emptyReviewComments : reviewComments}
              files={orderedFiles}
              reviewCommentsPrefix={preferences.reviewCommentsPrefix}
              showWhitespace={showWhitespace}
            />
            {workspace.toolbar}
          </>
        }
        mode={sidebarMode}
        modes={sidebarCollapsed ? reviewModes : undefined}
        onModeChange={(mode) => {
          if (!webPanel) {
            expandSidebar();
          }
          changeReviewMode(mode);
        }}
        onToggleSidebar={toggleSidebar}
        repository={
          <div className="ib ib-row review-source-title">
            {reviewHeader?.title ??
              (source.type === 'pull-request' ? (
                <ReviewSourceLink label={sourceLabel} url={source.url} />
              ) : (
                <span className="ib-title ib-ellipsis" title={state.root}>
                  {sourceLabel}
                </span>
              ))}
          </div>
        }
        sidebarCollapsed={sidebarCollapsed}
        sourceMenu={
          webPanel ? null : (
            <OpenReviewSourceMenu
              onOpen={showOpenReviewSourceDialog}
              onOpenFolder={openRepositoryFolder}
            />
          )
        }
        toggleTitle={`${sidebarCollapsed ? 'Expand' : 'Collapse'} sidebar (${getShortcutLabel(
          codiffConfig.keymap,
          'toggleSidebar',
        )})`}
        workspaceControls={workspace.controls}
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
      <KeyboardShortcutsHelp
        keymap={codiffConfig.keymap}
        visible={shortcutsHelpVisible}
        walkthrough={showNarrativeWalkthrough}
        web={webPanel}
      />
      <aside className="squircle sidebar">
        {!sidebarCollapsed && (
          <ReviewNavigation
            baseRef={baseRef}
            branch={branch}
            mode={sidebarMode}
            modes={reviewModes}
            onModeChange={changeReviewMode}
            repository={repository}
          />
        )}
        {sidebarMode === 'pull-requests' ? null : (
          <Sidebar
            commitFiles={state.files}
            currentSource={pendingSource ?? state.source}
            files={visibleFiles}
            findings={workspace.findings}
            historyEntries={historyEntries}
            historyHasMore={historyHasMore}
            historyListRef={historyListRef}
            historyLoading={historyLoading}
            historySource={historySource}
            historyTabs={
              !webPanel && historyPR
                ? {
                    disabled: switchingHistory || isSwitchingSource,
                    error: historyError,
                    onSwitch: switchHistory,
                    pullRequest: historyPR,
                  }
                : undefined
            }
            keymap={codiffConfig.keymap}
            mode={sidebarMode}
            narrativeNavigation={reviewNavigation}
            narrativeWalkthrough={narrativeWalkthrough}
            nextUnviewed={nextUnviewedPath(visibleFiles, viewed, visibleSelectedPath)}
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
            onSort={window.codiff.setProductionFirst ?? workspace.setProductionFirst}
            productionFirst={preferences.productionFirst ?? true}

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
              window.codiff.applyUpdate().then(
                (updateStatus) => updateDesktop({ updateStatus }),
                () => {},
              );
            }}
            onDismiss={() => {
              window.codiff.dismissUpdate().then(
                (updateStatus) => updateDesktop({ updateStatus }),
                () => {},
              );
            }}
            status={updateStatus}
          />
        ) : null}
      </aside>
      <div aria-hidden className="sidebar-resizer" onPointerDown={sidebar.resizeSidebar} />
      <main className="review">
        {!isSwitchingSource && reviewedHead && (
          <EarlierReviewDrafts
            comments={getPendingPullRequestReviewComments(reviewComments).filter((comment) =>
              isDraftFromEarlierRevision(comment, reviewedHead, reviewedBase),
            )}
            onDiscard={deleteComment}
          />
        )}
        {!isSwitchingSource && (
          <EarlierReviewDrafts
            comments={hiddenDrafts}
            description="These comments no longer match a line in the diff. Send includes only new or edited comments."
            onDiscard={deleteComment}
          />
        )}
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
        ) : showNarrativeWalkthrough && narrativeWalkthrough ? (
          <NarrativeWalkthroughView
            allowCommit={!webPanel}
            files={state.files}
            keymap={codiffConfig.keymap}
            navigation={reviewNavigation}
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
              compactSourceDescription={commonReviewProps.compactSourceDescription}
              descriptionAssetUrls={state.descriptionAssetUrls}
              key={state.source.url}
              keymap={codiffConfig.keymap}
              source={state.source}
            />
            <p>
              {state.files.length === 0
                ? getEmptySourceTitle(state.source)
                : fileSearchQuery
                  ? 'No matching files'
                  : 'Whitespace-only changes hidden'}
            </p>
          </div>
        ) : state.files.length === 0 ? (
          <div className="empty-state">
            <div className="empty-panel squircle">
              <strong>{getEmptySourceTitle(state.source)}</strong>
              {emptySourceDetail.kind === 'path' ? (
                <Path inline path={emptySourceDetail.path} />
              ) : (
                <span>{emptySourceDetail.text}</span>
              )}
              {state.source.type === 'working-tree' && (
                <div className="ib-row empty-review-actions">
                  <Button
                    disabled={!historyEntries.length}
                    onClick={() => selectSource({ ref: historyEntries[0].ref, type: 'commit' })}
                  >
                    Latest commit
                  </Button>
                  {!webPanel && (
                    <Button
                      onClick={() => {
                        expandSidebar();
                        changeSidebarMode('pull-requests');
                      }}
                    >
                      Browse {reviewProjects.project?.provider === 'gitlab' ? 'MRs' : 'PRs'}
                    </Button>
                  )}
                </div>
              )}
            </div>
          </div>
        ) : visibleFiles.length === 0 ? (
          <div className="empty-state">
            <div className="empty-panel squircle">
              <strong>No matching files</strong>
              <span>
                {fileSearchQuery ||
                  (showWhitespace ? state.root : 'Whitespace-only changes hidden')}
              </span>
            </div>
          </div>
        ) : (
          <ReviewCodeView
            {...commonReviewProps}
            captureAnchorRef={captureAnchorRef}
            files={visibleFiles}
            scrollTarget={scrollTarget}
            selectedPath={visibleSelectedPath}
            walkthroughNotes={emptyWalkthroughNotes}
          />
        )}
      </main>
    </div>
  );
  return (
    <>
      {reviewShell}
      {workspace.view}
    </>
  );
}
