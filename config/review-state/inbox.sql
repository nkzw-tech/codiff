-- Shared by the Inbox worker, command-line reader, terminal, and Electron bridge.
-- Times use integer Unix seconds. An item survives pushes, but removing the
-- subscription deletes it. Only explicit user actions change disposition.
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS subscriptions (
  repo TEXT COLLATE NOCASE PRIMARY KEY,
  path TEXT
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
