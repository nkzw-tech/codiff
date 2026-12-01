import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { expect, test } from 'vite-plus/test';
import {
  createTemporaryDirectory,
  createTemporaryEnvironment,
} from '../../core/__tests__/helpers/resources.ts';

const require = createRequire(import.meta.url);
const { readAgySessionContext } = require('../agy-session-context.cjs') as {
  readAgySessionContext: (
    sessionId: string | undefined,
    dataDir?: string,
  ) => Promise<{
    messages?: ReadonlyArray<{ role: 'assistant' | 'user'; text: string }>;
    risks?: ReadonlyArray<string>;
    source: {
      generatedAt: string;
      threadId?: string;
      type: string;
    };
    version: 1;
  } | null>;
};

const SESSION_ID = '1e807545-aa93-4558-bb39-4014af89e368';

test('returns null for missing, malformed, or path-traversal session ids', async () => {
  await expect(readAgySessionContext(undefined)).resolves.toBeNull();
  await expect(readAgySessionContext('not-a-uuid')).resolves.toBeNull();
  await expect(readAgySessionContext(`../${SESSION_ID}`)).resolves.toBeNull();
});

test('extracts user requests and planner responses from Antigravity transcript logs', async () => {
  await using directory = await createTemporaryDirectory('codiff-agy-session-');
  using _env = createTemporaryEnvironment({
    ANTIGRAVITY_APP_DATA_DIR: undefined,
    HOME: directory.path,
  });

  const logDir = join(
    directory.path,
    '.gemini',
    'antigravity-cli',
    'brain',
    SESSION_ID,
    '.system_generated',
    'logs',
  );
  await mkdir(logDir, { recursive: true });
  await writeFile(
    join(logDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        content:
          '<USER_REQUEST>\nAdd Antigravity support to Codiff.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-30\n</ADDITIONAL_METADATA>',
        step_index: 0,
        type: 'USER_INPUT',
      }),
      // Thinking-only planner response with no content should be skipped.
      JSON.stringify({
        step_index: 1,
        thinking: 'Internal reasoning that should not appear.',
        type: 'PLANNER_RESPONSE',
      }),
      JSON.stringify({
        content: 'Tool output noise.',
        step_index: 2,
        type: 'GENERIC',
      }),
      JSON.stringify({
        content: 'Added Antigravity runtime and menu discovery.',
        step_index: 3,
        type: 'PLANNER_RESPONSE',
      }),
      // Bare invocation noise should be filtered out, while substantive requests stay.
      JSON.stringify({
        content: '<USER_REQUEST>\n$codiff\n</USER_REQUEST>',
        step_index: 4,
        type: 'USER_INPUT',
      }),
      JSON.stringify({
        content: '<USER_REQUEST>\nOpen Codiff and focus on authentication.\n</USER_REQUEST>',
        step_index: 5,
        type: 'USER_INPUT',
      }),
      // Malformed lines should not break extraction.
      '{not valid json',
    ].join('\n'),
  );

  const context = await readAgySessionContext(SESSION_ID);
  expect(context).toMatchObject({
    messages: [
      { role: 'user', text: 'Add Antigravity support to Codiff.' },
      { role: 'assistant', text: 'Added Antigravity runtime and menu discovery.' },
      { role: 'user', text: 'Open Codiff and focus on authentication.' },
    ],
    source: {
      threadId: SESSION_ID,
      type: 'agy-session-excerpt',
    },
    version: 1,
  });
  expect(context?.risks).toBeUndefined();
});

test('prefers ANTIGRAVITY_APP_DATA_DIR and falls back to ~/.gemini/antigravity when missing there', async () => {
  await using directory = await createTemporaryDirectory('codiff-agy-session-roots-');
  const overrideRoot = join(directory.path, 'custom-app-data');
  using _env = createTemporaryEnvironment({
    ANTIGRAVITY_APP_DATA_DIR: overrideRoot,
    HOME: directory.path,
  });

  const appLogDir = join(
    directory.path,
    '.gemini',
    'antigravity',
    'brain',
    SESSION_ID,
    '.system_generated',
    'logs',
  );
  await mkdir(appLogDir, { recursive: true });
  await writeFile(
    join(appLogDir, 'transcript.jsonl'),
    `${JSON.stringify({ content: 'From desktop app data dir', type: 'USER_INPUT' })}\n`,
  );

  const fromFallback = await readAgySessionContext(SESSION_ID);
  expect(fromFallback?.messages).toEqual([{ role: 'user', text: 'From desktop app data dir' }]);

  const overrideLogDir = join(overrideRoot, 'brain', SESSION_ID, '.system_generated', 'logs');
  await mkdir(overrideLogDir, { recursive: true });
  await writeFile(
    join(overrideLogDir, 'transcript.jsonl'),
    `${JSON.stringify({ content: 'From override app data dir', type: 'USER_INPUT' })}\n`,
  );

  const fromDefaultLaunch = await readAgySessionContext(SESSION_ID, '');
  expect(fromDefaultLaunch?.messages).toEqual(fromFallback?.messages);
  using _primaryEnvironment = createTemporaryEnvironment({ ANTIGRAVITY_APP_DATA_DIR: undefined });
  const fromOverride = await readAgySessionContext(SESSION_ID, overrideRoot);
  expect(fromOverride?.messages).toEqual([{ role: 'user', text: 'From override app data dir' }]);
});

test('strips metadata wrappers when USER_INPUT lacks USER_REQUEST and reports missing transcripts as a risk', async () => {
  await using directory = await createTemporaryDirectory('codiff-agy-session-missing-');
  using _env = createTemporaryEnvironment({
    ANTIGRAVITY_APP_DATA_DIR: undefined,
    HOME: directory.path,
  });

  const missing = await readAgySessionContext(SESSION_ID);
  expect(missing).toMatchObject({
    messages: [],
    risks: ['Codiff could not find recent readable messages for the linked Antigravity session.'],
    source: {
      threadId: SESSION_ID,
      type: 'agy-session-excerpt',
    },
    version: 1,
  });

  const logDir = join(
    directory.path,
    '.gemini',
    'antigravity-cli',
    'brain',
    SESSION_ID,
    '.system_generated',
    'logs',
  );
  await mkdir(logDir, { recursive: true });
  await writeFile(
    join(logDir, 'transcript.jsonl'),
    `${JSON.stringify({
      content:
        'Plain prompt text\n<USER_SETTINGS_CHANGE>\nModel changed\n</USER_SETTINGS_CHANGE>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>',
      type: 'USER_INPUT',
    })}\n`,
  );

  const context = await readAgySessionContext(SESSION_ID);
  expect(context?.messages).toEqual([{ role: 'user', text: 'Plain prompt text' }]);
});
