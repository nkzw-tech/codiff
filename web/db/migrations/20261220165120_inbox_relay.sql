-- A device ID is the digest of a random bearer generated on the client.
CREATE TABLE InboxDevice (
  device TEXT PRIMARY KEY NOT NULL,
  accountId TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  expiresAt INTEGER NOT NULL
);
CREATE INDEX InboxDevice_expiry ON InboxDevice(expiresAt);

-- No webhook body, repository name, PR title, actor, or subscription list.
CREATE TABLE InboxDelivery (
  revision INTEGER PRIMARY KEY,
  delivery TEXT NOT NULL UNIQUE,
  repository INTEGER NOT NULL
);
CREATE INDEX InboxDelivery_repo_revision ON InboxDelivery(repository, revision);
