import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, relative, sep } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';
import { createCommandTransport } from './helpers/command-transport.ts';

const require = createRequire(import.meta.url);
const { parseAgyModelsOutput, readAgyModels, resolveAgyCatalogWithDefault } =
  require('../agy-models.cjs') as typeof import('../agy-models.cjs');

const rows = [
  'neon-high\tNeon (High)',
  'neon-low\tNeon (Low)',
  'neon-xhigh\tNeon (XHigh)',
  'neon-medium\tNeon (Medium)',
  'fixed\tOrchestrator (Neon)',
  'single-medium\tSingle (Medium)',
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

test('groups model variants in CLI order and resolves the configured default from its display name', () => {
  const models = parseAgyModelsOutput(rows, 'Neon (High)');
  const efforts = ['low', 'medium', 'high', 'xhigh'];
  expect(models.map(({ id, reasoningEfforts }) => [id, reasoningEfforts])).toEqual([
    ['agy-default', efforts],
    ['neon', efforts],
    ['fixed', []],
    ['single', ['medium']],
  ]);
  expect(resolveAgyCatalogWithDefault(models, 'Orchestrator (Neon)')[0].reasoningEfforts).toEqual(
    [],
  );
  expect(resolveAgyCatalogWithDefault(models, '')[0].reasoningEfforts).toBeUndefined();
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
      stdout(rows);
      close(0);
    });
  });

  const models = await readAgyModels({
    commandTransport: transport,
    configuredDefaultModel: 'single-medium',
  });

  expect(calls[0].args).toEqual(['models']);
  expect(models[0].reasoningEfforts).toEqual(['medium']);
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
  const { createModelCatalog } =
    require('../model-discovery-command.cjs') as typeof import('../model-discovery-command.cjs');
  const catalog = createModelCatalog({
    name: 'Antigravity',
    defaults: defaultModels,
    readModels,
    onChange: vi.fn(),
  });
  const loadCatalog = catalog.load;

  await loadCatalog();
  await loadCatalog();
  expect(readModels).toHaveBeenCalledTimes(1);
  expect(catalog.diagnostic).toBe(diagnostic);

  const retry = loadCatalog({ retry: true });
  expect(loadCatalog({ retry: true })).toBe(retry);
  expect(loadCatalog()).toBe(retry);
  await retry;
  await loadCatalog();
  expect(readModels).toHaveBeenCalledTimes(2);
  expect(catalog.diagnostic).toBe('Antigravity returned no models.');

  await loadCatalog({ retry: true });
  await loadCatalog();
  expect(readModels).toHaveBeenCalledTimes(3);
  expect(catalog.models).toEqual(availableModels);
  expect(catalog.diagnostic).toBeUndefined();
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
