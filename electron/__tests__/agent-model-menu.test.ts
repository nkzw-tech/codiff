import { createRequire } from 'node:module';
import { expect, test, vi } from 'vite-plus/test';

const require = createRequire(import.meta.url);
const { getAgent } = require('../agent.cjs') as typeof import('../agent.cjs');
const {
  buildAgentModelMenu,
  buildAgentReasoningEffortMenuItem,
  resolveModelSelectionReasoningEffort,
} = require('../agent-model-menu.cjs') as typeof import('../agent-model-menu.cjs');

const { parseAgyModelsOutput } = require('../agy-models.cjs') as typeof import('../agy-models.cjs');
const catalog = parseAgyModelsOutput(
  'neon-high\tNeon (High)\nneon-low\tNeon (Low)\nfixed\tOrchestrator',
);

test.each(['pi', 'agy'] as const)('%s model menu retries discovery', (backend) => {
  const retry = vi.fn();
  const items = buildAgentModelMenu({
    agent: getAgent(backend),
    modelDiscoveryDiagnostic: 'Sign in first',
    onRetryModelDiscovery: retry,
    onSelectModel: vi.fn(),
    selectedModel: 'neon',
  });
  expect(items).toContainEqual(expect.objectContaining({ enabled: false, label: 'Sign in first' }));
  items
    .find((item) => item.label === 'Retry model discovery')
    ?.click?.({} as never, undefined, {} as never);
  expect(retry).toHaveBeenCalledOnce();
});

test('a discovered model can be selected', () => {
  const select = vi.fn();
  const items = buildAgentModelMenu({
    agent: getAgent('agy'),
    models: catalog,
    selectedModel: 'fixed',
    onSelectModel: select,
  });
  expect(items.find((item) => item.label === 'Orchestrator')?.checked).toBe(true);
  items.find((item) => item.label === 'Neon')?.click?.({} as never, undefined, {} as never);
  expect(select).toHaveBeenCalledWith('neon');
});

const effortMenu = (model: string, effort = '', agent = getAgent('agy'), select = vi.fn()) =>
  buildAgentReasoningEffortMenuItem({
    agent,
    models: catalog,
    selectedModel: model,
    selectedEffort: effort,
    onSelectEffort: select,
  });

test.each(['fixed', 'neon-high', 'Neon (High)', 'agy-default'])(
  '%s allows clearing a stale effort without offering unsupported choices',
  (model) => {
    expect(effortMenu(model)).toEqual({ enabled: false, label: 'Reasoning Effort' });
    const select = vi.fn();
    const items = effortMenu(model, 'high', getAgent('agy'), select)
      ?.submenu as Electron.MenuItemConstructorOptions[];
    expect(items.map((item) => item.label)).toEqual(['Default', 'Custom: high']);
    expect(items[1]).toMatchObject({ checked: true, enabled: false });
    items[0].click?.({} as never, undefined, {} as never);
    expect(select).toHaveBeenCalledWith('');
  },
);

test.each([
  ['agy', 'Neon', ['Default', 'low', 'high']],
  ['agy', 'custom', ['Default', 'low', 'medium', 'high', 'xhigh', 'max', 'Custom: ultra']],
  ['codex', 'custom', ['Default', 'low', 'medium', 'high', 'Custom: ultra']],
] as const)('%s shows the efforts available for %s', (backend, model, expected) => {
  const selected = model === 'Neon' ? 'high' : 'ultra';
  const items = effortMenu(model, selected, getAgent(backend))
    ?.submenu as Electron.MenuItemConstructorOptions[];
  expect(items.map((item) => item.label)).toEqual(expected);
  expect(items.filter((item) => item.checked).map((item) => item.label)).toEqual([expected.at(-1)]);
});

test('effort is only cleared for known incompatible models', () => {
  expect(effortMenu('sonnet', '', getAgent('claude'))).toBeNull();
  const resolve = (id: string, effort: string) =>
    resolveModelSelectionReasoningEffort({
      modelInfo: catalog.find((model) => model.id === id),
      selectedEffort: effort,
    });
  expect(resolve('neon', 'high')).toBe('high');
  expect(resolve('neon', 'xhigh')).toBe('');
  expect(resolve('fixed', 'low')).toBe('');
  expect(resolve('agy-default', 'high')).toBe('high');
  expect(resolve('custom', 'max')).toBe('max');
});
