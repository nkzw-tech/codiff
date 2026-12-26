import { expect, test } from 'vite-plus/test';
import {
  currentPR,
  needsAgentReview,
  decisionFor,
  sectionFor,
  reviewedPR,
  reviewMarkdown,
  inFolder,
  matchesFilter,
  selectScreen,
} from '../app/components/inbox/model.ts';
import type { InboxItem } from '../inbox.ts';

const item: InboxItem = {
  author: 'sam',
  headSha: 'abc',
  id: 'org/project#9',
  number: 9,
  repo: 'org/project',
  status: 'ready',
  title: 'Filename parser',
  updatedAt: 400,
  url: 'https://github.com/org/project/pull/9',
};
test('Review Markdown preserves every finding and verification from the displayed revision', () => {
  const markdown = reviewMarkdown({
    ...item,
    agentSummary: 'Two regressions.',
    feedback: 'Unrelated comment draft',
    findings: [
      {
        body: 'Keep the `name` intact.',
        line: 14,
        path: 'src/parser.ts',
        title: '[P1] Missing names',
      },
      { body: 'Preserve the separator.', path: '`paths`', title: 'Split paths' },
      { body: 'Include the new fixtures.', title: 'Missing coverage' },
    ],
    reviewComplete: false,
    reviewExplanation: 'The parser drops input.',
    verification: 'Unit tests failed.',
  });
  expect(markdown).toBe(
    [
      'Two regressions.',
      'The parser drops input.',
      '## Findings',
      '### [P1] Missing names',
      '`src/parser.ts:14`',
      'Keep the `name` intact.',
      '### Split paths',
      '`` `paths` ``',
      'Preserve the separator.',
      '### Missing coverage',
      'Include the new fixtures.',
      '## Verification incomplete',
      'Unit tests failed.',
    ].join('\n\n'),
  );
});

test('A partial review does not repeat the first finding as its summary', () => {
  expect(
    reviewMarkdown({
      ...item,
      agentSummary: 'Missing name',
      findings: [{ body: 'Keep the name.', title: 'Missing name' }],
    }),
  ).toBe('## Findings\n\n### Missing name\n\nKeep the name.');
});

test('Inbox keeps snoozed and removed PRs out of the active folders', () => {
  const removed = { ...item, removed: true };
  const snoozed = { ...item, snoozedUntil: 500 };
  const items = [item, snoozed, removed, { ...item, status: 'waiting' as const }];
  expect(items.filter((i) => inFolder(i, 'inbox', 450))).toEqual([item]);
  expect(items.filter((i) => inFolder(i, 'removed', 450))).toEqual([removed]);
  expect(items.filter((i) => inFolder(i, 'snoozed', 450))).toEqual([snoozed]);
  expect(items.filter((i) => inFolder(i, 'ready', 500))).toEqual([item, snoozed]);
});
test('Inbox combines handles and numbers with repository, status and line filters', () => {
  const pr = { ...item, additions: 61, deletions: 38 };
  const limit = { field: 'lines', operator: '<' as const, value: 100 };
  expect(
    matchesFilter(pr, [{ field: 'repo', operator: 'is', value: item.repo }, limit], '@sam'),
  ).toBe(true);
  expect(matchesFilter(pr, [{ field: 'author', operator: 'is', value: '@sam' }], '#9')).toBe(true);
  expect(
    matchesFilter(pr, [{ field: 'status', operator: 'is not', value: 'Ready to merge' }], ''),
  ).toBe(false);
  expect(matchesFilter({ ...pr, deletions: 39 }, [limit], '')).toBe(false);
  expect(matchesFilter(item, [limit], '')).toBe(false);
});
test('A personal review keeps blockers out of the agent review batch', () => {
  const blocked = {
    ...item,
    status: 'decision' as const,
    summary: 'Review complete. Check merge requirements.',
    viewerReview: 'APPROVED' as const,
  };
  expect(sectionFor(blocked)).toBe('decision');
  expect(decisionFor(blocked)?.link).toBe('requirements');
  expect(needsAgentReview({ ...item, status: 'waiting', viewerReview: 'CHANGES_REQUESTED' })).toBe(
    false,
  );
  expect(needsAgentReview({ ...blocked, viewerReview: undefined })).toBe(true);
});

test('A merged source takes precedence over an open Inbox revision', () => {
  const source = currentPR({
    headSha: item.headSha,
    mergeState: {
      autoMergeEnabled: false,
      canCancelAutoMerge: false,
      canMerge: false,
      canSetAutoMerge: false,
      checks: [],
      forceRemoveSourceBranch: false,
      options: { removeSourceBranch: false, squash: false },
      sha: item.headSha,
      status: 'merged',
      statusLabel: 'Merged',
    },
    type: 'pull-request',
    url: item.url,
  });
  expect(reviewedPR(source, item)?.status).toBe('merged');
});

test('Only matching GitHub revisions reuse cached feedback', () => {
  const cached = { ...item, feedback: 'Please revise.' };
  const source = { headSha: item.headSha, type: 'pull-request', url: item.url } as const;
  expect(reviewedPR(currentPR(source), cached)?.feedback).toBe(cached.feedback);
  expect(reviewedPR(currentPR({ ...source, headSha: 'new' }), cached)?.feedback).toBeUndefined();
  expect(currentPR(source)?.id).toBe(item.id);
  expect(currentPR({ ...source, provider: 'gitlab' })).toBeNull();
  expect(currentPR({ type: 'working-tree' })).toBeNull();
});

test('Review navigation holds only the ID and revision, never a detached copy of a PR', () => {
  const selection = selectScreen({ item: { ...item, feedback: 'stale' }, page: 'review' });
  expect(selection).toEqual({ headSha: item.headSha, id: item.id, page: 'review' });
  expect(reviewedPR(item, { ...item, id: 'other/project#9' })).toBe(item);
  expect(reviewedPR(item, { ...item, feedback: 'new', id: 'ORG/project#9' })?.feedback).toBe('new');
});
