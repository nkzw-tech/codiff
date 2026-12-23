import { readRequestText, type SharingEnv } from '@nkzw/codiff-service/api';
import { z } from 'zod';
import { webhookCoverage } from './inbox-coverage.ts';

type InboxEnv = Pick<SharingEnv, 'DB' | 'PUBLIC_ORIGIN'> & { INBOX_WEBHOOK_SECRET?: string };
type InboxAuth = {
  githubToken(accountId: string, userId: string): Promise<string>;
  userId?: string;
};

const json = (data: unknown, status = 200) =>
  Response.json(data, {
    headers: { 'cache-control': 'no-store' },
    status,
  });
const fail = (status: number) => json({ error: 'inbox-request-failed' }, status);
const encoder = new TextEncoder();
const id = z.number().int().positive();
const webhookSchema = z.object({
  installation: z.object({ id }),
  issue: z.object({ pull_request: z.object({}).optional() }).optional(),
  repository: z.object({ id }),
});
const events = new Set([
  'pull_request',
  'pull_request_review',
  'pull_request_review_comment',
  'issue_comment',
  'check_run',
  'check_suite',
  'status',
]);
const deviceSchema = z.object({ device: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const pollSchema = z
  .object({
    cursor: z.number().int().nonnegative(),
    repos: z
      .array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/))
      .max(100),
    through: z.number().int().nonnegative().optional(),
  })
  .strict();

// Preserve the exact signed bytes, even for chunked requests.
const webhookBytes = async (request: Request) => {
  const limit = 25 * 1024 * 1024;
  if (Number(request.headers.get('content-length')) > limit || !request.body) {
    return null;
  }
  const reader = request.body.getReader();
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
};
const webhook = async (request: Request, db: D1Database, secret: string) => {
  const signature = request.headers.get('x-hub-signature-256');
  if (!signature || !/^sha256=[0-9a-f]{64}$/.test(signature)) {
    return fail(401);
  }
  const body = await webhookBytes(request);
  if (!body) {
    return fail(413);
  }
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { hash: 'SHA-256', name: 'HMAC' },
    false,
    ['verify'],
  );
  const digest = Uint8Array.from({ length: 32 }, (_, i) =>
    Number.parseInt(signature.slice(7 + 2 * i, 9 + 2 * i), 16),
  );
  if (!(await crypto.subtle.verify('HMAC', key, digest, body))) {
    return fail(401);
  }
  const event = request.headers.get('x-github-event') ?? '';
  if (!events.has(event)) {
    return json({ ok: true });
  }
  const delivery = request.headers.get('x-github-delivery');
  if (!delivery || !/^[a-f0-9-]{36}$/i.test(delivery)) {
    return fail(400);
  }
  const payload = webhookSchema.safeParse(JSON.parse(new TextDecoder().decode(body)));
  if (!payload.success) {
    return fail(400);
  }
  if (event === 'issue_comment' && !payload.data.issue?.pull_request) {
    return json({ ok: true });
  }
  // Database time plus a monotonic tie breaker avoids losing concurrent deliveries.
  await db
    .prepare(`INSERT INTO InboxDelivery(revision,delivery,repository)
    VALUES (max(CAST(unixepoch('subsec')*1000 AS integer), coalesce((SELECT max(revision)+1 FROM InboxDelivery),0)), ?, ?)
    ON CONFLICT(delivery) DO NOTHING`)
    .bind(delivery.toLowerCase(), payload.data.repository.id)
    .run();
  return json({ ok: true });
};
const deviceId = async (request: Request) => {
  const token = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!token) {
    return null;
  }
  const hash = await crypto.subtle.digest('SHA-256', encoder.encode(token));
  return [...new Uint8Array(hash)].map((value) => value.toString(16).padStart(2, '0')).join('');
};
type GitHubAccount = { accountId: string; id: string; userId: string };
const githubRepo = z.object({ databaseId: id, nameWithOwner: z.string() });
const graphResponse = z.object({
  data: z.record(z.string(), z.unknown()),
  errors: z.array(z.object({ type: z.string().optional() })).optional(),
});

// User-to-server access is the intersection of the app's and the signed-in user's permissions.
// Resolve every exact owner/name again, even on an empty poll. Never cache an authorization grant.
const authorizedRepos = async (repos: Array<string>, account: GitHubAccount, auth: InboxAuth) => {
  const token = await auth.githubToken(account.id, account.userId);
  if (!token) {
    return null;
  }
  const queries = repos.map((repo, index) => {
    const [owner, name] = repo.split('/');
    return `r${index}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){databaseId nameWithOwner}`;
  });
  const response = await fetch('https://api.github.com/graphql', {
    body: JSON.stringify({ query: `query CodiffInbox {viewer{databaseId} ${queries.join(' ')}}` }),
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'user-agent': 'Codiff-Inbox',
    },
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(8000),
  });
  if (response.status === 401) {
    return null;
  }
  if (!response.ok) {
    throw new Error('GitHub unavailable');
  }
  const { data, errors } = graphResponse.parse(await response.json());
  if (errors?.some((error) => error.type !== 'NOT_FOUND' && error.type !== 'FORBIDDEN')) {
    throw new Error('GitHub unavailable');
  }
  const viewer = z.object({ databaseId: id }).safeParse(data.viewer);
  if (!viewer.success || String(viewer.data.databaseId) !== account.accountId) {
    return null;
  }
  const allowed = new Map<number, string>();
  for (const [index, repo] of repos.entries()) {
    const match = githubRepo.safeParse(data['r' + index]);
    if (match.success && match.data.nameWithOwner.toLowerCase() === repo.toLowerCase()) {
      allowed.set(match.data.databaseId, repo);
    }
  }
  return { allowed, token };
};
const readBody = async (request: Request) => {
  const body = await readRequestText(request, 32 * 1024);
  return body ? JSON.parse(body) : null;
};
const handle = async (request: Request, env: InboxEnv, auth: InboxAuth) => {
  if (request.method !== 'POST') {
    return fail(405);
  }
  const secret = env.INBOX_WEBHOOK_SECRET;
  if (!secret) {
    return fail(503);
  }
  const url = new URL(request.url);
  const db = env.DB;
  if (url.pathname === '/api/inbox/webhook') {
    return webhook(request, db, secret);
  }
  if (url.pathname === '/api/inbox/connect') {
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    const origin = local ? url.origin : env.PUBLIC_ORIGIN;
    if (
      !origin ||
      origin !== url.origin ||
      request.headers.get('origin') !== origin ||
      request.headers.get('content-type')?.split(';')[0] !== 'application/json'
    ) {
      return fail(403);
    }
    if (!auth.userId) {
      return fail(401);
    }
    const input = deviceSchema.safeParse(await readBody(request));
    if (!input.success) {
      return fail(400);
    }
    const account = await db
      .prepare("SELECT id, userId, accountId FROM account WHERE userId=? AND providerId='github'")
      .bind(auth.userId)
      .first<GitHubAccount>();
    if (!account || !(await authorizedRepos([], account, auth))) {
      return fail(401);
    }
    const result = await db
      .prepare(`INSERT INTO InboxDevice(device,accountId,expiresAt) VALUES(?,?,unixepoch()+7776000)
      ON CONFLICT(device) DO UPDATE SET expiresAt=excluded.expiresAt
      WHERE InboxDevice.accountId=excluded.accountId RETURNING device`)
      .bind(input.data.device, account.id)
      .first();
    return result ? json({ ok: true }) : fail(409);
  }
  const device = await deviceId(request);
  if (!device) {
    return fail(401);
  }
  if (url.pathname === '/api/inbox/disconnect') {
    await db.prepare('DELETE FROM InboxDevice WHERE device=?').bind(device).run();
    return json({ ok: true });
  }
  if (url.pathname !== '/api/inbox/changes') {
    return fail(404);
  }
  const account = await db
    .prepare(`SELECT a.id, a.userId, a.accountId FROM InboxDevice d
    JOIN account a ON d.accountId=a.id JOIN user u ON u.id=a.userId
    WHERE d.device=? AND d.expiresAt>unixepoch() AND a.providerId='github' AND coalesce(u.banned,0)=0`)
    .bind(device)
    .first<GitHubAccount>();
  if (!account) {
    return fail(401);
  }
  const input = pollSchema.safeParse(await readBody(request));
  if (!input.success) {
    return fail(400);
  }
  const { cursor, repos } = input.data;
  const grant = await authorizedRepos(repos, account, auth);
  if (!grant) {
    return fail(401);
  }
  const { allowed, token } = grant;
  const covered = await webhookCoverage(url.origin, account.accountId, token, allowed);
  const webhooks = new Set([...allowed].filter(([id]) => covered.has(id)).map(([, repo]) => repo));
  // Recheck the link and account in the same read as the wake signals.
  // A device can disconnect while GitHub is authorizing its repositories.
  // The first full page also gives the client a common upper bound for later
  // pages so an intervening delivery cannot be skipped by advancing the cursor.
  const { results } = await db
    .prepare(`WITH active AS (
      SELECT CAST(unixepoch('subsec')*1000 AS integer)-1 AS through FROM InboxDevice d
      JOIN account a ON a.id=d.accountId JOIN user u ON u.id=a.userId
      WHERE d.device=? AND d.expiresAt>unixepoch() AND a.id=? AND a.userId=?
        AND a.accountId=? AND a.providerId='github' AND coalesce(u.banned,0)=0
    )
    SELECT active.through, delivery.repository, max(delivery.revision) AS revision
    FROM active LEFT JOIN InboxDelivery delivery
      ON delivery.repository IN (SELECT value FROM json_each(?))
      AND delivery.revision > ? AND delivery.revision <= ?
      AND delivery.revision > (unixepoch()-86400)*1000
    GROUP BY active.through, delivery.repository`)
    .bind(
      device,
      account.id,
      account.userId,
      account.accountId,
      JSON.stringify([...allowed.keys()]),
      cursor,
      input.data.through ?? Number.MAX_SAFE_INTEGER,
    )
    .all<{ repository: number | null; revision: number | null; through: number }>();
  if (!results.length) {
    return fail(401);
  }
  const next = Math.max(cursor, ...results.map(({ revision }) => revision ?? 0));
  return json({
    changed: results.flatMap(({ repository }) =>
      repository === null ? [] : [allowed.get(repository)],
    ),
    cursor: next,
    // Older clients also poll repositories the relay lists as denied.
    denied: repos.filter((repo) => !webhooks.has(repo)),
    through:
      repos.length === 100 ? (input.data.through ?? Math.max(next, results[0].through)) : undefined,
    webhooks: [...webhooks],
  });
};
export const handleInboxRequest = async (request: Request, env: InboxEnv, auth: InboxAuth) => {
  try {
    return await handle(request, env, auth);
  } catch (error) {
    // Never log webhook bodies, GitHub responses, authorization headers, or repository names.
    return fail(error instanceof SyntaxError ? 400 : 503);
  }
};
