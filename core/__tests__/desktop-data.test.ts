/** @vitest-environment jsdom */
import { type EntityOf, view } from 'react-fate';
import { expect, test, vi, afterEach } from 'vite-plus/test';
import { type CodiffClient, createCodiffClient } from '../app/data/client.ts';
import { createInboxActions } from '../app/data/inbox-actions.ts';
import { prKey, revisionKey } from '../app/data/inbox-schema.ts';
import { createDefaultConfig } from '../config/defaults.ts';
import type { InboxItem, InboxRequest, InboxSnapshot } from '../inbox.ts';

const item: InboxItem = {
  author: 'sam',
  checks: [{ name: 'build', status: 'pending' }],
  feedback: 'Please test this.',
  findings: [{ body: 'Handle a timeout', title: 'Timeout' }],
  headSha: 'a',
  id: 'Owner/Repo#42',
  number: 42,
  repo: 'Owner/Repo',
  status: 'feedback',
  title: 'Fix the queue',
  updatedAt: 1,
  url: 'https://github.com/Owner/Repo/pull/42',
};
const initial: InboxSnapshot = {
  items: [item],
  jobs: [],
  settings: { enabled: true, paused: false },
  subscriptions: [{ path: '/repo', repo: item.repo }],
};
const PR = view<EntityOf<CodiffClient, 'PullRequest'>>()({
  discussion: { messages: true },
  nextComment: true,
  nextPush: true,
  removed: true,
  revision: { checks: { status: true }, feedback: true, row: true, status: true },
  snoozedUntil: true,
  tracked: true,
});
const Root = view<EntityOf<CodiffClient, 'Inbox'>>()({
  items: { removed: true, revision: { status: true } },
  settings: true,
  subscriptions: { path: true },
});
const Pin = view<EntityOf<CodiffClient, 'Revision'>>()({ feedback: true, row: true });

async function setup(inbox: (request: InboxRequest) => Promise<unknown>) {
  vi.stubGlobal('codiff', { inbox });
  const client = createCodiffClient();
  await client.mutations.inbox.snapshot({ input: initial });
  const actions = createInboxActions(client);
  const pr = () => client.peekView(PR, client.ref('PullRequest', prKey(item.id), PR))?.data;
  const root = () => client.peekView(Root, client.ref('Inbox', 'main', Root))!.data;
  const pinned = () =>
    client.peekView(Pin, client.ref('Revision', revisionKey(item.id, 'a'), Pin))?.data;
  return { actions, client, pinned, pr, root };
}
afterEach(() => vi.unstubAllGlobals());

test('a changed head updates the shared PR and keeps the reviewed revision', async () => {
  const next = {
    ...initial,
    items: [{ ...item, feedback: 'Second', headSha: 'b', status: 'ready' as const }],
  };
  const { actions, pinned, pr, root } = await setup(async () => next);
  await actions.refresh();
  expect(pr()?.revision.row.headSha).toBe('b');
  expect(root().items[0].revision.status).toBe('ready');
  expect(pinned()?.feedback).toBe(item.feedback);
});
test('removal updates every view immediately and rolls back if SQLite rejects the write', async () => {
  const pending = Promise.withResolvers<InboxSnapshot>();
  const { actions, pr, root } = await setup(() => pending.promise);
  const save = actions.invoke({ id: item.id, verb: 'remove' });
  expect(pr()?.removed).toBe(true);
  expect(root().items[0].removed).toBe(true);
  pending.reject(new Error('write failed'));
  await expect(save).rejects.toThrow('write failed');
  expect(pr()?.removed).toBe(false);
  expect(root().items[0].removed).toBe(false);
});
test('optimistic settings, snooze and restore settle against authoritative responses', async () => {
  let pending = Promise.withResolvers<InboxSnapshot>();
  const { actions, pr, root } = await setup(() => pending.promise);
  const save = actions.invoke({ paused: true, verb: 'settings' });
  expect(root().settings).toMatchObject({ enabled: true, paused: true });
  pending.resolve({ ...initial, settings: { ...initial.settings, paused: true } });
  await save;
  expect(root().settings.paused).toBe(true);
  pending = Promise.withResolvers();
  const snooze = actions.invoke({ id: item.id, minutes: 30, verb: 'snooze' });
  expect(pr()?.snoozedUntil).toBeGreaterThan(Date.now() / 1000);
  pending.resolve({ ...initial, items: [{ ...item, snoozedUntil: 9_999_999_999 }] });
  await snooze;
  expect(pr()?.snoozedUntil).toBe(9_999_999_999);
  pending = Promise.withResolvers();
  const restore = actions.invoke({ id: item.id, verb: 'restore' });
  expect(pr()?.snoozedUntil).toBeNull();
  pending.resolve(initial);
  await restore;
  expect(pr()?.snoozedUntil).toBeNull();
});
test.each(['author', 'any'] as const)(
  'snoozes for a comment from %s until sync wakes the PR',
  async (nextComment) => {
    const pending = Promise.withResolvers<InboxSnapshot>();
    const { actions, pr } = await setup((request) =>
      request.verb === 'list' ? Promise.resolve(initial) : pending.promise,
    );
    const snooze = actions.invoke({ id: item.id, nextComment, verb: 'snooze' });
    expect(pr()).toMatchObject({ nextComment, nextPush: false });
    expect(pr()?.snoozedUntil).toBeGreaterThan(Date.now() / 1000);
    pending.resolve({
      ...initial,
      items: [{ ...item, nextComment, snoozedUntil: 253_402_300_798 }],
    });
    await snooze;
    expect(pr()?.nextComment).toBe(nextComment);
    await actions.refresh();
    expect(pr()).toMatchObject({ nextComment: null, snoozedUntil: null });
  },
);
test('a late list result cannot undo a confirmed removal', async () => {
  const old = Promise.withResolvers<InboxSnapshot>();
  const { actions, pr } = await setup((request) =>
    request.verb === 'list'
      ? old.promise
      : Promise.resolve({ ...initial, items: [{ ...item, removed: true }] }),
  );
  const reading = actions.refresh();
  await actions.invoke({ id: item.id, verb: 'remove' });
  old.resolve(initial);
  await reading;
  expect(pr()?.removed).toBe(true);
});
test('repository discovery does not replace a subscription checkout path', async () => {
  const { actions, root } = await setup(async () => ({ repositories: [{ repo: 'owner/repo' }] }));
  await actions.invoke({ verb: 'repositories' });
  expect(root().subscriptions[0].path).toBe('/repo');
});
test('untracked PR checks share revision data without adding a subscription', async () => {
  const { actions, client, root } = await setup(async () => ({
    ...item,
    id: 'Other/Repo#9',
    repo: 'Other/Repo',
  }));
  await actions.invoke({ id: 'Other/Repo#9', verb: 'checks' });
  const other = client.peekView(PR, client.ref('PullRequest', 'other/repo#9', PR))?.data;
  expect(other?.revision.checks[0].status).toBe('pending');
  expect(other?.tracked).toBe(false);
  expect(root().items.length).toBe(1);
});

test('a check started before a push cannot replace the new head', async () => {
  const pending = Promise.withResolvers<InboxItem>();
  const next = { ...initial, items: [{ ...item, headSha: 'new' }] };
  const { actions, pr } = await setup((request) =>
    request.verb === 'checks' ? pending.promise : Promise.resolve(next),
  );
  const checking = actions.invoke({ id: item.id, verb: 'checks' });
  await actions.refresh();
  expect(pr()?.revision.row.headSha).toBe('new');
  pending.resolve(item);
  await checking;
  expect(pr()?.revision.row.headSha).toBe('new');
});
test('a late check cannot resurrect an unsubscribed PR', async () => {
  const pending = Promise.withResolvers<InboxItem>();
  const { actions, pr } = await setup((request) =>
    request.verb === 'checks'
      ? pending.promise
      : Promise.resolve({ ...initial, items: [], subscriptions: [] }),
  );
  const checking = actions.invoke({ id: item.id, verb: 'checks' });
  await actions.refresh();
  pending.resolve(item);
  await checking;
  expect(pr()).toBeUndefined();
});
test('rapid removal and restore commit in order and show the last intent immediately', async () => {
  const first = Promise.withResolvers<InboxSnapshot>();
  const second = Promise.withResolvers<InboxSnapshot>();
  const send = vi.fn((request: InboxRequest) =>
    request.verb === 'remove' ? first.promise : second.promise,
  );
  const { actions, pr } = await setup(send);
  const remove = actions.invoke({ id: item.id, verb: 'remove' });
  const restore = actions.invoke({ id: item.id, verb: 'restore' });
  expect(send).toHaveBeenCalledTimes(1);
  expect(pr()?.removed).toBe(false);
  first.resolve({ ...initial, items: [{ ...item, removed: true }] });
  await remove;
  expect(pr()?.removed).toBe(false);
  expect(send).toHaveBeenCalledTimes(2);
  second.resolve(initial);
  await restore;
  expect(pr()?.removed).toBe(false);
});
test.each([
  { action: 'merge', verb: 'merge' },
  { action: 'approve', verb: 'review' },
] as const)('a rejected $verb never changes the PR', async (command) => {
  const pending = Promise.withResolvers<InboxSnapshot>();
  const { actions, pr } = await setup(() => pending.promise);
  const request = actions.invoke({ ...command, headSha: item.headSha, id: item.id });
  expect(pr()?.revision.status).toBe('feedback');
  pending.reject(new Error('stale head'));
  await expect(request).rejects.toThrow('stale head');
  expect(pr()?.revision.status).toBe('feedback');
});

test('appearance updates immediately while whitespace changes wait for the confirmed config', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof createDefaultConfig>>();
  const { actions, client } = await setup(() => pending.promise);
  const prefs = view<EntityOf<CodiffClient, 'Preferences'>>()({ settings: true });
  const read = () =>
    client.peekView(prefs, client.ref('Preferences', 'main', prefs))!.data.settings;
  const current = read();
  const config = createDefaultConfig();
  const settings = {
    ...current,
    codeFontSize: current.codeFontSize + 1,
    showWhitespace: !current.showWhitespace,
  };
  const write = actions.invoke({
    settings: { codeFontSize: settings.codeFontSize, showWhitespace: settings.showWhitespace },
    verb: 'preferences',
  });
  expect(read()).toEqual({ ...current, codeFontSize: settings.codeFontSize });
  pending.resolve({ ...config, settings });
  await write;
  expect(read()).toEqual(settings);
});

test('notification refreshes wait for the first snapshot after an in-flight write', async () => {
  const pending = Promise.withResolvers<InboxSnapshot>();
  const next = { ...initial, items: [{ ...item, headSha: 'b' }] };
  const send = vi.fn((request: InboxRequest) =>
    request.verb === 'list' ? Promise.resolve(next) : pending.promise,
  );
  const { actions, pr } = await setup(send);
  const write = actions.invoke({ id: item.id, verb: 'remove' });
  const read = actions.refresh();
  expect(actions.refresh()).toBe(read);
  const seen = read.then(() => pr()?.revision.row.headSha);
  pending.resolve({ ...initial, items: [{ ...item, removed: true }] });
  await write;
  expect(await seen).toBe('b');
  expect(send).toHaveBeenCalledTimes(2);
});

test('notification reads are scoped to an account and version and ignore late reads after a reply', async () => {
  const key = { id: '1', version: 'v1' };
  const before = Promise.withResolvers<unknown>();
  const after = [{ author: 'reader', body: 'Sent', bot: false, id: '2', time: 'now' }];
  const fetch = vi.fn().mockReturnValueOnce(before.promise).mockResolvedValue(after);
  const {
    actions: { threads },
  } = await setup(fetch);
  const hover = threads.preload('reader', key);
  const open = threads.load('reader', key);
  expect(fetch).toHaveBeenCalledTimes(1);
  threads.invalidate('reader', key);
  await threads.load('reader', key);
  before.resolve([]);
  await Promise.all([hover, open]);
  expect(threads.peek('reader', key)).toEqual(after);
  expect(threads.peek('other', key)).toBeUndefined();
  expect(threads.peek('reader', { ...key, version: 'v2' })).toBeUndefined();
});

test('a failed notification preload retries and stale comments stay visible during revalidation', async () => {
  const key = { id: '1', version: 'v1' };
  const update = Promise.withResolvers<unknown>();
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce([])
    .mockReturnValueOnce(update.promise);
  const {
    actions: { threads },
  } = await setup(fetch);
  await threads.preload('reader', key);
  expect(threads.peek('reader', key)).toBeUndefined();
  await threads.load('reader', key);
  using _clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
  const refresh = threads.load('reader', key);
  expect(threads.peek('reader', key)).toEqual([]);
  expect(fetch).toHaveBeenCalledTimes(3);
  update.resolve([{ body: 'New comment' }]);
  await refresh;
  expect(threads.peek('reader', key)).toEqual([{ body: 'New comment' }]);
});
