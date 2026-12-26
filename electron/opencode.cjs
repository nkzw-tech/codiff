// @ts-check

const { homedir } = require('node:os');
const { join } = require('node:path');
const { parseJsonc } = require('./config.cjs');
const { resolveAgentCommandTransport, stopChildProcess } = require('./agent-command.cjs');
const { getCommandEnvironment } = require('./login-shell-environment.cjs');
const {
  buildSchemaReminder,
  findExecutableOnPath,
  isExecutableFile,
  normalizeStructuredOutput,
  oneLine,
} = require('./agent-shared.cjs');

const OPENCODE_TIMEOUT_MS = 300_000;
const DEFAULT_OPENCODE_MODEL = 'opencode-default';
const FALLBACK_OPENCODE_MODEL = DEFAULT_OPENCODE_MODEL;
const OPENCODE_COMMAND_MODEL_PLACEHOLDER = '{{CODIFF_OPENCODE_MODEL}}';
const OPENCODE_NOT_FOUND_CODE = 'OPENCODE_NOT_FOUND';
const OPENCODE_NOT_FOUND_MESSAGE =
  'OpenCode CLI was not found. Install OpenCode 2 and verify `opencode --version` works in Terminal. Codiff searches PATH, ~/.opencode/bin/opencode, /opt/homebrew/bin/opencode, and /usr/local/bin/opencode. If OpenCode is installed somewhere else, launch Codiff with `CODIFF_OPENCODE_PATH=/absolute/path/to/opencode codiff -w`.';

/** @type {ReadonlyArray<{id: string; label: string}>} */
const OPENCODE_MODELS = Object.freeze([
  { id: DEFAULT_OPENCODE_MODEL, label: 'OpenCode configured default' },
  { id: 'anthropic/claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
  { id: 'openai/gpt-5.5', label: 'GPT-5.5' },
]);
const OPENCODE_MODEL_PATTERN =
  /^[a-z0-9][a-z0-9._:-]*(?:\/[@a-z0-9][@a-z0-9._:-]*)+(?:#[a-z0-9][a-z0-9._-]*)?$/i;

/** @param {string} [detail] */
const createOpenCodeNotFoundError = (detail) =>
  Object.assign(
    new Error(detail ? `${OPENCODE_NOT_FOUND_MESSAGE} ${detail}` : OPENCODE_NOT_FOUND_MESSAGE),
    { code: OPENCODE_NOT_FOUND_CODE },
  );

const getOpenCodeCommand = () => {
  const opencodePath = process.env.CODIFF_OPENCODE_PATH?.trim();
  if (opencodePath) {
    if (isExecutableFile(opencodePath)) {
      return opencodePath;
    }

    throw createOpenCodeNotFoundError(
      `CODIFF_OPENCODE_PATH is set to ${JSON.stringify(opencodePath)}, but that file is not executable.`,
    );
  }

  const pathCommand = findExecutableOnPath('opencode');
  if (pathCommand) {
    return pathCommand;
  }

  for (const path of [
    join(homedir(), '.opencode/bin/opencode'),
    '/opt/homebrew/bin/opencode',
    '/usr/local/bin/opencode',
  ]) {
    if (isExecutableFile(path)) {
      return path;
    }
  }

  throw createOpenCodeNotFoundError();
};

/** @param {unknown} error */
const isOpenCodeNotFoundError = (error) =>
  Boolean(
    error &&
    typeof error === 'object' &&
    'code' in error &&
    (error.code === OPENCODE_NOT_FOUND_CODE || error.code === 'ENOENT'),
  );

/** @param {unknown} error */
const getOpenCodeLaunchError = (error) => {
  if (isOpenCodeNotFoundError(error)) {
    return createOpenCodeNotFoundError();
  }

  return error instanceof Error ? error : new Error(String(error ?? ''));
};

/** @param {unknown} value @returns {string} */
const normalizeOpenCodeModel = (value) => {
  const model = typeof value === 'string' ? value.trim() : '';
  return model === DEFAULT_OPENCODE_MODEL || OPENCODE_MODEL_PATTERN.test(model)
    ? model
    : DEFAULT_OPENCODE_MODEL;
};

/** @param {unknown} value */
const isOpenCodeModelAvailabilityError = (value) =>
  /\b(?:ProviderModelNotFoundError|model[_ ]not[_ ]found|unknown model|invalid model|model unavailable|model is not available|not available for|not supported|does not have access|do not have access|don't have access|access to model)\b/i.test(
    String(value ?? ''),
  ) ||
  /(?:\bmodel\b.{0,80}\b(?:403|404)\b|\b(?:403|404)\b.{0,80}\bmodel\b)/i.test(String(value ?? ''));

/** @param {string} template @param {unknown} model */
const renderOpenCodeCommand = (template, model) => {
  const placeholderCount = template.split(OPENCODE_COMMAND_MODEL_PLACEHOLDER).length - 1;
  if (placeholderCount !== 1) {
    throw new Error(
      `The OpenCode command template must contain exactly one ${OPENCODE_COMMAND_MODEL_PLACEHOLDER} placeholder.`,
    );
  }

  const normalizedModel = normalizeOpenCodeModel(model);
  const modelLine = normalizedModel === DEFAULT_OPENCODE_MODEL ? '' : `model: ${normalizedModel}`;
  return template.replace(OPENCODE_COMMAND_MODEL_PLACEHOLDER, modelLine);
};

// Standalone runs read this overlay without changing the user's OpenCode service.
// Keep provider and model settings while denying tools even for customized build agents.
/** @param {string | undefined} content */
const readOnlyConfig = (content) => {
  const config = content?.trim() ? parseJsonc(content) : {};
  const build = config.agents?.build;
  const deny = { resource: '*', effect: 'deny' };
  return JSON.stringify({
    ...config,
    agents: {
      ...config.agents,
      build: {
        ...build,
        permissions: [...(build?.permissions ?? []), { ...deny, action: '*' }],
      },
    },
    policies: [...(config.policies ?? []), { ...deny, action: 'tool.use' }],
  });
};

/**
 * @param {string} repoRoot
 * @param {string} prompt
 * @param {unknown} schema
 * @param {string} [_outputName]
 * @param {string} [timeoutMessage]
 * @param {{
 *   commandTransport?: import('./agent-command.cjs').AgentCommandTransport;
 *   fallbackModel?: string;
 *   model?: string;
 *   onModelFallback?: (fallbackModel: string, originalModel: string) => Promise<void> | void;
 *   onPartialText?: (delta: string) => void;
 *   onProgress?: (phase: import('../core/types.ts').WalkthroughProgressPhase) => void;
 *   timeoutMs?: number;
 * }} [options]
 */
const runOpenCode = async (
  repoRoot,
  prompt,
  schema,
  _outputName = 'opencode-output.json',
  timeoutMessage = 'OpenCode timed out.',
  options = {},
) => {
  const model = normalizeOpenCodeModel(options.model);
  const fallbackModel = normalizeOpenCodeModel(options.fallbackModel || FALLBACK_OPENCODE_MODEL);
  const timeoutMs = options.timeoutMs ?? OPENCODE_TIMEOUT_MS;
  const effectivePrompt = `${prompt}${buildSchemaReminder(schema)}`;

  const environment = await getCommandEnvironment();
  const env = {
    ...environment,
    OPENCODE_CONFIG_CONTENT: readOnlyConfig(environment.OPENCODE_CONFIG_CONTENT),
    // OpenCode 2 prefers PWD over the process working directory.
    PWD: repoRoot,
  };
  const transport = resolveAgentCommandTransport(options.commandTransport, getOpenCodeCommand);

  /** @param {string} openCodeModel @param {boolean} archive @returns {Promise<string>} */
  const run = (openCodeModel, archive) =>
    new Promise((resolve, reject) => {
      const args = [
        'run',
        '--standalone',
        '--format',
        'json',
        '--agent',
        'build',
        '--title',
        'Codiff review',
        ...(archive ? ['--archived'] : []),
        ...(openCodeModel === DEFAULT_OPENCODE_MODEL ? [] : ['--model', openCodeModel]),
      ];
      const child = transport.spawn(transport.command, args, {
        cwd: repoRoot,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let pending = '';
      let stderr = '';
      let failure = '';
      let response = '';
      let finished = false;
      const timer = setTimeout(() => {
        finished = true;
        stopChildProcess(child);
        reject(new Error(timeoutMessage));
      }, timeoutMs);

      // OpenCode writes newline-delimited events. A reconciled text part can
      // contain just the remaining suffix, even when its id has already appeared.
      /** @param {string} line */
      const consume = (line) => {
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          return;
        }
        if (event?.type === 'error') {
          failure = oneLine(event.error?.message, 'OpenCode reported an error.');
        } else if (event?.type === 'step_start' && !response) {
          options.onProgress?.('agent-generation');
        } else if (
          event?.type === 'text' &&
          typeof event.part?.text === 'string' &&
          event.part.text
        ) {
          if (!response) options.onProgress?.('response-received');
          response += event.part.text;
          options.onPartialText?.(event.part.text);
        }
      };

      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        if (finished) return;
        const lines = (pending + chunk).split('\n');
        pending = lines.pop() ?? '';
        for (const line of lines) consume(line);
      });
      child.stderr.setEncoding('utf8').on('data', (chunk) => {
        stderr += chunk;
      });
      child.stdin.on('error', (error) => {
        stderr ||= error.message;
      });
      child.on('error', (error) => {
        finished = true;
        clearTimeout(timer);
        reject(getOpenCodeLaunchError(error));
      });
      child.on('close', (code, signal) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (pending) consume(pending);
        if (failure || code !== 0) {
          reject(
            new Error(
              failure ||
                oneLine(
                  stderr,
                  signal
                    ? `OpenCode was terminated by ${signal}.`
                    : `OpenCode exited with code ${code}.`,
                ),
            ),
          );
          return;
        }
        try {
          resolve(normalizeStructuredOutput(response, schema, 'OpenCode'));
        } catch (error) {
          reject(error);
        }
      });
      child.stdin.end(effectivePrompt);
    });

  // Early 2.x releases reject --archived during argument parsing, before admission.
  let archive = true;
  /** @param {string} openCodeModel */
  const invokeOpenCode = async (openCodeModel) => {
    try {
      return await run(openCodeModel, archive);
    } catch (error) {
      if (
        !archive ||
        !(error instanceof Error) ||
        !error.message.includes('Unrecognized flag: --archived in command opencode run')
      ) {
        throw error;
      }
      archive = false;
      return run(openCodeModel, false);
    }
  };

  try {
    return await invokeOpenCode(model);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (model === fallbackModel || !isOpenCodeModelAvailabilityError(message)) {
      throw error;
    }

    const response = await invokeOpenCode(fallbackModel);
    await options.onModelFallback?.(fallbackModel, model);
    return response;
  }
};

module.exports = {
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
};
