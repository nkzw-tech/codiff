// @ts-check

const agy = require('./agy.cjs');
const {
  getReviewHandoffKey,
  getWindowIdentityForRepositoryState,
} = require('./window-identity.cjs');
const codex = require('./codex.cjs');
const claude = require('./claude.cjs');
const opencode = require('./opencode.cjs');
const pi = require('./pi.cjs');
const { readAgySessionContext } = require('./agy-session-context.cjs');
const { readCodexSessionContext } = require('./codex-session-context.cjs');
const { readClaudeSessionContext } = require('./claude-session-context.cjs');
const { readOpenCodeSessionContext } = require('./opencode-session-context.cjs');
const { readPiSessionContext } = require('./pi-session-context.cjs');

/**
 * @typedef {import('../core/types.ts').WalkthroughContext} WalkthroughContext
 * @typedef {import('../core/config/types.ts').CodiffAgentBackend} AgentBackendId
 * @typedef {{
 *   fallbackModel?: string;
 *   model?: string;
 *   onMetrics?: (metrics: {
 *     transport: 'app-server' | 'exec';
 *     usage?: {
 *       cachedInputTokens: number;
 *       inputTokens: number;
 *       outputTokens: number;
 *       reasoningOutputTokens: number;
 *       totalTokens: number;
 *     };
 *   }) => void;
 *   onModelFallback?: (fallbackModel: string, originalModel: string, fallbackEffort?: string) => Promise<void> | void;
 *   onPartialText?: (delta: string) => void;
 *   onProgress?: (phase: import('../core/types.ts').WalkthroughProgressPhase) => void;
 *   readRepository?: boolean;
 *   reasoningEffort?: string;
 *   timeoutMs?: number;
 * }} AgentOptions
 * @typedef {{
 *   id: AgentBackendId;
 *   agyExecutablePath?: string;
 *   canReadRepository: boolean;
 *   label: string;
 *   cliName: string;
 *   cliPathEnvVar: string;
 *   defaultTimeoutMs: number;
 *   models: ReadonlyArray<{id: string; label: string; reasoningEfforts?: ReadonlyArray<string>}>;
 *   defaultModel: string;
 *   fallbackModel: string;
 *   modelSettingKey: 'agyModel' | 'openAIModel' | 'claudeModel' | 'opencodeModel' | 'piModel';
 *   reasoningEffortSettingKey?: 'agyReasoningEffort' | 'openAIReasoningEffort';
 *   normalizeModel: (value: unknown) => string;
 *   notFoundCode: string;
 *   isAvailable: () => boolean | Promise<boolean>;
 *   isNotFoundError: (error: unknown) => boolean;
 *   run: (
 *     repoRoot: string,
 *     prompt: string,
 *     schema: unknown,
 *     outputName?: string,
 *     timeoutMessage?: string,
 *     options?: AgentOptions,
 *   ) => Promise<string>;
 *   readSessionContext: (sessionId: string | undefined, agyDataDir?: string) => Promise<WalkthroughContext | null> | WalkthroughContext | null;
 *   sessionLaunchOptionKey: 'agySessionId' | 'codexSessionId' | 'claudeSessionId' | 'opencodeSessionId' | 'piSessionId';
 * }} Agent
 */

const DEFAULT_AGENT_BACKEND = 'codex';
/** @type {ReadonlyArray<AgentBackendId>} */
const AGENT_BACKENDS = Object.freeze(['codex', 'claude', 'opencode', 'pi', 'agy']);

/**
 * @param {() => string} getCommand
 * @param {(error: unknown) => boolean} isNotFoundError
 */
const canResolveCommand = (getCommand, isNotFoundError) => {
  try {
    getCommand();
    return true;
  } catch (error) {
    if (isNotFoundError(error)) {
      return false;
    }

    throw error;
  }
};

/** @returns {Agent} */
const createCodexAgent = () => ({
  id: 'codex',
  // The read-only sandbox already lets Codex read files.
  canReadRepository: true,
  label: 'Codex',
  cliName: 'codex',
  cliPathEnvVar: 'CODIFF_CODEX_PATH',
  defaultTimeoutMs: codex.CODEX_TIMEOUT_MS,
  models: codex.OPENAI_MODELS,
  defaultModel: codex.DEFAULT_OPENAI_MODEL,
  fallbackModel: codex.FALLBACK_OPENAI_MODEL,
  modelSettingKey: 'openAIModel',
  reasoningEffortSettingKey: 'openAIReasoningEffort',
  normalizeModel: codex.normalizeOpenAIModel,
  notFoundCode: codex.CODEX_NOT_FOUND_CODE,
  isAvailable: () => canResolveCommand(codex.getCodexCommand, codex.isCodexNotFoundError),
  isNotFoundError: codex.isCodexNotFoundError,
  run: codex.runCodex,
  readSessionContext: readCodexSessionContext,
  sessionLaunchOptionKey: 'codexSessionId',
});

/** @returns {Agent} */
const createClaudeAgent = () => ({
  id: 'claude',
  canReadRepository: true,
  label: 'Claude Code',
  cliName: 'claude',
  cliPathEnvVar: 'CODIFF_CLAUDE_PATH',
  defaultTimeoutMs: claude.CLAUDE_TIMEOUT_MS,
  models: claude.CLAUDE_MODELS,
  defaultModel: claude.DEFAULT_CLAUDE_MODEL,
  fallbackModel: claude.FALLBACK_CLAUDE_MODEL,
  modelSettingKey: 'claudeModel',
  normalizeModel: claude.normalizeClaudeModel,
  notFoundCode: claude.CLAUDE_NOT_FOUND_CODE,
  isAvailable: () => canResolveCommand(claude.getClaudeCommand, claude.isClaudeNotFoundError),
  isNotFoundError: claude.isClaudeNotFoundError,
  run: claude.runClaude,
  readSessionContext: readClaudeSessionContext,
  sessionLaunchOptionKey: 'claudeSessionId',
});

/** @returns {Agent} */
const createOpenCodeAgent = () => ({
  id: 'opencode',
  canReadRepository: true,
  label: 'OpenCode',
  cliName: 'opencode',
  cliPathEnvVar: 'CODIFF_OPENCODE_PATH',
  defaultTimeoutMs: opencode.OPENCODE_TIMEOUT_MS,
  models: opencode.OPENCODE_MODELS,
  defaultModel: opencode.DEFAULT_OPENCODE_MODEL,
  fallbackModel: opencode.FALLBACK_OPENCODE_MODEL,
  modelSettingKey: 'opencodeModel',
  normalizeModel: opencode.normalizeOpenCodeModel,
  notFoundCode: opencode.OPENCODE_NOT_FOUND_CODE,
  isAvailable: () =>
    canResolveCommand(opencode.getOpenCodeCommand, opencode.isOpenCodeNotFoundError),
  isNotFoundError: opencode.isOpenCodeNotFoundError,
  run: opencode.runOpenCode,
  readSessionContext: readOpenCodeSessionContext,
  sessionLaunchOptionKey: 'opencodeSessionId',
});

/** @returns {Agent} */
const createPiAgent = () => ({
  id: 'pi',
  // Pi always runs with its read tools.
  canReadRepository: true,
  label: 'Pi',
  cliName: 'pi',
  cliPathEnvVar: 'CODIFF_PI_PATH',
  defaultTimeoutMs: pi.PI_TIMEOUT_MS,
  models: pi.PI_MODELS,
  defaultModel: pi.DEFAULT_PI_MODEL,
  fallbackModel: pi.FALLBACK_PI_MODEL,
  modelSettingKey: 'piModel',
  normalizeModel: pi.normalizePiModel,
  notFoundCode: pi.PI_NOT_FOUND_CODE,
  isAvailable: () => canResolveCommand(pi.getPiCommand, pi.isPiNotFoundError),
  isNotFoundError: pi.isPiNotFoundError,
  run: pi.runPi,
  readSessionContext: readPiSessionContext,
  sessionLaunchOptionKey: 'piSessionId',
});

/** @param {string} [agyExecutablePath] @returns {Agent} */
const createAgyAgent = (agyExecutablePath) => ({
  agyExecutablePath,
  id: 'agy',
  // Antigravity runs with every file tool denied.
  canReadRepository: false,
  label: 'Antigravity',
  cliName: 'agy',
  cliPathEnvVar: 'CODIFF_AGY_PATH',
  defaultTimeoutMs: agy.AGY_TIMEOUT_MS,
  models: agy.AGY_MODELS,
  defaultModel: agy.DEFAULT_AGY_MODEL,
  fallbackModel: agy.FALLBACK_AGY_MODEL,
  modelSettingKey: 'agyModel',
  reasoningEffortSettingKey: 'agyReasoningEffort',
  normalizeModel: agy.normalizeAgyModel,
  notFoundCode: agy.AGY_NOT_FOUND_CODE,
  isAvailable: async () => {
    const env = await agy.getAgyEnvironment(agyExecutablePath);
    return canResolveCommand(() => agy.getAgyCommand(undefined, env), agy.isAgyNotFoundError);
  },
  isNotFoundError: agy.isAgyNotFoundError,
  run: (root, prompt, schema, outputName, timeoutMessage, options) =>
    agy.runAgy(root, prompt, schema, outputName, timeoutMessage, { ...options, agyExecutablePath }),
  readSessionContext: readAgySessionContext,
  sessionLaunchOptionKey: 'agySessionId',
});

/** @type {Record<AgentBackendId, (agyExecutablePath?: string) => Agent>} */
const AGENT_FACTORIES = {
  agy: createAgyAgent,
  claude: createClaudeAgent,
  codex: createCodexAgent,
  opencode: createOpenCodeAgent,
  pi: createPiAgent,
};

/** @param {unknown} value @returns {AgentBackendId} */
const normalizeAgentBackend = (value) =>
  value === 'codex' ||
  value === 'claude' ||
  value === 'opencode' ||
  value === 'pi' ||
  value === 'agy'
    ? value
    : DEFAULT_AGENT_BACKEND;

/** @param {unknown} backendId @param {string} [agyExecutablePath] @returns {Agent} */
const getAgent = (backendId, agyExecutablePath) =>
  AGENT_FACTORIES[normalizeAgentBackend(backendId)](agyExecutablePath);

/** @returns {ReadonlyArray<Agent>} */
const listAgents = () => AGENT_BACKENDS.map((id) => AGENT_FACTORIES[id]());

/**
 * @param {Agent} agent
 * @param {string} selectedModel
 * @param {Agent['models']} [models]
 * @returns {ReadonlyArray<{id: string; label: string; reasoningEfforts?: ReadonlyArray<string>}>}
 */
const getAgentMenuModels = (agent, selectedModel, models = agent.models) =>
  models.some((model) => model.id === selectedModel)
    ? models
    : [...models, { id: selectedModel, label: `Custom: ${selectedModel}` }];

/**
 * Select the first installed backend without launching a CLI process.
 * @param {(agent: Agent) => boolean | Promise<boolean>} [isAvailable]
 * @param {string} [agyExecutablePath]
 * @returns {Promise<AgentBackendId>}
 */
const detectInitialAgentBackend = async (
  isAvailable = (agent) => agent.isAvailable(),
  agyExecutablePath,
) => {
  for (const id of AGENT_BACKENDS) {
    const agent = getAgent(id, agyExecutablePath);
    if (await isAvailable(agent)) return agent.id;
  }
  return DEFAULT_AGENT_BACKEND;
};

/** @param {import('../core/types.ts').CodiffLaunchOptions} current */
const clearAgentSession = (current) => {
  const next = { ...current };
  delete next.walkthroughContext;
  delete next.agyDataDir;
  for (const { sessionLaunchOptionKey } of listAgents()) {
    delete next[sessionLaunchOptionKey];
  }
  return next;
};

/** @param {import('../core/types.ts').CodiffLaunchOptions} current
 * @param {AgentBackendId} previousDefault
 * @param {AgentBackendId} nextDefault
 * @param {boolean} clearOverride
 */
const applyAgentPreference = (current, previousDefault, nextDefault, clearOverride) => {
  if (current.agentBackend && !clearOverride) return current;
  const previous = current.agentBackend ?? previousDefault;
  if (previous === nextDefault && !current.agentBackend) return current;
  const next = previous === nextDefault ? { ...current } : clearAgentSession(current);
  delete next.agentBackend;
  return next;
};

/** Preserve the open review when an agent is selected by a second invocation.
 * @param {import('../core/types.ts').CodiffLaunchOptions} current
 * @param {import('../core/types.ts').CodiffLaunchOptions} launchOptions
 * @param {AgentBackendId} [defaultBackend]
 */
const applyAgentLaunchOverride = (
  current,
  launchOptions,
  defaultBackend = DEFAULT_AGENT_BACKEND,
) => {
  const backend = launchOptions.agentBackend ?? current.agentBackend ?? defaultBackend;
  const agent = getAgent(backend);
  const sessionId = launchOptions[agent.sessionLaunchOptionKey];
  const executablePath = agent.id === 'agy' ? launchOptions.agyExecutablePath : undefined;
  if (!launchOptions.agentBackend && !sessionId && !launchOptions.walkthroughContext) {
    return executablePath && executablePath !== current.agyExecutablePath
      ? { ...current, agyExecutablePath: executablePath }
      : current;
  }
  const next = {
    ...clearAgentSession(current),
    ...(launchOptions.agentBackend ? { agentBackend: agent.id } : {}),
    ...(executablePath ? { agyExecutablePath: executablePath } : {}),
    agyDataDir: agent.id === 'agy' ? launchOptions.agyDataDir : undefined,
    walkthroughContext: launchOptions.walkthroughContext,
  };
  if (launchOptions.agentBackend && !executablePath) delete next.agyExecutablePath;
  next[agent.sessionLaunchOptionKey] = sessionId;
  return next;
};

/**
 * @typedef {{session?: Promise<string | undefined>; file?: Promise<string | undefined>}} ReviewHandoffKeys
 * @param {Agent} agent
 * @param {import('../core/types.ts').CodiffLaunchOptions | undefined} launchOptions
 * @param {ReviewHandoffKeys | undefined} keys
 * @param {Pick<import('../core/types.ts').RepositoryState, 'root' | 'source' | 'branch'>} state
 */
const getReviewHandoffOptions = async (agent, launchOptions, keys, state) => {
  if (!launchOptions) return undefined;
  const linkedSession =
    launchOptions[agent.sessionLaunchOptionKey] || launchOptions.walkthroughContext;
  if (!linkedSession && !launchOptions.walkthroughFile) return launchOptions;
  const reviewKey = getReviewHandoffKey(getWindowIdentityForRepositoryState(state), state.branch);
  const options = { ...launchOptions };
  if (linkedSession && (!reviewKey || reviewKey !== (await keys?.session))) {
    delete options[agent.sessionLaunchOptionKey];
    delete options.agyDataDir;
    delete options.walkthroughContext;
  }
  if (options.walkthroughFile && (!reviewKey || reviewKey !== (await keys?.file))) {
    delete options.walkthroughFile;
  }
  return options;
};

module.exports = {
  applyAgentLaunchOverride,
  applyAgentPreference,
  detectInitialAgentBackend,
  getAgentMenuModels,
  getAgent,
  getReviewHandoffOptions,
  listAgents,
  normalizeAgentBackend,
};
