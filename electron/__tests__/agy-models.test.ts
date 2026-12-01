import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, relative, sep } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';
import { createCommandTransport } from './helpers/command-transport.ts';

const require = createRequire(import.meta.url);
const {
  createAgyModelCatalogLoader,
  parseAgyModelsOutput,
  readAgyModels,
  resolveAgyCatalogWithDefault,
} = require('../agy-models.cjs') as {
  createAgyModelCatalogLoader: (options: {
    readModels: () => Promise<
      ReadonlyArray<{ id: string; label: string; reasoningEfforts?: ReadonlyArray<string> }>
    >;
    onModels: (
      models: ReadonlyArray<{
        id: string;
        label: string;
        reasoningEfforts?: ReadonlyArray<string>;
      }>,
      diagnostic?: string,
    ) => void;
  }) => (options?: { retry?: boolean }) => Promise<void>;
  parseAgyModelsOutput: (
    stdout: string,
    configuredDefaultModel?: string,
  ) => ReadonlyArray<{
    id: string;
    label: string;
    reasoningEfforts?: ReadonlyArray<string>;
    variantIds?: ReadonlyArray<string>;
    variantLabels?: ReadonlyArray<string>;
  }>;
  readAgyModels: (options?: {
    commandTransport?: ReturnType<typeof createCommandTransport>['transport'];
    configuredDefaultModel?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  }) => Promise<
    ReadonlyArray<{
      id: string;
      label: string;
      reasoningEfforts?: ReadonlyArray<string>;
    }>
  >;
  resolveAgyCatalogWithDefault: (
    models: ReadonlyArray<{
      id: string;
      label: string;
      reasoningEfforts?: ReadonlyArray<string>;
      variantIds?: ReadonlyArray<string>;
      variantLabels?: ReadonlyArray<string>;
    }>,
    configuredDefaultModel?: string,
  ) => ReadonlyArray<{
    id: string;
    label: string;
    reasoningEfforts?: ReadonlyArray<string>;
  }>;
};

const SAMPLE_AGY_MODELS_OUTPUT = [
  'gemini-4-neon-high\tGemini 4 Neon (High)',
  'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
  'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
  'gemini-4-neon-low\tGemini 4 Neon (Low)',
  'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
  'gemini-4-carbon-high\tGemini 4 Carbon (High)',
  'gemini-4-carbon-low\tGemini 4 Carbon (Low)',
  'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
  'gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)',
  'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)',
  'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
  'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
  'gemini-pro-orchestrator\tOrchestrator (Carbon)',
  'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
  'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
  'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
  'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)',
].join('\n');

beforeEach(() => {
  const shell = process.env.SHELL;
  delete process.env.SHELL;
  return () => {
    if (shell === undefined) delete process.env.SHELL;
    else process.env.SHELL = shell;
  };
});

afterEach(() => vi.useRealTimers());

test('groups agy models into base models with canonical per-model reasoning efforts', () => {
  const models = parseAgyModelsOutput(SAMPLE_AGY_MODELS_OUTPUT, 'Gemini 4 Hydrogen (High)');

  expect(
    models.map(({ id, label, reasoningEfforts }) => ({ id, label, reasoningEfforts })),
  ).toEqual([
    {
      id: 'agy-default',
      label: 'Antigravity default',
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    },
    {
      id: 'gemini-4-neon',
      label: 'Gemini 4 Neon',
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    },
    {
      id: 'gemini-4-carbon',
      label: 'Gemini 4 Carbon',
      reasoningEfforts: ['low', 'medium', 'high'],
    },
    {
      id: 'gemini-4-hydrogen',
      label: 'Gemini 4 Hydrogen',
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    },
    {
      id: 'gemini-pro-orchestrator-neon',
      label: 'Orchestrator (Neon)',
      reasoningEfforts: [],
    },
    {
      id: 'gemini-pro-orchestrator',
      label: 'Orchestrator (Carbon)',
      reasoningEfforts: [],
    },
    {
      id: 'claude-opus-5-5',
      label: 'Claude Opus 5.5',
      reasoningEfforts: ['low', 'medium', 'high'],
    },
    {
      id: 'gpt-oss-120b',
      label: 'GPT-OSS 120B',
      reasoningEfforts: ['medium'],
    },
  ]);
});

test('leaves agy-default capabilities undefined when configured default is unresolved, and empty for fixed-effort defaults', () => {
  const unresolved = parseAgyModelsOutput(SAMPLE_AGY_MODELS_OUTPUT, '');
  expect(unresolved[0]).toEqual({
    id: 'agy-default',
    label: 'Antigravity default',
  });
  expect(unresolved[0].reasoningEfforts).toBeUndefined();

  const fixedDefault = parseAgyModelsOutput(SAMPLE_AGY_MODELS_OUTPUT, 'Orchestrator (Neon)');
  expect(fixedDefault[0]).toEqual({
    id: 'agy-default',
    label: 'Antigravity default',
    reasoningEfforts: [],
  });

  // Dynamic re-resolution updates agy-default capabilities without re-running discovery.
  const switchedToNeon = resolveAgyCatalogWithDefault(fixedDefault, 'Gemini 4 Neon (High)');
  expect(switchedToNeon[0].reasoningEfforts).toEqual(['low', 'medium', 'high', 'xhigh']);
  const switchedToOrchestrator = resolveAgyCatalogWithDefault(
    switchedToNeon,
    'Orchestrator (Carbon)',
  );
  expect(switchedToOrchestrator[0].reasoningEfforts).toEqual([]);
});

test('ignores headers, banners, ANSI escapes, and mismatched effort suffixes', () => {
  const noisyOutput = [
    '\u001b[2KFetching available models...',
    'SLUG\tNAME',
    'Local Review\tLocal Review',
    '  Welcome banner   with multiple spaces',
    'gemini-4-neon-high    Gemini 4 Neon (High)',
    'gemini-4-neon-low     Gemini 4 Neon (Low)',
    'weird-high\tWeird Model (Low)',
  ].join('\n');

  const models = parseAgyModelsOutput(noisyOutput);
  expect(
    models.map(({ id, label, reasoningEfforts }) => ({ id, label, reasoningEfforts })),
  ).toEqual([
    { id: 'agy-default', label: 'Antigravity default' },
    { id: 'Local Review', label: 'Local Review', reasoningEfforts: [] },
    { id: 'gemini-4-neon', label: 'Gemini 4 Neon', reasoningEfforts: ['low', 'high'] },
    { id: 'weird-high', label: 'Weird Model (Low)', reasoningEfforts: [] },
  ]);
});

test('runs agy models in an isolated temporary directory and cleans up afterward', async () => {
  const { calls, transport } = createCommandTransport(({ close, stdin, stdout }) => {
    stdin.on('finish', () => {
      stdout(SAMPLE_AGY_MODELS_OUTPUT);
      close(0);
    });
  });

  const models = await readAgyModels({
    commandTransport: transport,
    configuredDefaultModel: 'Claude Opus 5.5 (Medium)',
  });

  expect(calls[0].args).toEqual(['models']);
  expect(models[0]).toEqual({
    id: 'agy-default',
    label: 'Antigravity default',
    reasoningEfforts: ['low', 'medium', 'high'],
  });
  expect(models.find((item) => item.id === 'gemini-4-neon')?.reasoningEfforts).toEqual([
    'low',
    'medium',
    'high',
    'xhigh',
  ]);
  const workingDirectory = calls[0].options.cwd;
  expect(typeof workingDirectory).toBe('string');
  if (typeof workingDirectory !== 'string') {
    throw new Error('Antigravity model discovery must use an isolated working directory.');
  }
  const pathFromRepository = relative(process.cwd(), workingDirectory);
  expect(
    pathFromRepository === '..' ||
      pathFromRepository.startsWith(`..${sep}`) ||
      isAbsolute(pathFromRepository),
  ).toBe(true);
  expect(existsSync(workingDirectory)).toBe(false);
});

test('keeps discovery failures and empty catalogs until an explicit retry', async () => {
  const defaultModels = [{ id: 'agy-default', label: 'Antigravity default' }];
  const availableModels = [...defaultModels, { id: 'gemini-4-neon', label: 'Gemini 4 Neon' }];
  const diagnostic = 'Please sign in to view available models.';
  const readModels = vi
    .fn()
    .mockRejectedValueOnce(new Error(diagnostic))
    .mockResolvedValueOnce(defaultModels)
    .mockResolvedValueOnce(availableModels);
  const onModels = vi.fn();
  const loadCatalog = createAgyModelCatalogLoader({ readModels, onModels });

  await loadCatalog();
  await loadCatalog();
  expect(readModels).toHaveBeenCalledTimes(1);
  expect(onModels).toHaveBeenLastCalledWith(defaultModels, diagnostic);

  const retry = loadCatalog({ retry: true });
  expect(loadCatalog({ retry: true })).toBe(retry);
  expect(loadCatalog()).toBe(retry);
  await retry;
  await loadCatalog();
  expect(readModels).toHaveBeenCalledTimes(2);
  expect(onModels).toHaveBeenLastCalledWith(defaultModels, 'Antigravity returned no models.');

  await loadCatalog({ retry: true });
  await loadCatalog();
  expect(readModels).toHaveBeenCalledTimes(3);
  expect(onModels).toHaveBeenLastCalledWith(availableModels, undefined);
});

test('cancels pending Antigravity model discovery when aborted', async () => {
  const controller = new AbortController();
  const { calls, transport } = createCommandTransport(({ close, stdin }) => {
    stdin.on('finish', () => {
      controller.abort();
      close(1, 'SIGTERM');
    });
  });

  await expect(
    readAgyModels({ commandTransport: transport, signal: controller.signal }),
  ).rejects.toThrow('cancelled');
  expect(calls[0].process.killed).toBe(true);
});
