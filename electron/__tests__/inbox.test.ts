import { createRequire } from 'node:module';
import { join } from 'node:path';
import { expect, test, vi } from 'vite-plus/test';
import type { InboxItem, InboxSnapshot } from '../../core/inbox.ts';

const require = createRequire(import.meta.url);
const { getCommandLineLaunchOptions } = require('../main/command-line.cjs');
const { binary, decisions, pairingURL, queuePump, run, threadURL } = require('../main/inbox.cjs');

test('retries deferred work without overlapping drains and stops on pause or shutdown', async () => {
  vi.useFakeTimers();
  try {
    const drain = vi.fn(async () => {});
    const pump = queuePump(drain);
    const settings = { enabled: true, paused: false };
    const snapshot = { jobs: [{ status: 'queued' }], settings };
    pump(snapshot);
    pump(snapshot);
    await vi.advanceTimersByTimeAsync(10000);
    expect(drain).toHaveBeenCalledTimes(2);
    pump({ ...snapshot, settings: { ...settings, paused: true } });
    await vi.advanceTimersByTimeAsync(10000);
    expect(drain).toHaveBeenCalledTimes(2);
    pump(snapshot);
    pump(undefined);
    await vi.advanceTimersByTimeAsync(10000);
    expect(drain).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

test('launches Inbox without a repository and preserves normal review arguments', () => {
  for (const flag of ['-i', '--inbox']) {
    expect(getCommandLineLaunchOptions(['codiff', flag])).toMatchObject({
      inbox: true,
      repositoryPathProvided: false,
    });
  }
  expect(getCommandLineLaunchOptions(['codiff', '/repo']).inbox).toBeUndefined();
  const name = process.platform === 'win32' ? 'codiff.exe' : 'codiff';
  expect(binary(true)).toBe(join(import.meta.dirname, '../../bin', name));
  expect(binary(false)).toBe(join(import.meta.dirname, '../../target/debug', name));
});

test('opens only relay pairing and actual Codex thread destinations', async () => {
  const route = '/inbox/connect#' + 'd'.repeat(64);
  for (const base of [
    'https://codiff.dev',
    'http://localhost:5222',
    'https://reviews.example.com',
  ]) {
    expect(pairingURL(base + route)).toBe(base + route);
  }
  for (const base of [
    'http://codiff.dev',
    'file://localhost',
    'https://untrusted@example.com',
    'https://codiff.dev/other',
  ]) {
    expect(() => pairingURL(base + route)).toThrow();
  }
  const thread = '12345678-abcd-1234-5678-0123456789ab';
  expect(threadURL(thread)).toBe('codex://threads/' + thread);
  expect(() => threadURL(thread + '?x')).toThrow();
  await expect(run('unused', { verb: 'daemon' })).rejects.toThrow('Unsupported');
});

test('decision notifications ignore startup, repeats, waiting and hidden items', () => {
  const changed = decisions();
  const item: InboxItem = {
    id: 'org/project#1',
    repo: 'org/project',
    headSha: 'a',
    number: 1,
    status: 'decision',
    author: 'alex',
    title: 'New feature',
    updatedAt: 1,
    url: 'https://github.com/org/project/pull/1',
  };
  const snapshot: InboxSnapshot = {
    items: [item],
    jobs: [],
    subscriptions: [],
    settings: { enabled: true, paused: false, notifications: true },
  };
  expect(changed(snapshot)).toEqual([]);
  expect(changed(snapshot)).toEqual([]);
  const ready = { ...item, status: 'ready' };
  expect(changed({ ...snapshot, items: [ready] })).toEqual([ready]);
  for (const edit of [
    { removed: true },
    { status: 'waiting' },
    { snoozedUntil: 5e9 },
    { status: 'merged' },
  ]) {
    expect(changed({ ...snapshot, items: [{ ...item, ...edit }] })).toEqual([]);
  }
  expect(changed({ ...snapshot, settings: { ...snapshot.settings, paused: true } })).toEqual([]);
  expect(changed(snapshot)).toEqual([]);
});
