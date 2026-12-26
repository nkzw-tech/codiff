import { chmod, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { beforeEach, expect, test } from 'vite-plus/test';
import {
  createTemporaryDirectory,
  createTemporaryEnvironment,
} from '../../core/__tests__/helpers/resources.ts';
import { createCommandTransport } from './helpers/command-transport.ts';

type CommandTransport = ReturnType<typeof createCommandTransport>['transport'];

const require = createRequire(import.meta.url);
const {
  DEFAULT_OPENCODE_MODEL,
  FALLBACK_OPENCODE_MODEL,
  OPENCODE_MODELS,
  OPENCODE_NOT_FOUND_CODE,
  OPENCODE_TIMEOUT_MS,
  getOpenCodeCommand,
  isOpenCodeNotFoundError,
  normalizeOpenCodeModel,
  renderOpenCodeCommand,
  runOpenCode,
} = require('../opencode.cjs') as {
  DEFAULT_OPENCODE_MODEL: string;
  FALLBACK_OPENCODE_MODEL: string;
  OPENCODE_MODELS: ReadonlyArray<{ id: string; label: string }>;
  OPENCODE_NOT_FOUND_CODE: string;
  OPENCODE_TIMEOUT_MS: number;
  getOpenCodeCommand: () => string;
  isOpenCodeNotFoundError: (error: unknown) => boolean;
  normalizeOpenCodeModel: (value: unknown) => string;
  renderOpenCodeCommand: (template: string, model: unknown) => string;
  runOpenCode: (
    repoRoot: string,
    prompt: string,
    schema: unknown,
    outputName?: string,
    timeoutMessage?: string,
    options?: {
      commandTransport?: CommandTransport;
      fallbackModel?: string;
      model?: string;
      onModelFallback?: (fallbackModel: string, originalModel: string) => void;
      onPartialText?: (delta: string) => void;
      onProgress?: (phase: string) => void;
    },
  ) => Promise<string>;
};

// Spawning OpenCode resolves the login shell environment, so tests either
// provide their own fake shell or run without one.
beforeEach(() => {
  const shell = process.env.SHELL;
  delete process.env.SHELL;
  return () => {
    if (shell === undefined) {
      delete process.env.SHELL;
    } else {
      process.env.SHELL = shell;
    }
  };
});

test('exposes selectable OpenCode models while keeping its configured default', () => {
  expect(DEFAULT_OPENCODE_MODEL).toBe('opencode-default');
  expect(FALLBACK_OPENCODE_MODEL).toBe(DEFAULT_OPENCODE_MODEL);
  expect(OPENCODE_TIMEOUT_MS).toBe(300_000);
  expect(OPENCODE_MODELS).toEqual([
    { id: DEFAULT_OPENCODE_MODEL, label: 'OpenCode configured default' },
    { id: 'anthropic/claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
    { id: 'openai/gpt-5.5', label: 'GPT-5.5' },
  ]);
  expect(normalizeOpenCodeModel(DEFAULT_OPENCODE_MODEL)).toBe(DEFAULT_OPENCODE_MODEL);
  expect(normalizeOpenCodeModel('openai/gpt-5.5')).toBe('openai/gpt-5.5');
  expect(normalizeOpenCodeModel('custom-provider/custom-model')).toBe(
    'custom-provider/custom-model',
  );
  expect(normalizeOpenCodeModel('amazon-bedrock/anthropic.claude-sonnet-v1:0')).toBe(
    'amazon-bedrock/anthropic.claude-sonnet-v1:0',
  );
  expect(normalizeOpenCodeModel('ollama/gpt-oss:120b')).toBe('ollama/gpt-oss:120b');
  expect(normalizeOpenCodeModel('openrouter/deepseek/deepseek-r1:free')).toBe(
    'openrouter/deepseek/deepseek-r1:free',
  );
  expect(normalizeOpenCodeModel('provider/model#high')).toBe('provider/model#high');
  expect(normalizeOpenCodeModel('../../sessions')).toBe(DEFAULT_OPENCODE_MODEL);
});

test('renders the selected model into the managed OpenCode command', () => {
  const template = '---\n{{CODIFF_OPENCODE_MODEL}}\n---\nRun Codiff.\n';

  expect(renderOpenCodeCommand(template, DEFAULT_OPENCODE_MODEL)).toBe('---\n\n---\nRun Codiff.\n');
  expect(renderOpenCodeCommand(template, 'anthropic/claude-sonnet-4-6')).toBe(
    '---\nmodel: anthropic/claude-sonnet-4-6\n---\nRun Codiff.\n',
  );
  expect(() => renderOpenCodeCommand('Run Codiff.\n', DEFAULT_OPENCODE_MODEL)).toThrow(
    'exactly one',
  );
  expect(() =>
    renderOpenCodeCommand(
      '{{CODIFF_OPENCODE_MODEL}}\n{{CODIFF_OPENCODE_MODEL}}\n',
      DEFAULT_OPENCODE_MODEL,
    ),
  ).toThrow('exactly one');
});

test('detects OpenCode-not-found errors and invalid overrides', async () => {
  expect(isOpenCodeNotFoundError({ code: OPENCODE_NOT_FOUND_CODE })).toBe(true);
  expect(isOpenCodeNotFoundError({ code: 'ENOENT' })).toBe(true);
  expect(isOpenCodeNotFoundError(new Error('other'))).toBe(false);

  await using _environment = createTemporaryEnvironment({
    CODIFF_OPENCODE_PATH: '/tmp/codiff-missing-opencode',
  });
  expect(() => getOpenCodeCommand()).toThrow('CODIFF_OPENCODE_PATH');
});

test('runs OpenCode as an external read-only call', async () => {
  await using _environment = createTemporaryEnvironment({
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      model: 'custom/default',
      agents: { build: { permissions: [{ action: 'read', resource: '*', effect: 'allow' }] } },
      policies: [{ action: 'provider.use', resource: 'custom', effect: 'allow' }],
    }),
    PWD: '/launch-directory',
  });
  let stdin = '';
  const { calls, transport } = createCommandTransport(({ close, stdin: input, stdout }) => {
    input.on('data', (chunk) => {
      stdin += chunk.toString();
    });
    input.on('finish', () => {
      stdout(
        `${JSON.stringify({
          part: { id: 'answer', text: '{"version":1}' },
          type: 'text',
        })}\n`,
      );
      close();
    });
  });

  await expect(
    runOpenCode(
      '/repo',
      'prompt',
      { required: ['version'], type: 'object' },
      undefined,
      undefined,
      {
        commandTransport: transport,
      },
    ),
  ).resolves.toBe('{"version":1}');

  expect(calls[0].args).toEqual([
    'run',
    '--standalone',
    '--format',
    'json',
    '--agent',
    'build',
    '--title',
    'Codiff review',
    '--archived',
  ]);
  expect(calls[0].options.cwd).toBe('/repo');
  expect(calls[0].options.env?.PWD).toBe('/repo');
  expect(JSON.parse(String(calls[0].options.env?.OPENCODE_CONFIG_CONTENT))).toEqual({
    model: 'custom/default',
    agents: {
      build: {
        permissions: [
          { action: 'read', resource: '*', effect: 'allow' },
          { action: '*', resource: '*', effect: 'deny' },
        ],
      },
    },
    policies: [
      { action: 'provider.use', resource: 'custom', effect: 'allow' },
      { action: 'tool.use', resource: '*', effect: 'deny' },
    ],
  });
  expect(stdin).toContain('prompt');
  expect(stdin).toContain('Follow this JSON Schema exactly');
  expect(stdin).toContain('"required":["version"]');
});

test('streams OpenCode 2 progress and reconciled text through one CLI process', async () => {
  const phases: string[] = [];
  const partials: string[] = [];
  const { calls, transport } = createCommandTransport(({ close, stdin, stdout }) => {
    stdin.on('finish', () => {
      stdout('{"type":"step_st');
      stdout('art"}\r\n{"type":"tool_use","part":{"text":"ignored"}}\n');
      stdout(JSON.stringify({ type: 'text', part: { id: 'p', text: '{"version":' } }) + '\n');
      stdout(JSON.stringify({ type: 'text', part: { id: 'p', text: '1}' } }));
      close();
    });
  });

  await expect(
    runOpenCode('/repo', 'prompt', {}, undefined, undefined, {
      commandTransport: transport,
      onProgress: (phase) => phases.push(phase),
      onPartialText: (delta) => partials.push(delta),
    }),
  ).resolves.toBe('{"version":1}');
  expect(phases).toEqual(['agent-generation', 'response-received']);
  expect(partials).toEqual(['{"version":', '1}']);
  expect(calls).toHaveLength(1);
});

test('retries without --archived when early OpenCode 2 rejects that flag', async () => {
  const { calls, transport } = createCommandTransport(({ args, close, stdin, stdout, stderr }) => {
    stdin.on('finish', () => {
      if (args.includes('--archived')) {
        stderr('ERRORS\n  Unrecognized flag: --archived in command opencode run');
        close(1);
        return;
      }
      stdout(JSON.stringify({ type: 'text', part: { text: '{}' } }));
      close();
    });
  });
  await expect(
    runOpenCode('/repo', 'prompt', {}, undefined, undefined, { commandTransport: transport }),
  ).resolves.toBe('{}');
  expect(calls).toHaveLength(2);
  expect(calls[1].args).toEqual(calls[0].args.filter((arg) => arg !== '--archived'));
});

test('surfaces a JSON error instead of accepting partial output or retrying the prompt', async () => {
  const { calls, transport } = createCommandTransport(({ close, stdin, stdout, stderr }) => {
    stdin.on('finish', () => {
      stdout(JSON.stringify({ type: 'text', part: { text: '{}' } }) + '\n');
      stderr('diagnostic');
      stdout(
        JSON.stringify({
          type: 'error',
          error: { type: 'unknown', message: 'Connection closed' },
        }) + '\n',
      );
      close(1);
    });
  });
  await expect(
    runOpenCode('/repo', 'prompt', {}, undefined, undefined, {
      commandTransport: transport,
      model: 'custom/model',
    }),
  ).rejects.toThrow('Connection closed');
  expect(calls).toHaveLength(1);
});

test('passes explicit models to OpenCode and falls back when they are unavailable', async () => {
  const { calls, transport } = createCommandTransport((commandProcess) => {
    commandProcess.stdin.on('finish', () => {
      if (commandProcess.args.includes('--model')) {
        commandProcess.stdout(
          JSON.stringify({
            type: 'error',
            error: {
              type: 'provider.no-route',
              message: 'Model unavailable: anthropic/claude-sonnet-4-6',
            },
          }),
        );
        commandProcess.close(1);
        return;
      }
      commandProcess.stdout(
        `${JSON.stringify({
          part: { id: 'answer', text: '{"version":1}' },
          type: 'text',
        })}\n`,
      );
      commandProcess.close();
    });
  });
  const fallbacks: Array<[string, string]> = [];

  await expect(
    runOpenCode(
      '/repo',
      'prompt',
      { required: ['version'], type: 'object' },
      undefined,
      undefined,
      {
        commandTransport: transport,
        fallbackModel: DEFAULT_OPENCODE_MODEL,
        model: 'anthropic/claude-sonnet-4-6',
        onModelFallback: (fallbackModel, originalModel) => {
          fallbacks.push([fallbackModel, originalModel]);
        },
      },
    ),
  ).resolves.toBe('{"version":1}');

  expect(calls).toHaveLength(2);
  expect(calls[0].args).toContain('anthropic/claude-sonnet-4-6');
  expect(calls[1].args).not.toContain('--model');
  expect(fallbacks).toEqual([[DEFAULT_OPENCODE_MODEL, 'anthropic/claude-sonnet-4-6']]);
});

test('authenticates OpenCode from the login shell environment when the app inherited none', async () => {
  await using directory = await createTemporaryDirectory('codiff-opencode-login-env-');
  const fakeShell = join(directory.path, 'fake-login-shell');
  // A GUI-launched Codiff keeps launchd's minimal environment: no
  // OPENAI_API_KEY, even when the user's login shell exports one. The
  // standalone CLI must receive the login shell variables
  // without losing the permission overrides.
  await writeFile(
    fakeShell,
    `#!/bin/sh
OPENAI_API_KEY='from-login-shell' exec /bin/sh -c "$4"
`,
  );
  await chmod(fakeShell, 0o755);
  await using _environment = createTemporaryEnvironment({
    OPENAI_API_KEY: undefined,
    SHELL: fakeShell,
  });
  const { calls, transport } = createCommandTransport((commandProcess) => {
    commandProcess.stdin.on('finish', () => {
      commandProcess.stdout(
        `${JSON.stringify({
          part: { id: 'answer', text: '{"version":1}' },
          type: 'text',
        })}\n`,
      );
      commandProcess.close();
    });
  });

  await expect(
    runOpenCode(
      '/repo',
      'prompt',
      { required: ['version'], type: 'object' },
      undefined,
      undefined,
      {
        commandTransport: transport,
        onProgress: () => {},
      },
    ),
  ).resolves.toBe('{"version":1}');

  expect(calls).toHaveLength(1);
  expect(calls[0].options.env?.OPENAI_API_KEY).toBe('from-login-shell');
  expect(
    JSON.parse(String(calls[0].options.env?.OPENCODE_CONFIG_CONTENT)).agents.build.permissions.at(
      -1,
    ),
  ).toEqual({ action: '*', resource: '*', effect: 'deny' });
});
