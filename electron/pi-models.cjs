// @ts-check

const { runModelDiscovery } = require('./model-discovery-command.cjs');
const { getCommandEnvironment } = require('./login-shell-environment.cjs');
const { getPiCommand, PI_MODELS } = require('./pi.cjs');
/**
 * Reuse the last attempt on focus. An explicit retry can replace a failed or default-only catalog.
 * @param {{
 *   readModels: () => Promise<ReadonlyArray<{id: string; label: string}>>;
 *   onModels: (models: ReadonlyArray<{id: string; label: string}>) => void;
 * }} options
 */
const createPiModelCatalogLoader = ({ readModels, onModels }) => {
  /** @type {Promise<void> | undefined} */
  let discovery;
  let canRetry = false;
  return ({ retry = false } = {}) => {
    if (!discovery || (retry && canRetry)) {
      canRetry = false;
      discovery = Promise.resolve()
        .then(readModels)
        .then((models) => {
          canRetry = models.length <= PI_MODELS.length;
          onModels(models);
        })
        .catch(() => {
          canRetry = true;
        });
    }
    return discovery;
  };
};

/**
 * Read the installed Pi CLI's model list without starting an inference turn.
 * @param {{
 *   commandTransport?: import('./agent-command.cjs').AgentCommandTransport;
 *   signal?: AbortSignal;
 *   timeoutMs?: number;
 * }} [options]
 * @returns {Promise<ReadonlyArray<{id: string; label: string}>>}
 */
const readPiModels = async (options = {}) => {
  const stdout = await runModelDiscovery({
    ...options,
    args: ['--no-approve', '--list-models'],
    getCommand: getPiCommand,
    getEnvironment: getCommandEnvironment,
    name: 'Pi',
  });
  const lines = stdout.split(/\r?\n/);
  const headerIndex = lines.findIndex((line) => {
    const [provider, model] = line.trim().split(/\s{2,}/);
    return provider?.toLowerCase() === 'provider' && model?.toLowerCase() === 'model';
  });
  const models = new Map(PI_MODELS.map((model) => [model.id, model]));
  const modelLines = headerIndex < 0 ? [] : lines.slice(headerIndex + 1);
  for (const line of modelLines) {
    const [provider, model] = line.trim().split(/\s{2,}/);
    if (!provider || !model) continue;
    const id = `${provider}/${model}`;
    models.set(id, { id, label: id });
  }
  return [...models.values()];
};

module.exports = { createPiModelCatalogLoader, readPiModels };
