import { existsSync, readdirSync } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { delimiter, join, relative } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';
import {
  createTemporaryDirectory,
  createTemporaryEnvironment,
} from '../../core/__tests__/helpers/resources.ts';
import { createCommandTransport } from './helpers/command-transport.ts';

const require = createRequire(import.meta.url);
const {
  AGY_MODELS,
  AGY_NOT_FOUND_CODE,
  DEFAULT_AGY_MODEL,
  FALLBACK_AGY_MODEL,
  getAgyCommand,
  getAgyInstallPaths,
  isAgyNotFoundError,
  normalizeAgyModel,
  readAgyConfiguredDefaultModel,
  runAgy,
} = require('../agy.cjs') as typeof import('../agy.cjs');

const reviewSchema = {
  additionalProperties: false,
  properties: {
    reply: { type: 'string' },
    version: { const: 1, type: 'number' },
  },
  required: ['version', 'reply'],
  type: 'object',
};

beforeEach(() => {
  const shell = process.env.SHELL;
  delete process.env.SHELL;
  return () => {
    if (shell === undefined) delete process.env.SHELL;
    else process.env.SHELL = shell;
  };
});

afterEach(() => vi.useRealTimers());

test('normalizes Antigravity model settings and exposes defaults', () => {
  expect(DEFAULT_AGY_MODEL).toBe('agy-default');
  expect(FALLBACK_AGY_MODEL).toBe('agy-default');
  expect(AGY_MODELS).toEqual([{ id: 'agy-default', label: 'Antigravity default' }]);
  expect(normalizeAgyModel('  gemini-4-neon  ')).toBe('gemini-4-neon');
  expect(normalizeAgyModel('claude-opus-5-5')).toBe('claude-opus-5-5');
  expect(normalizeAgyModel('')).toBe('agy-default');
  expect(normalizeAgyModel(null)).toBe('agy-default');
});

test('builds platform-specific Antigravity install search paths including Windows LOCALAPPDATA', () => {
  const winPaths = getAgyInstallPaths('win32', 'C:\\Users\\vicky', {
    LOCALAPPDATA: 'D:\\LocalAppData',
  });
  expect(winPaths[0]).toContain('agy');
  expect(winPaths[0]).toContain('agy.exe');
  expect(winPaths[0]).toContain('D:\\LocalAppData');

  const macPaths = getAgyInstallPaths('darwin', '/Users/vicky', {});
  expect(macPaths).toContain('/Users/vicky/.local/bin/agy');
  expect(macPaths).toContain('/Users/vicky/.gemini/antigravity/bin/agy');
  expect(macPaths).toContain('/Users/vicky/.gemini/antigravity-cli/bin/agy');
  expect(macPaths).toContain('/opt/homebrew/bin/agy');
});

test('resolves CODIFF_AGY_PATH and flags missing executables with AGY_NOT_FOUND', async () => {
  await using directory = await createTemporaryDirectory('codiff-agy-bin-');
  const executablePath = join(directory.path, 'agy');
  await writeFile(executablePath, '#!/bin/sh\nexit 0\n');
  await chmod(executablePath, 0o755);

  {
    using _env = createTemporaryEnvironment({ CODIFF_AGY_PATH: executablePath });
    expect(getAgyCommand([])).toBe(executablePath);
  }

  {
    using _env = createTemporaryEnvironment({ CODIFF_AGY_PATH: '/tmp/codiff-missing-agy' });
    expect(() => getAgyCommand([])).toThrow(/CODIFF_AGY_PATH/);
    try {
      getAgyCommand([]);
    } catch (error) {
      expect(isAgyNotFoundError(error)).toBe(true);
      expect(error).toMatchObject({ code: AGY_NOT_FOUND_CODE });
    }
  }
});

test
  .skipIf(process.platform === 'win32')
  .each(['override', 'login PATH', 'relative PATH', 'second launch'])(
  'uses the same %s for Antigravity availability, discovery, and generation',
  async (source) => {
    const { readAgyModels } = require('../agy-models.cjs') as typeof import('../agy-models.cjs');
    await using directory = await createTemporaryDirectory('codiff-agy-login-shell-');
    const shell = join(directory.path, 'shell');
    const { getAgent } = require('../agent.cjs') as typeof import('../agent.cjs');
    await writeFile(
      shell,
      [
        '#!/bin/sh',
        source === 'override'
          ? 'export CODIFF_AGY_PATH="$(dirname "$0")/custom-agy"'
          : 'export PATH="$(dirname "$0"):$PATH"',
        'exec /bin/sh -c "$4"',
      ].join('\n'),
      { mode: 0o755 },
    );
    await writeFile(
      join(
        directory.path,
        source === 'override' || source === 'second launch' ? 'custom-agy' : 'agy',
      ),
      [
        '#!/bin/sh',
        'if [ "$1" = models ]; then',
        '  printf "sample\\tSample\\n"',
        'else',
        '  cat >/dev/null',
        `  echo '{"event":"result","result":{"status":"SUCCESS","structured_output":{"reply":"from shell","version":1}}}'`,
        'fi',
      ].join('\n'),
      { mode: 0o755 },
    );
    using _env = createTemporaryEnvironment({
      CODIFF_AGY_PATH: source === 'second launch' ? '/invalid/first-launch-agy' : undefined,
      PATH:
        source === 'relative PATH'
          ? [relative(process.cwd(), directory.path), '/usr/bin', '/bin'].join(delimiter)
          : '/usr/bin:/bin',
      SHELL: source === 'relative PATH' ? undefined : shell,
    });
    const agyExecutablePath =
      source === 'second launch' ? join(directory.path, 'custom-agy') : undefined;
    const agent = getAgent('agy', agyExecutablePath);
    expect(await agent.isAvailable()).toBe(true);
    expect(await readAgyModels({ agyExecutablePath })).toContainEqual(
      expect.objectContaining({ id: 'sample' }),
    );
    expect(JSON.parse(await agent.run(directory.path, 'Review', reviewSchema))).toEqual({
      reply: 'from shell',
      version: 1,
    });
  },
);

test('a later desktop launch resolves agy independently of the first launch override', async () => {
  const { takeLaunchOptions, getCommandLineLaunchOptions } =
    require('../main/command-line.cjs') as typeof import('../main/command-line.cjs');
  const { applyAgentLaunchOverride } = require('../agent.cjs') as typeof import('../agent.cjs');
  const { getAgyEnvironment } = require('../agy.cjs') as typeof import('../agy.cjs');
  await using directory = await createTemporaryDirectory('codiff-agy-independent-launch-');
  const executable = join(directory.path, process.platform === 'win32' ? 'agy.exe' : 'agy');
  await writeFile(executable, '', { mode: 0o755 });
  using _env = createTemporaryEnvironment({
    CODIFF_AGY_PATH: process.execPath,
    PATH: directory.path,
    SHELL: undefined,
  });
  const first = takeLaunchOptions();
  const incoming = getCommandLineLaunchOptions(['codiff', '--agent', 'agy']);
  const reused = applyAgentLaunchOverride(first, incoming);
  expect(getAgyCommand([], await getAgyEnvironment(first.agyExecutablePath))).toBe(
    process.execPath,
  );
  for (const launch of [incoming, reused]) {
    expect(getAgyCommand([], await getAgyEnvironment(launch.agyExecutablePath))).toBe(executable);
  }
});

test('reads configured default model from Antigravity CLI settings.json', async () => {
  await using directory = await createTemporaryDirectory('codiff-agy-settings-');
  expect(readAgyConfiguredDefaultModel(directory.path)).toBe('');

  const settingsDir = join(directory.path, '.gemini', 'antigravity-cli');
  await mkdir(settingsDir, { recursive: true });
  await writeFile(
    join(settingsDir, 'settings.json'),
    JSON.stringify({ model: '  Gemini 4 Hydrogen (High)  ' }),
  );
  expect(readAgyConfiguredDefaultModel(directory.path)).toBe('Gemini 4 Hydrogen (High)');
});

test('runs agy over stream-json stdin/stdout with model, effort, read-only settings, progress, and metrics', async () => {
  let receivedStdin = '';
  const phases: Array<string> = [];
  const metrics: Array<unknown> = [];
  const { calls, transport } = createCommandTransport(({ close, options, stdin, stdout }) => {
    const cwd = String(options.cwd);
    expect(cwd).not.toBe('/repo');
    expect(readdirSync(cwd)).toEqual([]);
    stdin.on('data', (chunk) => {
      receivedStdin += chunk.toString();
    });
    stdin.on('finish', () => {
      // Split right inside the 3-byte UTF-8 checkmark character (0xe2 0x9c 0x93)
      // across Buffer chunks and emit CRLF + chunked lines to test streaming robustness.
      const initLine = `${JSON.stringify({ event: 'init', init: { model: 'gemini-4-neon' } })}\r\n`;
      const stepLine = `${JSON.stringify({ event: 'step_update', step_update: { state: 'ACTIVE', step_type: 'agent_response', text_delta: 'hi' } })}\n`;
      const resultLine = JSON.stringify({
        event: 'result',
        result: {
          response: '{"reply":"Looks good — ✓","version":1}\n',
          status: 'SUCCESS',
          structured_output: { reply: 'Looks good — ✓', version: 1 },
          usage: {
            cache_read_tokens: 100,
            input_tokens: 500,
            output_tokens: 40,
            thinking_tokens: 12,
            total_tokens: 540,
          },
        },
      });
      const resultBuffer = Buffer.from(resultLine, 'utf8');
      const checkmarkByteIndex = resultBuffer.indexOf(Buffer.from('✓', 'utf8'));
      expect(checkmarkByteIndex).toBeGreaterThan(0);
      stdout(initLine.slice(0, 12));
      stdout(initLine.slice(12) + stepLine);
      stdout(resultBuffer.subarray(0, checkmarkByteIndex + 1));
      stdout(resultBuffer.subarray(checkmarkByteIndex + 1));
      close(0);
    });
  });

  const output = await runAgy(
    '/repo',
    'Review this diff.',
    reviewSchema,
    'review-assistant.json',
    'Antigravity timed out.',
    {
      commandTransport: transport,
      model: 'gemini-4-neon',
      onMetrics: (entry) => metrics.push(entry),
      onProgress: (phase) => phases.push(phase),
      reasoningEffort: 'xhigh',
    },
  );

  expect(JSON.parse(output)).toEqual({ reply: 'Looks good — ✓', version: 1 });
  expect(existsSync(String(calls[0].options.cwd))).toBe(false);
  expect(JSON.parse(receivedStdin.trim())).toEqual({
    event: 'user',
    message: { content: 'Review this diff.' },
  });
  expect(calls[0].args).toEqual(
    expect.arrayContaining([
      '--input-format',
      '--output-format',
      'stream-json',
      '--disable-slash-commands',
      '--model',
      'gemini-4-neon',
      '--effort',
      'xhigh',
    ]),
  );
  const settingsIndex = calls[0].args.indexOf('--settings');
  expect(JSON.parse(calls[0].args[settingsIndex + 1])).toMatchObject({
    agentMode: '',
    toolPermission: 'strict',
  });
  expect(phases).toEqual(['agent-generation', 'response-received']);
  expect(metrics).toEqual([
    {
      transport: 'exec',
      usage: {
        cachedInputTokens: 100,
        inputTokens: 500,
        outputTokens: 40,
        reasoningOutputTokens: 12,
        totalTokens: 540,
      },
    },
  ]);
});

type Reply = {
  result?: Record<string, unknown>;
  stderr?: string;
  code: number;
  signal?: NodeJS.Signals;
  partial?: string;
};

const fakeAgy = (...replies: Reply[]) => {
  let index = 0;
  return createCommandTransport(({ stdin, stdout, stderr, process }) => {
    const reply = replies[index++];
    if (!reply) throw new Error('Unexpected CLI retry');
    stdin.on('finish', () => {
      if (reply.partial)
        stdout(
          JSON.stringify({
            event: 'step_update',
            step_update: { step_type: 'agent_response', text_delta: reply.partial },
          }) + '\n',
        );
      if (reply.result) stdout(JSON.stringify({ event: 'result', result: reply.result }));
      if (reply.stderr) stderr(reply.stderr);
      process.emit('close', reply.signal ? null : reply.code, reply.signal ?? null);
    });
  });
};

const ok = { code: 0, result: { status: 'SUCCESS', response: '{"reply":"ok","version":1}' } };
const run = (options: NonNullable<Parameters<typeof runAgy>[5]>) =>
  runAgy('/repo', 'Review', reviewSchema, undefined, undefined, options);

test('default invocation omits model and effort and accepts a text response', async () => {
  const { calls, transport } = fakeAgy(ok);
  expect(JSON.parse(await run({ commandTransport: transport }))).toEqual({
    reply: 'ok',
    version: 1,
  });
  expect(calls[0].args).not.toContain('--model');
  expect(calls[0].args).not.toContain('--effort');
});

test.each([
  ['retired', 'model retired is not recognized as a known model'],
  ['agy-default', 'invalid model selection: neon has no "xhigh" effort'],
])('recovers from a rejected selection for %s', async (model, error) => {
  const { calls, transport } = fakeAgy({ code: 1, result: { status: 'ERROR', error } }, ok);
  const onModelFallback = vi.fn();
  expect(
    JSON.parse(
      await run({ commandTransport: transport, model, onModelFallback, reasoningEffort: 'xhigh' }),
    ),
  ).toEqual({ reply: 'ok', version: 1 });
  expect(calls[0].args.includes('--model')).toBe(model !== 'agy-default');
  expect(calls[0].args).toContain('xhigh');
  expect(calls[1].args).not.toContain('--model');
  expect(calls[1].args).not.toContain('--effort');
  expect(onModelFallback).toHaveBeenCalledExactlyOnceWith('agy-default', model, '');
});

const failures: Array<[string, Reply, RegExp]> = [
  [
    'unsupported effort',
    {
      code: 1,
      result: { status: 'ERROR', error: 'invalid model selection: neon has no "xhigh" effort' },
    },
    /has no "xhigh" effort/,
  ],
  [
    'login in envelope',
    { code: 1, result: { status: 'ERROR', error: 'authentication required' } },
    /CLI is not logged in/,
  ],
  ...[0, 1].map((code): [string, Reply, RegExp] => [
    `login on stderr (exit ${code})`,
    { code, stderr: 'authentication required', result: { status: 'ERROR', error: 'timed out' } },
    /CLI is not logged in/,
  ]),
  ['exit before result', { code: 7, partial: 'An unknown model' }, /exited with code 7/],
  [
    'signal before result',
    { code: 0, signal: 'SIGTERM', partial: 'An unknown model' },
    /terminated by SIGTERM/,
  ],
  ['silent exit', { code: 7, stderr: ' ' }, /exited with code 7/],
  ['missing result', { code: 0 }, /did not return a terminal result/],
  [
    'quota error',
    { code: 0, result: { status: 'ERROR', error: 'Quota exceeded' } },
    /Quota exceeded/,
  ],
];

test.each(failures)('reports %s without retrying another model', async (_name, reply, expected) => {
  const { calls, transport } = fakeAgy(reply);
  const onModelFallback = vi.fn();
  await expect(
    run({ commandTransport: transport, model: 'neon', reasoningEffort: 'xhigh', onModelFallback }),
  ).rejects.toThrow(expected);
  expect(calls).toHaveLength(1);
  expect(onModelFallback).not.toHaveBeenCalled();
});

test('terminates child process on timeout', async () => {
  vi.useFakeTimers();
  const { calls, transport } = createCommandTransport(() => {});

  const promise = runAgy('/repo', 'Hello', reviewSchema, undefined, 'Antigravity timed out.', {
    commandTransport: transport,
    timeoutMs: 5_000,
  });
  const expectation = expect(promise).rejects.toThrow('Antigravity timed out.');
  await vi.advanceTimersByTimeAsync(5_000);
  await expectation;
  expect(calls[0].process.killed).toBe(true);
});
