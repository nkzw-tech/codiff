INSERT INTO drafts(scope, id, document) VALUES (?, ?, ?) ON CONFLICT DO NOTHING;
