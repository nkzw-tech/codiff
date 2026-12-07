CREATE TABLE IF NOT EXISTS viewed (
  root TEXT NOT NULL,
  path TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  hunk TEXT NOT NULL,
  viewed INTEGER NOT NULL,
  PRIMARY KEY (root, path, fingerprint, hunk)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS walkthroughs (
  cache_key TEXT PRIMARY KEY,
  document TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS drafts (
  scope TEXT NOT NULL,
  id TEXT NOT NULL,
  document TEXT NOT NULL,
  reserved_until INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, id)
);
