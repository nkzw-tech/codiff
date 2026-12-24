// @ts-check

const { mkdirSync, statSync, watch } = require('node:fs');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { getConfigDir } = require('../config-dir.cjs');

/** @typedef {import('../../core/inbox.ts').InboxSnapshot} Snapshot */

/**
 * One reader for all windows and native notifications. Only Rust interprets
 * the records. Compare SQLite's data_version on a single open connection so
 * reads and rolled-back writes don't cause a refresh. WAL truncation can also
 * advance the version, so any change is a reason to re-read the database.
 * @param {{
 *   directory?: string;
 *   read: () => Promise<Snapshot>;
 *   onChange: () => void;
 *   onSnapshot: (snapshot: Snapshot) => void;
 * }} options
 */
function watchInbox({ directory = getConfigDir(), read, onChange, onSnapshot }) {
  const name = 'inbox.sqlite3';
  const path = join(directory, name);
  let closed = false;
  let initial = true;
  /** @type {import('node:fs').FSWatcher | undefined} */
  let watcher;
  /** @type {import('node:fs').FSWatcher | undefined} */
  let walWatcher;
  let walFile = '';
  /** @type {DatabaseSync | undefined} */
  let db;
  let file = '';
  /** @type {NodeJS.Timeout | undefined} */
  let debounce;
  /** @type {NodeJS.Timeout | undefined} */
  let wake;
  /** @type {NodeJS.Timeout | undefined} */
  let recover;
  let expires = Infinity;
  /** @type {string | undefined} */
  let version;
  /** @type {Snapshot | undefined} */
  let snapshot;
  /** @type {Promise<Snapshot> | undefined} */
  let pending;

  /** @param {string} filename */
  const identityOf = (filename) => {
    const stat = statSync(filename, { bigint: true, throwIfNoEntry: false });
    return stat ? `${stat.dev}:${stat.ino}` : '';
  };

  function scheduleCheck() {
    if (!closed) debounce ??= setTimeout(check, 60).unref();
  }

  // On macOS a directory watcher can defer WAL events until the writer
  // closes. Watch the WAL itself for the daemon's long-lived connection.
  function observeWAL() {
    if (process.platform !== 'darwin') return;
    const wal = path + '-wal';
    const identity = identityOf(wal);
    if (walFile === identity) return;
    walWatcher?.close();
    walWatcher = undefined;
    walFile = '';
    if (!identity) return;
    try {
      walWatcher = watch(wal, { persistent: false }, scheduleCheck);
      walFile = identity;
      walWatcher.on('error', () => {
        walWatcher?.close();
        walWatcher = undefined;
        walFile = '';
        scheduleCheck();
      });
    } catch {
      // A checkpoint can unlink it between stat and watch.
    }
  }

  const currentVersion = () => {
    const identity = identityOf(path);
    if (file !== identity) {
      db?.close();
      db = undefined;
      file = identity;
    }
    observeWAL();
    if (!identity) return '';
    db ??= new DatabaseSync(path, { readOnly: true });
    return identity + ':' + db.prepare('PRAGMA data_version').get()?.data_version;
  };

  // A timed snooze can expire without a database write. Schedule only the
  // earliest deadline, including when Chromium throttles hidden windows.
  const scheduleWake = () => {
    clearTimeout(wake);
    if (expires === Infinity) return;
    const delay = Math.min(2_147_483_647, Math.max(1, expires - Date.now()));
    wake = setTimeout(() => {
      if (Date.now() < expires) scheduleWake();
      else check();
    }, delay).unref();
  };

  function reconnect() {
    watcher?.close();
    watcher = undefined;
    if (closed || recover) return;
    recover = setTimeout(() => {
      recover = undefined;
      observe();
      if (watcher) check();
    }, 5000).unref();
  }

  function observe() {
    if (watcher || recover || closed) return;
    try {
      mkdirSync(directory, { recursive: true });
      // Watch the directory so replacing the DB or recreating its WAL keeps working.
      watcher = watch(directory, { persistent: false }, (_, filename) => {
        if (closed || (filename && filename !== name && filename !== name + '-wal')) return;
        scheduleCheck();
      });
      watcher.on('error', reconnect);
    } catch {
      // An unavailable filesystem watcher must not prevent explicit reads.
      reconnect();
    }
  }

  /** @returns {Promise<Snapshot>} */
  async function load() {
    if (closed) throw new Error('Inbox closed');
    observe();
    // If a commit lands while the CLI is reading, discard that result before
    // it reaches any window. Concurrent requests share this entire read.
    while (!closed) {
      const before = currentVersion();
      if (snapshot && version === before && Date.now() < expires) {
        // On resume the monotonic timer can have more time left than the wall clock.
        scheduleWake();
        return snapshot;
      }
      const next = await read();
      if (closed) break;
      if (before !== currentVersion()) continue;
      version = before;
      expires = Infinity;
      const now = Date.now();
      const items = next.items.map((item) => {
        if (item.nextComment || item.nextPush || item.snoozedUntil == null) return item;
        const deadline = item.snoozedUntil * 1000;
        // Rust clears expired deadlines when serializing. One can also expire in transit.
        if (deadline <= now) return { ...item, snoozedUntil: null };
        if (!item.removed) expires = Math.min(expires, deadline);
        return item;
      });
      for (const thread of [...(next.notifications ?? []), ...(next.hiddenNotifications ?? [])]) {
        if (thread.state === 'snoozed' && thread.until)
          expires = Math.min(expires, thread.until * 1000);
      }
      snapshot = { ...next, items };
      scheduleWake();
      onSnapshot(snapshot);
      if (!initial) onChange();
      return snapshot;
    }
    throw new Error('Inbox closed');
  }

  const list = () =>
    (pending ??= load().finally(() => {
      // Also publish the first recovery after an unsuccessful startup read.
      initial = false;
      pending = undefined;
    }));

  function check() {
    clearTimeout(debounce);
    debounce = undefined;
    if (closed) return;
    void list().catch(() => {
      // Let the renderer show a read error and offer a retry. Never serve
      // the old snapshot as a successful response after a failed read.
      if (!closed) onChange();
    });
  }

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(debounce);
    clearTimeout(wake);
    clearTimeout(recover);
    watcher?.close();
    walWatcher?.close();
    db?.close();
  }
  return { check, close, list };
}

module.exports = { watchInbox };
