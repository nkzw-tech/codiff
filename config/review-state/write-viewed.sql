INSERT INTO viewed(root, path, fingerprint, hunk, viewed) VALUES (?, ?, ?, ?, ?)
ON CONFLICT(root, path, fingerprint, hunk) DO UPDATE SET viewed = excluded.viewed WHERE ?;
