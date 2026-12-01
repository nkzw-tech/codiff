import { createRequire } from 'node:module';
import { expect, test } from 'vite-plus/test';
import {
  createTemporaryDirectory,
  createTemporaryEnvironment,
} from '../../core/__tests__/helpers/resources.ts';

const require = createRequire(import.meta.url);
const {
  detectInitialAgentBackend,
  getAgent,
  getAgentMenuModels,
  listAgents,
  normalizeAgentBackend,
} = require('../agent.cjs') as {
  detectInitialAgentBackend: (
    isAvailable?: (agent: {
      id: 'codex' | 'claude' | 'opencode' | 'pi' | 'agy';
    }) => boolean | Promise<boolean>,
  ) => Promise<string>;
  getAgent: (backendId: unknown) => {
    id: string;
    isAvailable: () => boolean | Promise<boolean>;
    label: string;
    models: ReadonlyArray<{ id: string; label: string }>;
    modelSettingKey: string;
    reasoningEffortSettingKey?: string;
    sessionLaunchOptionKey: string;
    notFoundCode: string;
    run: unknown;
    readSessionContext: unknown;
  };
  getAgentMenuModels: (
    agent: ReturnType<typeof getAgent>,
    selectedModel: string,
    models?: ReadonlyArray<{ id: string; label: string }>,
  ) => ReadonlyArray<{ id: string; label: string }>;
  listAgents: () => ReadonlyArray<{ id: string }>;
  normalizeAgentBackend: (value: unknown) => string;
};

test('normalizes unknown agent backends to the default', () => {
  expect(normalizeAgentBackend('agy')).toBe('agy');
  expect(normalizeAgentBackend('claude')).toBe('claude');
  expect(normalizeAgentBackend('codex')).toBe('codex');
  expect(normalizeAgentBackend('opencode')).toBe('opencode');
  expect(normalizeAgentBackend('pi')).toBe('pi');
  expect(normalizeAgentBackend('gpt')).toBe('codex');
  expect(normalizeAgentBackend(undefined)).toBe('codex');
});

test('applies a second launch to the existing review and replaces its agent session', () => {
  const { applyAgentLaunchOverride } = require('../agent.cjs') as typeof import('../agent.cjs');
  const review = {
    repositoryPathProvided: true,
    source: { type: 'commit' as const, ref: 'HEAD' },
    walkthrough: true,
    walkthroughFile: '/review.json',
  };
  const context = {
    source: { generatedAt: '2026-12-01', type: 'codex-session' as const },
    version: 1 as const,
  };
  const first = {
    ...review,
    agentBackend: 'codex' as const,
    codexSessionId: 'codex-session',
    walkthroughContext: { ...context, objective: 'first launch' },
  };
  const launch = { repositoryPathProvided: true, walkthrough: false };
  expect(applyAgentLaunchOverride(first, launch)).toBe(first);
  const nextContext = { ...context, objective: 'second launch' };
  const switched = applyAgentLaunchOverride(first, {
    ...launch,
    agentBackend: 'agy',
    agySessionId: 'new-session',
    agyDataDir: '/custom/profile',
    walkthroughContext: nextContext,
  });
  expect(switched).toStrictEqual({
    ...review,
    agentBackend: 'agy',
    agySessionId: 'new-session',
    agyDataDir: '/custom/profile',
    walkthroughContext: nextContext,
  });
  const unseeded = applyAgentLaunchOverride(switched, { ...launch, agentBackend: 'claude' });
  expect(unseeded.walkthroughContext).toBeUndefined();
  expect(unseeded.agySessionId).toBeUndefined();
  expect(unseeded.agyDataDir).toBeUndefined();
  expect(unseeded.codexSessionId).toBeUndefined();
});

test('a session-only handoff replaces context for the effective backend without pinning the default', () => {
  const { applyAgentLaunchOverride } = require('../agent.cjs') as typeof import('../agent.cjs');
  const current = {
    repositoryPathProvided: true,
    walkthrough: false,
    agyExecutablePath: '/custom/agy',
    agyDataDir: '/old-profile',
    agySessionId: 'old',
    walkthroughContext: {
      source: { generatedAt: '2026-12-01', type: 'agy-session-excerpt' as const },
      objective: 'previous session',
      version: 1 as const,
    },
  };
  const incoming = { repositoryPathProvided: true, walkthrough: false, agySessionId: 'new' };
  const updated = applyAgentLaunchOverride(current, incoming, 'agy');
  expect(updated.agySessionId).toBe('new');
  expect(updated.agyExecutablePath).toBe('/custom/agy');
  expect(updated.agyDataDir).toBeUndefined();
  expect(updated.walkthroughContext).toBeUndefined();
  expect(updated.agentBackend).toBeUndefined();
  const pinned = { ...current, agentBackend: 'codex' as const };
  expect(applyAgentLaunchOverride(pinned, incoming, 'agy')).toBe(pinned);
  const pinnedAgy = { ...current, agentBackend: 'agy' as const };
  expect(
    applyAgentLaunchOverride(pinnedAgy, { ...incoming, agyDataDir: '/new-profile' }, 'codex'),
  ).toMatchObject({
    agentBackend: 'agy',
    agySessionId: 'new',
    agyDataDir: '/new-profile',
  });
  expect(
    applyAgentLaunchOverride(
      current,
      { repositoryPathProvided: true, walkthrough: false, agyExecutablePath: '/new/agy' },
      'agy',
    ),
  ).toEqual({
    ...current,
    agyExecutablePath: '/new/agy',
  });
});

test('changing the effective backend clears the conversation associated with the open review', () => {
  const { applyAgentPreference } = require('../agent.cjs') as typeof import('../agent.cjs');
  const review = {
    repositoryPathProvided: true,
    walkthrough: true,
    walkthroughFile: '/review.json',
  };
  const seeded = {
    ...review,
    agyDataDir: '/profile',
    agySessionId: 'first',
    codexSessionId: 'second',
    walkthroughContext: {
      source: { generatedAt: '2026-12-01', type: 'codex-session' as const },
      version: 1 as const,
    },
  };
  const pinned = { ...seeded, agentBackend: 'codex' as const };
  expect(applyAgentPreference(pinned, 'agy', 'agy', true)).toEqual(review);
  expect(applyAgentPreference(seeded, 'codex', 'agy', false)).toEqual(review);
  expect(applyAgentPreference(pinned, 'agy', 'pi', false)).toBe(pinned);
  expect(applyAgentPreference(pinned, 'agy', 'codex', true)).toEqual(seeded);
});

test('lists all agent backends', () => {
  expect(listAgents().map((agent) => agent.id)).toEqual([
    'codex',
    'claude',
    'opencode',
    'pi',
    'agy',
  ]);
});

test('first-run detection survives an interrupted launch and preserves saved preferences', async () => {
  await using directory = await createTemporaryDirectory('codiff-initial-agent-');
  using _env = createTemporaryEnvironment({ CODIFF_CONFIG_DIR: directory.path });
  const { beginInitialAgentDetection, finishInitialAgentDetection, readConfig, writeConfig } =
    require('../config.cjs') as typeof import('../config.cjs');
  const first = readConfig();
  expect(beginInitialAgentDetection(first)).toBe(true);
  first.settings.lastRepositoryPath = '/repo';
  writeConfig(first);

  const restarted = readConfig();
  expect(restarted.settings.lastRepositoryPath).toBe('/repo');
  expect(beginInitialAgentDetection(restarted)).toBe(true);

  finishInitialAgentDetection();
  expect(beginInitialAgentDetection(readConfig())).toBe(false);
});

test('detects the first available agent backend in priority order', async () => {
  const checked: Array<string> = [];
  const backend = await detectInitialAgentBackend((agent) => {
    checked.push(agent.id);
    return agent.id === 'opencode';
  });

  expect(backend).toBe('opencode');
  expect(checked).toEqual(['codex', 'claude', 'opencode']);
});

test('falls back to Codex when no agent backend is installed', async () => {
  expect(await detectInitialAgentBackend(async () => false)).toBe('codex');
});

test('resolves the Codex agent with its session wiring', () => {
  const agent = getAgent('codex');
  expect(agent.id).toBe('codex');
  expect(agent.modelSettingKey).toBe('openAIModel');
  expect(agent.sessionLaunchOptionKey).toBe('codexSessionId');
  expect(agent.notFoundCode).toBe('CODEX_NOT_FOUND');
  expect(typeof agent.isAvailable).toBe('function');
  expect(typeof agent.run).toBe('function');
  expect(typeof agent.readSessionContext).toBe('function');
});

test('resolves the Claude Code agent with its session wiring', () => {
  const agent = getAgent('claude');
  expect(agent.id).toBe('claude');
  expect(agent.label).toBe('Claude Code');
  expect(agent.modelSettingKey).toBe('claudeModel');
  expect(agent.sessionLaunchOptionKey).toBe('claudeSessionId');
  expect(agent.notFoundCode).toBe('CLAUDE_NOT_FOUND');
});

test('resolves the Pi agent with its session wiring', () => {
  const agent = getAgent('pi');
  expect(agent.id).toBe('pi');
  expect(agent.label).toBe('Pi');
  expect(agent.modelSettingKey).toBe('piModel');
  expect(agent.sessionLaunchOptionKey).toBe('piSessionId');
  expect(agent.notFoundCode).toBe('PI_NOT_FOUND');
  expect(typeof agent.run).toBe('function');
  expect(typeof agent.readSessionContext).toBe('function');
});

test('resolves the OpenCode agent with its runtime wiring', () => {
  const agent = getAgent('opencode');
  expect(agent.id).toBe('opencode');
  expect(agent.label).toBe('OpenCode');
  expect(agent.modelSettingKey).toBe('opencodeModel');
  expect(agent.sessionLaunchOptionKey).toBe('opencodeSessionId');
  expect(agent.notFoundCode).toBe('OPENCODE_NOT_FOUND');
  expect(typeof agent.run).toBe('function');
  expect(typeof agent.readSessionContext).toBe('function');
});

test('resolves the Antigravity agent with its runtime, reasoning effort, and session wiring', () => {
  const agent = getAgent('agy');
  expect(agent.id).toBe('agy');
  expect(agent.label).toBe('Antigravity');
  expect(agent.modelSettingKey).toBe('agyModel');
  expect(agent.reasoningEffortSettingKey).toBe('agyReasoningEffort');
  expect(agent.sessionLaunchOptionKey).toBe('agySessionId');
  expect(agent.notFoundCode).toBe('AGY_NOT_FOUND');
  expect(typeof agent.isAvailable).toBe('function');
  expect(typeof agent.run).toBe('function');
  expect(typeof agent.readSessionContext).toBe('function');
});

test('shows a custom configured model in the agent model menu', () => {
  const agent = getAgent('opencode');

  expect(getAgentMenuModels(agent, 'anthropic/claude-sonnet-4-6')).toBe(agent.models);
  expect(getAgentMenuModels(agent, 'cloudflare/custom-model')).toEqual([
    ...agent.models,
    { id: 'cloudflare/custom-model', label: 'Custom: cloudflare/custom-model' },
  ]);
});

test('uses the runtime Codex catalog and preserves a selection missing from it', () => {
  const agent = getAgent('codex');
  const catalog = [
    { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
    { id: 'gpt-6-astra', label: 'GPT-6 Astra' },
  ];
  expect(getAgentMenuModels(agent, 'gpt-6.1-sol', catalog)).toEqual(catalog);
  expect(getAgentMenuModels(agent, 'custom-codex-model', catalog)).toEqual([
    ...catalog,
    { id: 'custom-codex-model', label: 'Custom: custom-codex-model' },
  ]);
});

test('falls back to the default backend for unknown ids', () => {
  expect(getAgent('unknown').id).toBe('codex');
});
