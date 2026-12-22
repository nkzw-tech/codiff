import { useCallback, useMemo, type SetStateAction } from 'react';
import { type EntityOf, useView, view } from 'react-fate';
import type { CodiffConfig } from '../../config/types.ts';
import type { ReviewComment, SourceSession, WalkthroughError } from '../../lib/app-types.ts';
import type { NarrativeWalkthrough, RepositoryState, ReviewSource } from '../../types.ts';
import type { WalkthroughFileError } from '../components/WalkthroughFileError.tsx';
import { type CodiffClient, useCodiffClient } from './client.ts';
import { type DesktopStatus, type HistoryState, reviewSessionId } from './review.ts';

type RecordOf<Name extends string> = EntityOf<CodiffClient, Name>;

const DesktopView = view<RecordOf<'Desktop'>>()({
  agentSkillStatus: true,
  gitIdentity: true,
  launchOptions: true,
  terminalHelperStatus: true,
  updateStatus: true,
});
const ConfigView = view<RecordOf<'Preferences'>>()({
  codeTheme: true,
  keymap: true,
  loaded: true,
  settings: true,
});
export function useDesktopData() {
  const client = useCodiffClient();
  const status = useView(DesktopView, client.ref('Desktop', 'main', DesktopView));
  const { codeTheme, keymap, loaded, settings } = useView(
    ConfigView,
    client.ref('Preferences', 'main', ConfigView),
  );
  const updateDesktop = useCallback(
    (input: Partial<DesktopStatus>) => {
      void client.mutations.desktop.status({ input });
    },
    [client],
  );
  const configure = useCallback(
    (config?: CodiffConfig) => {
      void client.mutations.desktop.configure({ input: config ? { config } : {} });
    },
    [client],
  );
  return {
    ...status,
    codiffConfig: useMemo(() => ({ codeTheme, keymap, settings }), [codeTheme, keymap, settings]),
    configLoaded: loaded,
    configure,
    updateDesktop,
  };
}

const CurrentView = view<RecordOf<'ReviewWorkspace'>>()({
  pendingSource: true,
  revision: { document: true },
});
const SessionView = view<RecordOf<'ReviewSession'>>()({ value: true });

export function useReviewDocument() {
  const client = useCodiffClient();
  const current = client.ref('ReviewWorkspace', 'main', CurrentView);
  const { pendingSource, revision } = useView(CurrentView, current);
  const actions = useMemo(
    () => ({
      readPendingSource: () =>
        client.peekView(CurrentView, client.ref('ReviewWorkspace', 'main', CurrentView))?.data
          .pendingSource,
      readSession: (state: RepositoryState) =>
        client.peekView(
          SessionView,
          client.ref('ReviewSession', reviewSessionId(state), SessionView),
        )?.data.value,
      saveSession: (state: RepositoryState, value: SourceSession) => {
        void client.mutations.review.session({ input: { id: reviewSessionId(state), value } });
      },
      setPendingSource: (pendingSource: ReviewSource | null) => {
        void client.mutations.review.pending({ input: { pendingSource } });
      },
      setState: (change: SetStateAction<RepositoryState | null>) => {
        const before =
          client.peekView(CurrentView, client.ref('ReviewWorkspace', 'main', CurrentView))?.data
            .revision?.document ?? null;
        const document = typeof change === 'function' ? change(before) : change;
        if (document && document !== before) {
          void client.mutations.review.open({ input: { document } });
        }
      },
    }),
    [client],
  );
  return { ...actions, pendingSource, state: revision?.document ?? null };
}

const HistoryView = view<RecordOf<'ReviewHistory'>>()({
  entries: true,
  hasMore: true,
  limit: true,
  loading: true,
  needsLoad: true,
  source: true,
});
export function useReviewHistory() {
  const client = useCodiffClient();
  const history = useView(HistoryView, client.ref('ReviewHistory', 'main', HistoryView));
  const setHistory = useCallback(
    (input: Partial<HistoryState>) => {
      void client.mutations.review.history({ input });
    },
    [client],
  );
  return { history, setHistory };
}

const ViewedView = view<RecordOf<'ReviewAnnotations'>>()({ viewed: true });
const CommentsView = view<RecordOf<'ReviewAnnotations'>>()({ comments: true });

export function useViewedFiles() {
  const client = useCodiffClient();
  const { viewed } = useView(ViewedView, client.ref('ReviewAnnotations', 'main', ViewedView));
  const setViewed = useCallback(
    (change: SetStateAction<Record<string, string>>) => {
      const before =
        client.peekView(ViewedView, client.ref('ReviewAnnotations', 'main', ViewedView))?.data
          .viewed ?? {};
      const next = typeof change === 'function' ? change(before) : change;
      if (next !== before) {
        void client.mutations.review.annotations({ input: { viewed: next } });
      }
    },
    [client],
  );
  return [viewed, setViewed] as const;
}

export function useReviewComments() {
  const client = useCodiffClient();
  const { comments } = useView(CommentsView, client.ref('ReviewAnnotations', 'main', CommentsView));
  const setComments = useCallback(
    (change: SetStateAction<ReadonlyArray<ReviewComment>>) => {
      const before =
        client.peekView(CommentsView, client.ref('ReviewAnnotations', 'main', CommentsView))?.data
          .comments ?? [];
      const next = typeof change === 'function' ? change(before) : change;
      if (next !== before) {
        void client.mutations.review.annotations({ input: { comments: next } });
      }
    },
    [client],
  );
  return [comments, setComments] as const;
}

const WalkthroughView = view<RecordOf<'ReviewWalkthrough'>>()({
  document: true,
  error: true,
  fileError: true,
  loading: true,
  shareEnabled: true,
});
export function useReviewWalkthrough() {
  const client = useCodiffClient();
  const data = useView(WalkthroughView, client.ref('ReviewWalkthrough', 'main', WalkthroughView));
  const actions = useMemo(
    () => ({
      setNarrativeWalkthrough: (document: NarrativeWalkthrough | null) => {
        void client.mutations.review.walkthrough({ input: { document } });
      },
      setShareWalkthroughEnabled: (shareEnabled: boolean) => {
        void client.mutations.review.walkthrough({ input: { shareEnabled } });
      },
      setWalkthroughError: (error: WalkthroughError | null) => {
        void client.mutations.review.walkthrough({ input: { error } });
      },
      setWalkthroughFileError: (fileError: WalkthroughFileError | null) => {
        void client.mutations.review.walkthrough({ input: { fileError } });
      },
      setWalkthroughLoading: (loading: boolean) => {
        void client.mutations.review.walkthrough({ input: { loading } });
      },
    }),
    [client],
  );
  return {
    ...actions,
    narrativeWalkthrough: data.document,
    shareWalkthroughEnabled: data.shareEnabled,
    walkthroughError: data.error,
    walkthroughFileError: data.fileError,
    walkthroughLoading: data.loading,
  };
}
