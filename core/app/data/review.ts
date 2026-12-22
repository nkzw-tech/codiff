import { type ClientMutationBuilder, clientQuery, clientSchema, dataView } from 'react-fate';
import { createDefaultConfig } from '../../config/defaults.ts';
import type { CodiffConfig } from '../../config/types.ts';
import type { InboxRequest } from '../../inbox.ts';
import {
  defaultAgentSkillStatus,
  defaultLaunchOptions,
  defaultTerminalHelperStatus,
  HISTORY_PAGE_SIZE,
} from '../../lib/app-constants.ts';
import type { ReviewComment, SourceSession, WalkthroughError } from '../../lib/app-types.ts';
import { getSourceKey } from '../../lib/source.ts';
import type {
  AgentSkillStatus,
  CodiffLaunchOptions,
  CodiffUpdateStatus,
  GitIdentity,
  HistoryEntry,
  NarrativeWalkthrough,
  PullRequestDiscussion,
  RepositoryState,
  ReviewProject,
  ReviewRequestPage,
  ReviewSource,
  TerminalHelperStatus,
} from '../../types.ts';
import type { WalkthroughFileError } from '../components/WalkthroughFileError.tsx';
import { input } from './input.ts';

export type DesktopInitial = {
  initialConfig?: CodiffConfig;
  initialLaunchOptions?: CodiffLaunchOptions;
};
export type DesktopStatus = {
  agentSkillStatus: AgentSkillStatus;
  gitIdentity: GitIdentity | null;
  launchOptions: CodiffLaunchOptions;
  terminalHelperStatus: TerminalHelperStatus;
  updateStatus: CodiffUpdateStatus | null;
};
export type HistoryState = {
  entries: ReadonlyArray<HistoryEntry>;
  hasMore: boolean;
  limit: number;
  loading: boolean;
  needsLoad: boolean;
  source: ReviewSource | null;
};
export type ReviewProjectResult = {
  error?: string;
  loading?: boolean;
  projects?: ReadonlyArray<ReviewProject>;
  root: string;
};
export type ReviewRequestResult = {
  error?: string;
  loading?: boolean;
  page?: ReviewRequestPage & { loadedAt: number; pages: number };
  retryCursor?: string;
};
type Annotations = {
  comments: ReadonlyArray<ReviewComment>;
  viewed: Record<string, string>;
};
type WalkthroughState = {
  document: NarrativeWalkthrough | null;
  error: WalkthroughError | null;
  fileError: WalkthroughFileError | null;
  loading: boolean;
  shareEnabled: boolean;
};

// A review owns its checked-out diff, including deferred section contents. Changes to
// the Inbox PR head never move this pointer. Replace only on an explicit source load.
export const reviewSessionId = ({ root, source }: RepositoryState) =>
  JSON.stringify([root, getSourceKey(source)]);
export const historySourceKey = (source: ReviewSource) =>
  source.type === 'pull-request'
    ? JSON.stringify([getSourceKey(source), source.baseSha, source.headSha])
    : getSourceKey(source);

export const reviewRevisionId = (state: RepositoryState) => {
  const { source } = state;
  return JSON.stringify([
    reviewSessionId(state),
    ...(source.type === 'pull-request' ? [source.baseSha, source.headSha] : [state.generatedAt]),
  ]);
};

type Row<T> = T & { id: string };
type ReviewRevision = Row<{ document: RepositoryState }>;
const revision = dataView<ReviewRevision>('ReviewRevision')({ document: true, id: true });
const desktop = dataView<Row<DesktopStatus>>('Desktop')({
  agentSkillStatus: true,
  gitIdentity: true,
  id: true,
  launchOptions: true,
  terminalHelperStatus: true,
  updateStatus: true,
});
const preferences = dataView<Row<CodiffConfig & { loaded: boolean }>>('Preferences')({
  codeTheme: true,
  id: true,
  keymap: true,
  loaded: true,
  settings: true,
});
const history = dataView<Row<HistoryState>>('ReviewHistory')({
  entries: true,
  hasMore: true,
  id: true,
  limit: true,
  loading: true,
  needsLoad: true,
  source: true,
});
const annotations = dataView<Row<Annotations>>('ReviewAnnotations')({
  comments: true,
  id: true,
  viewed: true,
});
const walkthrough = dataView<Row<WalkthroughState>>('ReviewWalkthrough')({
  document: true,
  error: true,
  fileError: true,
  id: true,
  loading: true,
  shareEnabled: true,
});
const discussion = dataView<Row<{ value: PullRequestDiscussion | null }>>('ReviewDiscussion')({
  id: true,
  value: true,
});
const session = dataView<Row<{ value: SourceSession }>>('ReviewSession')({ id: true, value: true });
const workspace = dataView<
  Row<{
    pendingSource: ReviewSource | null;
    projects: ReviewProjectResult | null;
    requestKeys: ReadonlyArray<string>;
    revision: ReviewRevision | null;
  }>
>('ReviewWorkspace')({
  id: true,
  pendingSource: true,
  projects: true,
  requestKeys: true,
  revision,
});
const requests = dataView<Row<{ result: ReviewRequestResult }>>('ReviewRequestResult')({
  id: true,
  result: true,
});

export const reviewSchema = clientSchema({
  roots: {
    desktop: { id: 'main', type: 'Desktop' },
    preferences: { id: 'main', type: 'Preferences' },
    reviewAnnotations: { id: 'main', type: 'ReviewAnnotations' },
    reviewDiscussion: clientQuery.byId('ReviewDiscussion'),
    reviewHistory: { id: 'main', type: 'ReviewHistory' },
    reviewWalkthrough: { id: 'main', type: 'ReviewWalkthrough' },
    reviewWorkspace: { id: 'main', type: 'ReviewWorkspace' },
  },
  types: {
    Desktop: {
      defaults: (id) => ({
        agentSkillStatus: defaultAgentSkillStatus,
        gitIdentity: null,
        id,
        launchOptions: defaultLaunchOptions,
        terminalHelperStatus: defaultTerminalHelperStatus,
        updateStatus: null,
      }),
      view: desktop,
    },
    Preferences: {
      defaults: (id) => ({ codeTheme: undefined, ...createDefaultConfig(), id, loaded: false }),
      view: preferences,
    },
    ReviewAnnotations: { defaults: (id) => ({ comments: [], id, viewed: {} }), view: annotations },
    ReviewDiscussion: { defaults: (id) => ({ id, value: null }), view: discussion },
    ReviewHistory: {
      defaults: (id) => ({
        entries: [],
        hasMore: true,
        id,
        limit: HISTORY_PAGE_SIZE,
        loading: false,
        needsLoad: false,
        source: null,
      }),
      view: history,
    },
    ReviewRequestResult: { defaults: (id) => ({ id }), view: requests },
    ReviewRevision: { defaults: (id) => ({ id }), view: revision },
    ReviewSession: { defaults: (id) => ({ id }), view: session },
    ReviewWalkthrough: {
      defaults: (id) => ({
        document: null,
        error: null,
        fileError: null,
        id,
        loading: false,
        shareEnabled: false,
      }),
      view: walkthrough,
    },
    ReviewWorkspace: {
      defaults: (id) => ({
        id,
        pendingSource: null,
        projects: null,
        requestKeys: [],
        revision: null,
      }),
      view: workspace,
    },
  },
});

type Empty = Record<never, never>;
type Builder = ClientMutationBuilder<Empty, Empty, typeof reviewSchema>;

const preferencesPatch = (config?: CodiffConfig) =>
  config
    ? {
        codeTheme: config.codeTheme,
        keymap: config.keymap,
        loaded: true,
        settings: config.settings,
      }
    : { loaded: true };

export const reviewMutations = ({ mutation }: Builder) => ({
  'desktop.configure': mutation('Preferences', {
    input: input<{ config?: CodiffConfig }>(),
    resolve: ({ input, store }) =>
      store.patch('Preferences', 'main', preferencesPatch(input.config)),
  }),
  'desktop.initialize': mutation('Desktop', {
    input: input<DesktopInitial>(),
    resolve: ({ input: { initialConfig, initialLaunchOptions }, store }) => {
      if (initialConfig) {
        store.patch('Preferences', 'main', preferencesPatch(initialConfig));
      }
      if (initialLaunchOptions) {
        store.patch('Desktop', 'main', { launchOptions: initialLaunchOptions });
      }
    },
  }),
  'desktop.savePreferences': mutation('Preferences', {
    input: input<{ id: string; request: Extract<InboxRequest, { verb: 'preferences' }> }>(),
    resolve: async ({ input, store }) => {
      const inbox = window.codiff.inbox;
      if (!inbox) {
        throw new Error('Settings are unavailable.');
      }
      const config = await inbox(input.request);
      store.patch('Preferences', 'main', preferencesPatch(config));
      return config;
    },
  }),
  'desktop.status': mutation('Desktop', {
    input: input<Partial<DesktopStatus>>(),
    resolve: ({ input, store }) => store.patch('Desktop', 'main', input),
  }),
  'review.annotations': mutation('ReviewAnnotations', {
    input: input<Partial<Annotations>>(),
    resolve: ({ input, store }) => store.patch('ReviewAnnotations', 'main', input),
  }),
  'review.discussion': mutation('ReviewDiscussion', {
    input: input<{ id: string; value: PullRequestDiscussion }>(),
    resolve: ({ input, store }) => {
      if (store.has('ReviewDiscussion', input.id)) {
        store.patch('ReviewDiscussion', input.id, { value: input.value });
      } else {
        store.create('ReviewDiscussion', input);
      }
    },
  }),
  'review.history': mutation('ReviewHistory', {
    input: input<Partial<HistoryState>>(),
    resolve: ({ input, store }) => store.patch('ReviewHistory', 'main', input),
  }),
  'review.open': mutation('ReviewWorkspace', {
    input: input<{ document: RepositoryState }>(),
    resolve: ({ input: { document }, store }) => {
      const id = reviewRevisionId(document);
      // Only one diff is retained. Avoid materializing the entire graph for
      // each deferred section that finishes loading on that same revision.
      if (store.has('ReviewRevision', id)) {
        store.patch('ReviewRevision', id, { document });
      } else {
        const old = store.get('ReviewWorkspace', 'main', ['revision'])?.revision?.id;
        // Release old patch text. Returning to another source only needs its
        // small session record. Codiff loads the latest files from Git.
        store.patch('ReviewWorkspace', 'main', { revision: { document, id } });
        if (old) {
          store.delete('ReviewRevision', old);
        }
      }
    },
  }),
  'review.pending': mutation('ReviewWorkspace', {
    input: input<{ pendingSource: ReviewSource | null }>(),
    resolve: ({ input, store }) => store.patch('ReviewWorkspace', 'main', input),
  }),
  'review.projects': mutation('ReviewWorkspace', {
    input: input<{ projects: ReviewProjectResult | null }>(),
    resolve: ({ input, store }) => store.patch('ReviewWorkspace', 'main', input),
  }),
  'review.requests': mutation('ReviewRequestResult', {
    input: input<{ id: string; result: ReviewRequestResult }>(),
    resolve: ({ input, store }) => {
      const { id, result } = input;
      const keys = store.get('ReviewWorkspace', 'main', ['requestKeys'])?.requestKeys ?? [];
      const next = [...keys.filter((key) => key !== id), id];
      if (next.length > 16) {
        store.delete('ReviewRequestResult', next.shift()!);
      }
      store.patch('ReviewWorkspace', 'main', { requestKeys: next });
      if (store.has('ReviewRequestResult', id)) {
        store.patch('ReviewRequestResult', id, { result });
      } else {
        store.create('ReviewRequestResult', input);
      }
    },
  }),
  'review.session': mutation('ReviewSession', {
    input: input<{ id: string; value: SourceSession }>(),
    resolve: ({ input, store }) => {
      if (store.has('ReviewSession', input.id)) {
        store.patch('ReviewSession', input.id, { value: input.value });
      } else {
        store.create('ReviewSession', input);
      }
    },
  }),
  'review.walkthrough': mutation('ReviewWalkthrough', {
    input: input<Partial<WalkthroughState>>(),
    resolve: ({ input, store }) => store.patch('ReviewWalkthrough', 'main', input),
  }),
});
