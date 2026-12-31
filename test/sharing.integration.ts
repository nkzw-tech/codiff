import { createHash, createHmac } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { handleSharingApiRequest, type SharingBucket, type SharingEnv } from '../service/api.ts';
import { hashUploadIntentSecret } from '../service/upload-intent.ts';

const origin = 'https://test.codiff.local';
const webhookSecret = 'inbox-integration-test';

const workerDir = fileURLToPath(new URL('../web/dist/ssr/', import.meta.url));
const manifest = JSON.parse(
  readFileSync(join(workerDir, '../client/.vite/manifest.json'), 'utf8'),
) as Record<string, { file: string }>;
const migrationDir = fileURLToPath(new URL('../web/db/migrations/', import.meta.url));
const config = JSON.parse(readFileSync(join(workerDir, 'wrangler.json'), 'utf8')) as {
  compatibility_date: string;
  compatibility_flags: Array<string>;
  d1_databases: Array<{ binding: string; database_id: string }>;
  durable_objects: { bindings: Array<{ class_name: string; name: string }> };
  r2_buckets: Array<{ binding: string; bucket_name: string }>;
};
const workerFiles = (dir: string): Array<string> =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? workerFiles(path) : [path];
  });
const modules = workerFiles(workerDir)
  .filter((path) => path.endsWith('.js') || path.endsWith('.wasm'))
  .sort((a, b) =>
    relative(workerDir, a) === 'index.js'
      ? -1
      : relative(workerDir, b) === 'index.js'
        ? 1
        : a.localeCompare(b),
  )
  .map((path) => ({
    path,
    type: path.endsWith('.wasm') ? ('CompiledWasm' as const) : ('ESModule' as const),
  }));
const server = new Miniflare(
  convertV4MiniflareOptions({
    bindings: {
      AUTH_GITHUB_CLIENT_ID: 'test-github-client-id',
      AUTH_GITHUB_CLIENT_SECRET: 'test-github-client-secret',
      BETTER_AUTH_SECRET: 'test-better-auth-secret-at-least-32-characters',
      INBOX_WEBHOOK_SECRET: webhookSecret,
      PUBLIC_ORIGIN: origin,
    },
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
    d1Databases: Object.fromEntries(
      config.d1_databases.map(({ binding, database_id }) => [binding, database_id]),
    ),
    durableObjects: Object.fromEntries(
      config.durable_objects.bindings.map(({ class_name, name }) => [
        name,
        { className: class_name, useSQLite: true },
      ]),
    ),
    modules,
    modulesRoot: workerDir,
    outboundService: (request) => mockGitHub(request),
    r2Buckets: Object.fromEntries(
      config.r2_buckets.map(({ binding, bucket_name }) => [binding, bucket_name]),
    ),
    serviceBindings: {
      ASSETS: (request) =>
        new URL(request.url).pathname === '/.vite/manifest.json'
          ? Response.json(manifest)
          : new Response('Not Found', { status: 404 }),
    },
  }),
);
let env: { DB: D1Database; WALKTHROUGH_BUCKET: R2Bucket };
const SELF = {
  fetch: (...args: Parameters<typeof server.dispatchFetch>) => server.dispatchFetch(...args),
};

const migrationStatements = (sql: string): Array<string> => {
  const statements: Array<string> = [];
  let statement = '';
  let inTrigger = false;
  for (const line of sql.split('\n')) {
    if (/^CREATE TRIGGER\b/i.test(line)) {
      inTrigger = true;
    }
    statement += `${line}\n`;
    if (line.trimEnd().endsWith(';') && (!inTrigger || /^END;\s*$/i.test(line))) {
      statements.push(statement.trim());
      statement = '';
      inTrigger = false;
    }
  }
  if (statement.trim()) {
    throw new Error('Unterminated D1 migration statement.');
  }
  return statements;
};

beforeAll(async () => {
  env = await server.getBindings<typeof env>();
  const journal = JSON.parse(readFileSync(join(migrationDir, 'meta/_journal.json'), 'utf8')) as {
    entries: Array<{ tag: string }>;
  };
  for (const { tag } of journal.entries) {
    const sql = readFileSync(join(migrationDir, `${tag}.sql`), 'utf8');
    for (const statement of migrationStatements(sql)) {
      await env.DB.prepare(statement).run();
    }
  }
});

afterAll(async () => {
  await server.dispose();
});

const pages = [
  ['/', 'pages/index.tsx'],
  ['/stats', 'pages/stats.tsx'],
  ['/inbox/connect', 'pages/inbox/connect.tsx'],
  ['/w/shared-walkthrough', 'pages/w/[slug].tsx'],
  ['/connect/share-code', 'pages/connect/[code].tsx'],
];

test.each(pages)(
  'serves the shared head and preloads only the active page at %s',
  async (path, page) => {
    const response = await SELF.fetch(`${origin}${path}`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('<title>Codiff</title>');
    expect(html).toContain('lang="en"');
    expect(html).toContain('/apple-touch-icon.png');
    expect(html).toContain('/icon-dark.svg');
    const preloads = Array.from(
      html.matchAll(/rel="modulepreload" href="\/([^"]+)"/g),
      ([, file]) => file,
    );
    expect(preloads).toContain(manifest['pages/layout.tsx'].file);
    for (const [, route] of pages) {
      expect(preloads.includes(manifest[route].file)).toBe(route === page);
    }
  },
);

test('renders every guide page and resolves internal links on the server', async () => {
  const guide = new Map<string, string>();
  for (const file of readdirSync(new URL('../web/guide/', import.meta.url))) {
    if (!file.endsWith('.md')) {
      continue;
    }
    const path = file === 'index.md' ? '/guide' : '/guide/' + file.slice(0, -3);
    const response = await SELF.fetch(origin + path);
    expect(response.status, path).toBe(200);
    const html = await response.text();
    expect(html).toContain('<article>');
    expect(html).toContain('class="nkzw-contents-persistent"');
    guide.set(path, html);
  }
  const home = guide.get('/guide') ?? '';
  expect(home).toContain('<title>Getting started · Codiff</title>');
  const head = home.split('</head>')[0];
  const css = Array.from(head.matchAll(/<link rel="stylesheet" href="\/([^"]+)"/g), ([, file]) =>
    readFileSync(join(workerDir, '../client', file), 'utf8'),
  ).join('\n');
  for (const selector of [
    '.nkzw-site-row',
    '.nkzw-markdown',
    '.nkzw-code-block',
    '.guide-sidebar',
  ]) {
    expect(css.includes(selector), selector).toBe(true);
  }
  expect(guide.get('/guide/cli')).toContain('href="/guide/agents#install-the-codiff-skill"');
  for (const [path, html] of guide) {
    for (const [, href] of html.matchAll(/href="((?:\/guide|#)[^"]*)"/g)) {
      const [target, id] = href.split('#');
      const destination = guide.get(target || path);
      expect(destination, href).toBeDefined();
      if (id) {
        expect(destination, href).toContain(`id="${id}"`);
      }
    }
  }
  expect((await SELF.fetch(origin + '/guide/missing')).status).toBe(404);
});

test('returns 404 for unknown pages instead of rendering the home page', async () => {
  const response = await SELF.fetch(`${origin}/statss`);
  expect(response.status).toBe(404);
  const page = await response.text();
  expect(page).toContain('Page not found');
  expect(page).toContain('Back to Codiff');
});

const walkthroughSnapshot = {
  branch: 'feature/public-sharing',
  codiffVersion: '1.8.0',
  exportedAt: '2026-07-16T00:00:00.000Z',
  files: [{ path: 'src/review.ts', status: 'modified' }],
  kind: 'codiff-walkthrough-share',
  repository: {
    generalComments: [
      {
        comments: [
          {
            author: { login: 'grace', name: 'Grace Hopper' },
            body: 'Imported general context.',
            id: 'general-message',
            submittedAt: '2026-07-15T00:30:00.000Z',
          },
        ],
        id: 'general-thread',
      },
    ],
    root: '/private/source/path',
    source: {
      host: 'github.com',
      number: 42,
      projectPath: 'codiff/codiff',
      provider: 'github',
      title: 'Ship public sharing',
      type: 'pull-request',
      url: 'https://github.com/codiff/codiff/pull/42',
    },
  },
  reviewComments: [
    {
      author: { login: 'grace', name: 'Grace Hopper' },
      body: 'First imported diff comment.',
      filePath: 'src/review.ts',
      id: 'diff-message-1',
      lineNumber: 1,
      side: 'additions',
      submittedAt: '2026-07-15T00:00:00.000Z',
      threadId: 'diff-thread',
    },
    {
      author: { login: 'linus', name: 'Linus Torvalds' },
      body: 'Imported reply.',
      filePath: 'src/review.ts',
      id: 'diff-message-2',
      lineNumber: 1,
      side: 'additions',
      submittedAt: '2026-07-15T00:10:00.000Z',
      threadId: 'diff-thread',
    },
    {
      anchor: 'file',
      author: { login: 'margaret', name: 'Margaret Hamilton' },
      body: 'Imported file comment.',
      filePath: 'src/review.ts',
      id: 'file-message',
      submittedAt: '2026-07-15T00:20:00.000Z',
    },
  ],
  version: 1,
  walkthrough: {
    chapters: [],
    summary: 'An integration-test walkthrough.',
    title: 'Public sharing walkthrough',
  },
} as const;

type GitHubProfile = {
  avatarUrl: string;
  email: string;
  id: number;
  login: string;
  name: string;
};

type UploadIntent = {
  code: string;
  pollUrl: string;
  secret: string;
  status: 'claimed' | 'pending';
};

const ada: GitHubProfile = {
  avatarUrl: 'https://avatars.example/ada.png',
  email: 'ada@example.com',
  id: 42,
  login: 'ada',
  name: 'Ada Lovelace',
};

const grace: GitHubProfile = {
  avatarUrl: 'https://avatars.example/grace.png',
  email: 'grace@example.com',
  id: 43,
  login: 'grace',
  name: 'Grace Hopper',
};

const readJson = async <Value>(response: { json(): Promise<unknown> }) =>
  (await response.json()) as Value;

const readCookies = (response: { headers: { getSetCookie(): Array<string> } }) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';', 1)[0])
    .join('; ');

const clearState = async () => {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM ShareCommentMessage'),
    env.DB.prepare('DELETE FROM ShareCommentThread'),
    env.DB.prepare('DELETE FROM WalkthroughFile'),
    env.DB.prepare('DELETE FROM Walkthrough'),
    env.DB.prepare('DELETE FROM UploadIntent'),
    env.DB.prepare('DELETE FROM ShareDailyUsage'),
    env.DB.prepare('DELETE FROM InboxDelivery'),
    env.DB.prepare('DELETE FROM InboxDevice'),
    env.DB.prepare('DELETE FROM session'),
    env.DB.prepare('DELETE FROM account'),
    env.DB.prepare('DELETE FROM verification'),
    env.DB.prepare('DELETE FROM user'),
  ]);
  const objects = await env.WALKTHROUGH_BUCKET.list();
  await Promise.all(
    objects.objects.map(({ key }: { key: string }) => env.WALKTHROUGH_BUCKET.delete(key)),
  );
};

let activeGitHubProfile = ada;

const mockGitHub = async (request: {
  headers: { get(name: string): string | null };
  url: string;
}) => {
  const url = new URL(request.url);

  if (url.origin === 'https://github.com' && url.pathname === '/login/oauth/access_token') {
    return Response.json({
      access_token: `access-token-${activeGitHubProfile.login}`,
      scope: 'read:user,user:email',
      token_type: 'bearer',
    });
  }
  if (url.origin === 'https://api.github.com' && url.pathname === '/graphql') {
    if (request.headers.get('authorization') !== 'Bearer access-token-ada') {
      return new Response(null, { status: 401 });
    }
    return Response.json({
      data: {
        r0: { databaseId: 123, nameWithOwner: 'owner/project' },
        r1: { databaseId: 456, nameWithOwner: 'owner/public' },
        viewer: { databaseId: ada.id },
      },
    });
  }
  if (url.origin === 'https://api.github.com' && url.pathname.startsWith('/user/installations')) {
    if (request.headers.get('authorization') !== 'Bearer access-token-ada') {
      return new Response(null, { status: 401 });
    }
    if (url.pathname === '/user/installations') {
      return Response.json({
        installations: [
          {
            account: { login: 'owner' },
            events: ['pull_request'],
            id: 1,
            repository_selection: 'selected',
            suspended_at: null,
          },
        ],
        total_count: 1,
      });
    }
    if (url.pathname === '/user/installations/1/repositories') {
      return Response.json({ repositories: [{ id: 123 }], total_count: 1 });
    }
  }
  if (url.origin === 'https://api.github.com' && url.pathname === '/user') {
    return Response.json({
      avatar_url: activeGitHubProfile.avatarUrl,
      email: activeGitHubProfile.email,
      id: activeGitHubProfile.id,
      login: activeGitHubProfile.login,
      name: activeGitHubProfile.name,
    });
  }
  if (url.origin === 'https://api.github.com' && url.pathname === '/user/emails') {
    return Response.json([
      {
        email: activeGitHubProfile.email,
        primary: true,
        verified: true,
        visibility: 'private',
      },
    ]);
  }
  throw new Error(`Unexpected outbound request: ${request.url}`);
};

const signInWithGitHub = async (profile: GitHubProfile, callbackURL = '/') => {
  activeGitHubProfile = profile;
  const signInResponse = await SELF.fetch(`${origin}/api/auth/sign-in/social`, {
    body: JSON.stringify({ callbackURL, provider: 'github' }),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
  });
  expect(signInResponse.status).toBe(200);

  const signIn = await readJson<{ redirect: boolean; url: string }>(signInResponse);
  const authorizationUrl = new URL(signIn.url);
  expect(authorizationUrl.origin + authorizationUrl.pathname).toBe(
    'https://github.com/login/oauth/authorize',
  );
  expect(authorizationUrl.searchParams.get('client_id')).toBe('test-github-client-id');
  expect(authorizationUrl.searchParams.get('redirect_uri')).toBe(
    `${origin}/api/auth/callback/github`,
  );

  const callbackResponse = await SELF.fetch(
    `${origin}/api/auth/callback/github?code=integration-code&state=${authorizationUrl.searchParams.get('state')}`,
    {
      headers: { cookie: readCookies(signInResponse) },
      redirect: 'manual',
    },
  );
  expect(callbackResponse.status).toBe(302);
  expect(callbackResponse.headers.get('location')).toBe(callbackURL);
  return readCookies(callbackResponse);
};

const createIntent = async (cookie?: string) => {
  const response = await SELF.fetch(`${origin}/api/upload-intents`, {
    headers: cookie ? { cookie } : undefined,
    method: 'POST',
  });
  return { response, value: await readJson<UploadIntent & { resetAt?: string }>(response) };
};

const fateOperation = async (
  operation: Record<string, unknown>,
  options: { cookie?: string; secret?: string } = {},
) =>
  readJson<{
    results: Array<{
      data?: Record<string, unknown>;
      error?: { code: string; message?: string };
      id: string;
      ok: boolean;
    }>;
    version: number;
  }>(
    await SELF.fetch(`${origin}/fate`, {
      body: JSON.stringify({ operations: [operation], version: 4 }),
      headers: {
        'content-type': 'application/json',
        ...(options.cookie ? { cookie: options.cookie } : {}),
        ...(options.secret ? { 'x-codiff-upload-secret': options.secret } : {}),
      },
      method: 'POST',
    }),
  );

const queryShare = (slug: string, cookie?: string) =>
  fateOperation(
    {
      args: { slug },
      id: 'delete-capability',
      kind: 'query',
      name: 'walkthroughBySlug',
      select: ['canDelete', 'commentThreads.id', 'id'],
    },
    { cookie },
  );

const claimIntent = async (intent: UploadIntent, cookie: string) => {
  const result = await fateOperation(
    {
      args: { code: intent.code },
      id: 'claim-upload-intent',
      kind: 'query',
      name: 'uploadIntentByCode',
      select: ['expiresAt', 'id', 'status', 'walkthroughSlug'],
    },
    { cookie, secret: intent.secret },
  );
  expect(result.results[0]).toMatchObject({
    data: {
      id: expect.any(String),
      status: 'claimed',
      walkthroughSlug: null,
    },
    ok: true,
  });
  return result.results[0]!.data as {
    id: string;
    status: string;
    walkthroughSlug: null | string;
  };
};

const uploadShare = async (intent: UploadIntent, snapshot: unknown) =>
  SELF.fetch(`${origin}/api/uploads`, {
    body: JSON.stringify({
      snapshot,
      uploader: {
        email: 'private-uploader@example.com',
        name: 'Private Uploader',
      },
    }),
    headers: {
      authorization: `Bearer ${intent.secret}`,
      'content-type': 'application/json',
      'x-codiff-upload-code': intent.code,
    },
    method: 'POST',
  });

const createAndUpload = async (cookie: string): Promise<{ id: string; slug: string }> => {
  const { response, value: intent } = await createIntent(cookie);
  expect(response.status).toBe(200);
  expect(intent.status).toBe('claimed');
  const uploadResponse = await uploadShare(intent, walkthroughSnapshot);
  expect(uploadResponse.status).toBe(200);
  const upload = await readJson<{ slug: string }>(uploadResponse);
  const record = await env.DB.prepare(`SELECT id FROM Walkthrough WHERE slug = ?`)
    .bind(upload.slug)
    .first<{ id: string }>();
  if (!record) {
    throw new Error(`Expected the walkthrough share to be stored.`);
  }
  return { id: record.id, slug: upload.slug };
};

const mutate = (
  name: string,
  input: Record<string, unknown>,
  cookie: string | undefined,
  select: Array<string>,
) =>
  fateOperation(
    {
      id: name,
      input,
      kind: 'mutation',
      name,
      select,
    },
    { cookie },
  );

const setUsage = async (userId: string, walkthroughCount: number) => {
  await env.DB.prepare(
    `INSERT INTO ShareDailyUsage (date, userId, walkthroughCount)
     VALUES (?, ?, ?)
     ON CONFLICT (userId, date) DO UPDATE SET
       walkthroughCount = excluded.walkthroughCount`,
  )
    .bind(new Date().toISOString().slice(0, 10), userId, walkthroughCount)
    .run();
};

beforeEach(async () => {
  await clearState();
  activeGitHubProfile = ada;
});

test('requires GitHub authentication before an upload intent can persist or be claimed', async () => {
  const { response, value: intent } = await createIntent();
  expect(response.status).toBe(200);
  expect(intent).toMatchObject({
    code: expect.any(String),
    pollUrl: expect.stringContaining(`/api/upload-intents/${intent.code}`),
    secret: expect.any(String),
    status: 'pending',
  });
  expect(
    await env.DB.prepare('SELECT id FROM UploadIntent WHERE code = ?').bind(intent.code).first(),
  ).toBeNull();
  expect(await readJson(await SELF.fetch(intent.pollUrl))).toEqual({ status: 'pending' });
  expect((await uploadShare(intent, walkthroughSnapshot)).status).toBe(401);
  expect((await env.WALKTHROUGH_BUCKET.list()).objects).toHaveLength(0);
  expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM Walkthrough').first()).toEqual({
    count: 0,
  });

  const anonymousClaim = await fateOperation(
    {
      args: { code: intent.code },
      id: 'anonymous-claim',
      kind: 'query',
      name: 'uploadIntentByCode',
      select: ['id', 'status'],
    },
    { secret: intent.secret },
  );
  expect(anonymousClaim.results[0]).toMatchObject({
    error: { code: 'UNAUTHORIZED' },
    ok: false,
  });
  expect(
    await env.DB.prepare('SELECT id FROM UploadIntent WHERE code = ?').bind(intent.code).first(),
  ).toBeNull();

  const ownerCookie = await signInWithGitHub(ada, '/connect/integration');
  const session = await readJson<{
    user: {
      displayUsername: string;
      email: string;
      name: string;
      username: string;
    };
  }>(
    await SELF.fetch(`${origin}/api/auth/get-session`, {
      headers: { cookie: ownerCookie },
    }),
  );
  expect(session.user).toMatchObject({
    displayUsername: 'ada',
    email: 'ada@example.com',
    name: 'Ada Lovelace',
    username: 'ada',
  });

  const claimed = await claimIntent(intent, ownerCookie);
  expect(await readJson(await SELF.fetch(intent.pollUrl))).toEqual({
    status: 'claimed',
    uploadToken: intent.secret,
  });
  const stored = await env.DB.prepare(
    `SELECT UploadIntent.sharedByUserId, user.username
     FROM UploadIntent
     JOIN user ON user.id = UploadIntent.sharedByUserId
     WHERE UploadIntent.id = ?`,
  )
    .bind(claimed.id)
    .first();
  expect(stored).toEqual({
    sharedByUserId: expect.any(String),
    username: 'ada',
  });

  const otherCookie = await signInWithGitHub(grace, '/connect/integration');
  const otherAccountClaim = await fateOperation(
    {
      args: { code: intent.code },
      id: 'other-account-claim',
      kind: 'query',
      name: 'uploadIntentByCode',
      select: ['id', 'status'],
    },
    { cookie: otherCookie, secret: intent.secret },
  );
  expect(otherAccountClaim.results[0]).toMatchObject({
    error: { code: 'FORBIDDEN' },
    ok: false,
  });

  expect(
    await SELF.fetch(`${origin}/api/upload-intents/${intent.code}?secret=tampered`),
  ).toMatchObject({ status: 404 });
});

test('notifies a connected review of comments and deletion', async () => {
  const cookie = await signInWithGitHub(ada);
  const shared = await createAndUpload(cookie);
  const upgrade = await SELF.fetch(origin + '/review-updates/' + shared.id, {
    headers: { Upgrade: 'websocket' },
  });
  expect(upgrade.status).toBe(101);
  const socket = upgrade.webSocket!;
  socket.accept();
  try {
    const nextChange = () =>
      new Promise((resolve) =>
        socket.addEventListener('message', (event) => resolve(event.data), { once: true }),
      );
    const commentChange = nextChange();
    const comment = await mutate(
      'shareComment.createThread',
      {
        body: 'Visible in the connected review.',
        shareId: shared.id,
        target: { kind: 'walkthrough-general' },
      },
      cookie,
      ['id'],
    );
    expect(comment.results[0]?.ok).toBe(true);
    expect(await commentChange).toBe(JSON.stringify('changed'));
    const changed = nextChange();
    const result = await mutate('walkthrough.delete', { id: shared.id }, cookie, ['id']);
    expect(result.results[0]?.ok).toBe(true);
    expect(await changed).toBe(JSON.stringify('changed'));
  } finally {
    socket.close();
  }
});

test('stores immutable walkthrough shares through D1, R2, Fate, and polling', async () => {
  const cookie = await signInWithGitHub(ada);

  const { value: intent } = await createIntent(cookie);
  const uploadResponse = await uploadShare(intent, walkthroughSnapshot);
  expect(uploadResponse.status).toBe(200);
  const upload = await readJson<{ slug: string; status: string; url: string }>(uploadResponse);
  expect(upload).toEqual({
    slug: expect.any(String),
    status: 'uploaded',
    url: `${origin}/w/${upload.slug}`,
  });

  const stored = await env.DB.prepare(
    `SELECT objectKey, sharedByEmail, sharedByName, sharedByUserId, slug, title
       FROM Walkthrough WHERE slug = ?`,
  )
    .bind(upload.slug)
    .first<{
      objectKey: string;
      sharedByEmail: null | string;
      sharedByName: null | string;
      sharedByUserId: string;
      slug: string;
      title: string;
    }>();
  expect(stored).toMatchObject({
    sharedByEmail: null,
    sharedByName: null,
    sharedByUserId: expect.any(String),
    slug: upload.slug,
    title: 'Public sharing walkthrough',
  });
  if (!stored) {
    throw new Error(`Expected the walkthrough metadata.`);
  }

  const object = await env.WALKTHROUGH_BUCKET.get(stored.objectKey);
  expect(object).not.toBeNull();
  const canonicalSnapshot = await object!.json<Record<string, unknown>>();
  expect(canonicalSnapshot).toMatchObject({
    repository: { root: 'Shared Codiff review' },
  });
  expect(canonicalSnapshot).not.toMatchObject({
    repository: { root: '/private/source/path' },
  });

  const fateResult = await fateOperation({
    args: { slug: upload.slug },
    id: 'walkthrough',
    kind: 'query',
    name: 'walkthroughBySlug',
    select: ['id', 'slug', 'title'],
  });
  expect(fateResult.results[0]).toMatchObject({
    data: {
      id: expect.any(String),
      slug: upload.slug,
      title: 'Public sharing walkthrough',
    },
    ok: true,
  });

  const manifestResponse = await SELF.fetch(`${origin}/api/walkthroughs/${upload.slug}/manifest`);
  expect(manifestResponse.status).toBe(200);
  expect(manifestResponse.headers.get('cache-control')).toBe('private, no-store');
  expect(manifestResponse.headers.get('x-robots-tag')).toBe('noindex');
  expect(await manifestResponse.json()).toEqual(canonicalSnapshot);
  expect(await readJson(await SELF.fetch(intent.pollUrl))).toEqual({
    status: 'uploaded',
    url: upload.url,
  });

  const repeatedUpload = await uploadShare(intent, canonicalSnapshot);
  expect(repeatedUpload.status).toBe(401);
});

test('accepts only one concurrent upload for an intent', async () => {
  const cookie = await signInWithGitHub(ada);
  const { value: intent } = await createIntent(cookie);

  const responses = await Promise.all([
    uploadShare(intent, walkthroughSnapshot),
    uploadShare(intent, walkthroughSnapshot),
  ]);
  expect(responses.map((response) => response.status).sort((a, b) => a - b)).toEqual([200, 401]);

  const successful = responses.find((response) => response.status === 200);
  if (!successful) {
    throw new Error('Expected one upload to succeed.');
  }
  const upload = await readJson<{ slug: string }>(successful);
  expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM Walkthrough').first()).toEqual({
    count: 1,
  });
  expect(
    await env.DB.prepare('SELECT status, walkthroughSlug FROM UploadIntent WHERE code = ?')
      .bind(intent.code)
      .first(),
  ).toEqual({ status: 'uploaded', walkthroughSlug: upload.slug });
  expect((await env.WALKTHROUGH_BUCKET.list()).objects).toHaveLength(1);
});

test('enforces the daily quota and rolls R2 back on a D1 quota race', async () => {
  const cookie = await signInWithGitHub(ada);
  const owner = await env.DB.prepare('SELECT id FROM user WHERE email = ?')
    .bind(ada.email)
    .first<{ id: string }>();
  if (!owner) {
    throw new Error('Expected the authenticated user.');
  }

  const walkthroughIntent = (await createIntent(cookie)).value;
  await setUsage(owner.id, 50);
  const rejectedWalkthrough = await uploadShare(walkthroughIntent, walkthroughSnapshot);
  expect(rejectedWalkthrough.status).toBe(429);
  expect(await readJson(rejectedWalkthrough)).toMatchObject({
    error: 'share-quota-exceeded',
    resetAt: expect.stringMatching(/T00:00:00\.000Z$/),
  });
  expect(Number(rejectedWalkthrough.headers.get('retry-after'))).toBeGreaterThan(0);
  expect(
    await env.DB.prepare('SELECT status FROM UploadIntent WHERE code = ?')
      .bind(walkthroughIntent.code)
      .all(),
  ).toMatchObject({
    results: [{ status: 'claimed' }],
  });
  expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM Walkthrough').first()).toEqual({
    count: 0,
  });

  await setUsage(owner.id, 49);
  const lastAllowedIntent = (await createIntent(cookie)).value;
  expect((await uploadShare(lastAllowedIntent, walkthroughSnapshot)).status).toBe(200);
  const exhausted = await createIntent(cookie);
  expect(exhausted.response.status).toBe(429);
  expect(exhausted.value).toMatchObject({
    resetAt: expect.stringMatching(/T00:00:00\.000Z$/),
  });
  expect(Number(exhausted.response.headers.get('retry-after'))).toBeGreaterThan(0);
  expect(
    await env.DB.prepare('SELECT walkthroughCount FROM ShareDailyUsage WHERE userId = ?')
      .bind(owner.id)
      .first(),
  ).toEqual({ walkthroughCount: 50 });

  const rollbackSecret = 'rollback-secret';
  const rollbackCode = 'ROLLBACK01';
  const rollbackIntentId = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO UploadIntent (
      claimedAt, code, expiresAt, id, secretHash, sharedByUserId, status, updatedAt, uploadTokenHash
    ) VALUES (?, ?, ?, ?, ?, ?, 'claimed', ?, ?)`,
  )
    .bind(
      Math.floor(Date.now() / 1000),
      rollbackCode,
      Math.floor(Date.now() / 1000) + 600,
      rollbackIntentId,
      await hashUploadIntentSecret(rollbackSecret),
      owner.id,
      Math.floor(Date.now() / 1000),
      await hashUploadIntentSecret(rollbackSecret),
    )
    .run();
  await setUsage(owner.id, 50);

  let putKey: null | string = null;
  let deletedKey: null | string = null;
  const bucket: SharingBucket = {
    delete: async (key) => {
      deletedKey = key;
      return env.WALKTHROUGH_BUCKET.delete(key);
    },
    get: async (key) => env.WALKTHROUGH_BUCKET.get(key),
    put: async (key, value, options) => {
      putKey = key;
      return env.WALKTHROUGH_BUCKET.put(key, value, options);
    },
  };
  const rollbackResponse = await handleSharingApiRequest(
    new Request(`${origin}/api/uploads`, {
      body: JSON.stringify({ snapshot: walkthroughSnapshot }),
      headers: {
        authorization: `Bearer ${rollbackSecret}`,
        'content-type': 'application/json',
        'x-codiff-upload-code': rollbackCode,
      },
      method: 'POST',
    }),
    {
      BETTER_AUTH_SECRET: 'test-better-auth-secret-at-least-32-characters',
      DB: env.DB,
      PUBLIC_ORIGIN: origin,
      WALKTHROUGH_BUCKET: bucket,
    } satisfies SharingEnv,
    { enforceDailyQuota: false },
  );
  expect(rollbackResponse.status).toBe(429);
  expect(putKey).toEqual(expect.any(String));
  expect(deletedKey).toBe(putKey);
  expect(await env.WALKTHROUGH_BUCKET.get(putKey!)).toBeNull();
  expect(
    await env.DB.prepare('SELECT status, walkthroughSlug FROM UploadIntent WHERE id = ?')
      .bind(rollbackIntentId)
      .first(),
  ).toEqual({ status: 'claimed', walkthroughSlug: null });
  expect(
    await env.DB.prepare('SELECT COUNT(*) AS count FROM Walkthrough WHERE objectKey = ?')
      .bind(putKey)
      .first(),
  ).toEqual({ count: 0 });
});

test('enforces comment authentication, message ownership, and share-owner resolution', async () => {
  const ownerCookie = await signInWithGitHub(ada);
  const commenterCookie = await signInWithGitHub(grace);
  const sharedWalkthrough = await createAndUpload(ownerCookie);

  const queryComments = (cookie?: string) =>
    fateOperation(
      {
        args: { slug: sharedWalkthrough.slug },
        id: 'walkthrough-comments',
        kind: 'query',
        name: 'walkthroughBySlug',
        select: [
          'canResolveComments',
          'commentThreads.id',
          'commentThreads.messages.body',
          'commentThreads.messages.canEdit',
          'commentThreads.messages.id',
          'commentThreads.status',
          'id',
        ],
      },
      { cookie },
    );

  const imported = (await queryComments()).results[0];
  expect(imported).toMatchObject({ data: { canResolveComments: false }, ok: true });
  const threads = imported.data?.commentThreads as {
    items: Array<{ node: { messages: { items: Array<{ node: { canEdit: boolean } }> } } }>;
  };
  const messages = threads.items.flatMap(({ node }) => node.messages.items);
  expect(messages).toHaveLength(4);
  for (const message of messages) {
    expect(message.node.canEdit).toBe(false);
  }

  const createInput = {
    body: 'A comment from Grace.',
    shareId: sharedWalkthrough.id,
    target: { kind: 'walkthrough-general' },
  };
  const created = await mutate('shareComment.createThread', createInput, commenterCookie, [
    'id',
    'messages.body',
    'messages.canEdit',
    'messages.id',
  ]);
  expect(created.results[0]).toMatchObject({
    data: {
      messages: {
        items: [{ node: { body: 'A comment from Grace.', canEdit: true } }],
      },
    },
    ok: true,
  });
  const createdThread = created.results[0]?.data as
    | {
        id: string;
        messages: { items: Array<{ node: { id: string } }> };
      }
    | undefined;
  const threadId = createdThread?.id;
  const messageId = createdThread?.messages.items[0]?.node.id;
  if (!threadId || !messageId) {
    throw new Error('Expected a persisted comment thread.');
  }

  const countsBeforeAnonymousMutations = await env.DB.prepare(
    `SELECT
      (SELECT COUNT(*) FROM ShareCommentThread) AS threads,
      (SELECT COUNT(*) FROM ShareCommentMessage) AS messages`,
  ).first();
  const anonymousMutations = [
    mutate('shareComment.createThread', createInput, undefined, ['id']),
    mutate('shareComment.reply', { body: 'Anonymous reply.', threadId }, undefined, ['id']),
    mutate('shareComment.updateMessage', { body: 'Anonymous edit.', messageId }, undefined, ['id']),
    mutate('shareComment.deleteMessage', { id: messageId }, undefined, ['id']),
    mutate('shareComment.resolveThread', { resolved: true, threadId }, undefined, ['id']),
  ];
  for (const result of await Promise.all(anonymousMutations)) {
    expect(result.results[0]).toMatchObject({
      error: { code: 'UNAUTHORIZED' },
      ok: false,
    });
  }
  expect(
    await env.DB.prepare(
      `SELECT
        (SELECT COUNT(*) FROM ShareCommentThread) AS threads,
        (SELECT COUNT(*) FROM ShareCommentMessage) AS messages`,
    ).first(),
  ).toEqual(countsBeforeAnonymousMutations);

  for (const result of [
    await mutate('shareComment.updateMessage', { body: 'Owner edit.', messageId }, ownerCookie, [
      'id',
    ]),
    await mutate('shareComment.deleteMessage', { id: messageId }, ownerCookie, ['id']),
  ]) {
    expect(result.results[0]).toMatchObject({
      error: { code: 'FORBIDDEN' },
      ok: false,
    });
  }
  expect(
    (
      await mutate('shareComment.resolveThread', { resolved: true, threadId }, commenterCookie, [
        'id',
      ])
    ).results[0],
  ).toMatchObject({ error: { code: 'FORBIDDEN' }, ok: false });

  expect(
    (
      await mutate(
        'shareComment.updateMessage',
        { body: 'Edited by Grace.', messageId },
        commenterCookie,
        ['body', 'id'],
      )
    ).results[0],
  ).toMatchObject({ data: { body: 'Edited by Grace.' }, ok: true });
  expect(
    (
      await mutate('shareComment.resolveThread', { resolved: true, threadId }, ownerCookie, [
        'id',
        'status',
      ])
    ).results[0],
  ).toMatchObject({ data: { status: 'resolved' }, ok: true });
  expect(
    (
      await mutate(
        'shareComment.reply',
        { body: 'Reply while resolved.', threadId },
        commenterCookie,
        ['id'],
      )
    ).results[0],
  ).toMatchObject({ error: { code: 'BAD_REQUEST' }, ok: false });
  expect(
    (
      await mutate('shareComment.resolveThread', { resolved: false, threadId }, ownerCookie, [
        'id',
        'status',
      ])
    ).results[0],
  ).toMatchObject({ data: { status: 'open' }, ok: true });
  expect(
    (await mutate('shareComment.deleteMessage', { id: messageId }, commenterCookie, ['id']))
      .results[0],
  ).toMatchObject({ data: { id: messageId }, ok: true });
  expect(
    await env.DB.prepare('SELECT id FROM ShareCommentThread WHERE id = ?').bind(threadId).first(),
  ).toBeNull();

  expect((await queryComments(ownerCookie)).results[0]).toMatchObject({
    data: { canResolveComments: true },
    ok: true,
  });
});

test('allows only share owners to delete walkthroughs', async () => {
  const ownerCookie = await signInWithGitHub(ada);
  const otherCookie = await signInWithGitHub(grace);
  const sharedWalkthrough = await createAndUpload(ownerCookie);

  expect((await queryShare(sharedWalkthrough.slug)).results[0]).toMatchObject({
    data: { canDelete: false },
    ok: true,
  });
  expect((await queryShare(sharedWalkthrough.slug, otherCookie)).results[0]).toMatchObject({
    data: { canDelete: false },
    ok: true,
  });
  expect((await queryShare(sharedWalkthrough.slug, ownerCookie)).results[0]).toMatchObject({
    data: { canDelete: true },
    ok: true,
  });

  const anonymous = await mutate('walkthrough.delete', { id: sharedWalkthrough.id }, undefined, [
    'id',
  ]);
  expect(anonymous.results[0]).toMatchObject({
    error: { code: 'UNAUTHORIZED' },
    ok: false,
  });
  const other = await mutate('walkthrough.delete', { id: sharedWalkthrough.id }, otherCookie, [
    'id',
  ]);
  expect(other.results[0]).toMatchObject({
    error: { code: 'FORBIDDEN' },
    ok: false,
  });

  const walkthroughRecord = await env.DB.prepare('SELECT objectKey FROM Walkthrough WHERE id = ?')
    .bind(sharedWalkthrough.id)
    .first<{ objectKey: string }>();
  if (!walkthroughRecord) {
    throw new Error('Expected both shares to exist before deletion.');
  }
  expect(await env.WALKTHROUGH_BUCKET.get(walkthroughRecord.objectKey)).not.toBeNull();

  expect(
    (await mutate('walkthrough.delete', { id: sharedWalkthrough.id }, ownerCookie, ['id']))
      .results[0],
  ).toMatchObject({ data: { id: sharedWalkthrough.id }, ok: true });

  expect(
    await env.DB.prepare('SELECT id FROM Walkthrough WHERE id = ?')
      .bind(sharedWalkthrough.id)
      .first(),
  ).toBeNull();
  expect(
    await env.DB.prepare(
      `SELECT COUNT(*) AS count FROM ShareCommentThread
       WHERE walkthroughId = ?`,
    )
      .bind(sharedWalkthrough.id)
      .first(),
  ).toEqual({ count: 0 });
  expect(await env.WALKTHROUGH_BUCKET.get(walkthroughRecord.objectKey)).toBeNull();
});

test('paginates replies independently across more threads than fit in one D1 query', async () => {
  const { id, slug } = await createAndUpload(await signInWithGitHub(ada));
  await env.DB.batch([
    env.DB.prepare('UPDATE Walkthrough SET commentsImportedAt = unixepoch() WHERE id = ?').bind(id),
    env.DB.prepare(`
      WITH RECURSIVE series(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM series WHERE n < 105)
      INSERT INTO ShareCommentThread (id, kind, walkthroughId)
      SELECT 'thread-' || n, 'walkthrough-general', ? FROM series
    `).bind(id),
    env.DB.prepare(`
      INSERT INTO ShareCommentMessage (id, authorName, body, threadId, createdAt)
      SELECT id || '-a', 'Ada', 'First', id, 1 FROM ShareCommentThread
      UNION ALL SELECT id || '-b', 'Grace', 'Second', id, 2 FROM ShareCommentThread
    `),
  ]);

  const response = await fateOperation({
    args: { slug },
    id: 'paged-comments',
    kind: 'query',
    name: 'walkthroughBySlug',
    select: ['commentThreads.id', 'commentThreads.messages.body'],
    selectionArgs: { commentThreads: { first: 101 }, 'commentThreads.messages': { first: 1 } },
  });
  expect(response.version).toBe(4);
  expect(response.results[0]?.ok).toBe(true);
  const threads = response.results[0]?.data?.commentThreads as {
    items: Array<{ node: { messages: { items: Array<unknown> } } }>;
  };
  expect(threads.items).toHaveLength(101);
  for (const { node } of threads.items) {
    expect(node.messages.items).toMatchObject([{ node: { body: 'First' } }]);
  }
});

test('imports walkthrough discussions once and indexes valid comment files lazily', async () => {
  const cookie = await signInWithGitHub(ada);
  const sharedWalkthrough = await createAndUpload(cookie);
  const storedBefore = await env.DB.prepare(
    'SELECT commentsImportedAt, filesIndexedAt, objectKey FROM Walkthrough WHERE id = ?',
  )
    .bind(sharedWalkthrough.id)
    .first<{
      commentsImportedAt: null | number;
      filesIndexedAt: null | number;
      objectKey: string;
    }>();
  expect(storedBefore).toMatchObject({
    commentsImportedAt: null,
    filesIndexedAt: null,
  });
  expect(
    await env.DB.prepare('SELECT COUNT(*) AS count FROM WalkthroughFile WHERE walkthroughId = ?')
      .bind(sharedWalkthrough.id)
      .first(),
  ).toEqual({ count: 0 });

  const query = () =>
    fateOperation(
      {
        args: { slug: sharedWalkthrough.slug },
        id: 'walkthrough-comments',
        kind: 'query',
        name: 'walkthroughBySlug',
        select: [
          'commentThreads.filePath',
          'commentThreads.id',
          'commentThreads.kind',
          'commentThreads.lineNumber',
          'commentThreads.messages.body',
          'commentThreads.sectionId',
          'commentThreads.side',
          'id',
        ],
      },
      { cookie },
    );
  const [firstQuery, secondQuery] = await Promise.all([query(), query()]);
  expect(firstQuery.results[0]?.ok).toBe(true);
  expect(secondQuery.results[0]?.ok).toBe(true);
  const importedThreads = firstQuery.results[0]?.data?.commentThreads as
    | { items: Array<unknown> }
    | undefined;
  expect(importedThreads?.items).toHaveLength(3);
  expect(
    await env.DB.prepare(
      `SELECT
        (SELECT COUNT(*) FROM ShareCommentThread WHERE walkthroughId = ?) AS threads,
        (SELECT COUNT(*) FROM ShareCommentMessage
         WHERE threadId IN (SELECT id FROM ShareCommentThread WHERE walkthroughId = ?)) AS messages`,
    )
      .bind(sharedWalkthrough.id, sharedWalkthrough.id)
      .first(),
  ).toEqual({ messages: 4, threads: 3 });

  const createWalkthroughComment = (target: Record<string, unknown>) =>
    mutate(
      'shareComment.createThread',
      {
        body: 'Added from codiff.dev.',
        shareId: sharedWalkthrough.id,
        target,
      },
      cookie,
      ['id', 'kind'],
    );

  expect(
    (
      await createWalkthroughComment({
        filePath: 'src/review.ts',
        kind: 'walkthrough-diff',
        lineNumber: 1,
        sectionId: 'src/review.ts:unstaged',
        side: 'additions',
      })
    ).results[0],
  ).toMatchObject({ data: { kind: 'walkthrough-diff' }, ok: true });
  const persistedComments = (await query()).results[0]?.data?.commentThreads as
    | {
        items: Array<{
          node: {
            filePath: string | null;
            kind: string;
            lineNumber: number | null;
            messages: { items: Array<{ node: { body: string } }> };
            sectionId: string | null;
            side: string | null;
          };
        }>;
      }
    | undefined;
  expect(
    persistedComments?.items.find(({ node }) =>
      node.messages.items.some(({ node: message }) => message.body === 'Added from codiff.dev.'),
    )?.node,
  ).toMatchObject({
    filePath: 'src/review.ts',
    kind: 'walkthrough-diff',
    lineNumber: 1,
    sectionId: 'src/review.ts:unstaged',
    side: 'additions',
  });
  expect(
    await env.DB.prepare('SELECT path FROM WalkthroughFile WHERE walkthroughId = ?')
      .bind(sharedWalkthrough.id)
      .all(),
  ).toMatchObject({ results: [{ path: 'src/review.ts' }] });
  expect(
    await env.DB.prepare('SELECT filesIndexedAt FROM Walkthrough WHERE id = ?')
      .bind(sharedWalkthrough.id)
      .first(),
  ).toMatchObject({ filesIndexedAt: expect.any(Number) });

  if (!storedBefore) {
    throw new Error('Expected walkthrough storage metadata.');
  }
  await env.WALKTHROUGH_BUCKET.delete(storedBefore.objectKey);
  expect(
    (
      await createWalkthroughComment({
        anchor: 'file',
        filePath: 'src/review.ts',
        kind: 'walkthrough-diff',
      })
    ).results[0],
  ).toMatchObject({ data: { kind: 'walkthrough-diff' }, ok: true });
  expect(
    (
      await createWalkthroughComment({
        filePath: 'src/missing.ts',
        kind: 'walkthrough-diff',
        lineNumber: 1,
        side: 'additions',
      })
    ).results[0],
  ).toMatchObject({ error: { code: 'BAD_REQUEST' }, ok: false });
  expect(
    await env.DB.prepare('SELECT COUNT(*) AS count FROM WalkthroughFile WHERE walkthroughId = ?')
      .bind(sharedWalkthrough.id)
      .first(),
  ).toEqual({ count: 1 });
});

test('serves public statistics and stable errors without storing invalid uploads', async () => {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const daySeconds = 24 * 60 * 60;
  const insertWalkthrough = env.DB.prepare(
    `INSERT INTO Walkthrough (
      byteSize, codiffVersion, createdAt, id, objectKey, schemaVersion, sha256, slug,
      sourceType, title, updatedAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  await env.DB.batch([
    insertWalkthrough.bind(
      100,
      '1.8.0',
      nowSeconds - 2 * daySeconds,
      'stats-walkthrough',
      'walkthroughs/stats-walkthrough/manifest.json',
      1,
      'stats-walkthrough-sha',
      'stats-walkthrough',
      'commit',
      'Stats walkthrough',
      nowSeconds - 2 * daySeconds,
    ),
  ]);

  const statsPage = await SELF.fetch(`${origin}/stats`);
  expect(statsPage.status).toBe(200);
  expect(statsPage.headers.get('content-type')).toContain('text/html');
  const statsResult = await fateOperation({
    id: 'sharing-stats',
    kind: 'query',
    name: 'sharingStats',
    select: ['days.date', 'days.walkthroughs', 'id', 'maxDailyShares', 'totalWalkthroughs'],
  });
  expect(statsResult.results[0]).toMatchObject({
    data: {
      days: { items: expect.any(Array) },
      maxDailyShares: 1,
      totalWalkthroughs: 1,
    },
    ok: true,
  });
  const statsDays = statsResult.results[0]?.data?.days as
    | { items: Array<{ node: { walkthroughs: number } }> }
    | undefined;
  const days = statsDays?.items ?? [];
  expect(days).toHaveLength(7);
  expect(days.reduce((total, { node }) => total + node.walkthroughs, 0)).toBe(1);

  expect(
    await readJson(await SELF.fetch(`${origin}/api/walkthroughs/does-not-exist/manifest`)),
  ).toEqual({ error: 'not-found' });
  expect(await readJson(await SELF.fetch(`${origin}/api/unknown`))).toEqual({
    error: 'not-found',
  });

  const cookie = await signInWithGitHub(ada);
  const malformedIntent = (await createIntent(cookie)).value;
  const malformedResponse = await uploadShare(malformedIntent, {
    ...walkthroughSnapshot,
    files: null,
  });
  expect(malformedResponse.status).toBe(400);
  expect(await readJson(malformedResponse)).toEqual({ error: 'invalid-manifest' });

  const unsupportedIntent = (await createIntent(cookie)).value;
  const unsupportedResponse = await uploadShare(unsupportedIntent, {
    ...walkthroughSnapshot,
    kind: 'unknown-share-kind',
  });
  expect(unsupportedResponse.status).toBe(400);
  expect(await readJson(unsupportedResponse)).toEqual({ error: 'unsupported-manifest' });
  expect(
    await env.DB.prepare(
      'SELECT COUNT(*) AS count FROM Walkthrough WHERE sharedByUserId IS NOT NULL',
    ).first(),
  ).toEqual({ count: 0 });

  const oversizedIntent = (await createIntent(cookie)).value;
  const oversizedResponse = await SELF.fetch(`${origin}/api/uploads`, {
    body: 'x'.repeat(25 * 1024 * 1024 + 1),
    headers: {
      authorization: `Bearer ${oversizedIntent.secret}`,
      'content-type': 'application/json',
      'x-codiff-upload-code': oversizedIntent.code,
    },
    method: 'POST',
  });
  expect(oversizedResponse.status).toBe(413);
  expect(await readJson(oversizedResponse)).toEqual({ error: 'manifest-too-large' });
  expect(
    await env.DB.prepare('SELECT status FROM UploadIntent WHERE code = ?')
      .bind(oversizedIntent.code)
      .first(),
  ).toEqual({ status: 'claimed' });
});

test('pairs an Inbox device through GitHub and delivers a signed repository wake exactly once per cursor', async () => {
  const token = '9'.repeat(64);
  const device = createHash('sha256').update(token).digest('hex');
  const post = (path: string, body: string, headers: Record<string, string>) =>
    SELF.fetch(origin + '/api/inbox/' + path, {
      body,
      headers: { 'content-type': 'application/json', ...headers },
      method: 'POST',
    });
  const bearer = { authorization: 'Bearer ' + token };
  const changes = (cursor = 0) =>
    post(
      'changes',
      JSON.stringify({ cursor, repos: ['owner/project', 'owner/public', 'owner/denied'] }),
      bearer,
    );
  expect((await changes()).status).toBe(401);
  const cookie = await signInWithGitHub(ada, '/inbox/connect');
  expect((await post('connect', JSON.stringify({ device }), { cookie, origin })).status).toBe(200);
  const body = JSON.stringify({
    installation: { id: 1 },
    pull_request: { title: 'Private title' },
    repository: { id: 123 },
  });
  const delivery = {
    'x-github-delivery': crypto.randomUUID(),
    'x-github-event': 'pull_request',
    'x-hub-signature-256':
      'sha256=' + createHmac('sha256', webhookSecret).update(body).digest('hex'),
  };
  expect((await post('webhook', body + ' ', delivery)).status).toBe(401);
  expect((await post('webhook', body, delivery)).status).toBe(200);
  const wake = await readJson<{ cursor: number }>(await changes());
  expect(wake).toEqual({
    changed: ['owner/project'],
    cursor: expect.any(Number),
    denied: ['owner/public', 'owner/denied'],
    webhooks: ['owner/project'],
  });
  expect((await post('webhook', body, delivery)).status).toBe(200);
  expect(await readJson(await changes(wake.cursor))).toEqual({ ...wake, changed: [] });
  expect((await post('disconnect', '{}', bearer)).status).toBe(200);
  expect((await changes()).status).toBe(401);
});
