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
