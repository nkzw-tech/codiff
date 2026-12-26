import { chmod, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { expect, test } from 'vite-plus/test';
import {
  createTemporaryDirectory,
  createTemporaryEnvironment,
} from '../../core/__tests__/helpers/resources.ts';

const require = createRequire(import.meta.url);
const { readOpenCodeSessionContext } = require('../opencode-session-context.cjs') as {
  readOpenCodeSessionContext: (sessionId?: string) => Promise<{
    messages?: ReadonlyArray<{ role: 'assistant' | 'user'; text: string }>;
    risks?: ReadonlyArray<string>;
    source: { threadId?: string; type: string };
    version: 1;
  } | null>;
};

const sessionId = 'ses_121b4816bffebMr9YE52O4870p';

test('reads the linked session through OpenCode 2 session export', async () => {
  await using directory = await createTemporaryDirectory('codiff-opencode-session-test-');
  const commandPath = join(directory.path, 'opencode');
  await using _environment = createTemporaryEnvironment({ CODIFF_OPENCODE_PATH: commandPath });

  await writeFile(
    commandPath,
    `#!/bin/sh
[ "$*" = "session export ${sessionId}" ] || exit 1
printf '%s' '${JSON.stringify({
      info: { id: sessionId },
      messages: [
        {
          type: 'user',
          text: 'Keep the creating session attached.',
        },
        { type: 'agent-switched', agent: 'build' },
        {
          type: 'assistant',
          content: [
            { type: 'reasoning', text: 'internal' },
            { type: 'text', text: 'Here is' },
            { type: 'tool', text: 'ignored' },
            { type: 'text', text: 'the change.' },
          ],
        },
        { type: 'user', text: '/codiff' },
        { type: 'idle', outcome: 'completed' },
      ],
    })}'
`,
  );
  await chmod(commandPath, 0o755);

  await expect(readOpenCodeSessionContext(sessionId)).resolves.toMatchObject({
    messages: [
      { role: 'user', text: 'Keep the creating session attached.' },
      { role: 'assistant', text: 'Here is the change.' },
    ],
    source: {
      threadId: sessionId,
      type: 'opencode-session-excerpt',
    },
    version: 1,
  });
});

test('does not block the event loop while OpenCode exports a session', async () => {
  await using directory = await createTemporaryDirectory('codiff-opencode-session-async-');
  const commandPath = join(directory.path, 'opencode');
  await using _environment = createTemporaryEnvironment({ CODIFF_OPENCODE_PATH: commandPath });

  await writeFile(
    commandPath,
    `#!/bin/sh
sleep 0.1
printf '%s' '${JSON.stringify({
      info: { id: sessionId },
      messages: [],
    })}'
`,
  );
  await chmod(commandPath, 0o755);

  let settled = false;
  const context = readOpenCodeSessionContext(sessionId).then((result) => {
    settled = true;
    return result;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(settled).toBe(false);
  await context;
});

test('rejects invalid ids and mismatched session exports', async () => {
  await using directory = await createTemporaryDirectory('codiff-opencode-session-mismatch-');
  const commandPath = join(directory.path, 'opencode');
  await using _environment = createTemporaryEnvironment({ CODIFF_OPENCODE_PATH: commandPath });

  await writeFile(
    commandPath,
    `#!/bin/sh
printf '%s' '${JSON.stringify({
      info: { id: 'ses_differentSession123' },
      messages: [
        {
          type: 'user',
          text: 'Wrong session.',
        },
      ],
    })}'
`,
  );
  await chmod(commandPath, 0o755);

  await expect(readOpenCodeSessionContext('../../sessions')).resolves.toBeNull();
  await expect(readOpenCodeSessionContext(sessionId)).resolves.toMatchObject({
    messages: [],
    risks: ['Codiff could not find recent readable messages for the linked OpenCode session.'],
  });
});

test('rejects oversized OpenCode session exports', async () => {
  await using directory = await createTemporaryDirectory('codiff-opencode-session-large-');
  const commandPath = join(directory.path, 'opencode');
  await using _environment = createTemporaryEnvironment({ CODIFF_OPENCODE_PATH: commandPath });

  await writeFile(
    commandPath,
    `#!/bin/sh
printf '{"info":{"id":"${sessionId}"},"messages":[]}'
dd if=/dev/zero bs=1048576 count=17 2>/dev/null
`,
  );
  await chmod(commandPath, 0o755);

  await expect(readOpenCodeSessionContext(sessionId)).resolves.toMatchObject({
    messages: [],
    risks: ['Codiff could not find recent readable messages for the linked OpenCode session.'],
  });
});
