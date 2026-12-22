import { createRequire } from 'node:module';
import { expect, test, vi } from 'vite-plus/test';
const require = createRequire(import.meta.url);
const { createInboxPreloader } = require('../main/inbox-preload.cjs');
const id = 'org/project#9';
const url = 'https://github.com/org/project/pull/9';
const item = {
  activity: 'a',
  baseRef: 'main',
  baseSha: 'base',
  headSha: 'head',
  id,
  repo: 'org/project',
  updatedAt: 100,
  url,
};
const checkout = { path: '/local', url };
const snapshot = { items: [item], subscriptions: [{ path: checkout.path, repo: item.repo }] };
const result = { metadata: { base: { sha: 'base' }, head: { sha: 'head' } } };

test('preloading is bounded, read only and joins the one in-flight load on a click', async () => {
  const next = Promise.withResolvers<typeof result>();
  const read = vi.fn(() => next.promise);
  const loader = createInboxPreloader(read);
  loader.start({ ...snapshot, subscriptions: [] }, id);
  loader.start(snapshot, 'untracked');
  expect(read).not.toHaveBeenCalled();
  loader.start(snapshot, id);
  loader.start(snapshot, id);
  expect(read).toHaveBeenCalledTimes(1);
  expect(loader.take(snapshot, checkout).pending).toBe(next.promise);
  next.resolve(result);
  await next.promise;
  expect(loader.take(snapshot, checkout).pending).toBeUndefined();
});
test('a stale, moved, expired, or failed preload is ignored', async () => {
  const read = vi.fn(async () => result);
  const loader = createInboxPreloader(read);
  loader.start(snapshot, id);
  await Promise.resolve();
  for (const update of [
    { activity: 'b' },
    { headSha: 'new' },
    { baseSha: 'new' },
    { updatedAt: 112 },
  ]) {
    expect(
      loader.take({ ...snapshot, items: [{ ...item, ...update }] }, checkout).pending,
    ).toBeUndefined();
  }
  expect(loader.take(snapshot, { path: '/other', url }).pending).toBeUndefined();
  const now = Date.now();
  const spy = vi.spyOn(Date, 'now').mockReturnValue(now + 30_000);
  try {
    expect(loader.take(snapshot, checkout).pending).toBeUndefined();
  } finally {
    spy.mockRestore();
  }
  const failed = createInboxPreloader(async () => {
    throw new Error('offline');
  });
  failed.start(snapshot, id);
  await Promise.resolve();
  expect(failed.take(snapshot, checkout).pending).toBeUndefined();
});
