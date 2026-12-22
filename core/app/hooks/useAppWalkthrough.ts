import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { SidebarMode, WalkthroughError } from '../../lib/app-types.ts';
import { buildCommitModel, buildGenericCommitModel } from '../../lib/narrative-walkthrough.ts';
import {
  createReviewCommandTarget,
  type ReviewCommandTarget,
} from '../../lib/review-command-target.ts';
import { getSourceKey } from '../../lib/source.ts';
import type {
  ChangedFile,
  CodiffPreferences,
  NarrativeWalkthrough,
  NarrativeWalkthroughRequestOptions,
  RepositoryState,
  SharedWalkthroughSnapshot,
  WalkthroughCommitMessageRequest,
  WalkthroughCommitRequest,
  WalkthroughProgressEvent,
} from '../../types.ts';
import type { WalkthroughReviewTarget } from '../components/walkthrough/NarrativeWalkthroughView.tsx';
import { useNarrativeNavigation } from '../components/walkthrough/useNarrativeNavigation.ts';
import { nextWalkthroughResponseLabelIndex } from '../components/walkthrough/WalkthroughProgress.tsx';
import { useReviewWalkthrough } from '../data/useReviewData.ts';

type MainMode = 'commit' | 'review';

type UseAppWalkthroughOptions = {
  preferencesRef: RefObject<CodiffPreferences>;
  state: RepositoryState | null;
  stateRef: RefObject<RepositoryState | null>;
};

const emptyFiles: ReadonlyArray<ChangedFile> = [];

export function useAppWalkthrough({ preferencesRef, state, stateRef }: UseAppWalkthroughOptions) {
  const [mainMode, setMainMode] = useState<MainMode>('review');
  const {
    narrativeWalkthrough,
    setNarrativeWalkthrough,
    setShareWalkthroughEnabled,
    setWalkthroughError,
    setWalkthroughFileError,
    setWalkthroughLoading,
    shareWalkthroughEnabled,
    walkthroughError,
    walkthroughFileError,
    walkthroughLoading,
  } = useReviewWalkthrough();
  const [sidebarMode, setSidebarMode] = useState<SidebarMode>('tree');
  const [walkthroughProgress, setWalkthroughProgress] = useState<{
    phase: WalkthroughProgressEvent['phase'] | null;
    responseLabelIndex: number;
    stageRevision: number;
  }>({ phase: null, responseLabelIndex: -1, stageRevision: 0 });
  const [walkthroughSharing, setWalkthroughSharing] = useState(false);
  const [walkthroughUnread, setWalkthroughUnread] = useState(false);
  const activeReviewCommandTargetRef = useRef<ReviewCommandTarget | null>(null);
  const mainModeRef = useRef<MainMode>('review');
  const narrativeWalkthroughRef = useRef<NarrativeWalkthrough | null>(null);
  const sidebarModeRef = useRef<SidebarMode>('tree');
  const walkthroughErrorRef = useRef<WalkthroughError | null>(null);
  const walkthroughRequestRef = useRef(0);
  const navigationResetKey = state ? `${state.root}:${getSourceKey(state.source)}` : '';
  const narrativeNavigation = useNarrativeNavigation(
    narrativeWalkthrough,
    state?.files ?? emptyFiles,
    navigationResetKey,
  );

  useEffect(() => {
    mainModeRef.current = mainMode;
  }, [mainMode]);

  useEffect(() => {
    sidebarModeRef.current = sidebarMode;
  }, [sidebarMode]);

  useEffect(() => {
    narrativeWalkthroughRef.current = narrativeWalkthrough;
  }, [narrativeWalkthrough]);

  useEffect(() => {
    walkthroughErrorRef.current = walkthroughError;
  }, [walkthroughError]);

  useEffect(() => {
    activeReviewCommandTargetRef.current = null;
  }, [navigationResetKey]);

  useEffect(
    () =>
      window.codiff.onWalkthroughProgress((progress) => {
        setWalkthroughProgress((current) =>
          current.phase === progress.phase
            ? current
            : {
                phase: progress.phase,
                responseLabelIndex: current.responseLabelIndex,
                stageRevision: current.stageRevision + 1,
              },
        );
      }),
    [],
  );

  // The same diff can be published many times while its walkthrough is generating.
  // Only a replacement request, a source switch or changed files invalidate it.
  const beginWalkthroughRequest = useCallback(() => {
    const request = ++walkthroughRequestRef.current;
    return () => walkthroughRequestRef.current === request;
  }, []);

  const cancelWalkthroughRequest = useCallback(() => {
    walkthroughRequestRef.current += 1;
    setWalkthroughLoading(false);
  }, [setWalkthroughLoading]);

  const startWalkthroughLoading = useCallback(() => {
    setWalkthroughProgress((current) => ({
      phase: null,
      responseLabelIndex: nextWalkthroughResponseLabelIndex(current.responseLabelIndex),
      stageRevision: current.stageRevision + 1,
    }));
    setWalkthroughLoading(true);
  }, [setWalkthroughLoading]);

  const commitWalkthrough = useCallback(
    (request: WalkthroughCommitRequest) =>
      window.codiff.createWalkthroughCommit({
        ...request,
        source: stateRef.current?.source ?? request.source,
      }),
    [stateRef],
  );

  const subscribeToCommitOutput = useCallback(
    (callback: (chunk: string) => void) => window.codiff.onWalkthroughCommitOutput(callback),
    [],
  );

  const updateWalkthroughCommitMessage = useCallback(
    (request: WalkthroughCommitMessageRequest) =>
      window.codiff.updateWalkthroughCommitMessage({
        ...request,
        source: stateRef.current?.source ?? request.source,
      }),
    [stateRef],
  );

  const loadNarrativeWalkthrough = useCallback(
    (source: RepositoryState['source'], options?: NarrativeWalkthroughRequestOptions) => {
      const isCurrentRequest = beginWalkthroughRequest();
      startWalkthroughLoading();
      setWalkthroughError(null);
      window.codiff
        .getNarrativeWalkthrough(source, options)
        .then((result) => {
          if (!isCurrentRequest()) {
            return;
          }

          if (result.status === 'ready') {
            setNarrativeWalkthrough(result.walkthrough);
            if (sidebarModeRef.current === 'walkthrough') {
              setSidebarMode('walkthrough');
            } else {
              setWalkthroughUnread(true);
            }
          } else {
            setWalkthroughError(result);
          }
        })
        .catch((error: unknown) => {
          if (!isCurrentRequest()) {
            return;
          }

          setWalkthroughError({
            reason: error instanceof Error ? error.message : String(error),
            status: 'unavailable',
          });
        })
        .finally(() => {
          if (isCurrentRequest()) {
            setWalkthroughLoading(false);
          }
        });
    },
    [
      beginWalkthroughRequest,
      startWalkthroughLoading,
      setNarrativeWalkthrough,
      setWalkthroughError,
      setWalkthroughLoading,
    ],
  );

  const refreshWalkthroughForState = useCallback(
    (
      nextState: RepositoryState,
      previousWalkthrough: NarrativeWalkthrough | null = narrativeWalkthroughRef.current,
    ) => {
      cancelWalkthroughRequest();
      if (sidebarModeRef.current !== 'walkthrough' && previousWalkthrough == null) {
        return;
      }

      setNarrativeWalkthrough(null);
      setWalkthroughError(null);
      if (nextState.files.length === 0) {
        return;
      }

      loadNarrativeWalkthrough(nextState.source, {
        force: true,
        previousWalkthrough: previousWalkthrough ?? undefined,
      });
    },
    [
      cancelWalkthroughRequest,
      loadNarrativeWalkthrough,
      setNarrativeWalkthrough,
      setWalkthroughError,
    ],
  );

  const changeSidebarMode = useCallback(
    (mode: SidebarMode) => {
      if (mode !== 'walkthrough') {
        setSidebarMode(mode);
        return;
      }

      setSidebarMode('walkthrough');
      setWalkthroughUnread(false);
      const errorStillApplies =
        walkthroughError && !walkthroughError.code && !walkthroughError.agentId;
      if (narrativeWalkthrough || errorStillApplies || walkthroughLoading || !state) {
        return;
      }
      if (state.files.length === 0) {
        setNarrativeWalkthrough(null);
        setWalkthroughError(null);
        setWalkthroughLoading(false);
        return;
      }

      loadNarrativeWalkthrough(state.source);
    },
    [
      loadNarrativeWalkthrough,
      narrativeWalkthrough,
      state,
      walkthroughError,
      walkthroughLoading,
      setNarrativeWalkthrough,
      setWalkthroughError,
      setWalkthroughLoading,
    ],
  );

  const openCommitView = useCallback(() => {
    const currentState = stateRef.current;
    if (
      !currentState ||
      currentState.source.type !== 'working-tree' ||
      currentState.files.length === 0
    ) {
      return;
    }
    setMainMode('commit');
  }, [stateRef]);

  const closeCommitView = useCallback(() => {
    setMainMode('review');
  }, []);

  const updateActiveWalkthroughReviewTarget = useCallback(
    (target: WalkthroughReviewTarget | null) => {
      const currentState = stateRef.current;
      activeReviewCommandTargetRef.current =
        target && currentState
          ? createReviewCommandTarget(currentState.source, target.file, target.reviewIdentity)
          : null;
    },
    [stateRef],
  );

  const shareWalkthrough = useCallback(() => {
    const currentState = stateRef.current;
    const currentWalkthrough = narrativeWalkthroughRef.current;
    if (!shareWalkthroughEnabled || !currentState || !currentWalkthrough || walkthroughSharing) {
      return;
    }

    const snapshot: SharedWalkthroughSnapshot = {
      branch: currentState.branch,
      codeQualityFindings: currentState.codeQualityFindings,
      codiffVersion: 'dev',
      exportedAt: new Date().toISOString(),
      files: currentState.files,
      kind: 'codiff-walkthrough-share',
      preferences: {
        codeFontFamily: preferencesRef.current.codeFontFamily,
        codeFontSize: preferencesRef.current.codeFontSize,
        diffStyle: preferencesRef.current.diffStyle,
        showWhitespace: preferencesRef.current.showWhitespace,
        theme: preferencesRef.current.theme,
        wordWrap: preferencesRef.current.wordWrap,
      },
      repository: {
        root: currentState.root,
        source: currentState.source,
        title:
          currentState.source.type === 'commit' ? currentState.commitMetadata?.subject : undefined,
      },
      reviewComments: currentState.reviewComments,
      version: 1,
      walkthrough: currentWalkthrough,
    };

    setWalkthroughSharing(true);
    void window.codiff
      .shareWalkthrough(snapshot)
      .then((result) => {
        if (result.status === 'failed') {
          window.alert(result.reason);
        }
      })
      .catch((error: unknown) => {
        window.alert(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        setWalkthroughSharing(false);
      });
  }, [preferencesRef, shareWalkthroughEnabled, stateRef, walkthroughSharing]);

  const plainCommitModel = useMemo(
    () =>
      narrativeNavigation.walkthroughView
        ? buildCommitModel(narrativeNavigation.walkthroughView, state?.files ?? emptyFiles)
        : buildGenericCommitModel(state?.files ?? emptyFiles),
    [narrativeNavigation.walkthroughView, state?.files],
  );
  const showPlainCommitView =
    mainMode === 'commit' && state?.source.type === 'working-tree' && state.files.length > 0;

  return {
    activeReviewCommandTargetRef,
    beginWalkthroughRequest,
    cancelWalkthroughRequest,
    changeSidebarMode,
    closeCommitView,
    commitWalkthrough,
    enabledShareWalkthrough: shareWalkthroughEnabled ? shareWalkthrough : undefined,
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
    showNarrativeWalkthrough: narrativeWalkthrough != null && sidebarMode === 'walkthrough',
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
  };
}
