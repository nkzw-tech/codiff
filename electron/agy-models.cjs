// @ts-check

const { runModelDiscovery } = require('./model-discovery-command.cjs');
const {
  AGY_MODELS,
  AGY_REASONING_EFFORTS,
  DEFAULT_AGY_MODEL,
  getAgyCommand,
  getAgyEnvironment,
  readAgyConfiguredDefaultModel,
} = require('./agy.cjs');
const { oneLine } = require('./agent-shared.cjs');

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
  const stdout = await runModelDiscovery({
    ...options,
    args: ['models'],
    getCommand: (env) => getAgyCommand(undefined, env),
    getEnvironment: () => getAgyEnvironment(options.agyExecutablePath),
    name: 'Antigravity',
  });
  return parseAgyModelsOutput(
    stdout,
    options.configuredDefaultModel ?? readAgyConfiguredDefaultModel(),
  );
};

module.exports = {
  createAgyModelCatalogLoader,
  parseAgyModelsOutput,
  readAgyModels,
  resolveAgyCatalogWithDefault,
};
