// @ts-check

const { createHash } = require('node:crypto');
const { existsSync, mkdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { getConfigDir } = require('./config-dir.cjs');

/** @param {string} name */
const sql = (name) => readFileSync(join(__dirname, '../config/review-state', name), 'utf8');
const schema = sql('schema.sql');
const readViewed = sql('read-viewed.sql');
const writeViewed = sql('write-viewed.sql');

/** @param {ReadonlyArray<string>} parts */
const digest = (parts) => {
  const hash = createHash('sha256');
  const length = Buffer.alloc(8);
  for (const part of parts) {
    length.writeBigUInt64BE(BigInt(Buffer.byteLength(part)));
    hash.update(length).update(part);
  }
  return hash.digest('hex');
};

/** @param {import('../core/types.ts').ChangedFile} file */
const fingerprint = (file) => {
  const parts = [
    'patch-v1',
    file.path,
    file.status,
    file.oldPath || '',
    file.generated ? 'generated' : 'ordinary',
  ];
  for (const section of file.sections) {
    if (section.binary || (section.loadState && section.loadState !== 'ready') || !section.patch) {
      const identity = section.reviewIdentity || section.patch;
      if (
        !(section.kind === 'commit' && section.reviewIdentity) &&
        !/^index [0-9a-f]+\.\.[0-9a-f]+/m.test(identity || '')
      )
        return;
      parts.push(section.id, section.loadState || 'ready', identity.replace(/\n+$/, ''));
    } else {
      parts.push(section.id, section.patch.replace(/\n+$/, ''));
    }
  }
  return digest(parts);
};

const databasePath = () => join(getConfigDir(), 'review-state.sqlite');
const open = () => {
  mkdirSync(getConfigDir(), { recursive: true });
  const db = new DatabaseSync(databasePath());
  db.exec('PRAGMA busy_timeout = 2000');
  db.exec(schema);
  return db;
};

/** @param {import('../core/types.ts').RepositoryState} state */
const withReviewProgress = (state) => {
  if (state.source.type === 'pull-request') return state;
  let db;
  try {
    db = existsSync(databasePath()) ? open() : null;
    const query = db?.prepare(readViewed);
    return {
      ...state,
      files: state.files.map((file) => {
        const reviewFingerprint = fingerprint(file);
        if (!reviewFingerprint) return file;
        const rows = query?.all(state.root, file.path, reviewFingerprint);
        return {
          ...file,
          reviewFingerprint,
          ...(rows?.length
            ? { sharedViewedHunks: rows.filter((row) => row.viewed).map((row) => String(row.hunk)) }
            : {}),
        };
      }),
    };
  } catch {
    return state;
  } finally {
    db?.close();
  }
};

/** @param {import('../core/types.ts').ReviewProgressChange} change */
const saveReviewProgress = (change) => {
  const db = open();
  try {
    db.exec('BEGIN IMMEDIATE');
    const update = db.prepare(writeViewed);
    for (const { id, viewed, changed } of change.hunks) {
      update.run(change.root, change.path, change.fingerprint, id, Number(viewed), Number(changed));
    }
    db.exec('COMMIT');
  } finally {
    db.close();
  }
};

module.exports = { digest, fingerprint, withReviewProgress, saveReviewProgress };
