UPDATE drafts SET reserved_until = ? WHERE scope = ? AND id = ? AND json_extract(document, '$.body') = ? AND reserved_until <= unixepoch();
