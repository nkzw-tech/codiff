import { mkdir, rename, rmdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vite-plus/test';
import {
  createTemporaryDirectory,
  createTemporaryEnvironment,
} from '../../core/__tests__/helpers/resources.ts';

const { changeDraft, draftScope, publishDrafts, readDrafts } = createRequire(import.meta.url)(
  '../review-state.cjs',
);

test('GitHub review summaries are scoped by repository and PR even on the same commit', async () => {
  await using directory = await createTemporaryDirectory('codiff-review-drafts-');
  using _env = createTemporaryEnvironment({ CODIFF_CONFIG_DIR: directory.path });
  const scope = (repo: string, number: number) =>
    draftScope({
      root: directory.path,
      source: {
        headSha: 'abc',
        provider: 'github',
        type: 'pull-request',
        url: `https://github.com/${repo}/pull/${number}`,
      },
    });
  const summary = { body: 'Feedback', id: 'summary:COMMENT', reviewedHead: 'abc' };
  changeDraft(scope('owner/project', 9), summary.id, null, summary);
  expect(readDrafts(scope('owner/other', 9))).toEqual([]);
  expect(readDrafts(scope('owner/project', 10))).toEqual([]);
  expect(readDrafts(scope('Owner/Project', 9))).toEqual([summary]);
});

test('drafts survive reopen, reject stale writes, and leave the store only after publication', async () => {
  await using directory = await createTemporaryDirectory('codiff-review-drafts-');
  using _env = createTemporaryEnvironment({ CODIFF_CONFIG_DIR: directory.path });
  const first = { body: 'first', id: 'one' };
  const second = { body: 'second', id: 'two' };
  changeDraft('pr', first.id, null, first);
  changeDraft('pr', second.id, null, second);
  expect(readDrafts('elsewhere')).toEqual([]);
  const edited = { ...first, body: 'edited' };
  changeDraft('pr', first.id, first.body, edited);
  expect(() => changeDraft('pr', first.id, first.body, null)).toThrow(/changed/);
  let calls = 0;
  const send = async () => {
    calls++;
  };
  await expect(publishDrafts('pr', [second, first], send)).rejects.toThrow(/changed/);
  await expect(
    publishDrafts('pr', [second], async () => {
      throw new Error('offline');
    }),
  ).rejects.toThrow('offline');
  await publishDrafts('pr', [edited], async () => {
    await expect(publishDrafts('pr', [edited], send)).rejects.toThrow(/being sent/);
    expect(() => changeDraft('pr', edited.id, edited.body, first)).toThrow(/changed/);
  });
  expect(calls).toBe(0);
  expect(readDrafts('pr')).toEqual([second]);
  changeDraft('pr', second.id, second.body, null);
  expect(readDrafts('pr')).toEqual([]);
});

test('keeps edits during a storage outage and retries the original versions', async () => {
  await using directory = await createTemporaryDirectory('codiff-offline-drafts-');
  using _env = createTemporaryEnvironment({ CODIFF_CONFIG_DIR: directory.path });
  const path = join(directory.path, 'review-state.sqlite');
  const original = { body: 'first', id: 'one' };
  const edited = { ...original, body: 'offline' };
  const summary = { body: 'summary', id: 'summary:COMMENT', reviewedHead: 'abc' };
  changeDraft('scope', original.id, null, original);
  await rename(path, path + '.saved');
  await mkdir(path);
  expect(changeDraft('scope', edited.id, original.body, edited)).toBe(false);
  expect(changeDraft('scope', summary.id, null, summary)).toBe(false);
  expect(readDrafts('scope')).toEqual([edited, summary]);
  const publish = () => {
    throw new Error('unexpected publication');
  };
  await expect(publishDrafts('scope', [edited], publish)).rejects.toThrow(/storage is unavailable/);
  await rmdir(path);
  await rename(path + '.saved', path);
  const db = new DatabaseSync(path);
  try {
    db.prepare("UPDATE drafts SET document = ? WHERE scope = 'scope' AND id = 'one'").run(
      JSON.stringify({ ...original, body: 'another reviewer' }),
    );
    expect(readDrafts('scope')).toEqual([edited, summary]);
    await expect(publishDrafts('scope', [edited], publish)).rejects.toThrow(/changed/);
    expect(db.prepare("SELECT id FROM drafts WHERE id = 'summary:COMMENT'").get()).toBeDefined();
    expect(changeDraft('scope', edited.id, edited.body, null)).toBe(true);
    expect(readDrafts('scope')).toEqual([{ ...original, body: 'another reviewer' }, summary]);
  } finally {
    db.close();
  }
});
