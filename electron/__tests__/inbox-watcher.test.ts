import { readFileSync, renameSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { expect, test, vi } from 'vite-plus/test';
import { createTemporaryDirectorySync } from '../../core/__tests__/helpers/resources.ts';
import type { InboxSnapshot } from '../../core/inbox.ts';

const { watchInbox } = createRequire(import.meta.url)(
  '../main/inbox-watcher.cjs',
) as typeof import('../main/inbox-watcher.cjs');

const snapshot = (headSha: string, snoozedUntil?: number): InboxSnapshot => ({
  items: [
    {
      id: 'org/project#1',
      repo: 'org/project',
      headSha,
      number: 1,
      status: 'ready',
      author: 'alex',
      title: 'Feature',
      updatedAt: 1,
      url: 'https://github.com/org/project/pull/1',
      snoozedUntil,
    },
  ],
  jobs: [],
  subscriptions: [],
  settings: { enabled: true, paused: false, notifications: true },
});

function monitor(directory: string, fetch: () => Promise<InboxSnapshot>) {
  const read = vi.fn(fetch);
  const onChange = vi.fn();
  const onSnapshot = vi.fn();
  const watcher = watchInbox({ directory, read, onChange, onSnapshot });
  return { ...watcher, read, onChange, onSnapshot, [Symbol.dispose]: watcher.close };
}

test('shares one snapshot across windows and publishes only committed WAL updates', async () => {
  using dir = createTemporaryDirectorySync('codiff-watcher-');
  const path = join(dir.path, 'inbox.sqlite3');
  using db = new DatabaseSync(path);
  const schema = readFileSync(
    new URL('../../config/review-state/inbox.sql', import.meta.url),
    'utf8',
  );
  db.exec(schema);
  db.exec("CREATE TABLE data (head TEXT); INSERT INTO data VALUES ('a')");
  using watcher = monitor(dir.path, async () => {
    // Like the Rust CLI, open another connection and ensure the schema on every read.
    using reader = new DatabaseSync(path);
    reader.exec(schema);
    return snapshot(String(reader.prepare('SELECT head FROM data').get()?.head));
  });
  // Visible renderers request a snapshot in response to each invalidation.
  watcher.onChange.mockImplementation(() => {
    void watcher.list();
  });
  const [a, b] = await Promise.all([watcher.list(), watcher.list()]);
  expect(a).toBe(b);
  expect(watcher.read).toHaveBeenCalledTimes(1);
  expect(watcher.onChange).not.toHaveBeenCalled();
  db.exec("BEGIN; UPDATE data SET head='intermediate'; ROLLBACK; PRAGMA wal_checkpoint(PASSIVE)");
  await wait(180);
  expect(watcher.onChange).not.toHaveBeenCalled();
  db.exec("UPDATE data SET head='b'; UPDATE data SET head='c'");
  await vi.waitFor(() => expect(watcher.onChange).toHaveBeenCalledTimes(1), { timeout: 3000 });
  expect(watcher.onSnapshot).toHaveBeenLastCalledWith(snapshot('c'));
  expect(await watcher.list()).toEqual(snapshot('c'));
  expect(watcher.read).toHaveBeenCalledTimes(2);
  // IPC writes check immediately. Delayed filesystem events must not replay them.
  db.exec("UPDATE data SET head='d'");
  watcher.check();
  expect(await watcher.list()).toEqual(snapshot('d'));
  await wait(180);
  expect(watcher.onChange).toHaveBeenCalledTimes(2);
  expect(watcher.read).toHaveBeenCalledTimes(3);
  // Other CLI readers must not trigger another round of change notifications.
  for (let i = 0; i < 4; i++) {
    using reader = new DatabaseSync(path);
    reader.exec(schema);
  }
  await wait(180);
  expect(watcher.onChange).toHaveBeenCalledTimes(2);
  expect(watcher.read).toHaveBeenCalledTimes(3);
});

test('handles first launch and replacement without keeping the previous DB identity', async () => {
  using dir = createTemporaryDirectorySync('codiff-watcher-');
  const path = join(dir.path, 'inbox.sqlite3');
  const create = (file: string, head: string) => {
    using db = new DatabaseSync(file);
    db.exec('CREATE TABLE data (head TEXT)');
    db.prepare('INSERT INTO data VALUES (?)').run(head);
  };
  let initial = true;
  using watcher = monitor(dir.path, async () => {
    if (initial) {
      initial = false;
      create(path, 'a');
    }
    using reader = new DatabaseSync(path, { readOnly: true });
    return snapshot(String(reader.prepare('SELECT head FROM data').get()?.head));
  });
  expect(await watcher.list()).toEqual(snapshot('a'));
  expect(watcher.onSnapshot).toHaveBeenCalledTimes(1);
  expect(watcher.onChange).not.toHaveBeenCalled();
  create(path + '.tmp', 'b');
  renameSync(path + '.tmp', path);
  await vi.waitFor(() => expect(watcher.onChange).toHaveBeenCalledTimes(1), { timeout: 3000 });
  expect(await watcher.list()).toEqual(snapshot('b'));
});

test('discards a stale read, retries errors and cancels delivery after closing', async () => {
  using dir = createTemporaryDirectorySync('codiff-watcher-');
  using db = new DatabaseSync(join(dir.path, 'inbox.sqlite3'));
  db.exec('CREATE TABLE data (head TEXT)');
  using watcher = monitor(dir.path, async () => snapshot('new'));
  const stale = Promise.withResolvers<InboxSnapshot>();
  watcher.read.mockImplementationOnce(() => stale.promise);
  const first = watcher.list();
  db.exec("INSERT INTO data VALUES ('new')");
  stale.resolve(snapshot('old'));
  expect(await first).toEqual(snapshot('new'));
  expect(watcher.onSnapshot).toHaveBeenCalledTimes(1);
  db.exec('DELETE FROM data');
  watcher.read.mockRejectedValueOnce(new Error('Unavailable'));
  await expect(watcher.list()).rejects.toThrow('Unavailable');
  await watcher.list();
  expect(watcher.onChange).toHaveBeenCalledTimes(1);
  db.exec("INSERT INTO data VALUES ('other')");
  const late = Promise.withResolvers<InboxSnapshot>();
  watcher.read.mockImplementationOnce(() => late.promise);
  const last = watcher.list();
  watcher.close();
  late.resolve(snapshot('other'));
  await expect(last).rejects.toThrow('Inbox closed');
  expect(watcher.onSnapshot).toHaveBeenCalledTimes(2);
  expect(watcher.onChange).toHaveBeenCalledTimes(1);
});

test('wakes a snoozed item once at its deadline without an intervening write', async () => {
  using dir = createTemporaryDirectorySync('codiff-watcher-');
  const deadline = (Date.now() + 150) / 1000;
  using watcher = monitor(dir.path, async () => snapshot('a', deadline));
  await watcher.list();
  await vi.waitFor(() => expect(watcher.onChange).toHaveBeenCalledTimes(1), { timeout: 3000 });
  await watcher.list();
  expect(watcher.read).toHaveBeenCalledTimes(2);
});

test('publishes recovery when a CLI creates the database after a failed startup read', async () => {
  using dir = createTemporaryDirectorySync('codiff-watcher-');
  using watcher = monitor(dir.path, async () => snapshot('a'));
  watcher.read.mockRejectedValueOnce(new Error('Unavailable'));
  await expect(watcher.list()).rejects.toThrow('Unavailable');
  using db = new DatabaseSync(join(dir.path, 'inbox.sqlite3'));
  db.exec('CREATE TABLE data (head TEXT)');
  watcher.check();
  await vi.waitFor(() => expect(watcher.onChange).toHaveBeenCalledTimes(1), { timeout: 3000 });
  expect(watcher.onSnapshot).toHaveBeenCalledTimes(1);
  expect(await watcher.list()).toEqual(snapshot('a'));
});

test('resume reschedules a future deadline and wakes overdue items immediately', async () => {
  vi.useFakeTimers();
  try {
    using dir = createTemporaryDirectorySync('codiff-watcher-');
    const start = Date.now();
    const first = (start + 60_000) / 1000;
    const second = (start + 120_000) / 1000;
    using watcher = monitor(dir.path, async () => ({
      ...snapshot('a'),
      items: [
        snapshot('a', first).items[0],
        { ...snapshot('b', second).items[0], id: 'org/project#2', number: 2 },
      ],
    }));
    await watcher.list();
    // Advancing the wall clock leaves the pre-sleep timer untouched.
    vi.setSystemTime(start + 55_000);
    watcher.check();
    await watcher.list();
    expect(watcher.read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(watcher.onChange).toHaveBeenCalledTimes(1);
    vi.setSystemTime(start + 125_000);
    watcher.check();
    const { items } = await watcher.list();
    expect(items.map((item) => item.snoozedUntil)).toEqual([null, null]);
    expect(watcher.onChange).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(watcher.read).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

test('a snooze that expires during a CLI read never reaches the cache as active', async () => {
  vi.useFakeTimers();
  try {
    using dir = createTemporaryDirectorySync('codiff-watcher-');
    const result = Promise.withResolvers<InboxSnapshot>();
    using watcher = monitor(dir.path, () => result.promise);
    const deadline = (Date.now() + 1000) / 1000;
    const reading = watcher.list();
    await vi.advanceTimersByTimeAsync(1000);
    result.resolve(snapshot('a', deadline));
    expect((await reading).items[0].snoozedUntil).toBeNull();
    expect((await watcher.list()).items[0].snoozedUntil).toBeNull();
    expect(watcher.read).toHaveBeenCalledTimes(1);
    expect(watcher.onChange).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
