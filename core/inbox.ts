import type { CodiffAgentBackend, CodiffConfig } from './config/types.ts';
import type { ProductionSummary } from './lib/diff-summary.ts';

export type InboxStatus = 'ready' | 'feedback' | 'decision' | 'waiting' | 'merged';

export type ReviewThread = { id: string; name: string };
export type ReviewThreadOption = ReviewThread & { cwd: string; updatedAt: number };
export type InboxRepository = {
  path?: string;
  repo: string;
  reviewThread?: ReviewThread;
  webhooks?: boolean;
};

export type InboxFinding = { body: string; line?: number; path?: string; title: string };

export type InboxReview = {
  agent?: CodiffAgentBackend;
  complete?: boolean;
  headSha: string;
  reviewedAt: number;
  reviewExplanation?: string;
  summary: string;
  threadId?: string;
  verdict: string;
  verification?: string;
};

export type InboxItem = {
  activity?: string;
  additions?: number;
  agentSummary?: string;
  author: string;
  automaticReviewAfter?: number;
  baseRef?: string;
  baseSha?: string;
  canOverride?: boolean;
  canRetryChecks?: boolean;
  changedFiles?: number;
  changedPaths?: ReadonlyArray<string>;
  checkCount?: number;
  checks?: ReadonlyArray<{ name: string; status: 'pending' | 'success' | 'failure'; url?: string }>;
  checkState?: string;
  closed?: boolean;
  committedAt?: number | null;
  conflicts?: boolean;
  decisionLocation?: { line?: number; path: string };
  defaultBranch?: string;
  deletions?: number;
  description?: string;
  discussion?: ReadonlyArray<{ role: 'user' | 'assistant'; text: string }>;
  draft?: boolean;
  failedCheck?: string;
  feedback?: string;
  /** Parallel arrays in changedPaths order, only for complete snapshots. */
  fileAdditions?: ReadonlyArray<number> | null;
  fileNetLines?: ReadonlyArray<number> | null;
  findings?: ReadonlyArray<InboxFinding>;
  headSha: string;
  id: string;
  inQueue?: boolean;
  mergeState?: string;
  nextComment?: 'author' | 'any' | null;
  nextPush?: boolean;
  notificationId?: string;
  number: number;
  production?: ProductionSummary;
  queued?: boolean;
  removed?: boolean;
  repo: string;
  reviewAgent?: CodiffAgentBackend;
  reviewComplete?: boolean;
  reviewDecision?: string;
  reviewedAt?: number;
  reviewError?: string;
  reviewExplanation?: string;
  reviewHistory?: ReadonlyArray<InboxReview>;
  snoozedUntil?: number | null;
  status: InboxStatus;
  summary?: string;
  threadAgent?: CodiffAgentBackend;
  threadId?: string;
  title: string;
  updatedAt: number;
  url: string;
  verdict?: string;
  verification?: string;
  viewerReview?: 'APPROVED' | 'CHANGES_REQUESTED' | null;
  workflowState?: 'SUCCESS' | 'ACTION_REQUIRED' | 'FAILURE' | 'PENDING' | 'UNKNOWN' | 'NONE';
};

export const ignoreReasons = [
  'Repository',
  'Author',
  'Bot activity',
  'Acknowledgment',
  'Automated updates',
  'Already addressed',
  'Irrelevant',
  'Manually ignored',
] as const;
export type NotificationKey = {
  hiddenBy?: 'organization' | 'activity';
  id: string;
  version: string;
};
export type InboxNotification = NotificationKey & {
  action?: 'keep' | 'ignore' | 'decision';
  author: string;
  bot?: boolean;
  canRelease?: boolean;
  category?: (typeof ignoreReasons)[number] | null;
  comment?: boolean;
  excerpt?: string;
  explanation: string;
  kind: 'Mentions' | 'Replies' | 'Other' | 'Review requests' | 'Security';
  number: number | null;
  pr: boolean;
  ready?: { id: string } | null;
  reason: string;
  repo: string;
  state: 'inbox' | 'ignored' | 'snoozed' | 'decision';
  summary: string;
  title: string;
  type: string;
  unread: boolean;
  until?: number | null;
  url: string;
};
export type NotificationMessage = {
  author: string;
  body: string;
  bot: boolean;
  id: string;
  path?: string;
  state?: string;
  time: string;
};
export type NotificationAction =
  | 'done'
  | 'read'
  | 'release'
  | 'restore'
  | 'ignore'
  | 'snooze'
  | 'unsubscribe'
  | 'reply';
export type InboxSettings = {
  agent?: CodiffAgentBackend;
  automation?: 'monitor' | 'review' | 'automate';
  connected?: boolean;
  enabled: boolean;
  hideCollapsedCounts?: boolean;
  initialReview?: 'new' | '24h' | 'all';
  notificationAccount?: string;
  notificationAgent?: 'light' | 'codex' | 'rules';
  notificationAlways?: Array<'security' | 'mention' | 'review_requested'>;
  notificationDesktop?: boolean;
  notificationDone?: boolean;
  notificationOwners?: Array<string> | null;
  notificationPrompt?: string;
  notificationRead?: boolean;
  notifications?: boolean;
  notificationScope?: 'all' | 'mentions' | 'participating' | null;
  notificationSecurity?: boolean;
  paused: boolean;
  prepareFeedback?: boolean;
  relayUrl?: string;
  reviewDelayMinutes?: number;
  reviewNewRevisions?: boolean;
  runAtLogin?: boolean;
};

export type InboxSnapshot = {
  hiddenNotifications?: ReadonlyArray<InboxNotification>;
  items: ReadonlyArray<InboxItem>;
  jobs: ReadonlyArray<{
    error?: string;
    headSha?: string;
    id: string;
    inThread?: boolean;
    itemId?: string;
    label: string;
    status: 'queued' | 'running' | 'done' | 'error';
    updatedAt: number;
    waitingForThread?: boolean;
  }>;
  notifications?: ReadonlyArray<InboxNotification>;
  settings: InboxSettings;
  subscriptions: ReadonlyArray<InboxRepository>;
};

export type InboxRequest =
  | { automatic?: boolean; verb: 'notification-sync' }
  | ({ verb: 'notification-thread' } & NotificationKey)
  | {
      account: string;
      action: 'done' | 'undo-done';
      items: ReadonlyArray<NotificationKey>;
      sync: boolean;
      verb: 'notification-action';
    }
  | ({
      action: NotificationAction;
      body?: string;
      minutes?: number;
      verb: 'notification-action';
    } & NotificationKey)
  | { items: ReadonlyArray<NotificationKey>; prompt: string; verb: 'notification-preview' }
  | { items: ReadonlyArray<NotificationKey>; prompt: string; verb: 'notification-apply' }
  | { id: string; verb: 'preload' }
  | { all?: boolean; verb: 'list' }
  | { query?: string; verb: 'repositories' }
  | { clone?: boolean; id: string; path?: string; verb: 'open' }
  | { relayUrl?: string; verb: 'connect' }
  | { id: string; verb: 'checks' }
  | { headSha: string; id: string; verb: 'retry-failed' }
  | { body: string; id: string; verb: 'discuss' }
  | {
      keymap?: Partial<CodiffConfig['keymap']>;
      settings: Partial<CodiffConfig['settings']>;
      verb: 'preferences';
    }
  | { slug?: string; verb: 'install' }
  | { verb: 'sync' | 'start' | 'stop' | 'disconnect' }
  | { path?: string; repo: string; threadId?: string; verb: 'subscribe' }
  | { path: string; repo: string; verb: 'set-checkout' }
  | { cursor?: string; query?: string; repo: string; verb: 'review-threads' }
  | { repo: string; threadId: string | null; verb: 'set-review-thread' }
  | { repo: string; verb: 'open-review-thread' }
  | { repo: string; verb: 'unsubscribe' }
  | ({ verb: 'settings' } & Partial<InboxSettings>)
  | { id: string; verb: 'remove' | 'restore' }
  | { id: string; verb: 'triage' }
  | {
      items: ReadonlyArray<Pick<InboxItem, 'id' | 'headSha'>>;
      repo: string;
      threadId: string;
      verb: 'review-in-thread';
    }
  | { items: ReadonlyArray<Pick<InboxItem, 'id' | 'headSha'>>; verb: 'queue-reviews' }
  | { id: string; minutes: number; verb: 'snooze' }
  | { id: string; nextComment: 'author' | 'any'; verb: 'snooze' }
  | { id: string; nextPush: true; verb: 'snooze' }
  | { id: string; verb: 'thread' }
  | {
      action: 'merge' | 'queue' | 'cancel' | 'override';
      baseRef?: string;
      deleteBranch?: boolean;
      headSha: string;
      id: string;
      method?: 'squash' | 'rebase' | 'merge';
      title?: string;
      verb: 'merge';
    }
  | {
      action: 'approve' | 'comment' | 'request_changes';
      body?: string;
      headSha: string;
      id: string;
      verb: 'review';
    };

export type InboxResponse<T extends InboxRequest> = T extends {
  verb: 'preload' | 'open-review-thread';
}
  ? void
  : T extends { verb: 'notification-thread' }
    ? ReadonlyArray<NotificationMessage>
    : T extends { verb: 'notification-preview' }
      ? ReadonlyArray<InboxNotification>
      : T extends { verb: 'retry-failed' }
        ? { errors: ReadonlyArray<string>; retried: number }
        : T extends { verb: 'review-threads' }
          ? { cursor?: string; threads: ReadonlyArray<ReviewThreadOption> }
          : T extends { verb: 'repositories' }
            ? { repositories: ReadonlyArray<InboxRepository> }
            : T extends { verb: 'open' }
              ? { number: number; path: string; url: string }
              : T extends { verb: 'connect' }
                ? { code: string; url: string }
                : T extends { verb: 'checks' }
                  ? InboxItem
                  : T extends { verb: 'install' }
                    ? unknown
                    : T extends { verb: 'thread' }
                      ? { url: string }
                      : T extends { verb: 'discuss' }
                        ? { queued?: boolean; text: string; threadId?: string; url?: string }
                        : T extends { verb: 'preferences' }
                          ? CodiffConfig
                          : InboxSnapshot;
