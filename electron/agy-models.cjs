// @ts-check

const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const { resolveAgentCommandTransport } = require('./agent-command.cjs');
const {
  AGY_MODELS,
  AGY_REASONING_EFFORTS,
  DEFAULT_AGY_MODEL,
  getAgyCommand,
  getAgyEnvironment,
  readAgyConfiguredDefaultModel,
} = require('./agy.cjs');
const { oneLine } = require('./agent-shared.cjs');

// Antigravity starts its local language server and fetches available models;
// match Pi's 30-second budget so cold starts do not fail prematurely.
const AGY_MODEL_DISCOVERY_TIMEOUT_MS = 30_000;
const ANSI_ESCAPE_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const MODEL_SLUG_PATTERN = /^[a-z0-9][a-z0-9._:-]*$/i;
const EFFORT_SLUG_SUFFIX_PATTERN = /^(.+)-(low|medium|high|xhigh|max)$/i;
const EFFORT_LABEL_SUFFIX_PATTERN = /^(.+?)\s+\((low|medium|high|xhigh|max)\)$/i;
const HEADER_SLUG_TOKENS = new Set(['id', 'model', 'slug']);
const HEADER_LABEL_TOKENS = new Set(['display name', 'label', 'model', 'name']);

/**
 * @typedef {import('./agy.cjs').AgyModel} AgyModel
 */

/**
 * Window focus reuses the last attempt. An explicit retry can replace a
 * completed failure or empty catalog while concurrent requests share a promise.
 * @param {{
 *   readModels: () => Promise<ReadonlyArray<AgyModel>>;
 *   onModels: (models: ReadonlyArray<AgyModel>, diagnostic?: string) => void;
 * }} options
 */
const createAgyModelCatalogLoader = ({ readModels, onModels }) => {
  /** @type {Promise<void> | undefined} */
  let discovery;
  let canRetry = false;
  return ({ retry = false } = {}) => {
    if (!discovery || (retry && canRetry)) {
      canRetry = false;
      discovery = Promise.resolve()
        .then(readModels)
        .then(
          (models) => {
            canRetry = models.length <= AGY_MODELS.length;
            onModels(models, canRetry ? 'Antigravity returned no models.' : undefined);
          },
          (error) => {
            canRetry = true;
            onModels(
              AGY_MODELS,
              oneLine(
                error instanceof Error ? error.message : error,
                'Antigravity model discovery failed.',
              ),
            );
          },
        );
    }
    return discovery;
  };
};

/** @param {Iterable<string>} efforts */
const sortEfforts = (efforts) => {
  const unique = new Set(efforts);
  return AGY_REASONING_EFFORTS.filter((effort) => unique.has(effort));
};

/**
 * Resolve `agy-default`'s reasoning efforts against the currently configured
 * Antigravity CLI default model without re-running `agy models`.
 *
 * @param {ReadonlyArray<AgyModel>} models
 * @param {string} [configuredDefaultModel]
 * @returns {ReadonlyArray<AgyModel>}
 */
const resolveAgyCatalogWithDefault = (
  models,
  configuredDefaultModel = readAgyConfiguredDefaultModel(),
) => {
  const discovered = models.filter((model) => model.id !== DEFAULT_AGY_MODEL);
  const normalizedDefault = configuredDefaultModel.trim().toLowerCase();
  const matchedDefault = normalizedDefault
    ? discovered.find(
        (model) =>
          model.id.toLowerCase() === normalizedDefault ||
          model.label.toLowerCase() === normalizedDefault ||
          model.variantIds?.some((variantId) => variantId.toLowerCase() === normalizedDefault) ||
          model.variantLabels?.some(
            (variantLabel) => variantLabel.toLowerCase() === normalizedDefault,
          ),
      )
    : undefined;

  /** @type {AgyModel} */
  const defaultEntry = {
    id: DEFAULT_AGY_MODEL,
    label: 'Antigravity default',
    ...(matchedDefault ? { reasoningEfforts: matchedDefault.reasoningEfforts } : {}),
  };

  return [defaultEntry, ...discovered];
};

/**
 * Parse `agy models` stdout into grouped base models with their supported
 * reasoning efforts, preserving first-seen model order.
 *
 * `agy models` prints `<slug>\t<display name>` (or space-padded columns on a
 * TTY). Effort variants such as `gemini-4-neon-high` / `Gemini 4 Neon (High)`
 * are grouped under `gemini-4-neon` / `Gemini 4 Neon` with `reasoningEfforts`
 * derived strictly from the rows returned by the CLI. Models without effort
 * tiers (such as `gemini-pro-orchestrator-neon` / `Orchestrator (Neon)`) keep
 * `reasoningEfforts: []`.
 *
 * @param {string} stdout
 * @param {string} [configuredDefaultModel]
 * @returns {ReadonlyArray<AgyModel>}
 */
const parseAgyModelsOutput = (stdout, configuredDefaultModel = '') => {
  /** @type {Map<string, {id: string; label: string; efforts: Set<string>; variantIds: Set<string>; variantLabels: Set<string>}>} */
  const groups = new Map();

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.replace(ANSI_ESCAPE_PATTERN, '').trim();
    if (!line) {
      continue;
    }

    const tabDelimited = line.includes('\t');
    const columns = tabDelimited
      ? line
          .split(/\t+/)
          .map((column) => column.trim())
          .filter(Boolean)
      : line
          .split(/\s{2,}/)
          .map((column) => column.trim())
          .filter(Boolean);
    if (columns.length < 2) {
      continue;
    }

    const slug = columns[0];
    const label = columns.slice(1).join(' ').trim();
    // The CLI also emits custom display names as identifiers in tab-delimited output.
    if (!tabDelimited && !MODEL_SLUG_PATTERN.test(slug)) {
      continue;
    }
    if (
      HEADER_SLUG_TOKENS.has(slug.toLowerCase()) &&
      HEADER_LABEL_TOKENS.has(label.toLowerCase())
    ) {
      continue;
    }

    const slugMatch = slug.match(EFFORT_SLUG_SUFFIX_PATTERN);
    const labelMatch = label.match(EFFORT_LABEL_SUFFIX_PATTERN);
    const effort =
      slugMatch && labelMatch && slugMatch[2].toLowerCase() === labelMatch[2].toLowerCase()
        ? slugMatch[2].toLowerCase()
        : '';

    const id = effort && slugMatch ? slugMatch[1] : slug;
    const baseLabel = effort && labelMatch ? labelMatch[1].trim() : label;
    const existing = groups.get(id);
    if (existing) {
      if (effort) {
        existing.efforts.add(effort);
      }
      existing.variantIds.add(slug);
      existing.variantLabels.add(label);
    } else {
      groups.set(id, {
        efforts: new Set(effort ? [effort] : []),
        id,
        label: baseLabel,
        variantIds: new Set([slug]),
        variantLabels: new Set([label]),
      });
    }
  }

  /** @type {Array<AgyModel>} */
  const discovered = [...groups.values()].map((entry) => ({
    id: entry.id,
    label: entry.label,
    reasoningEfforts: sortEfforts(entry.efforts),
    variantIds: [...entry.variantIds],
    variantLabels: [...entry.variantLabels],
  }));

  return resolveAgyCatalogWithDefault(discovered, configuredDefaultModel);
};

/**
 * Read the installed Antigravity CLI's model catalog without starting an
 * inference turn.
 * @param {{
 *   agyExecutablePath?: string;
 *   commandTransport?: import('./agent-command.cjs').AgentCommandTransport;
 *   configuredDefaultModel?: string;
 *   signal?: AbortSignal;
 *   timeoutMs?: number;
 * }} [options]
 * @returns {Promise<ReadonlyArray<AgyModel>>}
 */
const readAgyModels = async (options = {}) => {
  if (options.signal?.aborted) {
    throw new Error('Antigravity model discovery was cancelled.');
  }
  const environment = await getAgyEnvironment(options.agyExecutablePath);
  if (options.signal?.aborted) {
    throw new Error('Antigravity model discovery was cancelled.');
  }
  const transport = resolveAgentCommandTransport(options.commandTransport, () =>
    getAgyCommand(undefined, environment),
  );
  const workingDirectory = mkdtempSync(join(tmpdir(), 'codiff-agy-models-'));
  const cleanup = () => {
    try {
      rmSync(workingDirectory, { force: true, recursive: true });
    } catch {
      // Do not let best-effort cleanup mask the discovery result.
    }
  };

  /** @type {import('node:child_process').ChildProcessWithoutNullStreams} */
  let child;
  try {
    child = transport.spawn(transport.command, ['models'], {
      cwd: workingDirectory,
      env: environment,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    cleanup();
    throw error;
  }

  return new Promise((resolve, reject) => {
    let finished = false;
    let stderr = '';
    let stdout = '';
    const stderrDecoder = new StringDecoder('utf8');
    const stdoutDecoder = new StringDecoder('utf8');
    const timer = setTimeout(
      () => finish(new Error('Antigravity model discovery timed out.'), [], true),
      options.timeoutMs ?? AGY_MODEL_DISCOVERY_TIMEOUT_MS,
    );

    /** @param {Error | null} error @param {ReadonlyArray<AgyModel>} [models] @param {boolean} [stopChild] */
    const finish = (error, models = [], stopChild = false) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (stopChild) {
        try {
          child.stdin.end();
        } catch {}
        try {
          child.stdout.destroy();
        } catch {}
        try {
          child.stderr.destroy();
        } catch {}
        try {
          child.kill('SIGTERM');
        } catch {}
        if (options.signal?.aborted) {
          try {
            child.kill('SIGKILL');
          } catch {}
        } else {
          const killTimer = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {}
          }, 250);
          killTimer.unref();
          child.once('close', () => clearTimeout(killTimer));
        }
        child.once('close', cleanup);
      } else {
        cleanup();
      }
      if (error) reject(error);
      else resolve(models);
    };
    const onAbort = () => finish(new Error('Antigravity model discovery was cancelled.'), [], true);
    options.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk) => {
      stdout += typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk);
    });
    child.stderr.on('data', (chunk) => {
      const text = typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
      stderr = (stderr + text).slice(-4_096);
    });
    child.stdin.on('error', (error) => finish(error, [], true));
    child.on('error', (error) => finish(error, [], true));
    child.on('close', (code, signal) => {
      stdout += stdoutDecoder.end();
      stderr = (stderr + stderrDecoder.end()).slice(-4_096);
      if (code !== 0) {
        finish(
          new Error(
            oneLine(
              stderr.trim() || stdout,
              signal
                ? `Antigravity was terminated by ${signal}.`
                : `Antigravity exited with code ${code}.`,
            ),
          ),
        );
        return;
      }

      const configuredDefaultModel =
        options.configuredDefaultModel ?? readAgyConfiguredDefaultModel();
      finish(null, parseAgyModelsOutput(stdout, configuredDefaultModel));
    });

    child.stdin.end();
  });
};

module.exports = {
  AGY_MODEL_DISCOVERY_TIMEOUT_MS,
  createAgyModelCatalogLoader,
  parseAgyModelsOutput,
  readAgyModels,
  resolveAgyCatalogWithDefault,
};
