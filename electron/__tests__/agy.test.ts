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
} = require('../agy.cjs') as {
  AGY_MODELS: ReadonlyArray<{ id: string; label: string }>;
  AGY_NOT_FOUND_CODE: string;
  DEFAULT_AGY_MODEL: string;
  FALLBACK_AGY_MODEL: string;
  getAgyCommand: (installPaths?: ReadonlyArray<string>) => string;
  getAgyInstallPaths: (
    platform?: NodeJS.Platform,
    home?: string,
    env?: NodeJS.ProcessEnv,
  ) => ReadonlyArray<string>;
  isAgyNotFoundError: (error: unknown) => boolean;
  normalizeAgyModel: (value: unknown) => string;
  readAgyConfiguredDefaultModel: (home?: string) => string;
  runAgy: (
    repoRoot: string,
    prompt: string,
    schema: unknown,
    outputName?: string,
    timeoutMessage?: string,
    options?: {
      commandTransport?: ReturnType<typeof createCommandTransport>['transport'];
      fallbackModel?: string;
      model?: string;
      onMetrics?: (metrics: {
        transport: 'app-server' | 'exec';
        usage?: {
          cachedInputTokens: number;
          inputTokens: number;
          outputTokens: number;
          reasoningOutputTokens: number;
          totalTokens: number;
        };
      }) => void;
      onModelFallback?: (
        fallbackModel: string,
        originalModel: string,
        fallbackEffort?: string,
      ) => Promise<void> | void;
      onProgress?: (phase: string) => void;
      reasoningEffort?: string;
      timeoutMs?: number;
    },
  ) => Promise<string>;
};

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
  expect(calls[0].args).toContain('--input-format');
  expect(calls[0].args).toContain('stream-json');
  expect(calls[0].args).toContain('--output-format');
  expect(calls[0].args).toContain('--disable-slash-commands');
  expect(calls[0].args).toContain('--model');
  expect(calls[0].args).toContain('gemini-4-neon');
  expect(calls[0].args).toContain('--effort');
  expect(calls[0].args).toContain('xhigh');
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

test('omits --model for agy-default and omits --effort when empty', async () => {
  const { calls, transport } = createCommandTransport(({ close, stdin, stdout }) => {
    stdin.on('finish', () => {
      stdout(
        `${JSON.stringify({
          event: 'result',
          result: {
            response: '{"reply":"ok","version":1}',
            status: 'SUCCESS',
          },
        })}\n`,
      );
      close(0);
    });
  });

  const output = await runAgy('/repo', 'Hello', reviewSchema, undefined, undefined, {
    commandTransport: transport,
    model: 'agy-default',
    reasoningEffort: '',
  });
  expect(JSON.parse(output)).toEqual({ reply: 'ok', version: 1 });
  expect(calls[0].args).not.toContain('--model');
  expect(calls[0].args).not.toContain('--effort');
});

test.each([
  {
    model: 'retired-model',
    error:
      'invalid model selection (--model "retired-model" --effort ""): model retired-model is not recognized as a known model',
  },
  {
    model: 'agy-default',
    error:
      'invalid model selection (--model "" --effort "xhigh"): gemini-4-carbon has no "xhigh" effort (available: low, medium, high)',
  },
])(
  'recovers from a rejected selection for $model and reports the fallback after success',
  async ({ model, error }) => {
    const onModelFallback = vi.fn();
    let attempt = 0;
    const { calls, transport } = createCommandTransport(({ close, stdin, stdout }) => {
      attempt += 1;
      const current = attempt;
      stdin.on('finish', () => {
        if (current === 1) {
          stdout(
            `${JSON.stringify({
              event: 'result',
              result: {
                error,
                response: '',
                status: 'ERROR',
              },
            })}\n`,
          );
          close(1);
          return;
        }
        stdout(
          `${JSON.stringify({
            event: 'result',
            result: {
              status: 'SUCCESS',
              structured_output: { reply: 'Recovered', version: 1 },
            },
          })}\n`,
        );
        close(0);
      });
    });

    const output = await runAgy('/repo', 'Hello', reviewSchema, undefined, undefined, {
      commandTransport: transport,
      model,
      onModelFallback,
      reasoningEffort: 'xhigh',
    });

    expect(JSON.parse(output)).toEqual({ reply: 'Recovered', version: 1 });
    expect(calls).toHaveLength(2);
    expect(calls[0].args.includes('--model')).toBe(model !== 'agy-default');
    expect(calls[1].args).not.toContain('--model');
    expect(calls[0].args).toContain('xhigh');
    expect(calls[1].args).not.toContain('--effort');
    expect(onModelFallback).toHaveBeenCalledExactlyOnceWith('agy-default', model, '');
  },
);

test('does not fall back on unsupported reasoning effort errors', async () => {
  const onFallback = vi.fn();
  const { calls, transport } = createCommandTransport(({ close, stdin, stdout }) => {
    stdin.on('finish', () => {
      stdout(
        `${JSON.stringify({
          event: 'result',
          result: {
            error:
              'invalid model selection (--model "gemini-4-carbon" --effort "xhigh"): gemini-4-carbon has no "xhigh" effort (available: low, medium, high)',
            response: '',
            status: 'ERROR',
          },
        })}\n`,
      );
      close(1);
    });
  });

  await expect(
    runAgy('/repo', 'Hello', reviewSchema, undefined, undefined, {
      commandTransport: transport,
      model: 'gemini-4-carbon',
      onModelFallback: onFallback,
      reasoningEffort: 'xhigh',
    }),
  ).rejects.toThrow(/has no "xhigh" effort/);
  expect(calls).toHaveLength(1);
  expect(onFallback).not.toHaveBeenCalled();
});

test('surfaces friendly login guidance on authentication errors without fallback', async () => {
  const { calls, transport } = createCommandTransport(({ close, stdin, stdout }) => {
    stdin.on('finish', () => {
      stdout(
        `${JSON.stringify({
          event: 'result',
          result: {
            error: 'authentication required',
            response: '',
            status: 'ERROR',
          },
        })}\n`,
      );
      close(1);
    });
  });

  await expect(
    runAgy('/repo', 'Hello', reviewSchema, undefined, undefined, {
      commandTransport: transport,
      model: 'gemini-4-neon',
    }),
  ).rejects.toThrow(/Antigravity CLI is not logged in/);
  expect(calls).toHaveLength(1);
});

test.each([0, 1])('recognizes sign-in guidance on stderr with exit code %i', async (exitCode) => {
  const { calls, transport } = createCommandTransport(({ close, stdin, stdout, stderr }) => {
    stdin.on('finish', () => {
      stderr("Error: authentication required. Run 'agy' to log in, then retry.");
      stdout(
        `${JSON.stringify({
          event: 'result',
          result: {
            error: 'authentication failed or timed out',
            response: '',
            status: 'ERROR',
          },
        })}\n`,
      );
      close(exitCode);
    });
  });

  await expect(
    runAgy('/repo', 'Hello', reviewSchema, undefined, undefined, {
      commandTransport: transport,
      model: 'gemini-4-neon',
    }),
  ).rejects.toThrow(/Antigravity CLI is not logged in/);
  expect(calls).toHaveLength(1);
});

test.each([null, 'SIGTERM'] as const)(
  'an interrupted review cannot trigger model fallback (%s)',
  async (signal) => {
    const onModelFallback = vi.fn();
    const { calls, transport } = createCommandTransport(({ process, stdin, stdout }) => {
      stdin.on('finish', () => {
        stdout(
          JSON.stringify({
            event: 'step_update',
            step_update: {
              step_type: 'agent_response',
              text_delta: 'The change handles an unknown model.',
            },
          }) + '\n',
        );
        process.emit('close', signal ? null : 7, signal);
      });
    });
    await expect(
      runAgy('/repo', 'Review', reviewSchema, undefined, undefined, {
        commandTransport: transport,
        model: 'chosen-model',
        onModelFallback,
      }),
    ).rejects.toThrow(
      signal ? 'Antigravity was terminated by SIGTERM.' : 'Antigravity exited with code 7.',
    );
    expect(calls).toHaveLength(1);
    expect(onModelFallback).not.toHaveBeenCalled();
  },
);

test('reports a silent Antigravity exit with its code or signal', async () => {
  for (const signal of [null, 'SIGTERM'] as const) {
    const { transport } = createCommandTransport(({ process, stdin, stderr }) => {
      stdin.on('finish', () => {
        stderr('  \n');
        process.emit('close', signal ? null : 7, signal);
      });
    });
    await expect(
      runAgy('/repo', 'Hello', reviewSchema, undefined, undefined, { commandTransport: transport }),
    ).rejects.toThrow(
      signal ? 'Antigravity was terminated by SIGTERM.' : 'Antigravity exited with code 7.',
    );
  }
});

test('rejects when agy exits 0 without a terminal result or with non-SUCCESS status', async () => {
  const noResultTransport = createCommandTransport(({ close, stdin, stdout }) => {
    stdin.on('finish', () => {
      stdout(`${JSON.stringify({ event: 'init', init: {} })}\n`);
      close(0);
    });
  }).transport;

  await expect(
    runAgy('/repo', 'Hello', reviewSchema, undefined, undefined, {
      commandTransport: noResultTransport,
    }),
  ).rejects.toThrow(/did not return a terminal result/);

  const errorStatusTransport = createCommandTransport(({ close, stdin, stdout }) => {
    stdin.on('finish', () => {
      stdout(
        `${JSON.stringify({
          event: 'result',
          result: { error: 'Quota exceeded', status: 'ERROR' },
        })}\n`,
      );
      close(0);
    });
  }).transport;

  await expect(
    runAgy('/repo', 'Hello', reviewSchema, undefined, undefined, {
      commandTransport: errorStatusTransport,
    }),
  ).rejects.toThrow(/Quota exceeded/);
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
