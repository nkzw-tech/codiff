// @ts-check

const { getAgentMenuModels } = require('./agent.cjs');
const { AGY_REASONING_EFFORTS, DEFAULT_AGY_MODEL } = require('./agy.cjs');

/**
 * @typedef {{
 *   id: string;
 *   label: string;
 *   reasoningEfforts?: ReadonlyArray<string>;
 *   variantIds?: ReadonlyArray<string>;
 *   variantLabels?: ReadonlyArray<string>;
 * }} AgentMenuModel
 */

/**
 * Look up model capabilities for the selected model. For Antigravity, an
 * explicit pinned effort variant (such as `gemini-4-neon-high` or
 * `Gemini 4 Neon (High)`) already encodes its effort and rejects `--effort`,
 * so treat it as a known fixed-effort model (`reasoningEfforts: []`).
 *
 * @param {import('./agent.cjs').Agent} agent
 * @param {ReadonlyArray<AgentMenuModel> | undefined} models
 * @param {string} selectedModel
 * @returns {AgentMenuModel | undefined}
 */
const findAgentModelInfo = (agent, models, selectedModel) => {
  if (!models?.length) {
    return undefined;
  }

  const exact = models.find((item) => item.id === selectedModel);
  if (exact) {
    return exact;
  }

  if (agent.id === 'agy') {
    const normalized = selectedModel.trim().toLowerCase();
    const baseModel = models.find(
      (item) => item.id.toLowerCase() === normalized || item.label.toLowerCase() === normalized,
    );
    if (baseModel) {
      return baseModel;
    }
    const matchedVariant = models.find(
      (item) =>
        item.variantIds?.some((variantId) => variantId.toLowerCase() === normalized) ||
        item.variantLabels?.some((variantLabel) => variantLabel.toLowerCase() === normalized),
    );
    if (matchedVariant) {
      return {
        id: selectedModel,
        label: selectedModel,
        reasoningEfforts: [],
      };
    }
  }

  return undefined;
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
  if (!effort) {
    return '';
  }

  if (
    modelInfo &&
    Array.isArray(modelInfo.reasoningEfforts) &&
    !modelInfo.reasoningEfforts.includes(effort)
  ) {
    return '';
  }

  return effort;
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
