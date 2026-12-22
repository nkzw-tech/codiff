import assert from 'node:assert/strict';
import test from 'node:test';
import { report } from './report.mjs';

const cases = [{ expected: { sha: 'abc' }, id: 'head', question: 'Private question' }];
function attempt(status, ms, rep = 1) {
  return {
    arm: 'both',
    calls: [
      { argv: ['codiff'], bytes: 100, code: 0, ms: 1, output: 'private' },
      { argv: ['gh'], bytes: 20, code: 0, ms: 2, output: 'é' },
    ],
    id: 'head',
    model: 'gpt-6.2-sol',
    ms,
    rep,
    status,
    usage: { cached: 4, input: 11, output: 10, reasoning: 3 },
  };
}

test('reports valid denominators, inclusive deadlines and tool usage without printing command output', () => {
  const rows = [
    attempt('correct', 10_000),
    attempt('correct', 30_000, 2),
    attempt('correct', 60_000, 3),
    attempt('timeout', 120_000, 4),
    attempt('unsupported', 500, 5),
    attempt('infrastructure_error', 0, 6),
  ];
  const text = report([{ cases, label: 'trial', rows }]);
  assert.ok(
    text.includes(
      '| 3/5 | 3/5 | 1 | 2 | 3 | 1 | 30000 | 11 | 4 | 10 | 3 | 2 | 3 | 120 | 9 | 5/5 |',
    ),
  );
  assert.doesNotMatch(text, /private/i);
});

test('latency comparisons require the same task, model and repetition with two correct answers', () => {
  const before = {
    cases,
    label: 'before',
    rows: [attempt('correct', 5000), attempt('incorrect', 10, 2)],
  };
  const after = {
    cases,
    label: 'after',
    rows: [attempt('correct', 2000), attempt('correct', 1000, 2), attempt('correct', 2000, 3)],
  };
  const changed = {
    ...after,
    cases: [{ ...cases[0], expected: { sha: 'def' } }],
    label: 'changed',
  };
  const text = report([before, after, changed]);
  assert.ok(text.includes('| before/both | after/both | 1 | 5000 | 2000 | -3000 |'));
  assert.ok(text.includes('| before/both | changed/both | 0 | — | — | — |'));
  assert.ok(text.includes('| head | correct, incorrect | correct, correct, correct |'));
});

test('raw-only reports separate successful retrieval from answer evaluation', () => {
  const rows = ['retrieved', 'unsupported', 'error'].map((status, i) => ({
    ...attempt(status, 3, i + 1),
    arm: 'gh',
    model: 'raw',
  }));
  const text = report([{ cases, label: 'trial', rows }]);
  assert.ok(text.includes('| trial | gh | 1/3 | 1 | 1 | 0 | 2 | 3 | 120 | 9 |'));
  assert.doesNotMatch(text, /Agent answers|Paired correct answers/);
});

test('excludes changed facts from both scores and pairing, and excludes all rows if verification failed', () => {
  const run = { cases, label: 'before', rows: [attempt('correct', 40)] };
  const drifted = { ...run, drift: { changed: ['head'] }, label: 'drifted' };
  const failed = { ...run, drift: { changed: [], error: 'private server error' }, label: 'failed' };
  const text = report([run, drifted, failed]);
  assert.match(text, /evidence changed for head/);
  assert.match(text, /verification failed/);
  assert.doesNotMatch(text, /private/);
  for (const label of ['drifted', 'failed']) {
    assert.ok(text.includes('| ' + label + ' | gpt-6.2-sol | both | 0/0 | 0/0 | 0 | 0 | 0 | 1 |'));
    assert.ok(text.includes('| before/both | ' + label + '/both | 0 | — | — | — |'));
  }
});

test('warns about missing repetitions and respects raw and selected-case profiles', () => {
  const config = { arms: 'gh,both', cases: 'head', raw: true, repetitions: '2' };
  const trial = { cases: [...cases, { id: 'other' }], config, label: 'trial', rows: [] };
  const run = { ...trial, rows: [{ ...attempt('retrieved', 3), arm: 'gh', model: 'raw' }] };
  assert.match(report([trial]), /Missing 2 attempts across head\./);
  assert.match(report([run]), /Missing 1 attempt across head\./);
  assert.doesNotMatch(
    report([{ ...run, config: { ...config, repetitions: '1' } }]),
    /Incomplete run/,
  );
});

const row = (c, answer) => ({ ...attempt('incorrect', 50), answer, id: c.id });

test('facts accept exactly two format variations without giving strict time credit', () => {
  const scope = { expected: { implementation: 'a', test: 'b' }, id: 'change-scope' };
  const merge = { expected: { groups: { draft: [1] } }, id: 'merge-shortlist' };
  const rows = [
    row(scope, { implementation: ['a'], test: 'b' }),
    row(scope, { implementation: ['a', 'extra'], test: 'b' }),
    row(scope, { implementation: ['a'], test: 'wrong' }),
    row(merge, { blockers: { 1: 'draft' }, groups: { draft: [1] } }),
    row(merge, { blockers: { 2: 'draft' }, groups: { draft: [2] } }),
    row(merge, { blockers: { 1: 'draft' }, extra: true, groups: { draft: [1] } }),
    { ...row(scope, { implementation: 'a', test: ['b'] }), calls: [] },
  ];
  const text = report([{ cases: [scope, merge], label: 'trial', rows }]);
  assert.ok(text.includes('| 0/7 | 2/7 | 0 | 0 | 0 | 0 | — |'));
});

test('pooled timings pair each model with its own baseline', () => {
  const rows = [
    { ...attempt('correct', 100), arm: 'gh' },
    { ...attempt('correct', 500), arm: 'gh', model: 'gpt-6.3-astra' },
    attempt('correct', 150),
    { ...attempt('correct', 350), model: 'gpt-6.3-astra' },
  ];
  const text = report([{ cases, label: 'trial', rows }]);
  assert.ok(text.includes('| all | trial/gh | trial/both | 2 | 300 | 250 | -50 | 1 |'));
});
