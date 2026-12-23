import { z } from 'zod';

const id = z.number().int().positive();
const installations = z.object({
  installations: z.array(
    z.object({
      account: z.object({ login: z.string() }).nullish(),
      events: z.array(z.string()),
      id,
      repository_selection: z.enum(['all', 'selected']),
      suspended_at: z.string().nullable(),
    }),
  ),
  total_count: z.number().int().nonnegative(),
});
const repositories = z.object({
  repositories: z.array(z.object({ id })),
  total_count: z.number().int().nonnegative(),
});

// Public metadata is readable without installation. Only use installation
// membership to choose a refresh cadence, never to authorize a delivery.
async function lookup(token: string, requested: ReadonlyMap<number, string>) {
  const signal = AbortSignal.timeout(6000);
  const page = async (path: string, index: number) => {
    const response = await fetch(
      'https://api.github.com/user/installations' + path + '?per_page=100&page=' + index,
      {
        headers: { authorization: 'Bearer ' + token, 'user-agent': 'Codiff-Inbox' },
        redirect: 'manual',
        signal,
      },
    );
    if (!response.ok) {
      throw new Error('Installation lookup unavailable');
    }
    return response.json();
  };
  const owners = new Map<string, Set<number>>();
  for (const [repoId, repo] of requested) {
    const owner = repo.split('/')[0].toLowerCase();
    const ids = owners.get(owner) ?? new Set();
    ids.add(repoId);
    owners.set(owner, ids);
  }
  const covered = new Set<number>();
  for (let i = 1; owners.size; i++) {
    const apps = installations.parse(await page('', i));
    for (const app of apps.installations) {
      const owner = app.account?.login.toLowerCase();
      if (!owner || app.suspended_at || !app.events.includes('pull_request')) {
        continue;
      }
      const pending = owners.get(owner);
      if (!pending) {
        continue;
      }
      owners.delete(owner);
      if (app.repository_selection === 'all') {
        for (const repoId of pending) {
          covered.add(repoId);
        }
        continue;
      }
      for (let j = 1; pending.size; j++) {
        const selected = repositories.parse(await page('/' + app.id + '/repositories', j));
        for (const { id } of selected.repositories) {
          if (pending.delete(id)) {
            covered.add(id);
          }
        }
        if (j * 100 >= selected.total_count || !selected.repositories.length) {
          break;
        }
      }
    }
    if (i * 100 >= apps.total_count || !apps.installations.length) {
      break;
    }
  }
  return [...covered];
}

// Avoid walking installation pages on every 15 second device poll. Cache
// numeric hints only. The relay still rechecks identity and access every time.
export async function webhookCoverage(
  origin: string,
  user: string,
  token: string,
  requested: ReadonlyMap<number, string>,
) {
  if (!requested.size) {
    return new Set<number>();
  }
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify([user, ...requested])),
  );
  const key =
    origin +
    '/api/inbox/coverage/' +
    [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const cache = await globalThis.caches?.open('inbox-coverage').catch(() => undefined);
  const hit = await cache?.match(key).catch(() => undefined);
  if (hit) {
    return new Set(z.array(id).parse(await hit.json()));
  }
  const ids = await lookup(token, requested).catch(() => []);
  await cache
    ?.put(key, Response.json(ids, { headers: { 'cache-control': 'public, max-age=180' } }))
    .catch(() => {});
  return new Set(ids);
}
