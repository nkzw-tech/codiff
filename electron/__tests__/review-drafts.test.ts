import { createRequire } from 'node:module';
import { expect, test } from 'vite-plus/test';
import {
  createTemporaryDirectory,
  createTemporaryEnvironment,
} from '../../core/__tests__/helpers/resources.ts';

const { changeDraft, publishDrafts, readDrafts } = createRequire(import.meta.url)(
  '../review-state.cjs',
);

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
