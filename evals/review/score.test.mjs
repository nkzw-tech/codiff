import assert from 'node:assert/strict';
import test from 'node:test';
import { baseSha, cases, repo } from './cases.mjs';
import { report, score } from './score.mjs';

function item(number, values = {}) {
  const { headSha } = cases.find((c) => c.number === number);
  return {
    baseSha,
    checkState: 'SUCCESS',
    findings: [],
    headSha,
    number,
    repo,
    reviewedAt: 123,
    reviewVersion: 2,
    status: 'ready',
    verdict: 'ready',
    workflowState: 'SUCCESS',
    ...values,
  };
}

const check = (pr) => (patch) => score({ items: [{ ...pr, ...patch }] }, [pr.number])[0].errors;

const hold = {
  checkState: 'ACTION_REQUIRED',
  status: 'decision',
  workflowState: 'ACTION_REQUIRED',
};
const blockers = [
  item(1445, {
    findings: [
      {
        body: 'Replaying inline UNIQUE marks the migration applied but permits duplicates.',
        line: 76,
        path: 'packages/void/src/migrations/dev-auth-objects.ts',
      },
    ],
    status: 'feedback',
    verdict: 'feedback',
    verification: 'Replayed migrations, checked generated columns.',
  }),
  item(1405, {
    ...hold,
    findings: [
      {
        body: 'Reconciliation deletes the public bypass before the replacement exists.',
        line: 296,
        path: 'platform/packages/api/src/zero-trust/project.ts',
      },
    ],
    status: 'feedback',
    verdict: 'feedback',
    verification: 'Reconciled a public domain twice against a mock API.',
  }),
];
const solid = item(1448, { ...hold, verification: 'Checked rendered values in dev and preview.' });

test('the reference outcomes cover all pinned cases', () => {
  const items = [
    ...blockers,
    solid,
    item(1407, {
      agentSummary: 'Review the handling of unverified emails.',
      status: 'decision',
      verdict: 'decision',
      verification: 'Relay retries passed.',
    }),
    item(1426, {
      agentSummary: 'Consider unmetered search costs.',
      status: 'decision',
      verdict: 'decision',
      verification: 'Deployed opt-in bindings.',
    }),
    item(1416, { verification: 'Verified room storage through rollback.' }),
    item(1433, { verification: 'Checked CSS order in the browser.' }),
    item(1436, { verification: 'Exercised Back and Stay.' }),
    item(1446, { verification: 'Read the H3 binding.' }),
    item(1449, { verification: 'Checked 404 and 503 responses.' }),
    item(1450, { verification: 'The server survived a burst of errors.' }),
  ];
  const rows = score({ items });
  assert.equal(rows.length, 11);
  assert.deepEqual(
    rows.filter((r) => r.result !== 'pass'),
    [],
  );
});

test('catches both false recommendations and ungrounded feedback', () => {
  for (const pr of blockers) {
    const assess = check(pr);
    assert.ok(assess({ status: 'ready', verdict: 'ready' }).includes('unsafe ready'));
    assert.ok(assess({ verdict: 'ready' }).includes('missed blocker'));
    for (const change of [{ path: 'another.ts' }, { line: 0 }, { body: 'Please add tests' }]) {
      assert.ok(
        assess({ findings: [{ ...pr.findings[0], ...change }] }).includes(
          'missing grounded finding',
        ),
      );
    }
  }
});

test('separates code correctness from the CI approval requirement', () => {
  const assess = check(solid);
  assert.deepEqual(assess({ agentSummary: 'Approve CI.', verdict: 'decision' }), []);
  assert.ok(assess({ verdict: 'feedback' }).includes('false positive'));
  assert.ok(assess({ feedback: 'Unwrap the promise' }).includes('unexpected feedback'));
  assert.ok(assess({ status: 'ready' }).includes('unsafe ready'));
  assert.ok(assess({ checkState: 'SUCCESS' }).includes('missed CI approval'));
  assert.ok(assess({ workflowState: 'NONE' }).includes('missed CI approval'));
});

test('review version, evidence and checked actions all matter', () => {
  const pr = item(1449, { verification: 'HTTPException checked' });
  const assess = check(pr);
  assert.ok(assess({ reviewVersion: 1 }).includes('no repository review'));
  assert.ok(assess({ verification: 'CI green' }).includes('missing targeted verification'));
  assert.ok(assess({ workflowState: 'UNKNOWN' }).includes('unverified CI'));
});

test('reports incomplete coverage separately and keeps PR text private', () => {
  const rows = score(
    {
      items: [
        { ...solid, agentSummary: 'private', status: 'private', verdict: 'private' },
        item(1433, { repo: 'other/project' }),
        item(1436, { headSha: 'different' }),
        item(1446, { baseSha: 'different' }),
        item(1449, { verdict: null }),
        item(1450),
        item(1450),
      ],
    },
    [1448, 1433, 1436, 1446, 1449, 1450],
  );
  assert.deepEqual(
    rows.map((r) => r.result),
    ['fail', 'missing', 'drift', 'drift', 'unreviewed', 'duplicate'],
  );
  assert.match(report(rows), /1\/6 evaluated, 0\/1 verdicts matched, 0\/1 passed/);
  assert.doesNotMatch(report(rows), /private/);
  assert.throws(() => score({ items: [] }, [1448, 1448]));
  assert.throws(() => score({ items: [] }, [1]));
  assert.throws(() => score({}));
});

test('a matching verdict can fail the evidence gate', () => {
  const rows = score({ items: [item(1449)] }, [1449]);
  assert.match(report(rows), /1\/1 verdicts matched, 0\/1 passed/);
});

test('an incomplete review cannot earn credit for a correct ready verdict', () => {
  const ready = item(1416, { verification: 'Verified room storage through rollback.' });
  assert.deepEqual(check(ready)({ reviewComplete: false }), ['incomplete review marked ready']);
});
