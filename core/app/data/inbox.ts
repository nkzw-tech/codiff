import type { ClientDefinitionOf } from '@nkzw/fate';
import { useCallback, useMemo } from 'react';
import { type EntityOf, useRequest, useView, view } from 'react-fate';
import type { InboxSnapshot, InboxItem, InboxRepository, InboxSettings } from '../../inbox.ts';
import { type CodiffClient, useCodiffClient, useDesktop } from './client.ts';
import { prKey, revisionKey, type Submission } from './inbox-schema.ts';

type Roots = ClientDefinitionOf<CodiffClient>['roots'];
type Inbox = EntityOf<CodiffClient, 'Inbox'>;
type PR = EntityOf<CodiffClient, 'PullRequest'>;
type Revision = EntityOf<CodiffClient, 'Revision'>;
type Draft = EntityOf<CodiffClient, 'ComposerDraft'>;
const disposition = {
  nextComment: true,
  nextPush: true,
  removed: true,
  snoozedUntil: true,
} as const;
const rowFields = { ...disposition, revision: { id: true, row: true, status: true } } as const;
const revisionFields = {
  checks: { name: true, status: true, url: true },
  checkState: true,
  decisionLocation: true,
  feedback: true,
  findings: { body: true, line: true, path: true, title: true },
  id: true,
  reviewError: true,
  reviewExplanation: true,
  reviewHistory: true,
  row: true,
  status: true,
  verification: true,
  workflowState: true,
} as const;
const DetailView = view<PR>()({
  ...disposition,
  discussion: { messages: true, threadAgent: true, threadId: true },
  revision: revisionFields,
});
const PinView = view<Revision>()(revisionFields);
const RowView = view<PR>()({ ...rowFields, tracked: true });
const DraftView = view<Draft>()({ body: true, persisted: true });
const SubmissionsView = view<Inbox>()({ submissions: true });
export function usePendingAction(id?: string) {
  return useSubmission(id)?.kind;
}
function useSubmission(id?: string) {
  const client = useCodiffClient();
  const { submissions } = useView(
    SubmissionsView,
    client.ref<Inbox>('Inbox', 'main', SubmissionsView),
  );
  return id ? submissions[prKey(id)] : undefined;
}
function projectedReview(
  submission: Submission | undefined,
  revision: { id: string; status: InboxItem['status'] },
) {
  return submission?.revision === revision.id && revision.status !== 'merged'
    ? submission.review
    : undefined;
}
const ItemsView = view<Inbox>()({ items: rowFields, submissions: true });
const NotificationsView = view<Inbox>()({ notifications: true });
export function useNotifications() {
  const client = useCodiffClient();
  return useView(NotificationsView, client.ref<Inbox>('Inbox', 'main', NotificationsView))
    .notifications;
}
// Hidden activity shouldn't invalidate badges, PR lists or triage samples.
const AllNotificationsView = view<Inbox>()({ hiddenNotifications: true, notifications: true });
export function useAllNotifications() {
  const client = useCodiffClient();
  const { hiddenNotifications, notifications } = useView(
    AllNotificationsView,
    client.ref<Inbox>('Inbox', 'main', AllNotificationsView),
  );
  return useMemo(
    () =>
      hiddenNotifications.length
        ? [...notifications, ...hiddenNotifications].sort((a, b) =>
            b.version.localeCompare(a.version),
          )
        : notifications,
    [hiddenNotifications, notifications],
  );
}
const SummaryView = view<Inbox>()({
  items: { id: true, removed: true, revision: { id: true, status: true }, snoozedUntil: true },
  jobs: { id: true, status: true },
  notifications: true,
  settings: true,
  submissions: true,
});
const JobsView = view<Inbox>()({
  jobs: {
    error: true,
    headSha: true,
    id: true,
    inThread: true,
    itemId: true,
    label: true,
    status: true,
    updatedAt: true,
    waitingForThread: true,
  },
});
const SettingsView = view<Inbox>()({ settings: true });
const SubscriptionsView = view<Inbox>()({
  subscriptions: { path: true, repo: true, reviewThread: true, webhooks: true },
});
const RepositoriesView = view<Inbox>()({ listed: true, repositories: { repo: true } });
const MergedView = view<Inbox>()({ merged: true });
const StatusView = view<Inbox>()({ error: true, loaded: true });

export function useMergedPullRequests() {
  const client = useCodiffClient();
  const { merged } = useView(MergedView, client.ref<Inbox>('Inbox', 'main', MergedView));
  return useMemo(() => new Set(merged), [merged]);
}
export function useInboxStatus() {
  const client = useCodiffClient();
  return useView(StatusView, client.ref<Inbox>('Inbox', 'main', StatusView));
}
export function useInboxSummary() {
  const client = useCodiffClient();
  const { items, jobs, notifications, settings, submissions } = useView(
    SummaryView,
    client.ref<Inbox>('Inbox', 'main', SummaryView),
  );
  const reviewing = new Set(
    jobs.filter(isActiveReview).map((job) => prKey(job.id.slice('review:'.length))),
  );
  const count = items.filter((i) => {
    const status = projectedReview(submissions[i.id], i.revision)?.status ?? i.revision.status;
    return (
      !i.removed &&
      !i.snoozedUntil &&
      (['ready', 'decision', 'feedback'].includes(status) ||
        (status === 'waiting' && reviewing.has(i.id)))
    );
  }).length;
  return {
    count:
      count +
      (settings.notificationScope ? notifications.filter((n) => n.state === 'inbox').length : 0),
    enabled: settings.enabled,
    paused: settings.paused,
    queued: jobs.filter((job) => job.id !== 'daemon' && job.status === 'queued').length,
    running: jobs.filter((j) => j.id !== 'daemon' && j.status === 'running').length,
  };
}
export function useInboxItems(): ReadonlyArray<InboxItem> {
  const client = useCodiffClient();
  const { items, submissions } = useView(ItemsView, client.ref<Inbox>('Inbox', 'main', ItemsView));
  return useMemo(
    () =>
      items.map(({ nextComment, nextPush, removed, revision, snoozedUntil }) => ({
        ...revision.row,
        nextComment,
        nextPush,
        removed,
        snoozedUntil,
        status: revision.status,
        ...(!revision.row.closed && projectedReview(submissions[prKey(revision.row.id)], revision)),
      })),
    [items, submissions],
  );
}
export function useInboxJobs(): InboxSnapshot['jobs'] {
  const client = useCodiffClient();
  return useView(JobsView, client.ref<Inbox>('Inbox', 'main', JobsView)).jobs;
}
function isActiveReview(job: Pick<InboxSnapshot['jobs'][number], 'id' | 'status'>) {
  return job.id.startsWith('review:') && (job.status === 'queued' || job.status === 'running');
}
export function useActiveReviews() {
  const jobs = useInboxJobs();
  return useMemo(() => {
    const reviews = new Map<string, InboxSnapshot['jobs'][number]>();
    for (const job of jobs) {
      if (isActiveReview(job)) {
        reviews.set(prKey(job.id.slice('review:'.length)), job);
      }
    }
    return (id: string) => reviews.get(prKey(id));
  }, [jobs]);
}
export function useInboxSettings(): InboxSettings {
  const client = useCodiffClient();
  return useView(SettingsView, client.ref<Inbox>('Inbox', 'main', SettingsView)).settings;
}
export function useInboxSubscriptions(): ReadonlyArray<InboxRepository> {
  const client = useCodiffClient();
  return useView(SubscriptionsView, client.ref<Inbox>('Inbox', 'main', SubscriptionsView))
    .subscriptions;
}
export function useInboxRepositories(): ReadonlyArray<InboxRepository> | undefined {
  const client = useCodiffClient();
  const { listed, repositories } = useView(
    RepositoriesView,
    client.ref<Inbox>('Inbox', 'main', RepositoriesView),
  );
  return listed ? repositories : undefined;
}
export function useInboxRow(id: string | undefined): InboxItem | undefined {
  const query = { pullRequest: { args: { id: prKey(id ?? '') }, view: RowView } };
  const ref = useRequest<typeof query, Roots>(query, { mode: 'cache-only' })?.pullRequest;
  const data = useView(RowView, ref);
  const submission = useSubmission(id);
  return useMemo(
    () =>
      data?.tracked
        ? {
            ...data.revision.row,
            nextComment: data.nextComment,
            nextPush: data.nextPush,
            removed: data.removed,
            snoozedUntil: data.snoozedUntil,
            status: data.revision.status,
            ...(!data.revision.row.closed && projectedReview(submission, data.revision)),
          }
        : undefined,
    [data, submission],
  );
}
export function usePullRequest(id: string | undefined): InboxItem | undefined {
  const query = { pullRequest: { args: { id: prKey(id ?? '') }, view: DetailView } };
  const ref = useRequest<typeof query, Roots>(query, { mode: 'cache-only' })?.pullRequest;
  const data = useView(DetailView, ref);
  const submission = useSubmission(id);
  return useMemo(() => {
    if (!data) {
      return;
    }
    const { discussion, nextComment, nextPush, removed, revision, snoozedUntil } = data;
    const { checks, feedback, findings, status } = revision;
    return {
      ...revision.row,
      checks,
      checkState: revision.checkState,
      decisionLocation: revision.decisionLocation,
      discussion: discussion.messages,
      feedback,
      findings,
      nextComment,
      nextPush,
      removed,
      reviewError: revision.reviewError,
      reviewExplanation: revision.reviewExplanation,
      reviewHistory: revision.reviewHistory,
      snoozedUntil,
      status,
      threadAgent: discussion.threadAgent,
      threadId: discussion.threadId,
      verification: revision.verification,
      workflowState: revision.workflowState,
      ...(!revision.row.closed && projectedReview(submission, revision)),
    };
  }, [data, submission]);
}
export function useRevision(
  id: string | undefined,
  headSha: string | undefined,
): InboxItem | undefined {
  const query = {
    revision: { args: { id: id && headSha ? revisionKey(id, headSha) : '' }, view: PinView },
  };
  const ref = useRequest<typeof query, Roots>(query, { mode: 'cache-only' })?.revision;
  const data = useView(PinView, ref);
  return useMemo(
    () =>
      data
        ? {
            ...data.row,
            checks: data.checks,
            checkState: data.checkState,
            decisionLocation: data.decisionLocation,
            feedback: data.feedback,
            findings: data.findings,
            reviewError: data.reviewError,
            reviewExplanation: data.reviewExplanation,
            reviewHistory: data.reviewHistory,
            status: data.status,
            verification: data.verification,
            workflowState: data.workflowState,
          }
        : undefined,
    [data],
  );
}
export function useComposerDraft(item: Pick<InboxItem, 'id' | 'headSha'>) {
  const key = revisionKey(item.id, item.headSha);
  const client = useCodiffClient();
  const query = { composerDraft: { args: { id: key }, view: DraftView } };
  const ref = useRequest<typeof query, Roots>(query, { mode: 'cache-only' })?.composerDraft;
  const draft = useView(DraftView, ref);
  const edit = useCallback(
    (body: string | undefined, persisted = false) => {
      void client.mutations.inbox.draft({ input: { body, id: key, persisted } });
    },
    [client, key],
  );
  return [draft, edit] as const;
}

export function useInboxActions() {
  return useDesktop().inbox;
}
