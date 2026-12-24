-- Shared by the Inbox worker, command-line reader, terminal, and Electron bridge.
-- Times use integer Unix seconds. An item survives pushes, but removing the
-- subscription deletes it. Only explicit user actions change disposition.
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS subscriptions (
  repo TEXT COLLATE NOCASE PRIMARY KEY,
  path TEXT
) WITHOUT ROWID;

-- Only subscriptions confirmed by the paired relay use the longer sync interval.
CREATE TABLE IF NOT EXISTS webhook_repositories (
  repo TEXT COLLATE NOCASE PRIMARY KEY REFERENCES subscriptions(repo) ON DELETE CASCADE
) WITHOUT ROWID;

-- A repository owns the conversation. PR history keeps the thread that
-- produced each verdict, even when the user connects a different thread.
CREATE TABLE IF NOT EXISTS review_threads (
  repo TEXT COLLATE NOCASE PRIMARY KEY REFERENCES subscriptions(repo) ON DELETE CASCADE,
  thread_id TEXT COLLATE NOCASE NOT NULL UNIQUE,
  name TEXT NOT NULL
) WITHOUT ROWID;

-- An empty first sync is a baseline too. Unsubscribing resets it.
CREATE TABLE IF NOT EXISTS synced_repositories (
  repo TEXT COLLATE NOCASE PRIMARY KEY REFERENCES subscriptions(repo) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS items (
  id TEXT COLLATE NOCASE PRIMARY KEY,
  repo TEXT COLLATE NOCASE NOT NULL REFERENCES subscriptions(repo) ON DELETE CASCADE,
  updated_at INTEGER NOT NULL,
  document TEXT NOT NULL,
  removed INTEGER NOT NULL DEFAULT 0,
  snoozed_until INTEGER
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS items_by_repo ON items(repo);
CREATE INDEX IF NOT EXISTS items_by_update ON items(updated_at DESC, id);

CREATE TABLE IF NOT EXISTS comment_snoozes (
  id TEXT COLLATE NOCASE PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  audience TEXT NOT NULL CHECK (audience IN ('author', 'any')),
  since INTEGER NOT NULL,
  checked TEXT
) WITHOUT ROWID;

-- Successful local probes are consumed once by the chat that ran them.
CREATE TABLE IF NOT EXISTS review_probes (
  token TEXT PRIMARY KEY,
  item_id TEXT COLLATE NOCASE NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  document TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  updated_at INTEGER NOT NULL,
  document TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS preferences (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  document TEXT NOT NULL
);

-- GitHub notification threads are account scoped, independent of PR subscriptions.
-- Keep the last seen version even for Done so polling cannot resurrect it.
CREATE TABLE IF NOT EXISTS notification_threads (
  account TEXT NOT NULL COLLATE NOCASE,
  thread TEXT NOT NULL,
  version TEXT NOT NULL,
  document TEXT NOT NULL,
  state TEXT NOT NULL,
  until_at INTEGER,
  PRIMARY KEY(account, thread)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS notifications_by_update ON notification_threads(account, version DESC);

CREATE INDEX IF NOT EXISTS notification_decisions ON notification_threads(account, version DESC) WHERE state='decision';

-- One recent trial per account, so Apply uses exactly the results shown in
-- the editor, even when the user has a non-deterministic classifier.
CREATE TABLE IF NOT EXISTS notification_previews (
  account TEXT PRIMARY KEY COLLATE NOCASE,
  fingerprint TEXT NOT NULL,
  results TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS notification_cursors (
  account TEXT COLLATE NOCASE NOT NULL,
  scope TEXT NOT NULL,
  version TEXT NOT NULL,
  PRIMARY KEY(account,scope)
) WITHOUT ROWID;

-- Read and Done can change without advancing a thread's updated_at.
CREATE TABLE IF NOT EXISTS notification_reconciled (
  account TEXT COLLATE NOCASE NOT NULL,
  scope TEXT NOT NULL,
  checked_at INTEGER NOT NULL,
  PRIMARY KEY(account,scope)
) WITHOUT ROWID;

-- The active feed can advance or drop a thread while its comment is unavailable.
CREATE TABLE IF NOT EXISTS notification_retries (
  account TEXT NOT NULL COLLATE NOCASE,
  thread TEXT NOT NULL,
  document TEXT NOT NULL,
  PRIMARY KEY(account, thread)
) WITHOUT ROWID;

-- Conditional GETs must be confirmed by GitHub before reuse. Only retain
-- the fields needed to reconstruct the checks, never the full Actions payload.
CREATE TABLE IF NOT EXISTS workflow_validators (
  repo TEXT COLLATE NOCASE NOT NULL REFERENCES subscriptions(repo) ON DELETE CASCADE,
  head TEXT NOT NULL,
  etag TEXT NOT NULL,
  runs TEXT NOT NULL,
  PRIMARY KEY(repo,head)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS notification_validators (
  account TEXT COLLATE NOCASE NOT NULL,
  scope TEXT NOT NULL,
  query TEXT NOT NULL,
  modified TEXT,
  etag TEXT,
  PRIMARY KEY(account,scope)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS notification_poll (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  login TEXT NOT NULL,
  etag TEXT,
  interval INTEGER NOT NULL DEFAULT 60
);
