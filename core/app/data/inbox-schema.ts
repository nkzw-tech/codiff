import {
  clientQuery,
  clientSchema,
  dataView,
  list,
  type ClientMutationBuilder,
  type ClientMutationStore,
  type ClientOf,
  type EntityOf,
} from 'react-fate';
import type {
  InboxFinding,
  InboxItem,
  InboxRepository,
  InboxRequest,
  InboxSettings,
  InboxSnapshot,
} from '../../inbox.ts';
import {
  addProductionFile,
  productionSummary,
  getDiffFileCategory,
} from '../../lib/diff-summary.ts';
import { input } from './input.ts';

type Job = InboxSnapshot['jobs'][number];
type Check = NonNullable<InboxItem['checks']>[number] & { id: string };
type Finding = InboxFinding & { id: string };
type Discussion = {
  id: string;
  messages: InboxItem['discussion'];
  threadAgent: InboxItem['threadAgent'];
  threadId: InboxItem['threadId'];
};
type Repository = InboxRepository & { id: string };
type Row = Omit<
  InboxItem,
  | 'changedPaths'
  | 'fileAdditions'
  | 'fileNetLines'
  | 'decisionLocation'
  | 'discussion'
  | 'threadId'
  | 'threadAgent'
  | 'checks'
  | 'checkState'
  | 'workflowState'
  | 'findings'
  | 'reviewHistory'
  | 'reviewError'
  | 'reviewExplanation'
  | 'verification'
  | 'feedback'
  | 'removed'
  | 'snoozedUntil'
  | 'nextComment'
  | 'nextPush'
  | 'status'
>;
type Revision = {
  checks: Array<Check>;
  checkState: InboxItem['checkState'];
  decisionLocation: InboxItem['decisionLocation'];
  feedback: InboxItem['feedback'];
  findings: Array<Finding>;
  id: string;
  reviewError: InboxItem['reviewError'];
  reviewExplanation: InboxItem['reviewExplanation'];
  reviewHistory: InboxItem['reviewHistory'];
  row: Row;
  status: InboxItem['status'];
  verification: InboxItem['verification'];
  workflowState: InboxItem['workflowState'];
};
type PullRequest = {
  discussion: Discussion;
  id: string;
  nextComment: 'author' | 'any' | null;
  nextPush: boolean;
  removed: boolean;
  revision: Revision;
  snoozedUntil: number | null;
  tracked: boolean;
};
// Local to this renderer. Snapshots and live checks can replace the underlying
// revision while a GitHub write is in flight.
export type Submission = {
  kind?: 'review' | 'merge';
  review?: Pick<InboxItem, 'status' | 'summary' | 'viewerReview'>;
  revision: string;
};
export type Submissions = Readonly<Record<string, Submission | undefined>>;
type Inbox = {
  error: string;
  hiddenNotifications: NonNullable<InboxSnapshot['hiddenNotifications']>;
  id: string;
  items: Array<PullRequest>;
  jobs: Array<Job>;
  listed: boolean;
  loaded: boolean;
  merged: ReadonlyArray<string>;
  notifications: NonNullable<InboxSnapshot['notifications']>;
  repositories: Array<Repository>;
  settings: InboxSettings;
  submissions: Submissions;
  subscriptions: Array<Repository>;
};
type ComposerDraft = { body: string; id: string; persisted: boolean };

const check = dataView<Check>('Check')({ id: true, name: true, status: true, url: true });
const finding = dataView<Finding>('Finding')({
  body: true,
  id: true,
  line: true,
  path: true,
  title: true,
});
const revision = dataView<Revision>('Revision')({
  checks: list(check),
  checkState: true,
  decisionLocation: true,
  feedback: true,
  findings: list(finding),
  id: true,
  reviewError: true,
  reviewExplanation: true,
  reviewHistory: true,
  row: true,
  status: true,
  verification: true,
  workflowState: true,
});
const discussion = dataView<Discussion>('Discussion')({
  id: true,
  messages: true,
  threadAgent: true,
  threadId: true,
});
const pullRequest = dataView<PullRequest>('PullRequest')({
  discussion,
  id: true,
  nextComment: true,
  nextPush: true,
  removed: true,
  revision,
  snoozedUntil: true,
  tracked: true,
});
const job = dataView<Job>('AgentJob')({
  error: true,
  headSha: true,
  id: true,
  inThread: true,
  itemId: true,
  label: true,
  status: true,
  updatedAt: true,
  waitingForThread: true,
});
const repository = dataView<Repository>('Repository')({
  id: true,
  path: true,
  repo: true,
  reviewThread: true,
  webhooks: true,
});
const inbox = dataView<Inbox>('Inbox')({
  error: true,
  hiddenNotifications: true,
  id: true,
  items: list(pullRequest),
  jobs: list(job),
  listed: true,
  loaded: true,
  merged: true,
  notifications: true,
  repositories: list(repository),
  settings: true,
  submissions: true,
  subscriptions: list(repository),
});
const composer = dataView<ComposerDraft>('ComposerDraft')({
  body: true,
  id: true,
  persisted: true,
});
const defaults = (id: string | number) => ({ id });

export const inboxSchema = clientSchema({
  roots: {
    composerDraft: clientQuery.byId('ComposerDraft'),
    inbox: { id: 'main', type: 'Inbox' },
    pullRequest: clientQuery.byId('PullRequest'),
    revision: clientQuery.byId('Revision'),
  },
  types: {
    AgentJob: { defaults, view: job },
    Check: { defaults, view: check },
    ComposerDraft: { defaults, view: composer },
    Discussion: { defaults, view: discussion },
    Finding: { defaults, view: finding },
    Inbox: {
      defaults: (id) => ({
        error: '',
        hiddenNotifications: [],
        id,
        items: [],
        jobs: [],
        listed: false,
        loaded: false,
        merged: [],
        notifications: [],
        repositories: [],
        settings: { enabled: false, paused: false },
        submissions: {},
        subscriptions: [],
      }),
      view: inbox,
    },
    PullRequest: { defaults, view: pullRequest },
    Repository: {
      defaults: (id) => ({ id, path: undefined, reviewThread: undefined, webhooks: false }),
      view: repository,
    },
    Revision: { defaults, view: revision },
  },
});
type Schema = typeof inboxSchema;
type Empty = Record<never, never>;
type Store = ClientMutationStore<
  { [K in keyof Schema['types']]: EntityOf<ClientOf<Schema>, K> },
  Schema
>;
export const prKey = (id: string) => id.toLowerCase();
export const revisionKey = (id: string, head: string) => prKey(id) + '@' + head;

function productionCounts({ changedFiles, changedPaths, fileAdditions, fileNetLines }: InboxItem) {
  if (
    !changedPaths ||
    !fileAdditions ||
    !fileNetLines ||
    changedPaths.length !== changedFiles ||
    fileAdditions.length !== changedFiles ||
    fileNetLines.length !== changedFiles
  ) {
    return undefined;
  }
  const production = productionSummary();
  for (const [i, path] of changedPaths.entries()) {
    if (getDiffFileCategory(path) === 'prod') {
      const added = fileAdditions[i];
      addProductionFile(production, path, added, added - fileNetLines[i]);
    }
  }
  return production;
}

// Older reviews can name a changed module without a line. Link a unique
// basename match only, leaving ambiguous locations to the reviewer.
function decisionLocation(item: InboxItem): InboxItem['decisionLocation'] {
  if (
    item.decisionLocation ||
    item.verdict !== 'decision' ||
    !item.agentSummary ||
    item.agentSummary.endsWith('?')
  ) {
    return item.decisionLocation;
  }
  const gap = item.agentSummary.split(/;\s+/).at(-1) ?? '';
  const words = new Set(gap.toLowerCase().split(/[^a-z0-9_-]+/));
  const matches = item.changedPaths?.filter((path) => {
    const name = path.split('/').at(-1)?.toLowerCase().split('.')[0];
    return name && name.length >= 5 && words.has(name);
  });
  return matches?.length === 1 ? { path: matches[0] } : undefined;
}

// Keep the row small. In particular, do not import arbitrary daemon metadata
// or entire conversations into the list selector.
function row(item: InboxItem): Row {
  const {
    additions,
    agentSummary,
    author,
    automaticReviewAfter,
    baseRef,
    baseSha,
    canOverride,
    canRetryChecks,
    changedFiles,
    checkCount,
    closed,
    committedAt,
    conflicts,
    defaultBranch,
    deletions,
    description,
    draft,
    headSha,
    id,
    inQueue,
    mergeState,
    number,
    queued,
    repo,
    reviewComplete,
    reviewDecision,
    reviewedAt,
    summary,
    title,
    updatedAt,
    url,
    verdict,
    viewerReview,
  } = item;
  // A discussion can switch agents after the review. Use the actual review
  // record, including older Codex reviews that only recorded their thread.
  const review = reviewedAt
    ? item.reviewHistory?.findLast(
        (entry) => entry.reviewedAt === reviewedAt && entry.headSha === headSha,
      )
    : undefined;
  return {
    additions,
    agentSummary,
    author,
    automaticReviewAfter,
    baseRef,
    baseSha,
    canOverride,
    canRetryChecks,
    changedFiles,
    checkCount,
    closed,
    committedAt,
    conflicts,
    defaultBranch,
    deletions,
    description,
    draft,
    failedCheck:
      item.checks?.find((c) => c.status === 'failure' && c.name.toLowerCase() !== 'done')?.name ??
      item.checks?.find((c) => c.status === 'failure')?.name ??
      (item.checkState === 'FAILURE' ||
      item.checkState === 'ERROR' ||
      item.workflowState === 'FAILURE' ||
      item.summary === 'Checks failed'
        ? 'Checks'
        : undefined),
    headSha,
    id,
    inQueue,
    mergeState,
    notificationId: item.notificationId,
    number,
    production: productionCounts(item),
    queued,
    repo,
    reviewAgent: review?.agent ?? (review?.threadId ? 'codex' : undefined),
    reviewComplete,
    reviewDecision,
    reviewedAt,
    summary,
    title,
    updatedAt,
    url,
    verdict,
    viewerReview,
  };
}

// A merge is final for the whole PR, even when Review is pinned to a
// different commit or the PR was opened without an Inbox subscription.
function stageMerges(store: Store, items: ReadonlyArray<InboxItem>) {
  const previous = store.get('Inbox', 'main', ['merged'])?.merged ?? [];
  const merged = new Set(previous);
  for (const item of items) {
    if (item.status === 'merged') {
      merged.add(prKey(item.id));
    }
  }
  if (merged.size !== previous.length) {
    store.patch('Inbox', 'main', { merged: [...merged] });
  }
  return merged;
}

function stageItem(store: Store, item: InboxItem, fromList: boolean, merged: ReadonlySet<string>) {
  const id = prKey(item.id);
  if (merged.has(id) && item.status !== 'merged') {
    item = {
      ...item,
      closed: false,
      inQueue: false,
      queued: false,
      status: 'merged',
      summary: 'Merged',
    };
  }
  const version = revisionKey(id, item.headSha);
  const previous = store.get('PullRequest', id, [
    'tracked',
    'removed',
    'snoozedUntil',
    'nextComment',
    'nextPush',
  ]);
  const tracked = fromList || !!previous?.tracked;
  const prior = store.get('Revision', version, ['row']);
  const next = row(item);
  // IPC creates new objects even for unchanged counts. Preserve the previous
  // reference so a background job update does not invalidate every PR row.
  const before = prior?.row?.production;
  const after = next.production;
  if (
    before &&
    after &&
    before.files === after.files &&
    before.additions === after.additions &&
    before.deletions === after.deletions &&
    before.largest.length === after.largest.length &&
    before.largest.every(
      ({ changed, path }, index) =>
        after.largest[index].changed === changed && after.largest[index].path === path,
    )
  ) {
    next.production = before;
  }
  const same =
    prior?.row && (Object.keys(next) as Array<keyof Row>).every((k) => prior.row?.[k] === next[k]);
  const data = {
    discussion: {
      id,
      messages: item.discussion,
      threadAgent: item.threadAgent,
      threadId: item.threadId,
    },
    id,
    nextComment: fromList ? (item.nextComment ?? null) : (previous?.nextComment ?? null),
    nextPush: fromList ? !!item.nextPush : (previous?.nextPush ?? false),
    removed: fromList ? !!item.removed : (previous?.removed ?? false),
    revision: {
      id: version,
      ...(same ? {} : { row: next }),
      checks: (item.checks ?? []).map(({ name, status, url }, i) => ({
        id: version + '/check/' + i,
        name,
        status,
        url,
      })),
      checkState: item.checkState,
      decisionLocation: decisionLocation(item),
      feedback: item.feedback,
      findings: (item.findings ?? []).map(({ body, line, path, title }, i) => ({
        body,
        id: version + '/finding/' + i,
        line,
        path,
        title,
      })),
      reviewError: item.reviewError,
      reviewExplanation: item.reviewExplanation,
      reviewHistory: item.reviewHistory,
      status: item.status,
      verification: item.verification,
      workflowState: item.workflowState,
    },
    snoozedUntil: fromList ? (item.snoozedUntil ?? null) : (previous?.snoozedUntil ?? null),
    tracked,
  };
  if (previous) {
    store.patch('PullRequest', id, data);
  } else {
    store.create('PullRequest', data);
  }
  return { id };
}

function stageSnapshot(store: Store, snapshot: InboxSnapshot) {
  const ids = new Set(snapshot.items.map((i) => prKey(i.id)));
  const before = store.get('Inbox', 'main', [
    'items',
    'jobs',
    'settings',
    'notifications',
    'hiddenNotifications',
  ]);
  for (const item of before?.items ?? []) {
    if (!ids.has(item.id)) {
      store.delete('PullRequest', item.id);
    }
  }
  const jobs = new Set(snapshot.jobs.map((j) => j.id));
  for (const entry of before?.jobs ?? []) {
    if (!jobs.has(entry.id)) {
      store.delete('AgentJob', entry.id);
    }
  }
  const settings = snapshot.settings;
  const { hiddenNotifications = [], notifications = [] } = snapshot;
  const merged = stageMerges(store, snapshot.items);
  const items = snapshot.items.map((item) => stageItem(store, item, true, merged));
  store.patch('Inbox', 'main', {
    error: '',
    items,
    ...(!sameNotifications(before?.hiddenNotifications, hiddenNotifications)
      ? { hiddenNotifications }
      : {}),
    ...(!sameNotifications(before?.notifications, notifications) ? { notifications } : {}),
    jobs: snapshot.jobs.map(
      ({ error, headSha, id, inThread, itemId, label, status, updatedAt, waitingForThread }) => ({
        error,
        headSha,
        id,
        inThread,
        itemId,
        label,
        status,
        updatedAt,
        waitingForThread,
      }),
    ),
    loaded: true,
    subscriptions: snapshot.subscriptions.map(({ path, repo, reviewThread, webhooks }) => ({
      id: prKey(repo),
      path,
      repo,
      reviewThread,
      webhooks: !!webhooks,
    })),
    ...(!before?.settings || !sameSettings(before.settings, settings) ? { settings } : {}),
  });
}
function sameNotifications(
  prev: InboxSnapshot['notifications'],
  next: NonNullable<InboxSnapshot['notifications']>,
) {
  return (
    prev?.length === next.length &&
    prev.every((row, i) => {
      const b = next[i];
      return (
        row.id === b.id &&
        row.version === b.version &&
        row.state === b.state &&
        row.hiddenBy === b.hiddenBy &&
        row.until === b.until &&
        row.unread === b.unread &&
        row.explanation === b.explanation &&
        row.summary === b.summary &&
        row.category === b.category &&
        row.canRelease === b.canRelease &&
        row.action === b.action
      );
    })
  );
}
function sameSettings(a: InboxSettings, b: InboxSettings) {
  return (
    Object.keys(a).length === Object.keys(b).length &&
    (Object.keys(a) as Array<keyof InboxSettings>).every((k) => {
      const left = a[k],
        right = b[k];
      return (
        left === right ||
        (Array.isArray(left) &&
          Array.isArray(right) &&
          left.length === right.length &&
          left.every((v, i) => v === right[i]))
      );
    })
  );
}

type LocalChange = Extract<InboxRequest, { verb: 'snooze' | 'restore' | 'remove' | 'settings' }>;
type ThreadChange = Extract<InboxRequest, { id: string; verb: 'notification-action' }>;
export const inboxMutations = ({ mutation }: ClientMutationBuilder<Empty, Empty, Schema>) => {
  // Serialize native writes within this window. Fate applies the optimistic
  // layers immediately, while the returned SQLite snapshots commit in order.
  let tail: Promise<void> | undefined;
  const write = async ({
    input,
    store,
  }: {
    input: { id: string; request: LocalChange | ThreadChange };
    store: Store;
  }) => {
    const send = () => {
      const inbox = window.codiff.inbox;
      if (!inbox) {
        throw new Error('Inbox is unavailable.');
      }
      return inbox(input.request);
    };
    const pending = tail ? tail.then(send) : send();
    tail = pending.then(
      () => {},
      () => {},
    );
    const snapshot = await pending;
    stageSnapshot(store, snapshot);
    return snapshot;
  };
  return {
    'inbox.checks': mutation('PullRequest', {
      input: input<InboxItem>(),
      resolve: ({ input, store }) => stageItem(store, input, false, stageMerges(store, [input])),
    }),
    'inbox.disposition': mutation('PullRequest', {
      input: input<{ id: string; request: LocalChange }>(),
      resolve: write,
    }),
    'inbox.draft': mutation('ComposerDraft', {
      input: input<{ body?: string; id: string; persisted: boolean }>(),
      resolve: ({ input: { body, id, persisted }, store }) => {
        if (body === undefined) {
          if (store.has('ComposerDraft', id)) {
            store.delete('ComposerDraft', id);
          }
        } else if (store.has('ComposerDraft', id)) {
          store.patch('ComposerDraft', id, { body, persisted });
        } else {
          store.create('ComposerDraft', { body, id, persisted });
        }
      },
    }),
    'inbox.error': mutation('Inbox', {
      input: input<{ message: string }>(),
      resolve: ({ input, store }) => store.patch('Inbox', 'main', { error: input.message }),
    }),
    'inbox.merged': mutation('Inbox', {
      input: input<InboxItem>(),
      resolve: ({ input, store }) => {
        stageMerges(store, [input]);
      },
    }),
    'inbox.repositories': mutation('Inbox', {
      input: input<{ repositories: ReadonlyArray<InboxRepository> }>(),
      resolve: ({ input, store }) =>
        store.patch('Inbox', 'main', {
          listed: true,
          repositories: input.repositories.map(({ repo }) => ({ id: prKey(repo), repo })),
        }),
    }),
    'inbox.settings': mutation('Inbox', {
      input: input<{ id: string; request: LocalChange }>(),
      resolve: write,
    }),
    'inbox.snapshot': mutation('Inbox', {
      input: input<InboxSnapshot>(),
      resolve: ({ input, store }) => stageSnapshot(store, input),
    }),
    'inbox.submissions': mutation('Inbox', {
      input: input<Submissions>(),
      resolve: ({ input, store }) => store.patch('Inbox', 'main', { submissions: input }),
    }),
    'inbox.unsubscribe': mutation('Inbox', {
      input: input<{ id: string; request: ThreadChange }>(),
      resolve: write,
    }),
  };
};
