// @ts-check

const { execFile } = require('node:child_process');
const { join } = require('node:path');
const { getConfigDir } = require('../config-dir.cjs');
const { getCommandEnvironment } = require('../login-shell-environment.cjs');

/** @typedef {import('../../core/inbox.ts').InboxRequest} InboxRequest */
/** @typedef {import('../../core/inbox.ts').InboxSnapshot} Snapshot */
const local = new Set([
  'list',
  'show',
  'unsubscribe',
  'settings',
  'snooze',
  'remove',
  'restore',
  'queue-reviews',
]);
const remote = new Set([
  'notification-sync',
  'notification-thread',
  'notification-action',
  'notification-preview',
  'notification-apply',
  'subscribe',
  'review-threads',
  'set-review-thread',
  'set-checkout',
  'open',
  'start',
  'stop',
  'connect',
  'disconnect',
  'sync',
  'repositories',
  'discuss',
  'checks',
  'retry-failed',
  'triage',
  'review-in-thread',
  'drain-reviews',
  'merge',
  'review',
]);

/** @param {boolean} packaged */
const binary = (packaged) =>
  join(
    __dirname,
    '../..',
    packaged ? 'bin' : 'target/debug',
    process.platform === 'win32' ? 'codiff.exe' : 'codiff',
  );

/** @param {string} path @param {InboxRequest | {verb:'show',id:string} | {verb:'drain-reviews'}} request */
async function run(path, { verb, ...input }) {
  if (!local.has(verb) && !remote.has(verb)) throw new Error('Unsupported Inbox operation');
  const offline = local.has(verb) || (verb === 'subscribe' && !('threadId' in input));
  const env = offline ? process.env : await getCommandEnvironment({ includeLoginShellPath: true });
  return new Promise((resolve, reject) => {
    const child = execFile(
      path,
      ['inbox', verb, '--json', '--input', '-'],
      {
        env: { ...env, CODIFF_CONFIG_DIR: getConfigDir() },
        maxBuffer: 32 * 1024 * 1024,
        timeout: verb === 'drain-reviews' || verb === 'triage' ? 0 : offline ? 10000 : 900000,
        windowsHide: true,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(stderr.trim() || error.message));
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(new Error('Invalid Codiff Inbox response'));
        }
      },
    );
    child.stdin?.on('error', reject);
    child.stdin?.end(JSON.stringify(input));
  });
}

/** @param {string} url */
function pairingURL(url) {
  const parsed = new URL(url);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname);
  if (
    (parsed.protocol !== 'https:' && !(local && parsed.protocol === 'http:')) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.pathname !== '/inbox/connect' ||
    !/^#[0-9a-f]{64}$/.test(parsed.hash)
  )
    throw new Error('Invalid pairing address');
  return parsed.href;
}

/** @param {string} id */
function threadURL(id) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))
    throw new Error('No Codex thread for this pull request');
  return 'codex://threads/' + id;
}

/** Compare snapshots once across all windows. Never notify on start or re-enable. */
function decisions() {
  /** @type {Map<string, Pick<Snapshot['items'][number],'headSha'|'status'|'summary'>> | undefined} */
  let last;
  /** @param {Snapshot} snapshot */
  return ({ items, settings }) => {
    if (!settings.enabled || settings.paused || !settings.notifications) {
      last = undefined;
      return [];
    }
    const previous = last;
    const next = new Map();
    const changed = items.filter((item) => {
      if (
        item.removed ||
        (item.snoozedUntil ?? 0) > Date.now() / 1000 ||
        item.status === 'waiting' ||
        item.status === 'merged'
      )
        return false;
      const { headSha, status, summary } = item;
      const old = previous?.get(item.id);
      next.set(item.id, { headSha, status, summary });
      return (
        previous &&
        (!old || old.headSha !== headSha || old.status !== status || old.summary !== summary)
      );
    });
    last = next;
    return changed;
  };
}
// A user can run Inbox without the login daemon. Finishing a turn in
// Codex does not change our SQLite database, so retry while a job waits.
/** @param {() => Promise<unknown>} drain */
function queuePump(drain) {
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  let pending = false;
  let running = false;
  const tick = async () => {
    timer = undefined;
    if (!pending || running) return;
    running = true;
    try {
      await drain();
    } catch (error) {
      console.error(error);
    } finally {
      running = false;
      if (pending) timer = setTimeout(tick, 10000).unref();
    }
  };
  /** @param {Snapshot | undefined} snapshot */
  return (snapshot) => {
    pending =
      !!snapshot?.settings.enabled &&
      !snapshot.settings.paused &&
      snapshot.jobs.some((job) => job.status === 'queued');
    if (!pending) {
      clearTimeout(timer);
      timer = undefined;
    } else if (!timer && !running) {
      void tick();
    }
  };
}

module.exports = { binary, decisions, pairingURL, queuePump, run, threadURL };
