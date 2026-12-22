import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capture } from './snapshot.mjs';

const headRefOid = 'a'.repeat(40);
const earlier = 'b'.repeat(40);
const date = '2026-12-01T00:00:00Z';
const green = { conclusion: 'SUCCESS', name: 'build' };
const failed = { conclusion: 'FAILURE', detailsUrl: 'job', name: 'lint' };
const pr = {
  additions: 4,
  author: { login: 'sam' },
  baseRefName: 'main',
  baseRefOid: earlier,
  createdAt: date,
  deletions: 3,
  headRefOid,
  isDraft: false,
  mergeStateStatus: 'CLEAN',
  reviewDecision: 'APPROVED',
  statusCheckRollup: [green],
  title: 'Change',
  updatedAt: date,
  url: 'pr',
};
const open = [
  { ...pr, number: 1 },
  { ...pr, number: 2, statusCheckRollup: [failed] },
  { ...pr, number: 3 },
  { ...pr, isDraft: true, number: 4 },
  { ...pr, number: 5, reviewDecision: 'CHANGES_REQUESTED' },
];
const refs = open.map(({ headRefOid, number }) => ({
  commits: { nodes: [{ commit: { oid: earlier } }, { commit: { oid: headRefOid } }] },
  headRefOid,
  mergeQueueEntry: number === 3 ? { position: 1 } : null,
  number,
}));

// Exercise the full answer builder without reading local GitHub state.
function fixture(metadata = refs) {
  return async (args) => {
    const command = args.slice(0, 2).join(' ');
    switch (command) {
      case 'pr list':
        return open;
      case 'pr view':
        return {
          body: '> warning',
          mergeCommit: { oid: earlier },
          mergedAt: date,
          state: 'MERGED',
        };
      case 'api graphql': {
        const repo = args.at(-1).includes('pullRequests(')
          ? { pullRequests: { nodes: metadata, totalCount: metadata.length } }
          : { pullRequest: { reviewThreads: { nodes: [{ isResolved: true }], totalCount: 1 } } };
        return { data: { repository: repo } };
      }
      case 'issue view':
        return {
          body: '`repro`\n**Expected:** works',
          comments: [{ body: '#9 removed the lookup', url: 'note' }],
        };
      case 'run view': {
        if (args.includes('--log-failed')) {
          return 'Error: net::ERR_FAILED';
        }
        const attempt = args.includes('--attempt') ? 1 : 2;
        return {
          attempt,
          conclusion: attempt === 1 ? 'failure' : 'success',
          headSha: headRefOid,
          jobs: [
            {
              databaseId: 12,
              status: 'completed',
              steps: [{ completedAt: date, conclusion: 'failure', name: 'test' }],
              url: 'job',
            },
          ],
        };
      }
      case 'run list':
        return [];
      default:
        if (args[1].endsWith('/files')) {
          return [{ filename: 'src.ts' }, { filename: 'src.test.ts', patch: '+  expect(true);' }];
        }
        if (args[1].endsWith('/branches/main')) {
          return { sha: headRefOid };
        }
        assert.fail('Unrecognized fixture request ' + command);
    }
  };
}

test('a fresh snapshot selects open PRs after original samples land and grades merge policy from independent fields', async () => {
  const { cases } = await capture(undefined, fixture());
  const byId = new Map(cases.map((c) => [c.id, c]));
  assert.equal(byId.size, 16);
  assert.equal(byId.get('review-target').params.pr, 1);
  assert.equal(byId.get('live-merge').params.sha, earlier);
  assert.equal(byId.get('live-merge').expected.result, 'changed');
  assert.equal(byId.get('head-checks').params.pr, 2);
  assert.deepEqual(byId.get('head-checks').expected.checks, [
    { name: 'lint', state: 'failed', url: 'job' },
  ]);
  assert.deepEqual(byId.get('merge-shortlist').expected.groups, {
    checks: [2],
    draft: [4],
    eligible: [1],
    queued: [3],
    unapproved: [5],
  });
  assert.deepEqual(byId.get('review-feedback').expected, { total: 1, unresolved: [] });
  for (const sha of Object.values(JSON.parse(byId.get('author-rereview').params.previous_heads))) {
    assert.match(sha, /^[0-9a-f]{40}$/);
  }
});
test('a push or closure between reference reads invalidates the snapshot', async () => {
  await assert.rejects(
    capture(undefined, fixture([{ ...refs[0], headRefOid: earlier }, ...refs.slice(1)])),
    /changed during capture/,
  );
  await assert.rejects(capture(undefined, fixture(refs.slice(1))), /matching lists/);
});
