// @ts-check

const {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync,
} = require('node:fs');
const { join } = require('node:path');
const { getConfigDir } = require('./config-dir.cjs');

/**
 * @typedef {import('../core/config/types.ts').CodiffConfig} CodiffConfig
 * @typedef {import('../core/config/types.ts').CodiffDiffStyle} CodiffDiffStyle
 * @typedef {import('../core/config/types.ts').CodiffDiffView} CodiffDiffView
 * @typedef {import('../core/config/types.ts').CodiffTheme} CodiffTheme
 * @typedef {import('../core/types.ts').CodiffPreferences} CodiffPreferences
 */

/** @type {CodiffConfig} */
const defaultConfigTemplate = require('../config/defaults.json');

const SCHEMA_URL =
  'https://raw.githubusercontent.com/nkzw-tech/codiff/main/core/config/codiff-config.schema.json';
const CODE_FONT_SIZE_DEFAULT = 13;
const CODE_FONT_SIZE_MAX = 32;
const CODE_FONT_SIZE_MIN = 10;

/** @returns {CodiffConfig} */
const createDefaultConfig = () => ({
  keymap: { ...defaultConfigTemplate.keymap },
  settings: { ...defaultConfigTemplate.settings },
});

/** @param {string} [configDir] */
const getConfigPath = (configDir) => join(configDir ?? getConfigDir(), 'codiff.jsonc');

/**
 * Strip JSONC comments (line comments and block comments) to produce valid JSON.
 * @param {string} text
 * @returns {string}
 */
const stripJsoncComments = (text) => {
  let result = '';
  let i = 0;
  let inString = false;

  while (i < text.length) {
    if (inString) {
      if (text[i] === '\\') {
        result += text[i] + (text[i + 1] ?? '');
        i += 2;
        continue;
      }
      if (text[i] === '"') {
        inString = false;
      }
      result += text[i];
      i++;
      continue;
    }

    if (text[i] === '"') {
      inString = true;
      result += text[i];
      i++;
      continue;
    }

    if (text[i] === '/' && text[i + 1] === '/') {
      // Line comment: skip to end of line
      while (i < text.length && text[i] !== '\n') {
        i++;
      }
      continue;
    }

    if (text[i] === '/' && text[i + 1] === '*') {
      // Block comment: skip to closing */
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        i++;
      }
      i += 2;
      continue;
    }

    result += text[i];
    i++;
  }

  return result;
};

/**
 * Strip trailing commas from JSON (e.g., `[1, 2,]` or `{"a": 1,}`).
 * @param {string} text
 * @returns {string}
 */
const stripTrailingCommas = (text) => {
  let result = '';
  let inString = false;

  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (inString) {
      result += character;
      if (character === '\\') {
        result += text[++index] ?? '';
      } else if (character === '"') {
        inString = false;
      }
      continue;
    }

    if (character === '"') {
      inString = true;
      result += character;
      continue;
    }

    if (character === ',') {
      let next = index + 1;
      while (/\s/.test(text[next] ?? '')) {
        next++;
      }
      if (text[next] === ']' || text[next] === '}') {
        continue;
      }
    }

    result += character;
  }

  return result;
};

/**
 * Parse a JSONC string into a JavaScript object.
 * @param {string} text
 * @returns {unknown}
 */
const parseJsonc = (text) => JSON.parse(stripTrailingCommas(stripJsoncComments(text)));

/** @param {unknown} value @returns {import('../core/config/types.ts').CodeThemeSetting} */
const normalizeCodeThemeSetting = (value) => {
  if (typeof value === 'string') return value.trim();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
  return {
    ...('light' in value && typeof value.light === 'string' && { light: value.light.trim() }),
    ...('dark' in value && typeof value.dark === 'string' && { dark: value.dark.trim() }),
  };
};

/** @param {unknown} theme @returns {CodiffTheme} */
const normalizeTheme = (theme) =>
  theme === 'system' || theme === 'light' || theme === 'dark' ? theme : 'system';

/** @param {unknown} diffStyle @returns {CodiffDiffStyle} */
const normalizeDiffStyle = (diffStyle) =>
  diffStyle === 'split' || diffStyle === 'unified' ? diffStyle : 'split';

/** @param {unknown} diffView @returns {CodiffDiffView} */
const normalizeDiffView = (diffView) =>
  diffView === 'new' || diffView === 'classic' ? diffView : 'new';

/** @param {unknown} backend @returns {'codex' | 'claude' | 'opencode' | 'pi' | 'agy'} */
const normalizeAgentBackend = (backend) =>
  backend === 'codex' ||
  backend === 'claude' ||
  backend === 'opencode' ||
  backend === 'pi' ||
  backend === 'agy'
    ? backend
    : 'codex';

/** @param {unknown} family @returns {string} */
const normalizeCodeFontFamily = (family) => (typeof family === 'string' ? family.trim() : '');

/** @param {unknown} size @returns {number} */
const normalizeCodeFontSize = (size) => {
  if (typeof size !== 'number' || !Number.isFinite(size)) {
    return CODE_FONT_SIZE_DEFAULT;
  }

  return Math.min(CODE_FONT_SIZE_MAX, Math.max(CODE_FONT_SIZE_MIN, Math.round(size)));
};

/** @param {unknown} path */
const normalizeLastRepositoryPath = (path) =>
  typeof path === 'string' && path.length > 0 ? path : '';

/**
 * Accept a single combo string or a non-empty list of combo strings.
 * @param {unknown} binding
 * @param {import('../core/config/types.ts').KeyComboBinding} fallback
 * @returns {import('../core/config/types.ts').KeyComboBinding}
 */
const normalizeKeyComboBinding = (binding, fallback) => {
  if (typeof binding === 'string') {
    return binding;
  }
  if (
    Array.isArray(binding) &&
    binding.length > 0 &&
    binding.every((combo) => typeof combo === 'string')
  ) {
    return binding;
  }
  return fallback;
};

/**
 * Merge a partial config object on top of defaults.
 * @param {unknown} raw
 * @returns {CodiffConfig}
 */
const mergeConfig = (raw) => {
  const defaults = createDefaultConfig();

  if (typeof raw !== 'object' || raw === null) {
    return defaults;
  }

  const obj = /** @type {Record<string, unknown>} */ (raw);
  const rawSettings =
    typeof obj.settings === 'object' && obj.settings !== null
      ? /** @type {Record<string, unknown>} */ (obj.settings)
      : {};
  const rawKeymap =
    typeof obj.keymap === 'object' && obj.keymap !== null
      ? /** @type {Record<string, unknown>} */ (obj.keymap)
      : {};

  return {
    keymap: {
      askAgent:
        typeof rawKeymap.askAgent === 'string' ? rawKeymap.askAgent : defaults.keymap.askAgent,
      closeSearch:
        typeof rawKeymap.closeSearch === 'string'
          ? rawKeymap.closeSearch
          : defaults.keymap.closeSearch,
      commandBar:
        typeof rawKeymap.commandBar === 'string'
          ? rawKeymap.commandBar
          : defaults.keymap.commandBar,
      diffSearch:
        typeof rawKeymap.diffSearch === 'string'
          ? rawKeymap.diffSearch
          : defaults.keymap.diffSearch,
      discardComment:
        typeof rawKeymap.discardComment === 'string'
          ? rawKeymap.discardComment
          : defaults.keymap.discardComment,
      doneEditing:
        typeof rawKeymap.doneEditing === 'string'
          ? rawKeymap.doneEditing
          : defaults.keymap.doneEditing,
      editFile:
        typeof rawKeymap.editFile === 'string' ? rawKeymap.editFile : defaults.keymap.editFile,
      fileFilter:
        typeof rawKeymap.fileFilter === 'string'
          ? rawKeymap.fileFilter
          : defaults.keymap.fileFilter,
      toggleViewed:
        typeof rawKeymap.toggleViewed === 'string'
          ? rawKeymap.toggleViewed
          : defaults.keymap.toggleViewed,
      nextHunk: normalizeKeyComboBinding(rawKeymap.nextHunk, defaults.keymap.nextHunk),
      nextSearchMatch:
        typeof rawKeymap.nextSearchMatch === 'string'
          ? rawKeymap.nextSearchMatch
          : defaults.keymap.nextSearchMatch,
      openFile:
        typeof rawKeymap.openFile === 'string' ? rawKeymap.openFile : defaults.keymap.openFile,
      prevHunk: normalizeKeyComboBinding(rawKeymap.prevHunk, defaults.keymap.prevHunk),
      prevSearchMatch:
        typeof rawKeymap.prevSearchMatch === 'string'
          ? rawKeymap.prevSearchMatch
          : defaults.keymap.prevSearchMatch,
      shortcutsHelp:
        typeof rawKeymap.shortcutsHelp === 'string'
          ? rawKeymap.shortcutsHelp
          : defaults.keymap.shortcutsHelp,
      submitComment:
        typeof rawKeymap.submitComment === 'string'
          ? rawKeymap.submitComment
          : defaults.keymap.submitComment,
      switchToInbox:
        typeof rawKeymap.switchToInbox === 'string'
          ? rawKeymap.switchToInbox
          : defaults.keymap.switchToInbox,
      switchToReview:
        typeof rawKeymap.switchToReview === 'string'
          ? rawKeymap.switchToReview
          : defaults.keymap.switchToReview,
      toggleSidebar:
        typeof rawKeymap.toggleSidebar === 'string'
          ? rawKeymap.toggleSidebar
          : defaults.keymap.toggleSidebar,
      toggleWordWrap:
        typeof rawKeymap.toggleWordWrap === 'string'
          ? rawKeymap.toggleWordWrap
          : defaults.keymap.toggleWordWrap,
    },
    settings: {
      agentBackend: normalizeAgentBackend(rawSettings.agentBackend),
      agyModel:
        typeof rawSettings.agyModel === 'string'
          ? rawSettings.agyModel
          : defaults.settings.agyModel,
      agyReasoningEffort:
        typeof rawSettings.agyReasoningEffort === 'string'
          ? rawSettings.agyReasoningEffort.trim()
          : defaults.settings.agyReasoningEffort,
      checkForUpdates:
        typeof rawSettings.checkForUpdates === 'boolean'
          ? rawSettings.checkForUpdates
          : defaults.settings.checkForUpdates,
      claudeModel:
        typeof rawSettings.claudeModel === 'string'
          ? rawSettings.claudeModel
          : defaults.settings.claudeModel,
      codeFontFamily: normalizeCodeFontFamily(rawSettings.codeFontFamily),
      codeFontSize: normalizeCodeFontSize(rawSettings.codeFontSize),
      codeTheme: normalizeCodeThemeSetting(rawSettings.codeTheme),
      copyCommentsOnClose:
        typeof rawSettings.copyCommentsOnClose === 'boolean'
          ? rawSettings.copyCommentsOnClose
          : defaults.settings.copyCommentsOnClose,
      defaultView: rawSettings.defaultView === 'inbox' ? 'inbox' : defaults.settings.defaultView,
      diffStyle: normalizeDiffStyle(rawSettings.diffStyle),
      diffView: normalizeDiffView(rawSettings.diffView),
      ...(rawSettings.interface === 'tui' || rawSettings.interface === 'terminal'
        ? { interface: 'tui' }
        : rawSettings.interface === 'app'
          ? { interface: 'app' }
          : {}),
      editorCommand:
        typeof rawSettings.editorCommand === 'string'
          ? rawSettings.editorCommand
          : defaults.settings.editorCommand,
      expandUnchanged:
        typeof rawSettings.expandUnchanged === 'boolean'
          ? rawSettings.expandUnchanged
          : defaults.settings.expandUnchanged,
      lastRepositoryPath: normalizeLastRepositoryPath(rawSettings.lastRepositoryPath),
      openAIModel:
        typeof rawSettings.openAIModel === 'string'
          ? rawSettings.openAIModel
          : defaults.settings.openAIModel,
      openAIReasoningEffort:
        typeof rawSettings.openAIReasoningEffort === 'string'
          ? rawSettings.openAIReasoningEffort.trim()
          : defaults.settings.openAIReasoningEffort,
      opencodeModel:
        typeof rawSettings.opencodeModel === 'string'
          ? rawSettings.opencodeModel
          : defaults.settings.opencodeModel,
      piModel:
        typeof rawSettings.piModel === 'string' ? rawSettings.piModel : defaults.settings.piModel,
      renderMarkdownAs: rawSettings.renderMarkdownAs === 'source' ? 'source' : 'preview',
      reviewCommentsPrefix:
        typeof rawSettings.reviewCommentsPrefix === 'string'
          ? rawSettings.reviewCommentsPrefix
          : defaults.settings.reviewCommentsPrefix,
      showOutdated:
        typeof rawSettings.showOutdated === 'boolean'
          ? rawSettings.showOutdated
          : defaults.settings.showOutdated,
      productionFirst:
        typeof rawSettings.productionFirst === 'boolean'
          ? rawSettings.productionFirst
          : defaults.settings.productionFirst,
      showWhitespace:
        typeof rawSettings.showWhitespace === 'boolean'
          ? rawSettings.showWhitespace
          : defaults.settings.showWhitespace,
      theme: normalizeTheme(rawSettings.theme),
      walkthroughPrompt:
        typeof rawSettings.walkthroughPrompt === 'string'
          ? rawSettings.walkthroughPrompt
          : defaults.settings.walkthroughPrompt,
      wordWrap:
        typeof rawSettings.wordWrap === 'boolean'
          ? rawSettings.wordWrap
          : defaults.settings.wordWrap,
    },
  };
};

/**
 * Read and parse the config file. Returns defaults if the file does not exist or is invalid.
 * @param {string} [configDir]
 * @returns {CodiffConfig}
 */
const readConfig = (configDir) => {
  const configPath = getConfigPath(configDir);

  if (!existsSync(configPath)) {
    return createDefaultConfig();
  }

  try {
    const text = readFileSync(configPath, 'utf8');
    const raw = parseJsonc(text);
    rememberTerminalSettings(configPath, raw);
    return mergeConfig(raw);
  } catch {
    return createDefaultConfig();
  }
};

/** @type {Map<string, unknown>} */
const terminalSettingsByPath = new Map();
/** @type {Map<string, unknown>} */
const interfaceByPath = new Map();

/** @param {string} path @param {any} raw */
const rememberTerminalSettings = (path, raw) => {
  if (raw?.settings && Object.hasOwn(raw.settings, 'interface')) {
    interfaceByPath.set(path, raw.settings.interface);
  } else {
    interfaceByPath.delete(path);
  }
  if (raw?.terminal && typeof raw.terminal === 'object') {
    terminalSettingsByPath.set(path, raw.terminal);
  } else {
    terminalSettingsByPath.delete(path);
  }
};

/**
 * The terminal mode's own settings in the config file, which the app keeps as they are.
 * A file that can't be read, such as one being edited by hand, gives the ones last read.
 * @returns {unknown}
 */
const readTerminalSettings = () => {
  const path = getConfigPath();
  if (!existsSync(path)) {
    terminalSettingsByPath.delete(path);
    interfaceByPath.delete(path);
    return undefined;
  }
  try {
    rememberTerminalSettings(path, parseJsonc(readFileSync(path, 'utf8')));
  } catch {
    // A manual edit may be incomplete when the app saves another setting.
  }
  return terminalSettingsByPath.get(path);
};

/**
 * Write a config object to the config file as JSONC with a $schema reference.
 * @param {CodiffConfig} config
 * @param {{saveInterface?: boolean}} [options]
 */
const writeConfig = (config, { saveInterface = false } = {}) => {
  const configDir = getConfigDir();
  if (!existsSync(configDir)) {
    mkdirSync(configDir, { recursive: true });
  }

  const terminal = readTerminalSettings();
  const output = {
    $schema: SCHEMA_URL,
    keymap: config.keymap,
    // The launcher can save its choice while this window has older settings.
    settings: saveInterface
      ? config.settings
      : { ...config.settings, interface: interfaceByPath.get(getConfigPath()) },
    ...(terminal === undefined ? {} : { terminal }),
  };

  writeFileSync(getConfigPath(), JSON.stringify(output, null, 2) + '\n');
  rememberTerminalSettings(getConfigPath(), output);
};

// Other startup work can save preferences before the login-shell lookup completes.
// Keep that first-run lookup retryable across exits until a backend has been chosen.
const getAgentDetectionMarker = () => join(getConfigDir(), 'initial-agent-detection.pending');

const finishInitialAgentDetection = () => rmSync(getAgentDetectionMarker(), { force: true });

/** @param {CodiffConfig} config */
const beginInitialAgentDetection = (config) => {
  if (existsSync(getConfigPath())) {
    if (!existsSync(getAgentDetectionMarker())) return false;
    if (config.settings.agentBackend !== defaultConfigTemplate.settings.agentBackend) {
      finishInitialAgentDetection();
      return false;
    }
    return true;
  }

  mkdirSync(getConfigDir(), { recursive: true });
  writeFileSync(getAgentDetectionMarker(), '');
  return true;
};

/**
 * Create the config file with defaults if it doesn't already exist.
 * @returns {boolean} true if the file was created, false if it already existed.
 */
const initConfig = () => {
  if (existsSync(getConfigPath())) {
    return false;
  }

  writeConfig(createDefaultConfig());
  return true;
};

/**
 * Migrate from the old preferences.json (in Electron's userData) to the new config file.
 * @param {string} userDataPath - Electron's app.getPath('userData')
 * @param {(model: string) => string} normalizeOpenAIModel
 */
const migrateFromPreferences = (userDataPath, normalizeOpenAIModel) => {
  const oldPath = join(userDataPath, 'preferences.json');

  if (!existsSync(oldPath)) {
    return;
  }

  // Only migrate if the new config doesn't exist yet
  if (existsSync(getConfigPath())) {
    // New config exists; remove old file
    try {
      renameSync(oldPath, oldPath + '.bak');
    } catch {
      // Ignore: best effort cleanup
    }
    return;
  }

  try {
    const oldPrefs = JSON.parse(readFileSync(oldPath, 'utf8'));
    const defaults = createDefaultConfig();
    const config = mergeConfig({
      settings: {
        ...oldPrefs,
        lastRepositoryPath: normalizeLastRepositoryPath(oldPrefs?.lastRepositoryPath),
        openAIModel: normalizeOpenAIModel(oldPrefs?.openAIModel ?? defaults.settings.openAIModel),
        theme: normalizeTheme(oldPrefs?.theme),
      },
    });
    writeConfig(config);
    renameSync(oldPath, oldPath + '.bak');
  } catch {
    // Migration failed; fall through to defaults
  }
};

/**
 * Watch the config file for changes.
 * @param {(config: CodiffConfig) => void} onChange
 * @returns {() => void} stop watching
 */
const watchConfig = (onChange) => {
  const configPath = getConfigPath();
  const configDir = getConfigDir();

  // Ensure the directory exists for watching
  if (!existsSync(configDir)) {
    mkdirSync(configDir, { recursive: true });
  }

  let debounceTimer = /** @type {ReturnType<typeof setTimeout> | null} */ (null);

  // Watch the directory so we detect file creation/deletion too
  const watcher = watch(configDir, (eventType, filename) => {
    if (filename !== 'codiff.jsonc') {
      return;
    }

    if (debounceTimer) {
      clearTimeout(debounceTimer);
    }

    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      onChange(readConfig());
    }, 200);
  });

  return () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
    }
    watcher.close();
  };
};

/**
 * Convert a CodiffConfig's settings to the legacy CodiffPreferences format
 * for backward compatibility with renderer code during migration.
 * @param {CodiffConfig} config
 * @returns {CodiffPreferences}
 */
const configToPreferences = (config) => ({
  ...config.settings,
});

module.exports = {
  beginInitialAgentDetection,
  configToPreferences,
  createDefaultConfig,
  finishInitialAgentDetection,
  getConfigPath,
  initConfig,
  migrateFromPreferences,
  normalizeCodeFontFamily,
  normalizeCodeFontSize,
  normalizeDiffView,
  parseJsonc,
  readConfig,
  watchConfig,
  writeConfig,
};
