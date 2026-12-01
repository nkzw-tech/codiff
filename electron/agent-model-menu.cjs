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
 *   onRetryPiModelDiscovery?: () => void;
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
  onRetryPiModelDiscovery,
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
  const retryHandler =
    onRetryModelDiscovery ?? (agent.id === 'pi' ? onRetryPiModelDiscovery : undefined);
  if ((agent.id === 'pi' || agent.id === 'agy') && retryHandler) {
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
    items.push({ click: retryHandler, label: 'Retry model discovery' });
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
 * State semantics:
 * - Known adjustable model: `Default` + exact discovered efforts; any saved
 *   override not in the advertised set renders as a disabled, checked custom
 *   entry so the user can clear it via `Default` without re-selecting it.
 * - Known fixed-effort model (`reasoningEfforts: []`): disabled parent menu
 *   when no override is set; enabled with `Default` + disabled checked custom
 *   override when a saved override exists.
 * - `agy-default` with unresolved capabilities: do not speculate a union;
 *   disabled parent when no override is set, or `Default` + checked custom
 *   override when one exists.
 * - Unknown custom model (or Codex before discovery completes): preserve the
 *   saved override and offer fallback effort levels.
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
  const hasKnownCapabilities = Boolean(modelInfo && Array.isArray(modelInfo.reasoningEfforts));

  if (hasKnownCapabilities) {
    const advertised = modelInfo?.reasoningEfforts ?? [];
    if (advertised.length === 0) {
      if (!selected) {
        return { enabled: false, label: 'Reasoning Effort' };
      }

      return {
        label: 'Reasoning Effort',
        submenu: [
          {
            checked: false,
            click: () => onSelectEffort(''),
            label: 'Default',
            type: 'radio',
          },
          {
            checked: true,
            enabled: false,
            label: `Custom: ${selected}`,
            type: 'radio',
          },
        ],
      };
    }

    /** @type {Array<import('electron').MenuItemConstructorOptions>} */
    const items = [
      {
        checked: selected === '',
        click: () => onSelectEffort(''),
        label: 'Default',
        type: 'radio',
      },
      ...advertised.map(
        /** @returns {import('electron').MenuItemConstructorOptions} */ (effort) => ({
          checked: selected === effort,
          click: () => onSelectEffort(effort),
          label: effort,
          type: 'radio',
        }),
      ),
    ];
    if (selected && !advertised.includes(selected)) {
      items.push({
        checked: true,
        enabled: false,
        label: `Custom: ${selected}`,
        type: 'radio',
      });
    }
    return { label: 'Reasoning Effort', submenu: items };
  }

  if (agent.id === 'agy' && selectedModel === DEFAULT_AGY_MODEL) {
    if (!selected) {
      return { enabled: false, label: 'Reasoning Effort' };
    }

    return {
      label: 'Reasoning Effort',
      submenu: [
        {
          checked: false,
          click: () => onSelectEffort(''),
          label: 'Default',
          type: 'radio',
        },
        {
          checked: true,
          enabled: false,
          label: `Custom: ${selected}`,
          type: 'radio',
        },
      ],
    };
  }

  const fallbackAdvertised =
    agent.id === 'agy' ? [...AGY_REASONING_EFFORTS] : ['low', 'medium', 'high'];
  const efforts = [...new Set(['', ...fallbackAdvertised, ...(selected ? [selected] : [])])];

  return {
    label: 'Reasoning Effort',
    submenu: efforts.map(
      /** @returns {import('electron').MenuItemConstructorOptions} */ (effort) => ({
        checked: selected === effort,
        click: () => onSelectEffort(effort),
        label: !effort
          ? 'Default'
          : fallbackAdvertised.includes(effort)
            ? effort
            : `Custom: ${effort}`,
        type: 'radio',
      }),
    ),
  };
};

module.exports = {
  buildAgentModelMenu,
  buildAgentReasoningEffortMenuItem,
  findAgentModelInfo,
  resolveModelSelectionReasoningEffort,
};
