import { createRequire } from 'node:module';
import { expect, test, vi } from 'vite-plus/test';

const require = createRequire(import.meta.url);
const { getAgent } = require('../agent.cjs') as {
  getAgent: (id: 'agy' | 'claude' | 'codex' | 'opencode' | 'pi') => import('../agent.cjs').Agent;
};
const {
  buildAgentModelMenu,
  buildAgentReasoningEffortMenuItem,
  resolveModelSelectionReasoningEffort,
} = require('../agent-model-menu.cjs') as {
  buildAgentModelMenu: (options: {
    agent: import('../agent.cjs').Agent;
    models?: ReadonlyArray<{ id: string; label: string; reasoningEfforts?: ReadonlyArray<string> }>;
    modelDiscoveryDiagnostic?: string;
    onRetryModelDiscovery?: () => void;
    onRetryPiModelDiscovery?: () => void;
    onSelectModel: (model: string) => void;
    selectedModel: string;
  }) => Array<import('electron').MenuItemConstructorOptions>;
  buildAgentReasoningEffortMenuItem: (options: {
    agent: import('../agent.cjs').Agent;
    models?: ReadonlyArray<{ id: string; label: string; reasoningEfforts?: ReadonlyArray<string> }>;
    onSelectEffort: (effort: string) => void;
    selectedEffort: string;
    selectedModel: string;
  }) => import('electron').MenuItemConstructorOptions | null;
  resolveModelSelectionReasoningEffort: (options: {
    modelInfo?: { id: string; label: string; reasoningEfforts?: ReadonlyArray<string> };
    selectedEffort: string;
  }) => string;
};

const AGY_CATALOG = [
  {
    id: 'agy-default',
    label: 'Antigravity default',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
  },
  {
    id: 'gemini-4-neon',
    label: 'Gemini 4 Neon',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    variantIds: [
      'gemini-4-neon-low',
      'gemini-4-neon-medium',
      'gemini-4-neon-high',
      'gemini-4-neon-xhigh',
    ],
    variantLabels: [
      'Gemini 4 Neon (Low)',
      'Gemini 4 Neon (Medium)',
      'Gemini 4 Neon (High)',
      'Gemini 4 Neon (XHigh)',
    ],
  },
  {
    id: 'gemini-4-carbon',
    label: 'Gemini 4 Carbon',
    reasoningEfforts: ['low', 'medium', 'high'],
  },
  {
    id: 'gemini-pro-orchestrator-neon',
    label: 'Orchestrator (Neon)',
    reasoningEfforts: [],
  },
  {
    id: 'gpt-oss-120b',
    label: 'GPT-OSS 120B',
    reasoningEfforts: ['medium'],
  },
];

test('Pi model menu exposes a retry action that starts discovery', () => {
  const retryDiscovery = vi.fn();
  const items = buildAgentModelMenu({
    agent: getAgent('pi'),
    onRetryPiModelDiscovery: retryDiscovery,
    onSelectModel: vi.fn(),
    selectedModel: 'pi-default',
  });
  const retryItem = items.find((item) => item.label === 'Retry model discovery');

  expect(retryItem?.click).toBeTypeOf('function');
  retryItem?.click?.({} as never, undefined, {} as never);
  expect(retryDiscovery).toHaveBeenCalledOnce();
});

test('Antigravity model menu exposes discovered models and retry action when needed', () => {
  const retryDiscovery = vi.fn();
  const retryItems = buildAgentModelMenu({
    agent: getAgent('agy'),
    modelDiscoveryDiagnostic: 'Please sign in to view available models.',
    onRetryModelDiscovery: retryDiscovery,
    onSelectModel: vi.fn(),
    selectedModel: 'agy-default',
  });
  expect(retryItems).toContainEqual(
    expect.objectContaining({
      enabled: false,
      label: 'Please sign in to view available models.',
    }),
  );
  const retryItem = retryItems.find((item) => item.label === 'Retry model discovery');
  expect(retryItem?.click).toBeTypeOf('function');
  retryItem?.click?.({} as never, undefined, {} as never);
  expect(retryDiscovery).toHaveBeenCalledOnce();

  const populatedItems = buildAgentModelMenu({
    agent: getAgent('agy'),
    models: AGY_CATALOG,
    onSelectModel: vi.fn(),
    selectedModel: 'gemini-4-neon',
  });
  expect(populatedItems.map((item) => ({ checked: item.checked, label: item.label }))).toEqual([
    { checked: false, label: 'Antigravity default' },
    { checked: true, label: 'Gemini 4 Neon' },
    { checked: false, label: 'Gemini 4 Carbon' },
    { checked: false, label: 'Orchestrator (Neon)' },
    { checked: false, label: 'GPT-OSS 120B' },
  ]);
});

test('Reasoning Effort menu updates per Antigravity model capabilities', () => {
  const onSelectEffort = vi.fn();
  const neonMenu = buildAgentReasoningEffortMenuItem({
    agent: getAgent('agy'),
    models: AGY_CATALOG,
    onSelectEffort,
    selectedEffort: 'xhigh',
    selectedModel: 'gemini-4-neon',
  });
  expect((neonMenu?.submenu as Array<{ label: string; checked?: boolean }>) ?? []).toEqual([
    expect.objectContaining({ checked: false, label: 'Default' }),
    expect.objectContaining({ checked: false, label: 'low' }),
    expect.objectContaining({ checked: false, label: 'medium' }),
    expect.objectContaining({ checked: false, label: 'high' }),
    expect.objectContaining({ checked: true, label: 'xhigh' }),
  ]);

  const carbonMenu = buildAgentReasoningEffortMenuItem({
    agent: getAgent('agy'),
    models: AGY_CATALOG,
    onSelectEffort,
    selectedEffort: '',
    selectedModel: 'Gemini 4 Carbon',
  });
  expect(
    ((carbonMenu?.submenu as Array<{ label: string }>) ?? []).map((item) => item.label),
  ).toEqual(['Default', 'low', 'medium', 'high']);

  const gptOssMenu = buildAgentReasoningEffortMenuItem({
    agent: getAgent('agy'),
    models: AGY_CATALOG,
    onSelectEffort,
    selectedEffort: 'medium',
    selectedModel: 'gpt-oss-120b',
  });
  expect(
    ((gptOssMenu?.submenu as Array<{ label: string }>) ?? []).map((item) => item.label),
  ).toEqual(['Default', 'medium']);
});

test('disables Reasoning Effort for fixed-effort models without override and allows clearing saved overrides', () => {
  const onSelectEffort = vi.fn();
  const disabledMenu = buildAgentReasoningEffortMenuItem({
    agent: getAgent('agy'),
    models: AGY_CATALOG,
    onSelectEffort,
    selectedEffort: '',
    selectedModel: 'gemini-pro-orchestrator-neon',
  });
  expect(disabledMenu).toEqual({ enabled: false, label: 'Reasoning Effort' });

  const overrideMenu = buildAgentReasoningEffortMenuItem({
    agent: getAgent('agy'),
    models: AGY_CATALOG,
    onSelectEffort,
    selectedEffort: 'high',
    selectedModel: 'gemini-pro-orchestrator-neon',
  });
  const submenu =
    (overrideMenu?.submenu as Array<import('electron').MenuItemConstructorOptions>) ?? [];
  expect(submenu.map(({ checked, enabled, label }) => ({ checked, enabled, label }))).toEqual([
    { checked: false, enabled: undefined, label: 'Default' },
    { checked: true, enabled: false, label: 'Custom: high' },
  ]);
  submenu[0].click?.({} as never, undefined, {} as never);
  expect(onSelectEffort).toHaveBeenCalledWith('');
});

test('treats unresolved agy-default as unknown without offering a speculative union, while keeping custom models editable', () => {
  const unresolvedCatalog = [
    { id: 'agy-default', label: 'Antigravity default' },
    {
      id: 'gemini-4-neon',
      label: 'Gemini 4 Neon',
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    },
  ];
  expect(
    buildAgentReasoningEffortMenuItem({
      agent: getAgent('agy'),
      models: unresolvedCatalog,
      onSelectEffort: vi.fn(),
      selectedEffort: '',
      selectedModel: 'agy-default',
    }),
  ).toEqual({ enabled: false, label: 'Reasoning Effort' });

  const customModelMenu = buildAgentReasoningEffortMenuItem({
    agent: getAgent('agy'),
    models: unresolvedCatalog,
    onSelectEffort: vi.fn(),
    selectedEffort: 'ultra',
    selectedModel: 'custom-agy-model',
  });
  expect(
    ((customModelMenu?.submenu as Array<{ label: string }>) ?? []).map((item) => item.label),
  ).toEqual(['Default', 'low', 'medium', 'high', 'xhigh', 'max', 'Custom: ultra']);
});

test('preserves Codex reasoning effort menu and returns null for agents without reasoning effort', () => {
  expect(
    buildAgentReasoningEffortMenuItem({
      agent: getAgent('claude'),
      onSelectEffort: vi.fn(),
      selectedEffort: '',
      selectedModel: 'sonnet',
    }),
  ).toBeNull();

  const codexFallback = buildAgentReasoningEffortMenuItem({
    agent: getAgent('codex'),
    models: undefined,
    onSelectEffort: vi.fn(),
    selectedEffort: 'xhigh',
    selectedModel: 'gpt-6.1-sol',
  });
  expect(
    ((codexFallback?.submenu as Array<{ label: string }>) ?? []).map((item) => item.label),
  ).toEqual(['Default', 'low', 'medium', 'high', 'Custom: xhigh']);
});

test('clears unsupported effort only when target model capabilities are known', () => {
  expect(
    resolveModelSelectionReasoningEffort({
      modelInfo: AGY_CATALOG[2], // Carbon: low/medium/high
      selectedEffort: 'xhigh',
    }),
  ).toBe('');
  expect(
    resolveModelSelectionReasoningEffort({
      modelInfo: AGY_CATALOG[2],
      selectedEffort: 'high',
    }),
  ).toBe('high');
  expect(
    resolveModelSelectionReasoningEffort({
      modelInfo: AGY_CATALOG[3], // Orchestrator: []
      selectedEffort: 'low',
    }),
  ).toBe('');
  expect(
    resolveModelSelectionReasoningEffort({
      modelInfo: { id: 'agy-default', label: 'Antigravity default' }, // Unknown
      selectedEffort: 'high',
    }),
  ).toBe('high');
  expect(
    resolveModelSelectionReasoningEffort({
      modelInfo: undefined, // Custom model absent from catalog
      selectedEffort: 'max',
    }),
  ).toBe('max');
});

test('treats effort-suffixed Antigravity variant ids and labels as pinned fixed-effort models', () => {
  expect(
    buildAgentReasoningEffortMenuItem({
      agent: getAgent('agy'),
      models: AGY_CATALOG,
      onSelectEffort: vi.fn(),
      selectedEffort: '',
      selectedModel: 'gemini-4-neon-high',
    }),
  ).toEqual({ enabled: false, label: 'Reasoning Effort' });

  const variantWithOverride = buildAgentReasoningEffortMenuItem({
    agent: getAgent('agy'),
    models: AGY_CATALOG,
    onSelectEffort: vi.fn(),
    selectedEffort: 'low',
    selectedModel: 'Gemini 4 Neon (High)',
  });
  const submenu =
    (variantWithOverride?.submenu as Array<import('electron').MenuItemConstructorOptions>) ?? [];
  expect(submenu.map(({ checked, enabled, label }) => ({ checked, enabled, label }))).toEqual([
    { checked: false, enabled: undefined, label: 'Default' },
    { checked: true, enabled: false, label: 'Custom: low' },
  ]);
});
