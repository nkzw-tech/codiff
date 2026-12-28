import assert from 'node:assert/strict';
import test from 'node:test';
import { summarize } from './usage.mjs';

test('counts cached input once, separates review modes and reports missing data', () => {
  const run = {
    effort: 'high',
    focus: 'full',
    mode: 'isolated',
    model: 'test',
    usage: { cached_input_tokens: 80, input_tokens: 100, output_tokens: 5 },
  };
  const result = summarize({
    items: [
      {},
      {
        reviewHistory: [
          { complete: true, run },
          { complete: false, run },
          { run: { ...run, mode: 'thread' } },
          { run: { ...run, focus: 'discussion' } },
          { run: { ...run, effort: 'low' } },
          { run: { ...run, model: 'other' } },
          { run: { ...run, usage: { ...run.usage, cached_input_tokens: 101 } } },
          { run: {} },
          {},
        ],
      },
    ],
  });
  assert.equal(result.missing, 3);
  assert.equal(result.groups.length, 5);
  assert.deepEqual(result.groups[0], {
    cached: 160,
    effort: 'high',
    focus: 'full',
    fresh: 40,
    incomplete: 1,
    mean: 105,
    mode: 'isolated',
    model: 'test',
    output: 10,
    reviews: 2,
    total: 210,
  });
});
