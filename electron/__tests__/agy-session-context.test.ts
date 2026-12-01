import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { expect, test } from 'vite-plus/test';
import {
  createTemporaryDirectory,
  createTemporaryEnvironment,
} from '../../core/__tests__/helpers/resources.ts';

const require = createRequire(import.meta.url);
const { readAgySessionContext } =
  require('../agy-session-context.cjs') as typeof import('../agy-session-context.cjs');

const SESSION_ID = '1e807545-aa93-4558-bb39-4014af89e368';

test('returns null for missing, malformed, or path-traversal session ids', async () => {
  await expect(readAgySessionContext(undefined)).resolves.toBeNull();
  await expect(readAgySessionContext('not-a-uuid')).resolves.toBeNull();
  await expect(readAgySessionContext(`../${SESSION_ID}`)).resolves.toBeNull();
});

const writeTranscript = async (root: string, ...events: (object | string)[]) => {
  const dir = join(root, 'brain', SESSION_ID, '.system_generated', 'logs');
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'transcript.jsonl'),
    events.map((event) => (typeof event === 'string' ? event : JSON.stringify(event))).join('\n'),
  );
};

test('reads only user requests and visible planner responses, and reports missing transcripts', async () => {
  await using home = await createTemporaryDirectory('codiff-agy-session-');
  using _env = createTemporaryEnvironment({ ANTIGRAVITY_APP_DATA_DIR: undefined, HOME: home.path });
  expect(await readAgySessionContext(SESSION_ID)).toMatchObject({
    messages: [],
    risks: [expect.any(String)],
  });
  await writeTranscript(
    join(home.path, '.gemini', 'antigravity-cli'),
    {
      type: 'USER_INPUT',
      content:
        '<USER_REQUEST>Add support</USER_REQUEST><ADDITIONAL_METADATA>private</ADDITIONAL_METADATA>',
    },
    { type: 'PLANNER_RESPONSE', thinking: 'Internal reasoning' },
    { type: 'GENERIC', content: 'tool output' },
    { type: 'PLANNER_RESPONSE', content: 'Added support' },
    { type: 'USER_INPUT', content: '$codiff' },
    {
      type: 'USER_INPUT',
      content:
        'Open Codiff and focus on auth.<USER_SETTINGS_CHANGE>private</USER_SETTINGS_CHANGE><ADDITIONAL_METADATA>private</ADDITIONAL_METADATA>',
    },
    '{invalid json',
  );
  expect(await readAgySessionContext(SESSION_ID)).toEqual({
    messages: [
      { role: 'user', text: 'Add support' },
      { role: 'assistant', text: 'Added support' },
      { role: 'user', text: 'Open Codiff and focus on auth.' },
    ],
    risks: undefined,
    source: { generatedAt: expect.any(String), threadId: SESSION_ID, type: 'agy-session-excerpt' },
    version: 1,
  });
});

test('prefers ANTIGRAVITY_APP_DATA_DIR and falls back to ~/.gemini/antigravity when missing there', async () => {
  await using directory = await createTemporaryDirectory('codiff-agy-session-roots-');
  const overrideRoot = join(directory.path, 'custom-app-data');
  using _env = createTemporaryEnvironment({
    ANTIGRAVITY_APP_DATA_DIR: overrideRoot,
    HOME: directory.path,
  });

  await writeTranscript(join(directory.path, '.gemini', 'antigravity'), {
    content: 'From desktop app data dir',
    type: 'USER_INPUT',
  });
  const fromFallback = await readAgySessionContext(SESSION_ID);
  expect(fromFallback?.messages).toEqual([{ role: 'user', text: 'From desktop app data dir' }]);

  await writeTranscript(overrideRoot, {
    content: 'From override app data dir',
    type: 'USER_INPUT',
  });
  const fromDefaultLaunch = await readAgySessionContext(SESSION_ID, '');
  expect(fromDefaultLaunch?.messages).toEqual(fromFallback?.messages);
  using _primaryEnvironment = createTemporaryEnvironment({ ANTIGRAVITY_APP_DATA_DIR: undefined });
  const fromOverride = await readAgySessionContext(SESSION_ID, overrideRoot);
  expect(fromOverride?.messages).toEqual([{ role: 'user', text: 'From override app data dir' }]);
});
