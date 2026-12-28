import type { FilterToken, SearchQuery } from '@nkzw/design';
import type {
  InboxFinding,
  InboxItem,
  InboxRepository,
  InboxSnapshot,
  InboxStatus,
} from '../../../inbox.ts';
import type { PullRequestReviewEvent, ReviewSource } from '../../../types.ts';

export const labels = {
  decision: 'Your decision',
  feedback: 'Needs feedback',
  merged: 'Merged',
  ready: 'Ready to merge',
  removed: 'Removed',
  reviewing: 'In review',
  snoozed: 'Snoozed',
  unreviewed: 'Needs review',
  waiting: 'Waiting',
} as const;
export const commentSnoozes = {
  any: 'Until anyone comments',
  author: 'Until PR author comments',
} as const;
export type Folder = keyof typeof labels | 'inbox';
export type ListItem = InboxItem & { reviewJob?: InboxSnapshot['jobs'][number] };
export const sections: Array<InboxStatus | 'unreviewed' | 'reviewing'> = [
  'ready',
  'feedback',
  'decision',
  'unreviewed',
  'reviewing',
  'waiting',
  'merged',
];
export const folders: Array<Folder> = ['inbox', ...sections, 'snoozed', 'removed'];
export const emptySearch: SearchQuery = { filters: [], query: '' };

export function setToken(
  search: SearchQuery,
  field: 'status' | 'repo',
  value?: string,
): SearchQuery {
  const filters = search.filters.filter((token) => token.field !== field);
  if (value) {
    filters.push({ field, operator: 'is', value });
  }
  return { ...search, filters };
}

export function selectedValue(search: SearchQuery, field: string) {
  const token = search.filters.find((token) => token.field === field);
  return token?.operator === 'is' ? token.value : undefined;
}

export function matchesToken(token: FilterToken, value: string | number | undefined) {
  if (value === undefined) {
    return false;
  }
  switch (token.operator) {
    case 'is':
      return value === token.value;
    case 'is not':
      return value !== token.value;
    case '<':
      return typeof value === 'number' && value < token.value;
    case '>':
      return typeof value === 'number' && value > token.value;
    case '=':
      return value === token.value;
  }
}

export function prTitle(item: InboxItem) {
  return `#${item.number}: ${item.title}`;
}

export function needsAgentReview(item: InboxItem) {
  return (
    (item.status === 'decision' || item.status === 'waiting') &&
    !item.notificationId &&
    !item.draft &&
    !item.closed &&
    !item.queued &&
    !item.removed &&
    !item.snoozedUntil &&
    item.reviewedAt == null &&
    !item.viewerReview &&
    !item.verdict &&
    !item.agentSummary
  );
}

export function checkSummary(selected: InboxItem, loading = false) {
  const checks = selected.checks ?? [];
  const failed = checks.filter((c) => c.status === 'failure').length;
  const pending = checks.filter((c) => c.status === 'pending').length;
  const passing = checks.length - failed - pending;
  const ciApproval =
    selected.workflowState === 'ACTION_REQUIRED' || selected.checkState === 'ACTION_REQUIRED';
  const ciFailed =
    selected.workflowState === 'FAILURE' ||
    selected.checkState === 'FAILURE' ||
    selected.checkState === 'ERROR';
  const ciPending =
    selected.workflowState === 'PENDING' ||
    selected.checkState === 'PENDING' ||
    selected.checkState === 'EXPECTED';
  const ciNote =
    selected.workflowState === 'UNKNOWN'
      ? 'GitHub Actions unavailable'
      : selected.workflowState === 'NONE'
        ? 'No GitHub Actions runs'
        : '';
  const summary =
    [
      passing && passing + ' passed',
      !checks.length &&
        selected.checkState === 'SUCCESS' &&
        selected.workflowState === 'SUCCESS' &&
        'CI passed',
      failed ? failed + ' failed' : ciFailed && 'Checks failed',
      pending ? pending + ' pending' : ciPending && 'Checks pending',
      ciApproval && 'CI approval required',
      ciNote,
    ]
      .filter(Boolean)
      .join(', ') || (loading ? 'Loading checks…' : 'No checks');
  return {
    blockedByCI: ciApproval || ciFailed || ciPending || failed > 0 || pending > 0,
    checks,
    summary,
  };
}

// GitHub state can change independently of the review. Keep the complete
// check rollup in Merge and surface only failures in the Inbox.
const quietStatuses = new Set([
  'Review needed',
  'Awaiting review',
  'Checks failed',
  'Checks running',
  'CI approval required',
  'CI not verified',
  'No successful CI workflow',
]);

export function reviewStatus(item: InboxItem) {
  const { agentSummary, summary } = item;
  // The CLI summary includes the assessment. The row and sidebar supply
  // their own short and long versions of that text.
  if (item.status === 'ready' && item.mergeState === 'BEHIND') {
    return `Behind ${item.baseRef || 'the target branch'}`;
  }
  return summary && summary !== agentSummary && !quietStatuses.has(summary) ? summary : undefined;
}

export function reviewMarkdown(item: InboxItem) {
  const { findings, reviewComplete } = item;
  if (!findings?.length) {
    return '';
  }

  const summary = item.agentSummary?.trim();
  const explanation = item.reviewExplanation?.trim();
  const verification = item.verification?.trim();
  const blocks: Array<string> = [];
  // A partial review can use its first accepted finding as the summary.
  if (summary && summary !== findings[0].title.trim() && summary !== explanation) {
    blocks.push(summary);
  }
  if (explanation) {
    blocks.push(explanation);
  }
  blocks.push('## Findings');
  for (const { body, line, path, title } of findings) {
    blocks.push('### ' + title.trim());
    if (path) {
      const location = path + (line ? ':' + line : '');
      let fence = '`';
      while (location.includes(fence)) {
        fence += '`';
      }
      const pad = location.startsWith('`') || location.endsWith('`') ? ' ' : '';
      blocks.push(fence + pad + location + pad + fence);
    }
    blocks.push(body.trim());
  }
  if (verification) {
    blocks.push(
      reviewComplete === false ? '## Verification incomplete' : '## Verification',
      verification,
    );
  } else if (reviewComplete === false) {
    blocks.push('Verification incomplete.');
  }
  return blocks.join('\n\n');
}

type Decision = {
  link?: 'workflows' | 'conflicts' | 'checks' | 'requirements';
  question: string;
  recommendation?: string;
};

// Use the same decision for the compact list row and the full PR. Live
// blockers can change independently of the agent's last assessment.
export function decisionFor(item: InboxItem): Decision | undefined {
  if (sectionFor(item) !== 'decision') {
    return;
  }
  if (item.notificationId) {
    return { question: 'Hold the merge for this comment?', recommendation: item.summary };
  }
  const author = item.author && item.author !== 'ghost' ? '@' + item.author : 'the author';
  const target = item.baseRef || 'the target branch';
  if (item.summary === 'Review failed') {
    return {
      question: 'Retry the failed review or inspect the diff yourself?',
      recommendation: 'Check the error below. Retry the review if the cause was temporary.',
    };
  }
  if (item.conflicts || item.mergeState === 'DIRTY' || item.summary === 'Merge conflicts') {
    return {
      link: 'conflicts',
      question: `Ask ${author} to resolve conflicts with ${target}?`,
      recommendation:
        'Check the conflicting files on GitHub. Ask for an updated branch, then re-review the resolution.',
    };
  }
  if (item.summary === 'CI approval required') {
    return {
      link: 'workflows',
      question: `Approve workflow runs for ${author}’s changes?`,
      recommendation:
        'Inspect the diff for changes to workflows and build scripts. If you trust the code, approve the runs on GitHub and wait for the results.',
    };
  }
  if (item.failedCheck || item.summary === 'Checks failed') {
    const check =
      item.failedCheck && item.failedCheck !== 'Checks' ? item.failedCheck : 'failed checks';
    return {
      link: 'checks',
      question: `Retry ${check} or request a fix?`,
      recommendation:
        'Check the first failure in the logs. Rerun a flaky job or ask the author to fix a regression.',
    };
  }
  if (item.summary === 'CI not verified' || item.summary === 'No successful CI workflow') {
    return {
      link: 'checks',
      question: 'Wait for a verified run or test this revision locally?',
      recommendation:
        'Check whether a workflow covers this commit. If none does, run the affected tests locally before merging.',
    };
  }
  const reviewed = item.verdict === 'ready' || item.viewerReview === 'APPROVED';
  if (reviewed && item.summary === 'Review complete. Check merge requirements.') {
    return {
      link: 'requirements',
      question: 'Wait for merge requirements or consider an override?',
      recommendation:
        'Check the merge box on GitHub for outstanding reviews or branch rules before overriding.',
    };
  }
  const summary = item.agentSummary?.trim();
  if (summary?.endsWith('?')) {
    return { question: summary };
  }
  if (summary && summary !== 'Review incomplete. Verification required.') {
    // Older reviews often describe successes first and the remaining gap last.
    const gap = summary.split(/;\s+/).at(-1) || summary;
    const blocked = gap.match(/^(.+) (?:is|remains|was) (?:sandbox-)?blocked[.]?$/i);
    if (blocked) {
      return {
        question: `Require a test for ${blocked[1]} before merging?`,
        recommendation: `Ask ${author} for a passing run or reproduce the blocked case locally. Hold the merge until you have that evidence.`,
      };
    }
    return {
      question: 'Request changes or proceed? · ' + gap,
      recommendation:
        'Check the unresolved behavior in the diff. Request changes if it can affect users.',
    };
  }
  return {
    question: 'Re-review this revision or verify it yourself?',
    recommendation:
      'The review did not establish that the change works. Re-run it or check the affected code and tests in the diff.',
  };
}

export function reviewSummary(item: InboxItem) {
  const decision = decisionFor(item);
  if (decision) {
    return decision.question;
  }
  const failure = item.failedCheck && item.failedCheck + ' failed';
  return [failure, reviewStatus(item), item.agentSummary || item.description]
    .filter(Boolean)
    .join(' · ');
}
export function sectionFor(item: ListItem) {
  if (item.notificationId && item.status === 'decision') {
    return 'decision';
  }
  if (item.reviewJob && item.status !== 'merged' && !item.closed && !item.draft && !item.queued) {
    return 'reviewing';
  }
  if (item.status === 'decision' && needsAgentReview(item) && item.summary !== 'Review failed') {
    return 'unreviewed';
  }
  return item.status;
}
// SQLite clears expired timers on read. The provider refreshes the cache at
// the next expiry, so renderers can classify visible items synchronously.
export function itemFolder(item: ListItem, now = 0) {
  if (item.removed) {
    return 'removed';
  }
  if (item.snoozedUntil && item.snoozedUntil > now) {
    return 'snoozed';
  }
  return sectionFor(item);
}
export function inFolder(item: ListItem, folder: Folder, now = 0) {
  const current = itemFolder(item, now);
  return folder === 'inbox'
    ? current !== 'removed' &&
        current !== 'snoozed' &&
        (current === 'reviewing' || ['ready', 'feedback', 'decision'].includes(item.status))
    : current === folder;
}
// Preview a typed line comparison before Enter commits it as an editable token.
export function previewSearch({ filters, query }: SearchQuery) {
  const term = query.trim().toLowerCase();
  const comparison = /^(?:lines\s*)?([<>=])\s*(\d+)$/.exec(term);
  if (!comparison) {
    return { filters, term };
  }
  const [, op, count] = comparison;
  const lines: FilterToken = {
    field: 'lines',
    operator: op === '<' || op === '>' ? op : '=',
    value: Number(count),
  };
  return { filters: [...filters.filter((token) => token.field !== 'lines'), lines], term: '' };
}

export function matchesFilter(item: ListItem, filters: SearchQuery['filters'], term: string) {
  return (
    filters.every((token) => {
      switch (token.field) {
        case 'repo':
          return matchesToken(token, item.repo);
        case 'author':
          return matchesToken(token, '@' + item.author);
        case 'lines':
          return (
            item.additions != null &&
            item.deletions != null &&
            matchesToken(token, item.additions + item.deletions)
          );
        // A positive status selects a folder after counting the other folders.
        case 'status':
          return token.operator === 'is' || matchesToken(token, labels[itemFolder(item)]);
        default:
          return false;
      }
    }) &&
    (!term ||
      [item.title, item.repo, '@' + item.author, '#' + item.number]
        .join(' ')
        .toLowerCase()
        .includes(term))
  );
}

export function currentPR(source: ReviewSource | undefined): InboxItem | null {
  if (source?.type !== 'pull-request' || source.provider === 'gitlab' || !source.headSha) {
    return null;
  }
  const match = source.url.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)(?:[/?#]|$)/i);
  if (!match) {
    return null;
  }
  const repo = match[1],
    number = Number(match[2]),
    id = repo + '#' + number;
  return {
    author: source.author?.login ?? '',
    baseRef: source.baseRef,
    baseSha: source.baseSha,
    defaultBranch: source.defaultBranch,
    draft: source.draft,
    headSha: source.headSha,
    id,
    number,
    repo,
    status: source.merged || source.mergeState?.status === 'merged' ? 'merged' : 'waiting',
    title: source.title || 'Pull request',
    updatedAt: 0,
    url: source.url,
  };
}
export function reviewedPR(
  source: InboxItem | null,
  revision: InboxItem | undefined,
  merged?: ReadonlySet<string>,
): InboxItem | null {
  const pinned =
    source &&
    revision &&
    source.id.toLowerCase() === revision.id.toLowerCase() &&
    source.headSha === revision.headSha
      ? revision
      : source;
  if (pinned && (source?.status === 'merged' || merged?.has(pinned.id.toLowerCase()))) {
    return { ...pinned, closed: false, queued: false, status: 'merged', summary: 'Merged' };
  }
  return pinned;
}

export { elapsed, message } from '../review/format.ts';

export type Page = 'notifications' | 'activity' | 'settings' | 'inbox';
export type Detail = 'summary' | 'review' | 'merge' | 'agent' | 'menu' | 'clone';
type Destination = {
  anchor?: DOMRect;
  discussion?: boolean;
  finding?: InboxFinding;
  page: Detail;
  previousDraft?: string;
  replyId?: string;
  reviewAction?: PullRequestReviewEvent | null;
};
export type OpenTarget = InboxItem | Pick<InboxItem, 'id' | 'repo'>;
type Panel =
  | { checkout: Pick<InboxItem, 'id' | 'repo'>; page: 'clone' }
  | { page: Page; teach?: string }
  | { anchor: DOMRect; page: 'repository'; repository: InboxRepository };
export type Screen = Panel | (Destination & { headSha?: string; id: string; pending?: boolean });
export type Target = Panel | (Destination & { item: InboxItem });

// The selected revision stays fixed while its PR continues receiving updates.
export function selectScreen(target: Target): Screen {
  if (!('item' in target)) {
    return target;
  }
  const { item, ...destination } = target;
  return { ...destination, headSha: item.headSha, id: item.id };
}
export type NoticeOptions = {
  failed?: boolean;
  merged?: boolean;
  native?: boolean;
  review?: Destination & { item: InboxItem };
  undo?: () => Promise<unknown>;
};
export type Actions = {
  close: () => void;
  notify: (text: string, options?: NoticeOptions) => void;
  open: (
    item: OpenTarget,
    options?: { clone?: boolean; finding?: InboxFinding; path?: string },
  ) => Promise<void>;
  show: (target: Target) => void;
};
