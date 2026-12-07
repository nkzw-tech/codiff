UPDATE drafts SET document = ? WHERE scope = ? AND id = ? AND json_extract(document, '$.body') = ? AND reserved_until <= unixepoch();
