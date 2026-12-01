// @ts-check

const { getAgentMenuModels } = require('./agent.cjs');
const { AGY_REASONING_EFFORTS, DEFAULT_AGY_MODEL } = require('./agy.cjs');

const { findAgyModel } = require('./agy-models.cjs');

/** @typedef {import('./agy.cjs').AgyModel} AgentMenuModel */

/** @param {import('./agent.cjs').Agent} agent @param {ReadonlyArray<AgentMenuModel> | undefined} models @param {string} selectedModel */
const findAgentModelInfo = (agent, models, selectedModel) => {
  if (!models) return undefined;
  const exact = models.find((item) => item.id === selectedModel);
  if (exact || agent.id !== 'agy') return exact;
  const model = findAgyModel(models, selectedModel);
  // A pinned variant already includes its effort, so the CLI rejects a separate --effort.
  const selected = selectedModel.trim().toLowerCase();
  return model && selected !== model.id.toLowerCase() && selected !== model.label.toLowerCase()
    ? { id: selectedModel, label: selectedModel, reasoningEfforts: [] }
    : model;
};

/**
 * @param {{
 *   agent: import('./agent.cjs').Agent;
 *   models?: ReadonlyArray<AgentMenuModel>;
 *   modelDiscoveryDiagnostic?: string;
 *   onRetryModelDiscovery?: () => void;
 *   onSelectModel: (model: string) => void;
 *   selectedModel: string;
 * }} options
 * @returns {Array<import('electron').MenuItemConstructorOptions>}
 */
const buildAgentModelMenu = ({
  agent,
  models,
  modelDiscoveryDiagnostic,
  onRetryModelDiscovery,
  onSelectModel,
  selectedModel,
}) => {
  const items = getAgentMenuModels(agent, selectedModel, models).map(
    /** @returns {import('electron').MenuItemConstructorOptions} */ (model) => ({
      checked: selectedModel === model.id,
      click: () => onSelectModel(model.id),
      label: model.label,
      type: 'radio',
    }),
  );
  if ((agent.id === 'pi' || agent.id === 'agy') && onRetryModelDiscovery) {
    items.push({ type: 'separator' });
    if (modelDiscoveryDiagnostic) {
      items.push({
        enabled: false,
        label:
          modelDiscoveryDiagnostic.length > 160
            ? modelDiscoveryDiagnostic.slice(0, 159) + '…'
            : modelDiscoveryDiagnostic,
        toolTip: modelDiscoveryDiagnostic,
      });
    }
    items.push({ click: onRetryModelDiscovery, label: 'Retry model discovery' });
  }
  return items;
};

/**
 * Determine the next reasoning effort when selecting a model. Clear a saved
 * effort only when the target model's capabilities are known and do not
 * include that effort; preserve overrides for unknown/custom models.
 *
 * @param {{
 *   modelInfo?: AgentMenuModel;
 *   selectedEffort: string;
 * }} options
 * @returns {string}
 */
const resolveModelSelectionReasoningEffort = ({ modelInfo, selectedEffort }) => {
  const effort = selectedEffort.trim();
  const efforts = modelInfo?.reasoningEfforts;
  return efforts && !efforts.includes(effort) ? '' : effort;
};

/**
 * Build the native `Reasoning Effort` menu item for agents that support
 * reasoning effort (`codex` and `agy`), or `null` for agents that do not.
 *
 * @param {{
 *   agent: import('./agent.cjs').Agent;
 *   models?: ReadonlyArray<AgentMenuModel>;
 *   onSelectEffort: (effort: string) => void;
 *   selectedEffort: string;
 *   selectedModel: string;
 * }} options
 * @returns {import('electron').MenuItemConstructorOptions | null}
 */
const buildAgentReasoningEffortMenuItem = ({
  agent,
  models,
  onSelectEffort,
  selectedEffort,
  selectedModel,
}) => {
  if (!agent.reasoningEffortSettingKey) {
    return null;
  }

  const selected = selectedEffort.trim();
  const modelInfo = findAgentModelInfo(agent, models, selectedModel);
  const advertised =
    modelInfo?.reasoningEfforts ??
    (agent.id === 'agy' && selectedModel === DEFAULT_AGY_MODEL ? [] : undefined);
  const efforts =
    advertised ?? (agent.id === 'agy' ? AGY_REASONING_EFFORTS : ['low', 'medium', 'high']);
  if (!efforts.length && !selected) return { enabled: false, label: 'Reasoning Effort' };

  const items = ['', ...efforts].map(
    /** @returns {import('electron').MenuItemConstructorOptions} */ (effort) => ({
      checked: selected === effort,
      click: () => onSelectEffort(effort),
      label: effort || 'Default',
      type: 'radio',
    }),
  );
  if (selected && !efforts.includes(selected)) {
    items.push({
      checked: true,
      ...(advertised ? { enabled: false } : { click: () => onSelectEffort(selected) }),
      label: `Custom: ${selected}`,
      type: 'radio',
    });
  }
  return { label: 'Reasoning Effort', submenu: items };
};

module.exports = {
  buildAgentModelMenu,
  buildAgentReasoningEffortMenuItem,
  findAgentModelInfo,
  resolveModelSelectionReasoningEffort,
};
