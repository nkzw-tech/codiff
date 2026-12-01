// @ts-check

const { mkdtempSync, readFileSync } = require('node:fs');
const { rm } = require('node:fs/promises');
const { homedir, tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const { resolveAgentCommandTransport } = require('./agent-command.cjs');
const { getCommandEnvironment } = require('./login-shell-environment.cjs');
const {
  findExecutableOnPath,
  isExecutableFile,
  normalizeStructuredOutput,
  oneLine,
} = require('./agent-shared.cjs');

// Antigravity may start its local language server and run a schema verification
// step before returning a structured answer, so allow a generous budget.
const AGY_TIMEOUT_MS = 120_000;
const DEFAULT_AGY_MODEL = 'agy-default';
const FALLBACK_AGY_MODEL = DEFAULT_AGY_MODEL;
const AGY_NOT_FOUND_CODE = 'AGY_NOT_FOUND';
const AGY_NOT_FOUND_MESSAGE =
  'Antigravity CLI was not found. Install Antigravity CLI and verify `agy --version` works in Terminal. Codiff searches PATH, ~/.local/bin/agy, ~/.gemini/antigravity/bin/agy, ~/.gemini/antigravity-cli/bin/agy, /opt/homebrew/bin/agy, and /usr/local/bin/agy (or %LOCALAPPDATA%\\agy\\bin\\agy.exe on Windows). If Antigravity CLI is installed somewhere else, launch Codiff with `CODIFF_AGY_PATH=/absolute/path/to/agy codiff --agent agy -w`.';
const AGY_NOT_LOGGED_IN_MESSAGE =
  'Antigravity CLI is not logged in. Run `agy` in Terminal and complete sign-in, then try again.';
const AGY_REASONING_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
// Keep headless calls in default mode (not `plan`, which prepends `/plan` task
// instructions) while denying file, shell, web, and MCP tool actions.
const AGY_READONLY_SETTINGS = JSON.stringify({
  agentMode: '',
  permissions: {
    deny: [
      'read_file(*)',
      'write_file(*)',
      'command(*)',
      'read_url(*)',
      'execute_url(*)',
      'mcp(*)',
    ],
  },
  toolPermission: 'strict',
});
const MAX_DIAGNOSTIC_CHARS = 16_384;

class AgyModelUnavailableError extends Error {}
class AgyDefaultEffortUnavailableError extends Error {}

/**
 * @typedef {{
 *   agyExecutablePath?: string;
 *   fallbackModel?: string;
 *   commandTransport?: import('./agent-command.cjs').AgentCommandTransport;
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
 *   onProgress?: (phase: import('../core/types.ts').WalkthroughProgressPhase) => void;
 *   reasoningEffort?: string;
 *   timeoutMs?: number;
 * }} AgyOptions
 */
/**
 * @typedef {{
 *   id: string;
 *   label: string;
 *   reasoningEfforts?: ReadonlyArray<string>;
 *   variantIds?: ReadonlyArray<string>;
 *   variantLabels?: ReadonlyArray<string>;
 * }} AgyModel
 */

/** @type {ReadonlyArray<AgyModel>} */
const AGY_MODELS = Object.freeze([{ id: DEFAULT_AGY_MODEL, label: 'Antigravity default' }]);

/** @param {string} [detail] */
const createAgyNotFoundError = (detail) =>
  Object.assign(new Error(detail ? `${AGY_NOT_FOUND_MESSAGE} ${detail}` : AGY_NOT_FOUND_MESSAGE), {
    code: AGY_NOT_FOUND_CODE,
  });

/**
 * @param {NodeJS.Platform} [platform]
 * @param {string} [home]
 * @param {NodeJS.ProcessEnv} [env]
 */
const getAgyInstallPaths = (platform = process.platform, home = homedir(), env = process.env) =>
  platform === 'win32'
    ? [
        join(env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local'), 'agy', 'bin', 'agy.exe'),
        join(home, '.local', 'bin', 'agy.exe'),
        join(home, '.gemini', 'antigravity', 'bin', 'agy.exe'),
        join(home, '.gemini', 'antigravity-cli', 'bin', 'agy.exe'),
      ]
    : [
        join(home, '.local/bin/agy'),
        join(home, '.gemini/antigravity/bin/agy'),
        join(home, '.gemini/antigravity-cli/bin/agy'),
        '/opt/homebrew/bin/agy',
        '/usr/local/bin/agy',
      ];

/** @param {string} [executablePath] */
const getAgyEnvironment = async (executablePath) => {
  const env = await getCommandEnvironment({ includeLoginShellPath: true });
  return executablePath ? { ...env, CODIFF_AGY_PATH: executablePath } : env;
};

/** @param {ReadonlyArray<string>} [installPaths] @param {NodeJS.ProcessEnv} [env] */
const getAgyCommand = (installPaths, env = process.env) => {
  const agyPath = env.CODIFF_AGY_PATH?.trim();
  if (agyPath) {
    if (isExecutableFile(agyPath)) {
      return resolve(agyPath);
    }

    throw createAgyNotFoundError(
      `CODIFF_AGY_PATH is set to ${JSON.stringify(agyPath)}, but that file is not executable.`,
    );
  }

  const pathCommand = findExecutableOnPath('agy', env);
  if (pathCommand) {
    return resolve(pathCommand);
  }

  for (const path of installPaths ?? getAgyInstallPaths(process.platform, homedir(), env)) {
    if (isExecutableFile(path)) {
      return resolve(path);
    }
  }

  throw createAgyNotFoundError();
};

/** @param {unknown} error */
const isAgyNotFoundError = (error) =>
  Boolean(
    error &&
    typeof error === 'object' &&
    'code' in error &&
    (error.code === AGY_NOT_FOUND_CODE || error.code === 'ENOENT'),
  );

/** @param {unknown} error */
const getAgyLaunchError = (error) => {
  if (isAgyNotFoundError(error)) {
    return createAgyNotFoundError();
  }

  return error instanceof Error ? error : new Error(String(error ?? ''));
};

/** @param {unknown} value @returns {string} */
const normalizeAgyModel = (value) =>
  typeof value === 'string' && value.trim() ? value.trim() : DEFAULT_AGY_MODEL;

/**
 * Read the user's configured default model from Antigravity CLI's settings.json.
 * Antigravity saves `model` by display label (e.g. `"Gemini 4 Hydrogen (High)"`).
 * @param {string} [home]
 * @returns {string}
 */
const readAgyConfiguredDefaultModel = (home = homedir()) => {
  try {
    const raw = readFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && typeof parsed.model === 'string'
      ? parsed.model.trim()
      : '';
  } catch {
    return '';
  }
};

/** @param {string} value */
const isAgyNotLoggedInError = (value) =>
  /\b(?:authentication required|not authenticated|not logged in|please log ?in|sign in required|unauthenticated)\b/i.test(
    value,
  );

/** @param {string} value */
const isAgyEffortError = (value) =>
  /(?:--effort\s+is\s+not\s+supported|\bhas no "[^"]+" effort\b|\bconflicts with --effort\b|\binvalid effort\b|\beffort is not supported\b|\breasoning[_\s-]*effort\b)/i.test(
    value,
  );

/** @param {string} value */
const isAgyModelAvailabilityError = (value) => {
  if (
    isAgyEffortError(value) ||
    isAgyNotLoggedInError(value) ||
    /\b(?:timed out|timeout|canceled|cancelled|interrupted|permission|denied|rate[_\s-]*limit|quota|schema)\b/i.test(
      value,
    )
  ) {
    return false;
  }

  return (
    /\b(?:not recognized as a known model|model[_ ]not[_ ]found|unknown model|invalid model|model is not available|not available for|does not have access|do not have access|don't have access|access to model)\b/i.test(
      value,
    ) || /(?:\bmodel\b.{0,80}\b(?:403|404)\b|\b(?:403|404)\b.{0,80}\bmodel\b)/i.test(value)
  );
};

/** @param {unknown} usage */
const normalizeAgyUsage = (usage) => {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) {
    return undefined;
  }

  const record = /** @type {Record<string, unknown>} */ (usage);
  const inputTokens = Number(record.input_tokens ?? record.inputTokens) || 0;
  const cachedInputTokens = Number(record.cache_read_tokens ?? record.cachedInputTokens) || 0;
  const outputTokens = Number(record.output_tokens ?? record.outputTokens) || 0;
  const reasoningOutputTokens = Number(record.thinking_tokens ?? record.reasoningOutputTokens) || 0;
  const suppliedTotal = Number(record.total_tokens ?? record.totalTokens);
  const totalTokens =
    Number.isFinite(suppliedTotal) && suppliedTotal > 0
      ? suppliedTotal
      : inputTokens + outputTokens;

  return {
    cachedInputTokens,
    inputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
  };
};

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Consume Antigravity `stream-json` NDJSON events. Progress updates map to
 * Codiff's semantic phases without forwarding model text outside this process.
 *
 * @param {AgyOptions['onProgress']} onProgress
 */
const createAgyStreamParser = (onProgress) => {
  const decoder = new StringDecoder('utf8');
  /** @type {Record<string, unknown> | null} */
  let resultEnvelope = null;
  let lineBuffer = '';

  /** @param {unknown} input */
  const handleEvent = (input) => {
    if (!isPlainObject(input)) {
      return;
    }

    if (input.event === 'init') {
      onProgress?.('agent-generation');
      return;
    }

    if (input.event === 'step_update' && isPlainObject(input.step_update)) {
      const stepType = input.step_update.step_type;
      if (stepType === 'user_input') {
        onProgress?.('agent-generation');
      } else if (stepType === 'agent_response') {
        onProgress?.('response-received');
      }
      return;
    }

    if (input.event === 'result' && isPlainObject(input.result)) {
      resultEnvelope = input.result;
    }
  };

  /** @param {string} line */
  const parseLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    try {
      handleEvent(JSON.parse(trimmed));
    } catch {
      // Only structured stream events carry a response.
    }
  };

  /** @param {Buffer | string} chunk */
  const push = (chunk) => {
    lineBuffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    let newlineIndex = lineBuffer.indexOf('\n');
    while (newlineIndex !== -1) {
      parseLine(lineBuffer.slice(0, newlineIndex));
      lineBuffer = lineBuffer.slice(newlineIndex + 1);
      newlineIndex = lineBuffer.indexOf('\n');
    }
  };

  const flush = () => {
    lineBuffer += decoder.end();
    if (lineBuffer) {
      parseLine(lineBuffer);
      lineBuffer = '';
    }
    return resultEnvelope;
  };

  return { flush, push };
};

/**
 * Stop an Antigravity child process cleanly, escalating SIGTERM -> SIGKILL
 * and detaching stdio so lingering child server descriptors cannot stall exit.
 * @param {import('node:child_process').ChildProcessWithoutNullStreams} child
 */
const stopChildProcess = (child) => {
  try {
    child.stdin.end();
  } catch {
    // Ignore already-closed stdin.
  }
  try {
    child.stdout.destroy();
  } catch {
    // Ignore stream destroy errors.
  }
  try {
    child.stderr.destroy();
  } catch {
    // Ignore stream destroy errors.
  }
  try {
    child.kill('SIGTERM');
  } catch {
    return;
  }
  const killTimer = setTimeout(() => {
    try {
      child.kill('SIGKILL');
    } catch {
      // Process already exited.
    }
  }, 250);
  killTimer.unref();
  child.once('close', () => clearTimeout(killTimer));
};

/**
 * Run Antigravity CLI non-interactively using streaming JSON stdin/stdout so
 * large prompts avoid OS argv limits and progress/usage/schema results stream
 * cleanly.
 *
 * @param {string} _repoRoot
 * @param {string} prompt
 * @param {unknown} schema
 * @param {string} [_outputName]
 * @param {string} [timeoutMessage]
 * @param {AgyOptions} [options]
 */
const runAgy = async (
  _repoRoot,
  prompt,
  schema,
  _outputName = 'agy-output.json',
  timeoutMessage = 'Antigravity timed out.',
  options = {},
) => {
  const model = normalizeAgyModel(options.model);
  const fallbackModel = normalizeAgyModel(options.fallbackModel || FALLBACK_AGY_MODEL);
  const reasoningEffort =
    typeof options.reasoningEffort === 'string' ? options.reasoningEffort.trim() : '';
  const timeoutMs = options.timeoutMs ?? AGY_TIMEOUT_MS;

  /** @param {string} agyModel @param {string} effort @returns {Promise<string>} */
  const invokeAgy = async (agyModel, effort) => {
    const environment = await getAgyEnvironment(options.agyExecutablePath);
    // The prompt contains the review digest. An empty workspace keeps project hooks out of the run.
    const cwd = mkdtempSync(join(tmpdir(), 'codiff-agy-review-'));
    return /** @type {Promise<string>} */ (
      new Promise((resolve, reject) => {
        let stderr = '';
        /** @type {Error | null} */
        let stdinError = null;
        let finished = false;
        const stderrDecoder = new StringDecoder('utf8');

        const commandTransport = resolveAgentCommandTransport(options.commandTransport, () =>
          getAgyCommand(undefined, environment),
        );
        const agyArgs = [
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
          '--disable-slash-commands',
          '--settings',
          AGY_READONLY_SETTINGS,
          '--json-schema',
          JSON.stringify(schema),
          ...(agyModel === DEFAULT_AGY_MODEL ? [] : ['--model', agyModel]),
          ...(effort ? ['--effort', effort] : []),
        ];
        const child = commandTransport.spawn(commandTransport.command, agyArgs, {
          cwd,
          env: environment,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        const streamParser = createAgyStreamParser(options.onProgress);

        const timer = setTimeout(() => {
          if (!finished) {
            finished = true;
            stopChildProcess(child);
            reject(new Error(timeoutMessage));
          }
        }, timeoutMs);

        child.stdout.on('data', streamParser.push);
        child.stderr.on('data', (chunk) => {
          const text = typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
          stderr = (stderr + text).slice(-MAX_DIAGNOSTIC_CHARS);
        });
        child.stdin.on('error', (error) => {
          stdinError = error;
        });
        child.on('error', (error) => {
          if (finished) {
            return;
          }
          finished = true;
          clearTimeout(timer);
          reject(getAgyLaunchError(error));
        });
        child.on('close', (code, signal) => {
          if (finished) {
            return;
          }

          finished = true;
          clearTimeout(timer);
          if (signal) {
            reject(new Error(`Antigravity was terminated by ${signal}.`));
            return;
          }
          stderr = (stderr + stderrDecoder.end()).slice(-MAX_DIAGNOSTIC_CHARS);

          const envelope = streamParser.flush();
          const envelopeError =
            typeof envelope?.error === 'string' && envelope.error.trim()
              ? envelope.error.trim()
              : '';

          const usage = normalizeAgyUsage(envelope?.usage);
          if (usage && code === 0) {
            options.onMetrics?.({ transport: 'exec', usage });
          }
          if (code !== 0 || envelope?.status !== 'SUCCESS') {
            const diagnostic = envelopeError || stderr.trim();
            if (isAgyNotLoggedInError(stderr) || isAgyNotLoggedInError(envelopeError)) {
              reject(new Error(AGY_NOT_LOGGED_IN_MESSAGE));
            } else if (
              agyModel === DEFAULT_AGY_MODEL &&
              effort &&
              /invalid model selection/i.test(diagnostic) &&
              isAgyEffortError(diagnostic)
            ) {
              reject(new AgyDefaultEffortUnavailableError(oneLine(diagnostic)));
            } else if (isAgyModelAvailabilityError(diagnostic)) {
              reject(new AgyModelUnavailableError(oneLine(diagnostic)));
            } else {
              const fallback =
                code !== 0
                  ? `Antigravity exited with code ${code}.`
                  : envelope
                    ? 'Antigravity reported an error.'
                    : 'Antigravity did not return a terminal result.';
              reject(new Error(oneLine(diagnostic || stdinError?.message, fallback)));
            }
            return;
          }

          if (isPlainObject(envelope.structured_output)) {
            resolve(JSON.stringify(envelope.structured_output));
            return;
          }

          if (typeof envelope.response === 'string' && envelope.response.trim()) {
            try {
              resolve(normalizeStructuredOutput(envelope.response, schema, 'Antigravity'));
            } catch (error) {
              reject(error);
            }
            return;
          }

          reject(new Error('Antigravity did not produce a final answer.'));
        });

        const inputLine = `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`;
        child.stdin.end(inputLine, () => {});
      })
    ).finally(() => rm(cwd, { force: true, recursive: true, maxRetries: 3 }).catch(() => {}));
  };

  try {
    return await invokeAgy(model, reasoningEffort);
  } catch (error) {
    // Headless runs and cold menus may have no catalog yet. The CLI validates
    // the effort before inference, so retry the same default without the stale override.
    if (error instanceof AgyDefaultEffortUnavailableError) {
      const response = await invokeAgy(model, '');
      await options.onModelFallback?.(model, model, '');
      return response;
    }
    if (model === fallbackModel || !(error instanceof AgyModelUnavailableError)) {
      throw error;
    }

    try {
      const response = await invokeAgy(fallbackModel, '');
      await options.onModelFallback?.(fallbackModel, model, '');
      return response;
    } catch (fallbackError) {
      const fallbackMessage =
        fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
      throw new Error(
        `Antigravity model ${model} was unavailable (${error.message}) and fallback model ${fallbackModel} also failed (${fallbackMessage}).`,
      );
    }
  }
};

module.exports = {
  AGY_MODELS,
  AGY_NOT_FOUND_CODE,
  AGY_REASONING_EFFORTS,
  AGY_TIMEOUT_MS,
  DEFAULT_AGY_MODEL,
  FALLBACK_AGY_MODEL,
  getAgyCommand,
  getAgyEnvironment,
  getAgyInstallPaths,
  isAgyNotFoundError,
  normalizeAgyModel,
  readAgyConfiguredDefaultModel,
  runAgy,
};
