import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, expect, test, vi } from 'vite-plus/test';
import { handleInboxRequest } from './inbox.ts';

const migration = readFileSync(
  new URL('../../db/migrations/20261220165120_inbox_relay.sql', import.meta.url),
  'utf8',
);
const token = 'b'.repeat(64);
const device = createHash('sha256').update(token).digest('hex');
const origin = 'https://codiff.dev';
const secret = 'inbox-test-secret';
const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json', origin };
const payload = {
  installation: { id: 1 },
  pull_request: { body: 'unpublished draft', title: 'sensitive title' },
  repository: { full_name: 'owner/private', id: 22 },
};

const setup = () => {
  const db = new DatabaseSync(':memory:');
  db.exec(
    "CREATE TABLE user(id TEXT PRIMARY KEY,banned INTEGER); INSERT INTO user VALUES ('u',0),('v',0);" +
      "CREATE TABLE account(id TEXT PRIMARY KEY,userId TEXT,providerId TEXT,accountId TEXT);INSERT INTO account VALUES ('a','u','github','11'),('b','v','github','33');" +
      migration,
  );
  const DB = {
    prepare: (query: string) => ({
      bind: (...args: Array<SQLInputValue>) => {
        const statement = db.prepare(query);
        return {
          all: async () => ({ results: statement.all(...args) }),
          first: async () => statement.get(...args) ?? null,
          run: async () => statement.run(...args),
        };
      },
    }),
  } as unknown as D1Database;
  const env = { DB, INBOX_WEBHOOK_SECRET: secret, PUBLIC_ORIGIN: origin };
  const auth = { githubToken: vi.fn(async () => 'mock-server-token'), userId: 'u' };
  const send = (path: string, body: string, extra: Record<string, string> = headers) =>
    handleInboxRequest(
      new Request(origin + '/api/inbox/' + path, { body, headers: extra, method: 'POST' }),
      env,
      auth,
    );
  const post = (path: string, body: unknown = {}, extra?: Record<string, string>) =>
    send(path, JSON.stringify(body), extra);
  const hook = (
    event = 'pull_request',
    data: unknown = payload,
    delivery: string = crypto.randomUUID(),
    signedBody = JSON.stringify(data),
  ) =>
    post('webhook', data, {
      'x-github-delivery': delivery,
      'x-github-event': event,
      'x-hub-signature-256':
        'sha256=' + createHmac('sha256', secret).update(signedBody).digest('hex'),
    });
  const fetchMock = vi.fn(async () => github());
  vi.stubGlobal('fetch', fetchMock);
  return { auth, db, env, fetchMock, github, hook, post, send };
};
afterEach(() => vi.unstubAllGlobals());

test('authenticates exact bytes before decoding and stores only a deduplicated wake signal', async () => {
  const { db, hook, post, send } = setup();
  expect((await post('webhook', payload)).status).toBe(401);
  expect(
    (await hook('pull_request', payload, crypto.randomUUID(), JSON.stringify(payload) + ' '))
      .status,
  ).toBe(401);
  expect((await hook('ping', {})).status).toBe(200);
  expect((await hook('issues')).status).toBe(200);
  expect((await hook('issue_comment', { ...payload, issue: {} })).status).toBe(200);
  expect(
    (
      await send('webhook', 'bad', {
        'content-length': '99999999',
        'x-hub-signature-256': 'sha256=' + '0'.repeat(64),
      })
    ).status,
  ).toBe(413);
  expect(db.prepare('SELECT * FROM InboxDelivery').all()).toEqual([]);
  const delivery = crypto.randomUUID();
  for (let n = 0; n < 2; n++) {
    expect(
      (await hook('issue_comment', { ...payload, issue: { pull_request: {} } }, delivery)).status,
    ).toBe(200);
  }
  expect(db.prepare('SELECT * FROM InboxDelivery').all()).toEqual([
    { delivery, repository: 22, revision: expect.any(Number) },
  ]);
  db.close();
});

test('binds a device only after same-origin browser approval and checks ownership on every poll', async () => {
  const { auth, db, fetchMock, github, post } = setup();
  const request = { cursor: 0, repos: ['owner/private'] };
  expect((await post('changes', request)).status).toBe(401);
  expect(
    (await post('connect', { device }, { ...headers, origin: 'https://other.invalid' })).status,
  ).toBe(403);
  auth.userId = '';
  expect((await post('connect', { device })).status).toBe(401);
  auth.userId = 'u';
  expect((await post('connect', { device })).status).toBe(200);
  expect(auth.githubToken).toHaveBeenCalledWith('a', 'u');
  expect(db.prepare('SELECT device,accountId FROM InboxDevice').all()).toEqual([
    { accountId: 'a', device },
  ]);
  auth.userId = 'v';
  fetchMock.mockImplementationOnce(async () => github(33));
  expect((await post('connect', { device })).status).toBe(409);
  expect(
    (await post('changes', request, { ...headers, authorization: 'Bearer ' + device })).status,
  ).toBe(401);
  fetchMock.mockImplementationOnce(async () => github(33));
  expect((await post('changes', request)).status).toBe(401);
  expect(auth.githubToken).toHaveBeenLastCalledWith('a', 'u');
  expect((await post('disconnect')).status).toBe(200);
  expect((await post('changes', request)).status).toBe(401);
  db.close();
});

test('coalesces updates, excludes expired and unauthorized signals and rejects org-wide access', async () => {
  const { db, fetchMock, github, hook, post } = setup();
  expect((await post('connect', { device })).ok).toBe(true);
  for (const name of ['org', 'org/*', 'owner/private/issues']) {
    expect((await post('changes', { cursor: 0, repos: [name] })).status).toBe(400);
  }
  const repos = ['Owner/Private', 'owner/missing'];
  db.exec("INSERT INTO InboxDelivery VALUES (1,'expired',22)");
  await hook('check_run', { ...payload, repository: { id: 99 } });
  const poll = (cursor = 0) => post('changes', { cursor, repos });
  expect(await (await poll()).json()).toEqual({ changed: [], cursor: 0, denied: [repos[1]] });
  for (const event of [
    'pull_request_review',
    'pull_request_review_comment',
    'check_run',
    'check_suite',
    'status',
  ]) {
    expect((await hook(event)).ok).toBe(true);
  }
  const result = (await (await poll()).json()) as { cursor: number };
  expect(result).toEqual({ changed: [repos[0]], cursor: expect.any(Number), denied: [repos[1]] });
  expect(await (await poll(result.cursor)).json()).toEqual({ ...result, changed: [] });
  await hook();
  fetchMock.mockImplementationOnce(async () => github(11, false));
  expect(await (await poll(result.cursor)).json()).toEqual({
    changed: [],
    cursor: result.cursor,
    denied: repos,
  });
  expect(((await (await poll(result.cursor)).json()) as { cursor: number }).cursor).toBeGreaterThan(
    result.cursor,
  );
  fetchMock.mockImplementationOnce(async () => new Response('private error', { status: 503 }));
  const failed = await poll();
  expect(failed.status).toBe(503);
  expect(await failed.text()).not.toContain('private');
  db.exec('UPDATE InboxDevice SET expiresAt=1');
  expect((await poll()).status).toBe(401);
  db.close();
});

const github = (user = 11, accessible = true) =>
  Response.json({
    data: {
      r0: accessible ? { databaseId: 22, nameWithOwner: 'owner/private' } : null,
      r1: null,
      viewer: { databaseId: user },
    },
    errors: [{ type: 'NOT_FOUND' }],
  });

test('disconnection during authorization blocks an in-flight read', async () => {
  const { db, fetchMock, github, hook, post } = setup();
  expect((await post('connect', { device })).ok).toBe(true);
  await hook();
  fetchMock.mockImplementationOnce(async () => {
    await post('disconnect');
    return github();
  });
  expect((await post('changes', { cursor: 0, repos: ['owner/private'] })).status).toBe(401);
  db.close();
});

test('uses the first page boundary for large subscription lists', async () => {
  const { db, hook, post } = setup();
  expect((await post('connect', { device })).ok).toBe(true);
  const first = (await (
    await post('changes', {
      cursor: 0,
      repos: Array.from({ length: 100 }, (_, i) => 'other/project' + i),
    })
  ).json()) as { through: number };
  expect(first.through).toBeGreaterThan(0);
  await hook();
  const poll = { cursor: 0, repos: ['owner/private'] };
  expect(await (await post('changes', { ...poll, through: first.through })).json()).toEqual({
    changed: [],
    cursor: 0,
    denied: [],
  });
  expect(await (await post('changes', poll)).json()).toMatchObject({ changed: ['owner/private'] });
  db.exec('UPDATE user SET banned=1');
  expect((await post('changes', poll)).status).toBe(401);
  db.close();
});
