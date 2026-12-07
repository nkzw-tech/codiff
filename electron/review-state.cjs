// @ts-check

const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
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

/**
 * @param {import('../core/types.ts').RepositoryState} state
 * @param {string} agent
 * @param {string} model
 * @param {string | undefined} effort
 * @param {string | undefined} prompt
 */
const walkthroughKey = (state, agent, model, effort, prompt) => {
  if (!state.files.length) return;
  const files = [];
  for (const file of state.files) {
    const identity = fingerprint(file);
    if (!identity) return;
    files.push(identity);
  }
  const source = state.source;
  let target;
  switch (source.type) {
    case 'working-tree':
      target = [source.type];
      break;
    case 'commit':
    case 'branch-working-tree':
      target = [source.type, source.ref];
      break;
    case 'range':
      target = [source.type, source.base, source.head, String(source.symmetric)];
      break;
    case 'pull-request':
      if (source.provider === 'gitlab' || !source.headSha) return;
      target = ['github', source.url, source.headSha, source.title || '', source.description || ''];
      break;
    default:
      return;
  }
  return digest([
    'walkthrough-v1',
    state.root,
    state.branch || '',
    agent,
    agent === 'pi' && model === 'pi-default' ? '' : model,
    effort || '',
    prompt?.trim() || '',
    ...target,
    ...files.sort(),
  ]);
};

const readWalkthrough = sql('read-walkthrough.sql');
const writeWalkthrough = sql('write-walkthrough.sql');

/** @param {string | undefined} key */
const readSharedWalkthrough = (key) => {
  if (!key || !existsSync(databasePath())) return;
  let db;
  try {
    db = open();
    const row = db.prepare(readWalkthrough).get(key);
    if (typeof row?.document === 'string') return JSON.parse(String(row.document));
  } catch {
    // A missing or unreadable cache never prevents generation.
  } finally {
    db?.close();
  }
};

/** @param {string | undefined} key @param {import('../core/types.ts').NarrativeWalkthrough} walkthrough */
const writeSharedWalkthrough = (key, walkthrough) => {
  if (!key || walkthrough.context) return;
  // Persist authoring fields. Both clients reconstruct display hunks from the live diff.
  const document = JSON.stringify(walkthrough, (name, value) =>
    ['hunks', 'repo', 'source', 'meta', 'context'].includes(name) ? undefined : value,
  );
  if (Buffer.byteLength(document) > 8 * 1024 * 1024) return;
  const db = open();
  try {
    db.prepare(writeWalkthrough).run(key, document);
  } finally {
    db.close();
  }
};

/** @param {{root:string, branch?:string | null, source:import('../core/types.ts').ReviewSource}} state */
const draftScope = ({ root, branch, source }) => {
  const checkout = () =>
    branch ||
    'detached:' +
      (spawnSync('git', ['rev-parse', '--verify', 'HEAD'], {
        cwd: root,
        encoding: 'utf8',
      }).stdout?.trim() || '');
  switch (source.type) {
    case 'pull-request':
      return source.provider === 'gitlab'
        ? undefined
        : digest(['draft-v1', 'github', source.url.toLowerCase()]);
    case 'commit':
      return digest(['draft-v1', root, source.type, source.ref]);
    case 'range':
      return digest([
        'draft-v1',
        root,
        source.type,
        source.base,
        source.head,
        String(source.symmetric),
      ]);
    case 'working-tree':
      return digest(['draft-v1', root, source.type, checkout()]);
    case 'branch-working-tree':
      return digest(['draft-v1', root, source.type, checkout(), source.ref]);
  }
};

const draftQueries = Object.fromEntries(
  ['read-drafts', 'add-draft', 'edit-draft', 'delete-draft', 'reserve-draft'].map((name) => [
    name,
    sql(name + '.sql'),
  ]),
);
/** @typedef {import('../core/types.ts').StoredReviewDraft | import('../core/types.ts').ReviewSummaryDraft} SavedDraft */
/** @param {string} scope @returns {Array<SavedDraft>} */
const readStoredDrafts = (scope) => {
  if (!existsSync(databasePath())) return [];
  const db = open();
  try {
    return db
      .prepare(draftQueries['read-drafts'])
      .all(scope)
      .map((row) => JSON.parse(String(row.document)));
  } finally {
    db.close();
  }
};

/** @param {string} scope @param {string} id @param {string | null} previousBody @param {SavedDraft | null} draft */
const writeStoredDraft = (scope, id, previousBody, draft) => {
  const db = open();
  try {
    const next = draft?.body.trim() ? JSON.stringify(draft) : null;
    if (!next && previousBody == null) return;
    const result = !next
      ? db.prepare(draftQueries['delete-draft']).run(scope, id, previousBody)
      : previousBody == null
        ? db.prepare(draftQueries['add-draft']).run(scope, id, next)
        : db.prepare(draftQueries['edit-draft']).run(next, scope, id, previousBody);
    if (result.changes !== 1) throw new DraftConflict();
  } finally {
    db.close();
  }
};

class DraftConflict extends Error {
  constructor(
    message = 'This draft changed in another review. Copy your edit and refresh to read the saved version.',
  ) {
    super(message);
  }
}

// Keep the latest readable snapshot and any unflushed edits available to desktop windows
// during a storage outage. A retry compares with the last durable body, even after several edits.
/** @type {Map<string, Map<string, SavedDraft>>} */
const snapshots = new Map();
/** @type {Map<string, Map<string, {previousBody: string | null, draft: SavedDraft | null}>>} */
const pending = new Map();
/** @param {string} scope */
const draftCacheKey = (scope) => JSON.stringify([databasePath(), scope]);

/** @param {string} scope @param {string} id @param {string | null} previousBody @param {SavedDraft | null} draft */
const changeDraft = (scope, id, previousBody, draft) => {
  const key = draftCacheKey(scope);
  const edits = pending.get(key) ?? new Map();
  const previous = edits.get(id);
  if (previous && (previous.draft?.body ?? null) !== previousBody) throw new DraftConflict();
  const durableBody = previous ? previous.previousBody : previousBody;
  try {
    writeStoredDraft(scope, id, durableBody, draft);
  } catch (error) {
    if (error instanceof DraftConflict) {
      if (!previous) throw error;
      if (draft)
        throw new DraftConflict(
          'This draft changed in another review. Copy your in-memory edit, then discard it and refresh to read the stored version.',
        );
      // Discard only the unsaved edit if another client has since changed the stored draft.
      edits.delete(id);
      if (!edits.size) pending.delete(key);
      return true;
    }
    edits.set(id, { previousBody: durableBody, draft });
    pending.set(key, edits);
    return false;
  }
  edits.delete(id);
  if (!edits.size) pending.delete(key);
  const snapshot = snapshots.get(key) ?? new Map();
  if (draft) snapshot.set(id, draft);
  else snapshot.delete(id);
  if (snapshot.size) snapshots.set(key, snapshot);
  else snapshots.delete(key);
  return true;
};

/** @param {string} scope @returns {Array<SavedDraft>} */
const readDrafts = (scope) => {
  const key = draftCacheKey(scope);
  try {
    const documents = new Map(readStoredDrafts(scope).map((draft) => [draft.id, draft]));
    if (documents.size) snapshots.set(key, documents);
    else snapshots.delete(key);
    for (const [id, edit] of pending.get(key) ?? []) {
      try {
        changeDraft(scope, id, edit.draft?.body ?? null, edit.draft);
      } catch (error) {
        // A competing write leaves the local edit available for copying or discarding.
        if (!(error instanceof DraftConflict)) throw error;
      }
    }
  } catch {
    // A read failure leaves the last known snapshot available in this process.
  }
  const visible = new Map(snapshots.get(key));
  for (const [id, { draft }] of pending.get(key) ?? []) {
    if (draft) visible.set(id, draft);
    else visible.delete(id);
  }
  return [...visible.values()];
};

// Reserve the displayed versions as one transaction before contacting GitHub.
// A killed client releases its reservation automatically after the request window.
/** @template T @param {string | undefined} scope @param {ReadonlyArray<Pick<SavedDraft,'id' | 'body'>> | undefined} drafts @param {()=>T} publish */
const publishDrafts = async (scope, drafts, publish) => {
  if (!scope || !drafts?.length) return publish();
  const key = draftCacheKey(scope);
  for (const { id, body } of drafts) {
    const edit = pending.get(key)?.get(id);
    if (!edit) continue;
    if (!edit.draft || edit.draft.body !== body) throw new DraftConflict();
    if (!changeDraft(scope, id, body, edit.draft))
      throw new Error(
        'Draft storage is unavailable. Your draft is still in memory. Retry submission when storage is available.',
      );
  }
  const db = open();
  const until = Math.floor(Date.now() / 1000) + 600;
  try {
    db.exec('BEGIN IMMEDIATE');
    const reserve = db.prepare(draftQueries['reserve-draft']);
    for (const { id, body } of drafts) {
      if (!reserve.run(until, scope, id, body).changes)
        throw new Error(
          'This draft was changed, submitted, or is being sent in another review. Refresh before submitting.',
        );
    }
    db.exec('COMMIT');
    let sent = false;
    try {
      const result = await publish();
      sent = true;
      return result;
    } finally {
      db.exec('BEGIN IMMEDIATE');
      const finish = db.prepare(
        sent
          ? 'DELETE FROM drafts WHERE scope=? AND id=? AND reserved_until=?'
          : 'UPDATE drafts SET reserved_until=0 WHERE scope=? AND id=? AND reserved_until=?',
      );
      for (const { id } of drafts) finish.run(scope, id, until);
      db.exec('COMMIT');
      if (sent) for (const { id } of drafts) snapshots.get(key)?.delete(id);
    }
  } finally {
    db.close();
  }
};

module.exports = {
  changeDraft,
  draftScope,
  publishDrafts,
  readDrafts,
  walkthroughKey,
  readSharedWalkthrough,
  writeSharedWalkthrough,
  digest,
  fingerprint,
  withReviewProgress,
  saveReviewProgress,
};
