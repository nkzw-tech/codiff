// @ts-check

const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const { basename, dirname, join, relative, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const {
  app,
  autoUpdater,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  Notification,
  powerMonitor,
  screen,
  shell,
} = require('electron');
const squirrelStartup = require('electron-squirrel-startup');
const {
  listRepositoryHistory,
  readDiffImageContent,
  readDiffSectionContent,
  readGitIdentity,
  readRepositoryState,
  readWalkthroughRepositoryState,
  setPullRequestFileViewed,
  submitPullRequestComment,
  submitPullRequestReview,
  validateRepositoryPath,
} = require('./git-state.cjs');
const {
  readPullRequestDiscussion,
  actOnPullRequestThread,
} = require('./git-state/pull-request-discussion.cjs');
const { readCodeThemes } = require('./code-themes.cjs');
const { attachExternalLinkHandling } = require('./external-links.cjs');
const { listReviewRequests, readReviewProjects } = require('./git-state/review-requests.cjs');
const { AGY_MODELS, DEFAULT_AGY_MODEL } = require('./agy.cjs');
const { readAgyModels, resolveAgyCatalogWithDefault } = require('./agy-models.cjs');
const { getOpenAIModelReasoningEffort, normalizeOpenAIModel } = require('./codex.cjs');
const { readCodexModels } = require('./codex-models.cjs');
const { readPiModels } = require('./pi-models.cjs');
const { createModelCatalog } = require('./model-discovery-command.cjs');
const { createWalkthroughCommit, readPreviousCommit } = require('./walkthrough-commit.cjs');
const { readKeyboardLayout, watchKeyboardLayout } = require('./keyboard-layout.cjs');
const { diagnoseWalkthroughMismatch } = require('./walkthrough-diagnosis.cjs');
const { readCommitMessageReply } = require('./walkthrough-commit-message.cjs');
const { PI_MODELS } = require('./pi.cjs');
const {
  buildAgentModelMenu,
  buildAgentReasoningEffortMenuItem,
  findAgentModelInfo,
  resolveModelSelectionReasoningEffort,
} = require('./agent-model-menu.cjs');
const {
  applyAgentLaunchOverride,
  applyAgentPreference,
  detectInitialAgentBackend,
  getAgent,
  getReviewHandoffOptions,
  listAgents,
  normalizeAgentBackend,
} = require('./agent.cjs');
const { buildInstallSkillMenuItem } = require('./agent-skills.cjs');
const {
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
  readConfig,
  watchConfig,
  writeConfig,
} = require('./config.cjs');
const { readReviewAssistantReply } = require('./review-assist.cjs');
const { releasePageUrl } = require('./update-check.cjs');
const { createUpdater, resolveUpdateStrategy } = require('./updater.cjs');
const { parseReviewUrl, resolveReviewUrl } = require('./review-source.cjs');
const {
  getRepositoryWindowTitle,
  restoreRepositoryWindowTitleAfterLoad,
} = require('./window-title.cjs');
const {
  findMatchingWindowIdentity,
  getReviewHandoffKey,
  getWindowIdentity,
  getWindowIdentityForRepositoryState,
} = require('./window-identity.cjs');
const { createPendingCommentsClipboardController } = require('./pending-comments.cjs');
const {
  getCommandLineLaunchOptions,
  getCommandLineRepositoryPath,
  getInitialRepositoryPath,
  takeLaunchOptions,
  getLaunchPath,
} = require('./main/command-line.cjs');
const { createSkillInstallers } = require('./main/agent-skill.cjs');
const inbox = require('./main/inbox.cjs');
const { parseReviewLink, reviewLinkArgument } = require('./review-link.js');
const { watchInbox } = require('./main/inbox-watcher.cjs');
const { createEditorOpener } = require('./main/editor.cjs');
const { createDefinitionSearchCoordinator } = require('./definition-search.cjs');
const { createTerminalHelper } = require('./main/terminal-helper.cjs');
const { createWalkthroughLaunchController } = require('./main/walkthrough-launch.cjs');
const { createWindowRevealController } = require('./window-reveal.cjs');
const {
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  readWindowState,
  validateWindowStateOnScreen,
  writeWindowState,
} = require('./window-state.cjs');
const {
  assertWalkthroughHunkIdsResolve,
  getNarrativeWalkthroughCacheKey,
  normalizeNarrativeWalkthrough,
  readNarrativeWalkthrough,
  resolveNarrativeWalkthroughModel,
} = require('./narrative-walkthrough.cjs');
const {
  changeDraft,
  draftScope,
  publishDrafts,
  readDrafts,
  withReviewProgress,
  saveReviewProgress,
  walkthroughKey,
  readSharedWalkthrough,
  writeSharedWalkthrough,
} = require('./review-state.cjs');
const { readStoredWalkthrough, writeStoredWalkthrough } = require('./walkthrough-store.cjs');
const { uploadSharedSnapshot } = require('./shared-walkthrough-upload.cjs');
const { resolveWalkthroughShareTarget } = require('./walkthrough-sharing.cjs');
const { createCloudflareAccessClient } = require('./cloudflare-access.cjs');
const { mergeWalkthroughContexts } = require('./walkthrough-context.cjs');
const {
  MarkdownDocumentConflictError,
  readMarkdownDocument,
  resolveMarkdownPath,
  watchMarkdownDocument,
  writeMarkdownDocument,
} = require('./markdown-document.cjs');
const { readRepositoryFile, writeRepositoryFile } = require('./repository-file.cjs');
const {
  createRepositoryWatcherCoordinator,
  readRepositoryWatcherSnapshot,
} = require('./repository-watcher.cjs');
const { createWalkthroughProgressReporter } = require('./walkthrough-progress.cjs');

/**
 * @typedef {import('../core/config/types.ts').CodiffConfig} CodiffConfig
 * @typedef {import('../core/types.ts').CodiffLaunchOptions} CodiffLaunchOptions
 * @typedef {import('../core/types.ts').CodiffTheme} CodiffTheme
 * @typedef {import('../core/types.ts').ReviewSource} ReviewSource
 * @typedef {import('../core/types.ts').RepositoryState} RepositoryState
 * @typedef {import('./window-identity.cjs').WindowIdentity} WindowIdentity
 * @typedef {{direction: string; name: string; owner: string; repo: string}} GitHubRemote
 * @typedef {{repositoryPath?: string; launchOptions?: CodiffLaunchOptions}} SingleInstanceAdditionalData
 * @typedef {{args: Array<string>; command: string}} EditorCommand
 * @typedef {{launchOptions: CodiffLaunchOptions; pullRequestNumber: number | null; repositoryPath: string | null}} ParsedCommandLineArguments
 */

const root = dirname(__dirname);
/** @type {Map<number, ReturnType<typeof createWindowRevealController>>} */
const windowRevealControllers = new Map();
/** @type {Map<number, WindowIdentity | null>} */
const windowIdentities = new Map();
/** @type {Map<number, string>} */
const windowRepositories = new Map();
const windowDraftScopes = new Map();
/** @type {Map<number, CodiffLaunchOptions>} */
const windowLaunchOptions = new Map();
/** @type {Map<number, Promise<RepositoryState>>} */
const windowInitialRepositoryStates = new Map();
/** @type {Map<number, import('./agent.cjs').ReviewHandoffKeys>} */
const windowHandoffKeys = new Map();

/** @type {Map<number, symbol>} */
const windowRepositoryRequests = new Map();
/** @type {Map<number, number>} */
const walkthroughProgressGenerations = new Map();
/** @type {Map<number, Map<string, () => void>>} */
const markdownDocumentWatchers = new Map();
/** @type {Set<import('electron').BrowserWindow>} */
const openWindows = new Set();
const pendingCommentsClipboardController = createPendingCommentsClipboardController({ clipboard });
/** @type {CodiffConfig} */
let config = createDefaultConfig();
/** @type {ReturnType<typeof readCodeThemes>} */
let codeThemes = {};
/** @type {Promise<void> | undefined} */
let initialAgentDetection;
/** @type {Map<string, ReturnType<typeof createAgyCatalog>>} */
const agyCatalogs = new Map();
const modelDiscoveryAbort = new AbortController();
let initialModelDiscoveryScheduled = false;
/** @type {ReadonlyArray<import('./codex-models.cjs').CodexModel> | undefined} */
let codexModels;
/** @type {Promise<void> | undefined} */
let codexModelDiscovery;
const skillInstallers = createSkillInstallers({
  app,
  dialog,
  getOpenCodeModel: () => config.settings.opencodeModel,
  root,
});

const refreshInstalledAgentFiles = () => {
  for (const installer of skillInstallers.values()) {
    try {
      installer.refreshManagedFiles();
    } catch {
      // A stale or read-only managed file should not prevent Codiff from starting.
    }
  }
};

const getActiveAgent = () => {
  const focusedWindow = BrowserWindow.getFocusedWindow();
  return focusedWindow && !focusedWindow.isDestroyed()
    ? resolveWindowAgent(focusedWindow.webContents.id)
    : getAgent(config.settings.agentBackend);
};

/** @param {string} repositoryPath @param {ReviewSource} [source] */
const readRepositoryStateWithConfig = (repositoryPath, source) =>
  readRepositoryState(repositoryPath, source, {
    showWhitespace: config.settings.showWhitespace,
  });

/** @param {string} repositoryPath @param {CodiffLaunchOptions} launchOptions */
const readInitialRepositoryStateWithConfig = (repositoryPath, launchOptions) =>
  launchOptions.walkthrough && !launchOptions.walkthroughFile
    ? readWalkthroughRepositoryState(repositoryPath, launchOptions.source, {
        showWhitespace: config.settings.showWhitespace,
      })
    : readRepositoryStateWithConfig(repositoryPath, launchOptions.source);

/** @param {number} webContentsId */
const resolveWindowAgent = (webContentsId) => {
  const launchOptions = windowLaunchOptions.get(webContentsId);
  return getAgent(
    launchOptions?.agentBackend ?? config.settings.agentBackend,
    launchOptions?.agyExecutablePath,
  );
};

/** @param {number} webContentsId */
const resolveRequestAgent = async (webContentsId) => {
  if (!windowLaunchOptions.get(webContentsId)?.agentBackend) {
    await initialAgentDetection;
  }
  return resolveWindowAgent(webContentsId);
};

/** @param {import('../core/config/types.ts').CodiffAgentBackend} agentId */
const skillInstallerFor = (agentId) => skillInstallers.get(agentId);
const { getTerminalHelperStatus, installTerminalHelper } = createTerminalHelper({
  app,
  dialog,
  root,
});
const { openFileInEditor } = createEditorOpener({
  getEditorCommand: () => config.settings.editorCommand,
  shell,
});
const definitionSearchCoordinator = createDefinitionSearchCoordinator();

const openConfigFile = async () => {
  initConfig();
  await openFileInEditor(getConfigPath());
};

/** @param {number} webContentsId */
const getWindowRepositoryRoot = (webContentsId) => {
  const identity = windowIdentities.get(webContentsId);
  return identity?.repositoryRoot || windowRepositories.get(webContentsId) || getLaunchPath();
};

/** @param {number} webContentsId */
const getMarkdownDocumentContext = (webContentsId) => ({
  repositoryRoot: getWindowRepositoryRoot(webContentsId),
});

/** @param {CodiffLaunchOptions} options */
const hasSessionHandoff = (options) =>
  options.walkthroughContext || listAgents().some((agent) => options[agent.sessionLaunchOptionKey]);

/** @param {number} id @param {CodiffLaunchOptions} options @param {Promise<RepositoryState>} state */
const setInitialRepositoryState = (id, options, state) => {
  windowInitialRepositoryStates.set(id, state);
  const hasSession = hasSessionHandoff(options);
  if (hasSession || options.walkthroughFile) {
    const key = state.then(
      (review) => getReviewHandoffKey(getWindowIdentityForRepositoryState(review), review.branch),
      () => undefined,
    );
    windowHandoffKeys.set(id, {
      file: options.walkthroughFile ? key : undefined,
      session: hasSession ? key : undefined,
    });
  } else {
    windowHandoffKeys.delete(id);
  }
};

/** @param {number} webContentsId @param {RepositoryState} state */
const storeResolvedRepositoryState = (webContentsId, state) => {
  windowRepositories.set(webContentsId, state.root);
  const browserWindow = BrowserWindow.getAllWindows().find(
    (window) => window.webContents.id === webContentsId,
  );
  if (browserWindow && !browserWindow.isDestroyed()) {
    browserWindow.setTitle(getRepositoryWindowTitle(state));
  }
  const launchOptions = windowLaunchOptions.get(webContentsId);
  if (launchOptions) {
    windowLaunchOptions.set(webContentsId, {
      ...launchOptions,
      source: state.source,
    });
  }
  const identity = getWindowIdentityForRepositoryState(state);
  if (identity) {
    windowIdentities.set(webContentsId, identity);
  }
};

/** @param {number} webContentsId */
const clearMarkdownDocumentWatchers = (webContentsId) => {
  const watchers = markdownDocumentWatchers.get(webContentsId);
  if (!watchers) {
    return;
  }
  for (const close of watchers.values()) {
    close();
  }
  markdownDocumentWatchers.delete(webContentsId);
};

/**
 * @param {import('electron').WebContents} webContents
 * @param {{kind: 'repository'; path: string}} request
 */
const ensureMarkdownDocumentWatcher = (webContents, request) => {
  const webContentsId = webContents.id;
  const resolved = resolveMarkdownPath(request, getMarkdownDocumentContext(webContentsId));
  const watchers = markdownDocumentWatchers.get(webContentsId) ?? new Map();
  if (watchers.has(resolved.id)) {
    return;
  }

  watchers.set(
    resolved.id,
    watchMarkdownDocument({
      onChange: (document) => {
        if (!webContents.isDestroyed()) {
          webContents.send('codiff:markdownDocumentChanged', {
            deleted: false,
            document,
            id: document.id,
          });
        }
      },
      onDelete: (id) => {
        if (!webContents.isDestroyed()) {
          webContents.send('codiff:markdownDocumentChanged', { deleted: true, id });
        }
      },
      resolved,
    }),
  );
  markdownDocumentWatchers.set(webContentsId, watchers);
};

/** @param {number} webContentsId */
const getWindowConfig = (webContentsId) => ({
  ...config,
  codeTheme: codeThemes[nativeTheme.shouldUseDarkColors ? 'dark' : 'light'],
  settings: { ...config.settings, agentBackend: resolveWindowAgent(webContentsId).id },
});

const sendConfigChanged = () => {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      window.webContents.send('codiff:configChanged', getWindowConfig(window.webContents.id));
    }
  }
};

/** @param {CodiffConfig['settings']} current @param {Partial<CodiffConfig['settings']>} [changes] */
const normalizeSettings = (current, changes = {}) => {
  const settings = { ...current, ...changes };
  for (const { modelSettingKey, normalizeModel } of listAgents()) {
    settings[modelSettingKey] = normalizeModel(
      changes[modelSettingKey] ?? current[modelSettingKey],
    );
  }
  settings.agentBackend = normalizeAgentBackend(changes.agentBackend ?? current.agentBackend);
  const effort = changes.agyReasoningEffort ?? current.agyReasoningEffort;
  settings.agyReasoningEffort = typeof effort === 'string' ? effort.trim() : '';
  settings.codeFontFamily = normalizeCodeFontFamily(
    changes.codeFontFamily ?? current.codeFontFamily,
  );
  settings.codeFontSize = normalizeCodeFontSize(changes.codeFontSize ?? current.codeFontSize);
  settings.diffView = normalizeDiffView(changes.diffView ?? current.diffView);
  return settings;
};

/** @param {{settings?: Partial<CodiffConfig['settings']>, keymap?: Partial<CodiffConfig['keymap']>}} nextConfig */
const updateConfig = (nextConfig, saveInterface = false) => {
  config = {
    keymap: { ...config.keymap, ...nextConfig.keymap },
    settings: normalizeSettings(config.settings, nextConfig.settings),
  };
  nativeTheme.themeSource = config.settings.theme;
  writeConfig(config, { saveInterface });
  refreshInstalledAgentFiles();
  sendConfigChanged();
  Menu.setApplicationMenu(buildApplicationMenu());
};

const ensureActiveAgentModelsLoaded = () => {
  const agent = getActiveAgent();
  if (agent.id === 'agy') void getAgyCatalog(agent.agyExecutablePath).load();
  if (agent.id === 'codex') void loadCodexModels();
  if (agent.id === 'pi') void piCatalog.load();
};

const refreshActiveAgentMenu = () => {
  Menu.setApplicationMenu(buildApplicationMenu());
  if (initialModelDiscoveryScheduled) {
    ensureActiveAgentModelsLoaded();
  }
};

/**
 * @param {import('../core/config/types.ts').CodiffAgentBackend} previous
 * @param {import('../core/config/types.ts').CodiffAgentBackend} next
 * @param {number} [clearOverrideId]
 */
const updateWindowAgentPreferences = (previous, next, clearOverrideId) => {
  for (const [id, launchOptions] of windowLaunchOptions) {
    windowLaunchOptions.set(
      id,
      applyAgentPreference(launchOptions, previous, next, id === clearOverrideId),
    );
  }
};

/** @param {import('../core/config/types.ts').CodiffAgentBackend} backend */
const selectAgentBackend = (backend) => {
  // An explicit selection wins even if the user picks the provisional default.
  const wasDetecting = Boolean(initialAgentDetection);
  initialAgentDetection = undefined;
  const agentBackend = normalizeAgentBackend(backend);
  const id = BrowserWindow.getFocusedWindow()?.webContents.id;
  const clearedWindowOverride = id != null && windowLaunchOptions.get(id)?.agentBackend;
  updateWindowAgentPreferences(config.settings.agentBackend, agentBackend, id);

  if (wasDetecting || config.settings.agentBackend !== agentBackend) {
    updateConfig({ settings: { ...config.settings, agentBackend } });
    if (wasDetecting) finishInitialAgentDetection();
  } else if (clearedWindowOverride) {
    sendConfigChanged();
    Menu.setApplicationMenu(buildApplicationMenu());
  } else {
    return;
  }

  ensureActiveAgentModelsLoaded();
};

/** @param {import('./agent.cjs').Agent} agent */
const getDiscoveredModelsForAgent = (agent) =>
  agent.id === 'codex'
    ? codexModels
    : agent.id === 'agy'
      ? resolveAgyCatalogWithDefault(getAgyCatalog(agent.agyExecutablePath).models)
      : agent.id === 'pi'
        ? piCatalog.models
        : undefined;

/** @param {import('./agent.cjs').Agent} agent @param {string} model */
const selectAgentModel = (agent, model) => {
  const normalized = agent.normalizeModel(model);
  if (config.settings[agent.modelSettingKey] === normalized) {
    return;
  }

  const effortSettingKey = agent.reasoningEffortSettingKey;
  const discoveredModels = getDiscoveredModelsForAgent(agent);
  const modelInfo = findAgentModelInfo(agent, discoveredModels, normalized);
  const nextEffort = effortSettingKey
    ? resolveModelSelectionReasoningEffort({
        modelInfo,
        selectedEffort: config.settings[effortSettingKey],
      })
    : undefined;
  updateConfig({
    settings: {
      ...config.settings,
      [agent.modelSettingKey]: normalized,
      ...(effortSettingKey && nextEffort !== config.settings[effortSettingKey]
        ? { [effortSettingKey]: nextEffort }
        : {}),
    },
  });
};

/** @param {import('./agent.cjs').Agent} agent */
const getAgentOptions = (agent) => {
  const effortKey = agent.reasoningEffortSettingKey;
  const model = config.settings[agent.modelSettingKey];
  let reasoningEffort = effortKey ? config.settings[effortKey] : undefined;
  if (agent.id === 'agy' && model === DEFAULT_AGY_MODEL && config.settings.agyReasoningEffort) {
    const modelInfo = findAgentModelInfo(agent, getDiscoveredModelsForAgent(agent), model);
    reasoningEffort = resolveModelSelectionReasoningEffort({
      modelInfo,
      selectedEffort: config.settings.agyReasoningEffort,
    });
    if (!reasoningEffort && !agent.agyExecutablePath) {
      updateConfig({ settings: { ...config.settings, agyReasoningEffort: '' } });
    }
  }
  const originalEffort = effortKey ? config.settings[effortKey] : undefined;
  return {
    fallbackModel: agent.fallbackModel,
    model,
    reasoningEffort: reasoningEffort || undefined,
    /** @param {string} fallbackModel @param {string} originalModel @param {string} [fallbackEffort] */
    onModelFallback: async (fallbackModel, originalModel, fallbackEffort) => {
      if (
        !agent.agyExecutablePath &&
        config.settings[agent.modelSettingKey] === originalModel &&
        (!effortKey || config.settings[effortKey] === originalEffort)
      ) {
        updateConfig({
          settings: {
            ...config.settings,
            [agent.modelSettingKey]: fallbackModel,
            ...(effortKey && fallbackEffort !== undefined ? { [effortKey]: fallbackEffort } : {}),
          },
        });
      }
    },
  };
};

/** @param {CodiffTheme} theme */
const updateTheme = (theme) => {
  updateConfig({ settings: { ...config.settings, theme } });
};

/** @param {number} size */
const setCodeFontSize = (size) => {
  const codeFontSize = normalizeCodeFontSize(size);
  if (config.settings.codeFontSize === codeFontSize) {
    return;
  }

  updateConfig({ settings: { ...config.settings, codeFontSize } });
};

const increaseCodeFontSize = () => {
  setCodeFontSize(config.settings.codeFontSize + 1);
};

const decreaseCodeFontSize = () => {
  setCodeFontSize(config.settings.codeFontSize - 1);
};

const resetCodeFontSize = () => {
  setCodeFontSize(13);
};

/** @param {string} repositoryPath */
const rememberLastRepositoryPath = (repositoryPath) => {
  if (config.settings.lastRepositoryPath === repositoryPath) {
    return;
  }

  config = {
    ...config,
    settings: {
      ...config.settings,
      lastRepositoryPath: repositoryPath,
    },
  };
  writeConfig(config);
};

/**
 * @param {string} repositoryRoot
 * @param {Iterable<string>} [exactPaths]
 * @param {Iterable<string>} [knownDirtyPaths]
 */
const readSafeRepositoryWatcherSnapshot = async (
  repositoryRoot,
  exactPaths = [],
  knownDirtyPaths = [],
) => {
  try {
    return await readRepositoryWatcherSnapshot(repositoryRoot, exactPaths, knownDirtyPaths);
  } catch (error) {
    return {
      head: `error:${error instanceof Error ? error.message : String(error)}`,
      pathSignatures: {},
      pathVersions: {},
      root: repositoryRoot,
      signature: `error:${error instanceof Error ? error.message : String(error)}`,
    };
  }
};

const repositoryWatcherCoordinator = createRepositoryWatcherCoordinator({
  readSnapshot: readSafeRepositoryWatcherSnapshot,
});

/** @param {number} webContentsId @param {string} repositoryPath */
const resetRepositoryWatcher = (webContentsId, repositoryPath) =>
  repositoryWatcherCoordinator.reset(webContentsId, repositoryPath);

/**
 * @param {number} webContentsId
 * @param {string} path
 */
const beginRepositorySelfWrite = (webContentsId, path) =>
  repositoryWatcherCoordinator.beginWrite(webContentsId, path);

/** @param {{generation: number; path: string; root: string} | null} token @param {string | null} version */
const finishRepositorySelfWrite = (token, version) =>
  repositoryWatcherCoordinator.finishWrite(token, version);

/** @param {import('electron').BrowserWindow} browserWindow @param {string} repositoryPath */
const startRepositoryWatcher = (browserWindow, repositoryPath) => {
  const webContentsId = browserWindow.webContents.id;
  void repositoryWatcherCoordinator.attach({
    getState: () => ({
      focused: !browserWindow.isDestroyed() && browserWindow.isFocused(),
      visible:
        !browserWindow.isDestroyed() && browserWindow.isVisible() && !browserWindow.isMinimized(),
    }),
    id: webContentsId,
    notify: (root) => {
      if (!browserWindow.isDestroyed()) {
        browserWindow.webContents.send('codiff:repositoryChanged', { root });
      }
    },
    root: repositoryPath,
  });
};

/** @param {import('electron').BaseWindow | undefined} browserWindow @param {string} [defaultPath] */
const selectRepositoryFolder = async (browserWindow, defaultPath) => {
  const options = {
    defaultPath,
    properties: /** @type {Array<'openDirectory'>} */ (['openDirectory']),
  };
  const result = browserWindow
    ? await dialog.showOpenDialog(browserWindow, options)
    : await dialog.showOpenDialog(options);

  return result.canceled ? undefined : result.filePaths[0];
};

/** @param {import('electron').BaseWindow | undefined} browserWindow */
const openRepositoryFolder = async (browserWindow) => {
  const folder = await selectRepositoryFolder(browserWindow);
  if (folder) {
    focusOrCreateWindow(folder, { repositoryPathProvided: true, walkthrough: false });
  }
};

/** @returns {Array<import('electron').MenuItemConstructorOptions>} */
const buildAgentSubmenu = () => {
  const activeAgentId = getActiveAgent().id;
  return listAgents().map((agent) => ({
    checked: activeAgentId === agent.id,
    click: () => selectAgentBackend(agent.id),
    label: agent.label,
    type: 'radio',
  }));
};

/** @returns {Array<import('electron').MenuItemConstructorOptions>} */
const buildModelSubmenu = () => {
  const agent = getActiveAgent();
  const selectedModel = config.settings[agent.modelSettingKey];
  const models = getDiscoveredModelsForAgent(agent);
  const catalog =
    agent.id === 'agy'
      ? getAgyCatalog(agent.agyExecutablePath)
      : agent.id === 'pi'
        ? piCatalog
        : undefined;
  const onRetryModelDiscovery =
    catalog && (models?.length ?? 0) <= agent.models.length
      ? () => void catalog.load({ retry: true })
      : undefined;
  return buildAgentModelMenu({
    agent,
    models,
    modelDiscoveryDiagnostic: agent.id === 'agy' ? catalog?.diagnostic : undefined,
    onRetryModelDiscovery,
    onSelectModel: (model) => selectAgentModel(agent, model),
    selectedModel,
  });
};

const refreshModelMenu = () => {
  if (!modelDiscoveryAbort.signal.aborted) Menu.setApplicationMenu(buildApplicationMenu());
};

/** @param {string} executablePath */
const createAgyCatalog = (executablePath) =>
  createModelCatalog({
    name: 'Antigravity',
    defaults: AGY_MODELS,
    onChange: refreshModelMenu,
    readModels: () =>
      readAgyModels({ agyExecutablePath: executablePath, signal: modelDiscoveryAbort.signal }),
  });

/** @param {string} [executablePath] */
const getAgyCatalog = (executablePath = '') => {
  let catalog = agyCatalogs.get(executablePath);
  if (!catalog) {
    catalog = createAgyCatalog(executablePath);
    agyCatalogs.set(executablePath, catalog);
  }
  return catalog;
};

const loadCodexModels = () => {
  codexModelDiscovery ??= readCodexModels({ signal: modelDiscoveryAbort.signal })
    .then((models) => {
      if (models.length && !modelDiscoveryAbort.signal.aborted) {
        codexModels = models;
        Menu.setApplicationMenu(buildApplicationMenu());
      }
    })
    .catch(() => {
      codexModelDiscovery = undefined;
    });
  return codexModelDiscovery;
};

const piCatalog = createModelCatalog({
  name: 'Pi',
  defaults: PI_MODELS,
  onChange: refreshModelMenu,
  readModels: () => readPiModels({ signal: modelDiscoveryAbort.signal }),
});

/** @returns {import('electron').MenuItemConstructorOptions | null} */
const getReasoningEffortMenuItem = () => {
  const agent = getActiveAgent();
  const effortSettingKey = agent.reasoningEffortSettingKey;
  if (!effortSettingKey) {
    return null;
  }

  return buildAgentReasoningEffortMenuItem({
    agent,
    models: getDiscoveredModelsForAgent(agent),
    onSelectEffort: (effort) =>
      updateConfig({ settings: { ...config.settings, [effortSettingKey]: effort } }),
    selectedEffort: config.settings[effortSettingKey],
    selectedModel: config.settings[agent.modelSettingKey],
  });
};

const getInstallSkillMenuItem = () =>
  buildInstallSkillMenuItem(
    (skill, browserWindow) => void skillInstallers.get(skill.id)?.install(browserWindow),
  );

/**
 * Native menus live in the main process, so this event lets the renderer own
 * the actual source dialog and reuse it with the command palette.
 * @param {import('electron').BrowserWindow | undefined} browserWindow
 * @param {import('../core/types.ts').OpenReviewSourceKind} kind
 */
const requestOpenReviewSource = (browserWindow, kind) => {
  if (browserWindow instanceof BrowserWindow && !browserWindow.isDestroyed()) {
    browserWindow.webContents.send('codiff:openReviewSource', kind);
  }
};
/** @returns {import('electron').Menu} */
const buildApplicationMenu = () => {
  const reasoningEffortMenuItem = getReasoningEffortMenuItem();
  return Menu.buildFromTemplate(
    /** @type {Array<import('electron').MenuItemConstructorOptions>} */ ([
      ...(process.platform === 'darwin'
        ? [
            {
              label: 'Codiff',
              submenu: [
                { role: 'about' },
                {
                  click: () => {
                    void checkForUpdatesFromMenu();
                  },
                  label: 'Check for Updates…',
                },
                { type: 'separator' },
                {
                  click: (_menuItem, browserWindow) =>
                    requestOpenReviewSource(browserWindow, 'pull-request'),
                  label: 'Open PR',
                },
                {
                  click: (_menuItem, browserWindow) =>
                    requestOpenReviewSource(browserWindow, 'commit'),
                  label: 'Open Commit',
                },
                {
                  click: (_menuItem, browserWindow) =>
                    requestOpenReviewSource(browserWindow, 'branch'),
                  label: 'Open Branch',
                },
                { type: 'separator' },
                {
                  label: 'Agent',
                  submenu: buildAgentSubmenu(),
                },
                {
                  label: 'Model',
                  submenu: buildModelSubmenu(),
                },
                ...(reasoningEffortMenuItem ? [reasoningEffortMenuItem] : []),
                { type: 'separator' },
                {
                  click: () => {
                    void openConfigFile();
                  },
                  label: 'Open Config File...',
                },
                { type: 'separator' },
                {
                  click:
                    /** @type {NonNullable<import('electron').MenuItemConstructorOptions['click']>} */ (
                      (_menuItem, browserWindow) => installTerminalHelper(browserWindow)
                    ),
                  label: 'Install Terminal Helper',
                },
                getInstallSkillMenuItem(),
                { type: 'separator' },
                { role: 'hide' },
                { role: 'hideOthers' },
                { role: 'unhide' },
                { type: 'separator' },
                { role: 'quit' },
              ],
            },
          ]
        : []),
      {
        label: 'File',
        submenu: [
          ...(process.platform === 'darwin'
            ? []
            : [
                {
                  label: 'Agent',
                  submenu: buildAgentSubmenu(),
                },
                {
                  label: 'Model',
                  submenu: buildModelSubmenu(),
                },
                ...(reasoningEffortMenuItem ? [reasoningEffortMenuItem] : []),
                { type: 'separator' },
                {
                  click: () => {
                    void openConfigFile();
                  },
                  label: 'Open Config File...',
                },
                { type: 'separator' },
                {
                  click:
                    /** @type {NonNullable<import('electron').MenuItemConstructorOptions['click']>} */ (
                      (_menuItem, browserWindow) => installTerminalHelper(browserWindow)
                    ),
                  label: 'Install Terminal Helper',
                },
                getInstallSkillMenuItem(),
                { type: 'separator' },
              ]),
          {
            accelerator: 'CommandOrControl+O',
            click: (_menuItem, browserWindow) => openRepositoryFolder(browserWindow),
            label: 'Open Folder...',
          },
          { type: 'separator' },
          process.platform === 'darwin' ? { role: 'close' } : { role: 'quit' },
        ],
      },
      {
        label: 'Edit',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'pasteAndMatchStyle' },
          { role: 'delete' },
          { role: 'selectAll' },
          { type: 'separator' },
          {
            accelerator: 'CommandOrControl+F',
            click: (_menuItem, browserWindow) => {
              if (browserWindow instanceof BrowserWindow) {
                browserWindow.webContents.send('codiff:findInDiffs');
              }
            },
            label: 'Find in Diffs',
          },
        ],
      },
      {
        label: 'View',
        submenu: [
          {
            label: 'Diff',
            submenu: [
              {
                checked: config.settings.diffStyle === 'split',
                click: () => {
                  updateConfig({
                    settings: { ...config.settings, diffStyle: 'split' },
                  });
                },
                label: 'Split',
                type: 'radio',
              },
              {
                checked: config.settings.diffStyle === 'unified',
                click: () => {
                  updateConfig({
                    settings: { ...config.settings, diffStyle: 'unified' },
                  });
                },
                label: 'Unified',
                type: 'radio',
              },
              { type: 'separator' },
              {
                checked: config.settings.diffView === 'new',
                click: () => {
                  updateConfig({
                    settings: { ...config.settings, diffView: 'new' },
                  });
                },
                label: 'New Diff View',
                type: 'radio',
              },
              {
                checked: config.settings.diffView === 'classic',
                click: () => {
                  updateConfig({
                    settings: { ...config.settings, diffView: 'classic' },
                  });
                },
                label: 'Classic Diff View',
                type: 'radio',
              },
              { type: 'separator' },
              {
                checked: config.settings.wordWrap,
                click: (menuItem) => {
                  updateConfig({
                    settings: { ...config.settings, wordWrap: menuItem.checked },
                  });
                },
                label: 'Word Wrap',
                type: 'checkbox',
              },
              {
                checked: config.settings.showWhitespace,
                click: (menuItem) => {
                  updateConfig({
                    settings: { ...config.settings, showWhitespace: menuItem.checked },
                  });
                },
                label: 'Show Whitespace',
                type: 'checkbox',
              },
              {
                checked: config.settings.expandUnchanged,
                click: (menuItem) => {
                  updateConfig({
                    settings: { ...config.settings, expandUnchanged: menuItem.checked },
                  });
                },
                label: 'Expand Unchanged Lines',
                type: 'checkbox',
              },
              { type: 'separator' },
              {
                label: 'Font Size',
                submenu: [
                  {
                    accelerator: process.platform === 'darwin' ? 'Command+Plus' : 'Control+Plus',
                    click: increaseCodeFontSize,
                    label: 'Increase',
                  },
                  {
                    accelerator: 'CommandOrControl+-',
                    click: decreaseCodeFontSize,
                    label: 'Decrease',
                  },
                  {
                    accelerator: 'CommandOrControl+0',
                    click: resetCodeFontSize,
                    label: 'Reset',
                  },
                ],
              },
            ],
          },
          {
            label: 'Comments',
            submenu: [
              {
                checked: config.settings.showOutdated,
                click: (menuItem) => {
                  updateConfig({
                    settings: { ...config.settings, showOutdated: menuItem.checked },
                  });
                },
                label: 'Show Outdated Comments',
                type: 'checkbox',
              },
              {
                checked: config.settings.copyCommentsOnClose,
                click: (menuItem) => {
                  updateConfig({
                    settings: { ...config.settings, copyCommentsOnClose: menuItem.checked },
                  });
                },
                label: 'Copy Comments on Close',
                type: 'checkbox',
              },
            ],
          },
          {
            label: 'Theme',
            submenu: [
              {
                checked: config.settings.theme === 'system',
                click: () => updateTheme('system'),
                label: 'Match System',
                type: 'radio',
              },
              {
                checked: config.settings.theme === 'light',
                click: () => updateTheme('light'),
                label: 'Light',
                type: 'radio',
              },
              {
                checked: config.settings.theme === 'dark',
                click: () => updateTheme('dark'),
                label: 'Dark',
                type: 'radio',
              },
            ],
          },
          { type: 'separator' },
          { role: 'togglefullscreen' },
          {
            // In-place refresh handled by the renderer; the window itself is
            // only reloaded via Force Reload below.
            accelerator: 'CommandOrControl+R',
            click: (_menuItem, browserWindow) => {
              if (browserWindow instanceof BrowserWindow) {
                browserWindow.webContents.send('codiff:refreshRequest');
              }
            },
            label: 'Refresh Changes',
          },
          { role: 'forceReload' },
          {
            accelerator: 'CommandOrControl+Alt+J',
            click: (_menuItem, browserWindow) => {
              if (browserWindow instanceof BrowserWindow) {
                browserWindow.webContents.toggleDevTools();
              }
            },
            label: 'Toggle Developer Tools',
          },
        ],
      },
    ]),
  );
};

let copyingPendingCommentsBeforeQuit = false;
let quitting = false;
let quitAfterCopyingPendingComments = false;

ipcMain.on(
  'codiff:copyPendingCommentsResult',
  pendingCommentsClipboardController.handleCopyPendingCommentsResult,
);

/**
 * @param {string} repositoryPath
 * @param {CodiffLaunchOptions} [launchOptions]
 * @param {WindowIdentity | null} [identity]
 * @param {Promise<RepositoryState>} [preloadedRepositoryState]
 * @returns {import('electron').BrowserWindow}
 */
const createWindow = (
  repositoryPath,
  launchOptions = { repositoryPathProvided: true, walkthrough: false },
  identity = null,
  preloadedRepositoryState = undefined,
) => {
  const savedState = readWindowState();
  const validatedState = savedState
    ? validateWindowStateOnScreen(savedState, screen.getAllDisplays())
    : null;

  const display = screen.getPrimaryDisplay();
  const { height, width } = display.workAreaSize;
  const useMacVibrancy = process.platform === 'darwin';
  const useStartupOpacity = process.platform === 'darwin' || process.platform === 'win32';
  const window = new BrowserWindow({
    autoHideMenuBar: process.platform !== 'linux',
    backgroundColor: useMacVibrancy
      ? '#00000000'
      : nativeTheme.shouldUseDarkColors
        ? '#141414'
        : '#ffffff',
    height: validatedState?.height ?? Math.max(720, Math.floor(height * 0.86)),
    minHeight: MIN_WINDOW_HEIGHT,
    minWidth: MIN_WINDOW_WIDTH,
    opacity: useStartupOpacity ? 0 : 1,
    show: false,
    titleBarStyle: useMacVibrancy ? 'hiddenInset' : 'default',
    ...(useMacVibrancy
      ? {
          trafficLightPosition: { x: 12, y: 12 },
          transparent: true,
          vibrancy: 'under-window',
          visualEffectState: 'followWindow',
        }
      : {}),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: join(__dirname, 'preload.cjs'),
    },
    width: validatedState?.width ?? Math.max(1120, Math.floor(width * 0.86)),
    ...(validatedState ? { x: validatedState.x, y: validatedState.y } : { center: true }),
  });

  if (validatedState?.isMaximized) {
    window.maximize();
  }
  if (validatedState?.isFullScreen) {
    window.setFullScreen(true);
  }

  attachExternalLinkHandling(window.webContents, (url) => shell.openExternal(url));

  const webContentsId = window.webContents.id;
  windowRevealControllers.set(
    webContentsId,
    createWindowRevealController(window, useStartupOpacity),
  );
  openWindows.add(window);
  if (identity) {
    windowIdentities.set(webContentsId, identity);
  }
  windowRepositories.set(webContentsId, identity?.repositoryRoot || repositoryPath);
  windowLaunchOptions.set(webContentsId, launchOptions);
  const initialRepositoryStatePromise =
    preloadedRepositoryState || readInitialRepositoryStateWithConfig(repositoryPath, launchOptions);
  const initialRepositoryState = initialRepositoryStatePromise.then((state) => {
    if (!window.isDestroyed()) {
      storeResolvedRepositoryState(webContentsId, state);
    }
    return state;
  });
  initialRepositoryState.catch(() => {});
  setInitialRepositoryState(webContentsId, launchOptions, initialRepositoryState);
  if (
    !launchOptions.source ||
    launchOptions.source.type === 'branch' ||
    launchOptions.source.type === 'branch-working-tree'
  ) {
    void initialRepositoryState
      .then((state) => {
        if (
          (state.source.type === 'working-tree' || state.source.type === 'branch-working-tree') &&
          !window.isDestroyed()
        ) {
          startRepositoryWatcher(window, state.root);
        }
      })
      .catch(() => {});
  }
  window.on('blur', () => repositoryWatcherCoordinator.visibilityChanged(webContentsId));
  window.on('enter-full-screen', () => {
    window.webContents.send('codiff:windowFullScreenChanged', true);
  });
  window.on('focus', () => {
    repositoryWatcherCoordinator.focus(webContentsId);
    refreshActiveAgentMenu();
  });
  window.on('hide', () => repositoryWatcherCoordinator.visibilityChanged(webContentsId));
  window.on('leave-full-screen', () => {
    window.webContents.send('codiff:windowFullScreenChanged', false);
  });
  window.on('minimize', () => repositoryWatcherCoordinator.visibilityChanged(webContentsId));
  window.on('restore', () => repositoryWatcherCoordinator.focus(webContentsId));
  window.on('show', () => repositoryWatcherCoordinator.focus(webContentsId));
  let allowClose = false;
  let copyingPendingCommentsBeforeClose = false;
  window.webContents.on('will-prevent-unload', (event) => {
    const response = dialog.showMessageBoxSync(window, {
      buttons: ['Keep Editing', 'Close Anyway'],
      cancelId: 0,
      defaultId: 0,
      message: 'Close before saving finishes?',
      detail: 'Some edits have not reached disk yet. Already auto-saved edits will be kept.',
      type: 'warning',
    });
    // Electron uses preventDefault here to allow the otherwise blocked unload.
    if (response === 1) {
      event.preventDefault();
    }
  });
  window.on('close', (event) => {
    try {
      const normalBounds = window.getNormalBounds();
      writeWindowState({
        height: normalBounds.height,
        isFullScreen: window.isFullScreen(),
        isMaximized: window.isMaximized(),
        width: normalBounds.width,
        x: normalBounds.x,
        y: normalBounds.y,
      });
    } catch {}

    if (allowClose || quitting || !config.settings.copyCommentsOnClose) {
      return;
    }

    event.preventDefault();
    if (copyingPendingCommentsBeforeClose) {
      return;
    }

    copyingPendingCommentsBeforeClose = true;
    pendingCommentsClipboardController.copyPendingCommentsToClipboard([window]).finally(() => {
      allowClose = true;
      if (!window.isDestroyed()) {
        window.close();
      }
    });
  });
  window.on('closed', () => {
    openWindows.delete(window);
    if (!openWindows.size) closeInboxWatcher();
    inboxCheckouts.delete(webContentsId);
    definitionSearchCoordinator.cancel(webContentsId);
    repositoryWatcherCoordinator.detach(webContentsId);
    clearMarkdownDocumentWatchers(webContentsId);
    windowIdentities.delete(webContentsId);
    windowRevealControllers.delete(webContentsId);
    windowInitialRepositoryStates.delete(webContentsId);
    walkthroughLaunchController.clear(webContentsId);
    walkthroughProgressGenerations.delete(webContentsId);
    windowRepositories.delete(webContentsId);
    windowDraftScopes.delete(webContentsId);
    windowRepositoryRequests.delete(webContentsId);
    windowLaunchOptions.delete(webContentsId);
    windowHandoffKeys.delete(webContentsId);
    if (!quitting) {
      Menu.setApplicationMenu(buildApplicationMenu());
    }
  });
  window.webContents.on('render-process-gone', () => {
    definitionSearchCoordinator.cancel(webContentsId);
  });
  window.webContents.on('did-finish-load', () => {
    // The renderer's static HTML title can replace the title set while repository state loads.
    // Reapply the resolved title after every navigation so the native window list stays useful.
    void restoreRepositoryWindowTitleAfterLoad(window, initialRepositoryState).catch(() => {});
  });

  // Warm the shared SQLite watcher while Chromium loads the renderer. The
  // renderer still checks data_version and shares the in-flight read.
  void listInbox().catch(() => {});
  const rendererURL = process.env.ELECTRON_RENDERER_URL;
  if (rendererURL) {
    window.loadURL(rendererURL);
  } else {
    window.loadURL(pathToFileURL(join(root, 'dist/index.html')).toString());
  }
  return window;
};

/** @param {import('electron').BrowserWindow} window */
const focusWindow = (window) => {
  if (windowRevealControllers.get(window.webContents.id)?.isPending()) {
    return;
  }
  if (window.isMinimized()) {
    window.restore();
  }

  if (!window.isVisible()) {
    window.show();
  }

  if (process.platform === 'darwin') {
    app.focus({ steal: true });
  }
  window.focus();
};

/** @param {number} webContentsId */
const getWalkthroughShareContext = async (webContentsId) => {
  const repositoryPath = windowRepositories.get(webContentsId) || getLaunchPath();
  const uploader = await readGitIdentity(repositoryPath);

  return {
    target: resolveWalkthroughShareTarget({
      email: uploader.email,
      overrideUrl: process.env.CODIFF_SHARE_SERVER_URL,
    }),
    uploader,
  };
};

/**
 * @param {Promise<{target: {authenticated: boolean; internal: boolean; serviceUrl: string} | null; uploader: {email?: string; name?: string}}> | {target: {authenticated: boolean; internal: boolean; serviceUrl: string} | null; uploader: {email?: string; name?: string}}} context
 * @param {Record<string, unknown>} snapshot
 */
const shareSnapshot = async (context, snapshot) => {
  /** @type {ReturnType<typeof createCloudflareAccessClient> | null} */
  let accessClient = null;
  try {
    const { target, uploader } = await context;
    if (!target) {
      return {
        reason: 'Sharing is not available for this user.',
        status: /** @type {const} */ ('failed'),
      };
    }
    if (target.authenticated) {
      accessClient = createCloudflareAccessClient({
        serviceUrl: target.serviceUrl,
      });
    }
    const url = await uploadSharedSnapshot({
      authenticate: accessClient?.authenticate,
      fetchImpl: accessClient?.fetch,
      openExternal: (url) => shell.openExternal(url),
      serviceUrl: target.serviceUrl,
      snapshot: {
        ...snapshot,
        codiffVersion: app.getVersion(),
        exportedAt: new Date().toISOString(),
      },
      uploader: target.internal ? uploader : undefined,
    });
    clipboard.writeText(url);
    return { status: /** @type {const} */ ('uploaded'), url };
  } catch (error) {
    return {
      reason: error instanceof Error ? error.message : String(error),
      status: /** @type {const} */ ('failed'),
    };
  } finally {
    accessClient?.clear();
  }
};

let firstRangeWindowReady = Promise.resolve();

/**
 * @param {string} repositoryPath
 * @param {CodiffLaunchOptions} [launchOptions]
 * @param {Promise<RepositoryState>} [preloadedRepositoryState]
 */
const focusOrCreateWindow = async (
  repositoryPath,
  launchOptions = { repositoryPathProvided: true, walkthrough: false },
  preloadedRepositoryState = undefined,
) => {
  if (launchOptions.inbox) {
    const target =
      BrowserWindow.getFocusedWindow() ?? [...openWindows].find((w) => !w.isDestroyed());
    if (target) {
      focusWindow(target);
      target.webContents.send('codiff:inboxOpen');
      return target;
    }
  }
  if (launchOptions.source?.type === 'range') {
    if (!openWindows.size) {
      // Open the first window while Git reads the range. A second launch can match it once loaded.
      const state =
        preloadedRepositoryState ??
        readInitialRepositoryStateWithConfig(repositoryPath, launchOptions);
      const window = createWindow(repositoryPath, launchOptions, null, state);
      firstRangeWindowReady = state.then(
        () => {},
        () => {},
      );
      return window;
    }
    await firstRangeWindowReady;
  }
  const identity =
    preloadedRepositoryState && launchOptions.source?.type === 'range'
      ? getWindowIdentityForRepositoryState(await preloadedRepositoryState)
      : await getWindowIdentity(repositoryPath, launchOptions);
  if (identity?.range) {
    launchOptions = { ...launchOptions, source: identity.range };
  }
  const matchedId = findMatchingWindowIdentity(identity, windowIdentities);
  const matchingWindow =
    matchedId == null
      ? null
      : BrowserWindow.getAllWindows().find((window) => window.webContents.id === matchedId);

  if (matchingWindow) {
    const matchingWebContentsId = matchingWindow.webContents.id;
    if (launchOptions.walkthrough || launchOptions.walkthroughFile) {
      walkthroughLaunchController.clear(matchingWebContentsId);
      windowRepositories.set(matchingWebContentsId, identity?.repositoryRoot || repositoryPath);
      windowLaunchOptions.set(matchingWebContentsId, launchOptions);
      setInitialRepositoryState(
        matchingWebContentsId,
        launchOptions,
        preloadedRepositoryState ||
          readInitialRepositoryStateWithConfig(repositoryPath, launchOptions),
      );
      if (identity) {
        windowIdentities.set(matchingWebContentsId, identity);
      }
      if (matchingWindow.isFocused()) {
        refreshActiveAgentMenu();
      }
      matchingWindow.reload();
    } else {
      const current = windowLaunchOptions.get(matchingWebContentsId) ?? launchOptions;
      const next = applyAgentLaunchOverride(current, launchOptions, config.settings.agentBackend);
      if (next !== current) {
        windowLaunchOptions.set(matchingWebContentsId, next);
        const sessionKey = resolveWindowAgent(matchingWebContentsId).sessionLaunchOptionKey;
        if (launchOptions[sessionKey] || launchOptions.walkthroughContext) {
          windowHandoffKeys.set(matchingWebContentsId, {
            ...windowHandoffKeys.get(matchingWebContentsId),
            session: Promise.resolve(getReviewHandoffKey(identity)),
          });
        }
        matchingWindow.webContents.send(
          'codiff:configChanged',
          getWindowConfig(matchingWebContentsId),
        );
        if (matchingWindow.isFocused()) refreshActiveAgentMenu();
      }
    }
    focusWindow(matchingWindow);
    return matchingWindow;
  }

  return createWindow(repositoryPath, launchOptions, identity, preloadedRepositoryState);
};

const walkthroughLaunchController = createWalkthroughLaunchController({
  hasWindows: () => BrowserWindow.getAllWindows().length > 0,
  openWindow: focusOrCreateWindow,
  quit: () => app.quit(),
  readRepositoryState: readInitialRepositoryStateWithConfig,
});

const INITIAL_UPDATE_CHECK_DELAY_MS = 10 * 1000;
const UPDATE_CHECK_TIMER_INTERVAL_MS = 4 * 60 * 60 * 1000;

/** @type {ReturnType<typeof createUpdater> | null} */
let updater = null;

/** @param {import('../core/types.ts').CodiffUpdateStatus} status */
const sendUpdateStatusChanged = (status) => {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send('codiff:updateStatusChanged', status);
    }
  }
};

const hasSquirrelUpdateExe = () =>
  process.platform === 'win32' && existsSync(join(dirname(process.execPath), '..', 'Update.exe'));

const detectLinuxPackageFlavor = () =>
  existsSync('/etc/debian_version')
    ? /** @type {const} */ ('deb')
    : existsSync('/etc/redhat-release')
      ? /** @type {const} */ ('rpm')
      : null;

const initUpdater = () => {
  updater = createUpdater({
    arch: process.arch,
    autoUpdater,
    currentVersion: app.getVersion(),
    downloadDirectory: app.getPath('downloads'),
    isPackaged: app.isPackaged,
    linuxFlavor: process.platform === 'linux' ? detectLinuxPackageFlavor() : null,
    onStatusChange: sendUpdateStatusChanged,
    openExternal: (url) => shell.openExternal(url),
    openPath: (path) => shell.openPath(path),
    platform: process.platform,
    strategy: resolveUpdateStrategy({
      hasSquirrelUpdateExe: hasSquirrelUpdateExe(),
      platform: process.platform,
    }),
    updatesEnabled: config.settings.checkForUpdates,
  });
};

const runScheduledUpdateCheck = () => {
  if (updater && config.settings.checkForUpdates) {
    void updater.checkForUpdates().catch(() => {});
  }
};

const checkForUpdatesFromMenu = async () => {
  if (!updater) {
    return;
  }

  try {
    const status = await updater.checkForUpdates({ force: true });
    if (status.phase === 'idle') {
      void dialog.showMessageBox({
        message: `Codiff ${app.getVersion()} is up to date.`,
        type: 'info',
      });
    }
  } catch (error) {
    void dialog.showMessageBox({
      message: `Checking for updates failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
      type: 'error',
    });
  }
};

// The first link can arrive before Electron is ready on macOS, or in argv
// on Linux and Windows. Never parse a protocol invocation as a CLI command.
const initialLink = reviewLinkArgument(process.argv);
const initialLaunchOptions = squirrelStartup
  ? undefined
  : initialLink
    ? { repositoryPathProvided: false, walkthrough: false }
    : takeLaunchOptions();
const lock =
  initialLaunchOptions &&
  app.requestSingleInstanceLock({
    launchOptions: initialLaunchOptions,
    repositoryPath: initialLink ? process.cwd() : getLaunchPath(),
  });

if (!initialLaunchOptions || !lock) {
  app.quit();
} else {
  app.setName('Codiff');

  /** @type {WeakMap<Electron.WebContents, NonNullable<ReturnType<typeof parseReviewLink>>>} */
  const pendingLinks = new WeakMap();
  // Keep the latest click until the renderer subscribes, including during reloads.
  ipcMain.on('codiff:takeReviewLink', ({ sender }) => {
    const link = pendingLinks.get(sender);
    if (link) {
      pendingLinks.delete(sender);
      sender.send('codiff:reviewLink', link);
    }
  });

  /** @param {string} address */
  async function openReviewLink(address) {
    const link = parseReviewLink(address);
    if (!link) {
      if (!openWindows.size) app.quit();
      return;
    }
    let target = BrowserWindow.getFocusedWindow() ?? [...openWindows].find((w) => !w.isDestroyed());
    if (!target) {
      // Resolve the checkout first so startup doesn't flash an unrelated working tree.
      const checkout = await inbox
        .run(inbox.binary(app.isPackaged), {
          clone: false,
          id: link.repo + '#' + link.number,
          verb: 'open',
        })
        .catch(() => undefined);
      if (quitting) return;
      if (checkout) {
        createWindow(checkout.path, {
          repositoryPathProvided: true,
          source: { provider: 'github', type: 'pull-request', url: link.url },
          walkthrough: false,
        });
        return;
      }
      // Let the normal Open diff flow offer a folder picker or explicit clone.
      target = createWindow(process.cwd(), { repositoryPathProvided: false, walkthrough: false });
    }
    focusWindow(target);
    pendingLinks.set(target.webContents, link);
    target.webContents.send('codiff:reviewLinkAvailable');
  }

  let startupLink = initialLink;
  let started = false;
  app.on('open-url', (event, address) => {
    event.preventDefault();
    if (!started) startupLink = address;
    else void startup.then(() => openReviewLink(address));
  });

  const startup = app.whenReady().then(async () => {
    if (process.platform === 'win32' && app.isPackaged) app.setAsDefaultProtocolClient('codiff');
    // A sleeping Mac can cross a snooze deadline without a write or visibility change.
    powerMonitor.on('resume', () => inboxWatcher?.check());
    migrateFromPreferences(app.getPath('userData'), normalizeOpenAIModel);
    config = readConfig();
    codeThemes = readCodeThemes(config.settings.codeTheme);
    nativeTheme.on('updated', () => {
      if (config.settings.theme === 'system' && (codeThemes.light || codeThemes.dark)) {
        sendConfigChanged();
      }
    });
    config.settings = normalizeSettings(config.settings);
    if (beginInitialAgentDetection(config)) {
      // Agent-dependent requests can wait for a login-shell lookup. Opening the diff can proceed.
      initialAgentDetection = detectInitialAgentBackend(
        undefined,
        initialLaunchOptions.agyExecutablePath,
      )
        .then((agentBackend) => {
          if (!initialAgentDetection || quitting) return;
          const latest = readConfig();
          if (latest.settings.agentBackend === config.settings.agentBackend) {
            updateConfig({ ...latest, settings: { ...latest.settings, agentBackend } });
          }
          finishInitialAgentDetection();
          initialAgentDetection = undefined;
          if (initialModelDiscoveryScheduled) ensureActiveAgentModelsLoaded();
        })
        .catch((error) => console.warn('Initial agent detection failed.', error));
    }
    refreshInstalledAgentFiles();
    nativeTheme.themeSource = config.settings.theme;
    Menu.setApplicationMenu(buildApplicationMenu());

    watchKeyboardLayout((layout) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) {
          window.webContents.send('codiff:keyboardLayoutChanged', layout);
        }
      }
    });

    initUpdater();
    setTimeout(runScheduledUpdateCheck, INITIAL_UPDATE_CHECK_DELAY_MS);
    setInterval(runScheduledUpdateCheck, UPDATE_CHECK_TIMER_INTERVAL_MS);

    started = true;
    const launchOptions = initialLaunchOptions;
    if (startupLink) {
      await openReviewLink(startupLink);
    } else {
      void walkthroughLaunchController.open(
        getInitialRepositoryPath(
          getLaunchPath(),
          launchOptions,
          config.settings.lastRepositoryPath,
        ),
        launchOptions,
      );
    }
    if (launchOptions.applyUpdate) {
      void updater?.applyLatest().catch(() => {});
    }

    // Model discovery starts a login shell and an agent process. Keep it out
    // of the initial review's CPU and disk work.
    setTimeout(() => {
      if (!quitting) {
        initialModelDiscoveryScheduled = true;
        ensureActiveAgentModelsLoaded();
      }
    }, 1000).unref();

    watchConfig((nextConfig) => {
      codeThemes = readCodeThemes(nextConfig.settings.codeTheme);
      const previousAgent = config.settings.agentBackend;
      config = { ...nextConfig, settings: normalizeSettings(nextConfig.settings) };
      if (initialAgentDetection && previousAgent !== config.settings.agentBackend) {
        initialAgentDetection = undefined;
        finishInitialAgentDetection();
      }
      updateWindowAgentPreferences(previousAgent, config.settings.agentBackend);
      updater?.setUpdatesEnabled(config.settings.checkForUpdates);
      refreshInstalledAgentFiles();
      nativeTheme.themeSource = config.settings.theme;
      sendConfigChanged();
      Menu.setApplicationMenu(buildApplicationMenu());
      if (previousAgent !== getActiveAgent().id) {
        ensureActiveAgentModelsLoaded();
      }
    });
  });

  app.on('second-instance', async (event, commandLine, workingDirectory, additionalData) => {
    await startup;
    const link = reviewLinkArgument(commandLine);
    if (link) {
      await openReviewLink(link);
      return;
    }
    const data = /** @type {SingleInstanceAdditionalData} */ (additionalData || {});
    const launchOptions =
      data.launchOptions || getCommandLineLaunchOptions(commandLine, workingDirectory);
    if (
      !launchOptions.agentBackend &&
      (launchOptions.agyExecutablePath || hasSessionHandoff(launchOptions))
    ) {
      await initialAgentDetection;
    }
    const launchPath = resolve(
      data.repositoryPath || getCommandLineRepositoryPath(commandLine) || workingDirectory,
    );
    void walkthroughLaunchController.open(
      getInitialRepositoryPath(launchPath, launchOptions, config.settings.lastRepositoryPath),
      launchOptions,
    );
    if (launchOptions.applyUpdate) {
      void updater?.applyLatest().catch(() => {});
    }
  });

  app.on('will-quit', () => {
    modelDiscoveryAbort.abort();
    closeInboxWatcher();
  });

  app.on('activate', async () => {
    await startup;
    if (BrowserWindow.getAllWindows().length === 0 && !walkthroughLaunchController.hasPending()) {
      const launchOptions = initialLaunchOptions;
      focusOrCreateWindow(
        getInitialRepositoryPath(
          getLaunchPath(),
          launchOptions,
          config.settings.lastRepositoryPath,
        ),
        launchOptions,
      );
    }
  });

  app.on('window-all-closed', () => {
    walkthroughLaunchController.quitIfIdle();
  });

  app.on('before-quit', (event) => {
    const windows = BrowserWindow.getAllWindows().filter(
      (window) => !window.isDestroyed() && !window.webContents.isDestroyed(),
    );

    if (config.settings.copyCommentsOnClose && !quitAfterCopyingPendingComments && windows.length) {
      event.preventDefault();
      if (copyingPendingCommentsBeforeQuit) {
        return;
      }

      copyingPendingCommentsBeforeQuit = true;
      void pendingCommentsClipboardController
        .copyPendingCommentsToClipboard(windows)
        .finally(() => {
          quitAfterCopyingPendingComments = true;
          quitting = true;
          app.quit();
        });
      return;
    }

    quitting = true;
  });
}

ipcMain.handle('codiff:getUpdateStatus', () =>
  updater ? updater.getStatus() : { currentVersion: app.getVersion(), phase: 'idle' },
);

ipcMain.handle('codiff:applyUpdate', () =>
  updater ? updater.applyUpdate() : { currentVersion: app.getVersion(), phase: 'idle' },
);

ipcMain.handle('codiff:dismissUpdate', () =>
  updater ? updater.dismissUpdate() : { currentVersion: app.getVersion(), phase: 'idle' },
);

ipcMain.handle('codiff:openReleasePage', () => {
  const version = updater?.getStatus().version;
  return shell.openExternal(
    version ? releasePageUrl(version) : 'https://github.com/nkzw-tech/codiff/releases',
  );
});

/** @type {Map<number,{path:string,url:string}>} */
const inboxCheckouts = new Map();
const { createInboxPreloader } = require('./main/inbox-preload.cjs');
const inboxPreloader = createInboxPreloader();
/** @type {ReturnType<typeof watchInbox> | undefined} */
let inboxWatcher;

const pumpQueue = inbox.queuePump(() =>
  inbox.run(inbox.binary(app.isPackaged), { verb: 'drain-reviews' }),
);
/** @type {NodeJS.Timeout|undefined} */
let notificationTimer;
function closeInboxWatcher() {
  clearInterval(notificationTimer);
  notificationTimer = undefined;
  pumpQueue(undefined);
  inboxWatcher?.close();
  inboxWatcher = undefined;
}

function listInbox() {
  if (!inboxWatcher) {
    const changedDecisions = inbox.decisions();
    /** @type {Map<string,string>|undefined} */
    let versions;
    let polling = false;
    const pollNotifications = () => {
      if (polling) return;
      polling = true;
      void inbox
        .run(inbox.binary(app.isPackaged), { verb: 'notification-sync', automatic: true })
        .catch(() => {})
        .finally(() => {
          polling = false;
        });
    };
    inboxWatcher = watchInbox({
      read: () => inbox.run(inbox.binary(app.isPackaged), { verb: 'list', all: true }),
      onChange: () => {
        for (const window of openWindows) {
          if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
            window.webContents.send('codiff:inboxChanged');
          }
        }
      },
      onSnapshot: (snapshot) => {
        pumpQueue(snapshot);
        const { settings, notifications = [] } = snapshot;
        if (settings.enabled && settings.notificationScope && !settings.paused) {
          if (!notificationTimer) {
            pollNotifications();
            notificationTimer = setInterval(pollNotifications, 65000).unref();
          }
          const previous = versions;
          // Revealing a cached organization isn't new GitHub activity.
          versions = new Map(
            [...notifications, ...(snapshot.hiddenNotifications ?? [])].map((n) => [
              n.id,
              n.version,
            ]),
          );
          if (
            previous &&
            (settings.notificationDesktop || settings.notificationSecurity) &&
            !BrowserWindow.getFocusedWindow() &&
            Notification.isSupported()
          ) {
            const fresh = notifications.filter(
              (n) =>
                n.state === 'inbox' &&
                n.unread &&
                previous.get(n.id) !== n.version &&
                (settings.notificationDesktop || n.kind === 'Security'),
            );
            if (fresh.length) {
              const first = fresh[0];
              const alert = new Notification({
                title: fresh.length === 1 ? first.title : 'Codiff Inbox',
                body:
                  fresh.length === 1
                    ? first.repo + ' · ' + first.summary
                    : fresh.length + ' notifications',
              });
              alert.on('click', () => {
                const target = [...openWindows].find(
                  (w) => !w.isDestroyed() && !w.webContents.isDestroyed(),
                );
                if (target) {
                  focusWindow(target);
                  target.webContents.send('codiff:inboxOpen', 'notification:' + first.id);
                }
              });
              alert.show();
            }
          }
        } else {
          clearInterval(notificationTimer);
          notificationTimer = undefined;
          versions = undefined;
        }
        notifyInbox(changedDecisions(snapshot));
      },
    });
  }
  return inboxWatcher.list();
}

/** @param {ReadonlyArray<import('../core/inbox.ts').InboxItem>} changes */
function notifyInbox(changes) {
  if (!changes.length || !Notification.isSupported() || BrowserWindow.getFocusedWindow()) return;
  const item = changes[0];
  const notification = new Notification(
    changes.length === 1
      ? {
          title: '#' + item.number + ' ' + item.title + ' · ' + item.repo,
          body: item.summary || item.status,
        }
      : { title: 'Codiff Inbox', body: changes.length + ' pull requests need attention' },
  );
  notification.on('click', () => {
    const target = [...openWindows].find((w) => !w.isDestroyed() && !w.webContents.isDestroyed());
    if (target) {
      focusWindow(target);
      target.webContents.send('codiff:inboxOpen', changes.length === 1 ? item.id : undefined);
    }
  });
  notification.show();
}

/** @param {Electron.IpcMainInvokeEvent} event @param {import('../core/inbox.ts').InboxRequest} request */
async function inboxRequest(event, request) {
  const id = event.sender.id;
  const path = inbox.binary(app.isPackaged);
  switch (request.verb) {
    case 'preload':
      inboxPreloader.start(await listInbox(), request.id);
      return;
    case 'preferences': {
      const { settings, keymap } = request;
      const wasDetecting = Boolean(initialAgentDetection);
      if (
        settings.agentBackend &&
        settings.agentBackend !== getWindowConfig(id).settings.agentBackend
      ) {
        initialAgentDetection = undefined;
        updateWindowAgentPreferences(config.settings.agentBackend, settings.agentBackend, id);
      } else if (settings.agentBackend) {
        delete settings.agentBackend;
      }
      if (settings.codeTheme !== undefined) codeThemes = readCodeThemes(settings.codeTheme);
      updateConfig({ settings, keymap }, Object.hasOwn(settings, 'interface'));
      if (wasDetecting && !initialAgentDetection) finishInitialAgentDetection();
      if (settings.checkForUpdates !== undefined)
        updater?.setUpdatesEnabled(settings.checkForUpdates);
      return getWindowConfig(id);
    }
    case 'open-review-thread': {
      const snapshot = await listInbox();
      const entry = snapshot.subscriptions.find(
        (s) => s.repo.toLowerCase() === request.repo.toLowerCase(),
      );
      if (!entry?.reviewThread) throw new Error('No review thread for this repository');
      return shell.openExternal(inbox.threadURL(entry.reviewThread.id));
    }
    case 'thread': {
      const item = await inbox.run(path, { verb: 'show', id: request.id });
      const url = inbox.threadURL(item.threadId);
      await shell.openExternal(url);
      return { url };
    }
    case 'install': {
      const slug = request.slug || 'codiff-app';
      if (!/^[a-z0-9-]+$/i.test(slug)) throw new Error('Invalid GitHub App');
      return shell.openExternal('https://github.com/apps/' + slug + '/installations/new');
    }
    default: {
      if (request.verb === 'list' && request.all) return listInbox();
      const result = await inbox.run(path, request);
      if (!['list', 'repositories', 'review-threads'].includes(request.verb)) inboxWatcher?.check();
      if (request.verb === 'connect') await shell.openExternal(inbox.pairingURL(result.url));
      if (request.verb === 'open' && !event.sender.isDestroyed()) inboxCheckouts.set(id, result);
      return result;
    }
  }
}
ipcMain.handle('codiff:inbox', inboxRequest);

// A full reload reads this window's launch options again, including its current pane.
ipcMain.on('codiff:setInboxVisible', (event, visible) => {
  const options = windowLaunchOptions.get(event.sender.id);
  if (options && typeof visible === 'boolean') {
    windowLaunchOptions.set(event.sender.id, { ...options, inbox: visible });
  }
});

ipcMain.handle('codiff:getRepositoryState', async (event, source) => {
  const request = Symbol();
  windowRepositoryRequests.set(event.sender.id, request);
  const pending = inboxCheckouts.get(event.sender.id);
  const checkout =
    pending && source?.type === 'pull-request' && pending.url === source.url ? pending : undefined;
  if (checkout) inboxCheckouts.delete(event.sender.id);
  const repositoryPath =
    checkout?.path ?? (windowRepositories.get(event.sender.id) || getLaunchPath());
  const launchOptions = windowLaunchOptions.get(event.sender.id);
  const walkthroughState = walkthroughLaunchController.getInitialRepositoryState(
    event.sender.id,
    source,
  );
  const initialState = walkthroughState
    ? Promise.resolve(walkthroughState)
    : !source
      ? windowInitialRepositoryStates.get(event.sender.id)
      : undefined;
  if (initialState) {
    windowInitialRepositoryStates.delete(event.sender.id);
  }
  const state = initialState
    ? await initialState
    : checkout
      ? await readRepositoryState(repositoryPath, source, {
          showWhitespace: config.settings.showWhitespace,
          inbox: inboxPreloader.take(await listInbox(), checkout),
        })
      : await readRepositoryStateWithConfig(repositoryPath, source || launchOptions?.source);
  if (windowRepositoryRequests.get(event.sender.id) === request) {
    storeResolvedRepositoryState(event.sender.id, state);
    rememberLastRepositoryPath(state.root);
    void resetRepositoryWatcher(event.sender.id, state.root);
  }
  const scope = draftScope(state);
  if (windowRepositoryRequests.get(event.sender.id) === request)
    windowDraftScopes.set(event.sender.id, scope);
  const reviewed = withReviewProgress(state);
  if (!scope) return reviewed;
  try {
    return {
      ...reviewed,
      draftScope: scope,
      savedDrafts: readDrafts(scope).filter((draft) => 'filePath' in draft),
    };
  } catch (error) {
    console.warn('Could not read saved review drafts', error);
    return { ...reviewed, draftScope: scope };
  }
});

ipcMain.on('codiff:readReviewDrafts', (event, scope) => {
  try {
    event.returnValue =
      scope && scope === windowDraftScopes.get(event.sender.id)
        ? { drafts: readDrafts(scope) }
        : { drafts: null };
  } catch (error) {
    event.returnValue = { error: String(error) };
  }
});

ipcMain.on('codiff:changeReviewDraft', (event, scope, id, previousBody, draft) => {
  try {
    if (!scope || windowDraftScopes.get(event.sender.id) !== scope)
      throw new Error('The review source changed. Reopen it to edit this draft.');
    event.returnValue = changeDraft(scope, id, previousBody, draft) ? null : { inMemory: true };
  } catch (error) {
    event.returnValue = error instanceof Error ? error.message : String(error);
  }
});

ipcMain.handle('codiff:saveReviewProgress', (event, change) => {
  if (change.root === windowRepositories.get(event.sender.id)) saveReviewProgress(change);
});

ipcMain.handle('codiff:findPullRequestAlternatives', (event, url) => {
  const launch = windowLaunchOptions.get(event.sender.id);
  if (
    !launch?.reviewByNumber ||
    launch.source?.type !== 'pull-request' ||
    launch.source.url !== url
  )
    return [];
  const { findPullRequestAlternatives } = require('./git-state/pull-request.cjs');
  return findPullRequestAlternatives(
    windowRepositories.get(event.sender.id) || getLaunchPath(),
    url,
  );
});

ipcMain.handle('codiff:resolvePullRequestUrl', (event, value) => {
  const input = typeof value === 'string' ? value.trim() : '';
  const parsedUrl = parseReviewUrl(input);
  if (parsedUrl) {
    return parsedUrl.url;
  }

  const number = input.match(/^#?([1-9]\d*)$/);
  if (!number) {
    throw new Error('Enter a pull request number or a GitHub or GitLab pull request link.');
  }

  // Reuse the CLI resolver so a bare number follows the repository's preferred remote.
  const repositoryPath = windowRepositories.get(event.sender.id) || getLaunchPath();
  return resolveReviewUrl(repositoryPath, Number(number[1]));
});

ipcMain.handle('codiff:getMarkdownDocument', async (event, request) => {
  const document = await readMarkdownDocument(request, getMarkdownDocumentContext(event.sender.id));
  ensureMarkdownDocumentWatcher(event.sender, request);
  return document;
});

ipcMain.handle('codiff:getRepositoryFile', (event, path) =>
  readRepositoryFile(getWindowRepositoryRoot(event.sender.id), path),
);

ipcMain.handle('codiff:saveRepositoryFile', async (event, request) => {
  const root = getWindowRepositoryRoot(event.sender.id);
  const current = await readRepositoryFile(root, request.path);
  const selfWrite = beginRepositorySelfWrite(event.sender.id, current.path);
  try {
    const result = await writeRepositoryFile(root, request);
    finishRepositorySelfWrite(
      selfWrite,
      result.status === 'saved' ? result.document.version : null,
    );
    return result;
  } catch (error) {
    finishRepositorySelfWrite(selfWrite, null);
    throw error;
  }
});

ipcMain.handle('codiff:saveMarkdownDocument', async (event, request) => {
  const context = getMarkdownDocumentContext(event.sender.id);
  let selfWrite = null;
  try {
    if (request.kind === 'repository') {
      selfWrite = beginRepositorySelfWrite(
        event.sender.id,
        resolveMarkdownPath(request, context).path,
      );
    }
    const document = await writeMarkdownDocument(request, context);
    finishRepositorySelfWrite(selfWrite, document.version);
    return { document, status: 'saved' };
  } catch (error) {
    finishRepositorySelfWrite(selfWrite, null);
    if (error instanceof MarkdownDocumentConflictError) {
      return { document: error.document, status: 'conflict' };
    }
    throw error;
  }
});

ipcMain.handle(
  'codiff:getLaunchOptions',
  (event) =>
    windowLaunchOptions.get(event.sender.id) || {
      repositoryPathProvided: false,
      walkthrough: false,
    },
);

ipcMain.handle('codiff:getAgentSkillStatus', async (event) => {
  const installer = skillInstallerFor((await resolveRequestAgent(event.sender.id)).id);
  return installer ? installer.getStatus() : { installed: false, path: '' };
});

ipcMain.handle('codiff:installAgentSkill', async (event) => {
  const installer = skillInstallerFor((await resolveRequestAgent(event.sender.id)).id);
  if (!installer) {
    return { installed: false, path: '' };
  }

  await installer.install(BrowserWindow.fromWebContents(event.sender));
  return installer.getStatus();
});

ipcMain.handle('codiff:getTerminalHelperStatus', () => getTerminalHelperStatus());

ipcMain.handle('codiff:installTerminalHelper', async (event) => {
  await installTerminalHelper(BrowserWindow.fromWebContents(event.sender));
  return getTerminalHelperStatus();
});

ipcMain.handle('codiff:getNarrativeWalkthrough', async (event, source, options) => {
  const progressGeneration = (walkthroughProgressGenerations.get(event.sender.id) || 0) + 1;
  walkthroughProgressGenerations.set(event.sender.id, progressGeneration);
  const reportProgress = createWalkthroughProgressReporter(
    event.sender,
    () => walkthroughProgressGenerations.get(event.sender.id) === progressGeneration,
  );

  try {
    const agent = await resolveRequestAgent(event.sender.id);
    const launchOptions = windowLaunchOptions.get(event.sender.id);
    const handoffKeys = windowHandoffKeys.get(event.sender.id);
    /** @param {CodiffLaunchOptions | undefined} sessionOptions */
    const readSessionContext = (sessionOptions) =>
      agent.readSessionContext(
        sessionOptions?.[agent.sessionLaunchOptionKey],
        sessionOptions?.agyDataDir ?? '',
      );
    const initialWalkthrough = walkthroughLaunchController.takeInitialWalkthrough(
      event.sender.id,
      source,
    );
    const repositoryPath = windowRepositories.get(event.sender.id) || getLaunchPath();
    const state =
      initialWalkthrough?.state ??
      (await readRepositoryStateWithConfig(repositoryPath, source || launchOptions?.source));
    const sessionOptions = await getReviewHandoffOptions(agent, launchOptions, handoffKeys, state);
    if (initialWalkthrough) {
      const sessionContext = await Promise.resolve(readSessionContext(sessionOptions)).catch(
        () => null,
      );
      return {
        status: 'ready',
        walkthrough: {
          ...initialWalkthrough.walkthrough,
          agent: agent.id,
          ...(sessionContext ? { context: sessionContext } : {}),
        },
      };
    }
    const walkthroughFile = sessionOptions?.walkthroughFile;
    if (walkthroughFile) {
      let input;
      try {
        input = JSON.parse(readFileSync(walkthroughFile, 'utf8'));
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return { reason: `Could not read walkthrough file: ${detail}`, status: 'unavailable' };
      }
      const sessionContext = await Promise.resolve(readSessionContext(sessionOptions)).catch(
        () => null,
      );
      try {
        assertWalkthroughHunkIdsResolve(input, state.files);
        return {
          status: 'ready',
          walkthrough: normalizeNarrativeWalkthrough(input, state.files, {
            agent: agent.id,
            branch: state.branch,
            context: sessionContext,
            generatedAt: state.generatedAt,
            root: state.root,
            source: state.source,
          }),
        };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        // The usual cause of an unanchored working-tree walkthrough is that the
        // changes were committed (or reverted) after it was authored. Surface a
        // specific explanation when we can determine one.
        const diagnosis = await diagnoseWalkthroughMismatch({
          hasFiles: state.files.length > 0,
          input,
          repositoryRoot: state.root,
        }).catch(() => null);
        return {
          reason: diagnosis || `Walkthrough file could not be applied to this diff: ${detail}`,
          status: 'unavailable',
        };
      }
    }

    const walkthroughContext = mergeWalkthroughContexts(
      sessionOptions?.walkthroughContext,
      await readSessionContext(sessionOptions),
    );
    const agentOptions = getAgentOptions(agent);
    const walkthroughModel = resolveNarrativeWalkthroughModel(
      state,
      agent,
      agentOptions.model,
      agentOptions.reasoningEffort,
    );
    const walkthroughPrompt = config.settings.walkthroughPrompt;
    /** @param {string} model @param {string | undefined} effort */
    const sharedKey = (model, effort) =>
      walkthroughContext ||
      options?.previousWalkthrough?.context ||
      (agent.id === 'agy' &&
        (model === DEFAULT_AGY_MODEL || agent.agyExecutablePath || process.env.CODIFF_AGY_PATH))
        ? undefined
        : walkthroughKey(
            state,
            agent.id,
            model,
            agent.id === 'codex'
              ? getOpenAIModelReasoningEffort(model, effort)
              : agent.id === 'agy'
                ? effort
                : undefined,
            walkthroughPrompt,
          );
    const cacheKey = getNarrativeWalkthroughCacheKey(
      state,
      agent,
      walkthroughModel,
      walkthroughContext,
      walkthroughPrompt,
      agentOptions.reasoningEffort,
    );
    if (!options?.force) {
      const input = readSharedWalkthrough(
        sharedKey(walkthroughModel, agentOptions.reasoningEffort),
      );
      if (input) {
        try {
          assertWalkthroughHunkIdsResolve(input, state.files);
          const walkthrough = normalizeNarrativeWalkthrough(input, state.files, {
            agent: agent.id,
            branch: state.branch,
            generatedAt: input.generatedAt ?? state.generatedAt,
            root: state.root,
            source: state.source,
          });
          return { status: 'ready', walkthrough };
        } catch {
          // Fall back to the exact agent request cache if this document cannot be applied.
        }
      }
      const cachedWalkthrough = readStoredWalkthrough(cacheKey);
      if (cachedWalkthrough) {
        return {
          status: 'ready',
          walkthrough: {
            ...cachedWalkthrough,
            ...(walkthroughContext ? { context: walkthroughContext } : {}),
            agent: agent.id,
            repo: {
              branch: state.branch,
              root: state.root,
            },
            source: state.source,
          },
        };
      }
    }

    let generatedModel = walkthroughModel;
    let generatedEffort = agentOptions.reasoningEffort;
    const onModelFallback = agentOptions.onModelFallback;
    const result = await readNarrativeWalkthrough(
      state,
      agent,
      {
        ...agentOptions,
        model: walkthroughModel,
        onModelFallback: async (fallbackModel, originalModel, fallbackEffort) => {
          generatedEffort = fallbackEffort ?? generatedEffort;
          generatedModel = fallbackModel;
          await onModelFallback(fallbackModel, originalModel, fallbackEffort);
        },
        onProgress: reportProgress,
      },
      walkthroughContext,
      walkthroughPrompt,
      options?.previousWalkthrough,
    );
    if (result.status === 'ready' && result.walkthrough) {
      const generatedCacheKey = getNarrativeWalkthroughCacheKey(
        state,
        agent,
        generatedModel,
        walkthroughContext,
        walkthroughPrompt,
        generatedEffort,
      );
      try {
        const cacheableWalkthrough = { ...result.walkthrough };
        delete cacheableWalkthrough.context;
        writeStoredWalkthrough(generatedCacheKey, cacheableWalkthrough);
        writeSharedWalkthrough(sharedKey(generatedModel, generatedEffort), result.walkthrough);
      } catch {
        // Caching is optional; a filesystem failure must not hide a generated result.
      }
    }
    return result;
  } catch (error) {
    return {
      reason: error instanceof Error ? error.message : String(error),
      status: 'unavailable',
    };
  }
});

ipcMain.handle('codiff:shareWalkthrough', async (event, snapshot) => {
  return shareSnapshot(getWalkthroughShareContext(event.sender.id), snapshot);
});

ipcMain.handle('codiff:getFeatureFlags', async (event) => {
  const sharing = Boolean((await getWalkthroughShareContext(event.sender.id)).target);
  return {
    walkthroughSharing: sharing,
  };
});

ipcMain.handle('codiff:askReviewAssistant', async (event, request) => {
  const agent = await resolveRequestAgent(event.sender.id);
  const agentOptions = getAgentOptions(agent);
  const handoffKeys = windowHandoffKeys.get(event.sender.id);
  const repositoryPath = windowRepositories.get(event.sender.id) || getLaunchPath();
  const launchOptions = windowLaunchOptions.get(event.sender.id);
  const state = await readRepositoryStateWithConfig(
    repositoryPath,
    request?.source || launchOptions?.source,
  );
  const sessionOptions = await getReviewHandoffOptions(agent, launchOptions, handoffKeys, state);
  const result = await readReviewAssistantReply(
    state,
    request,
    agent,
    agentOptions,
    sessionOptions,
  );
  return { ...result, agentId: agent.id };
});

ipcMain.handle('codiff:getPreviousCommit', (event) =>
  readPreviousCommit(windowRepositories.get(event.sender.id) || getLaunchPath()),
);

ipcMain.handle('codiff:createWalkthroughCommit', async (event, request) => {
  const repositoryPath = windowRepositories.get(event.sender.id) || getLaunchPath();
  const result = await createWalkthroughCommit(repositoryPath, request, (chunk) => {
    if (!event.sender.isDestroyed()) {
      event.sender.send('codiff:walkthroughCommitOutput', chunk);
    }
  });
  if (result.status === 'committed') {
    await resetRepositoryWatcher(event.sender.id, repositoryPath);
  }
  return result;
});

ipcMain.handle('codiff:updateWalkthroughCommitMessage', async (event, request) => {
  const repositoryPath = windowRepositories.get(event.sender.id) || getLaunchPath();
  const agent = await resolveRequestAgent(event.sender.id);
  // Antigravity gets its patch context here, including whitespace changes that will be committed.
  const state =
    agent.id === 'agy'
      ? await readRepositoryState(
          repositoryPath,
          { type: 'working-tree' },
          { showWhitespace: true },
        )
      : await readRepositoryStateWithConfig(
          repositoryPath,
          request?.source || windowLaunchOptions.get(event.sender.id)?.source,
        );
  return readCommitMessageReply(state, request, agent, getAgentOptions(agent));
});

ipcMain.handle('codiff:readPullRequestDiscussion', (event, url) =>
  readPullRequestDiscussion(windowRepositories.get(event.sender.id) || getLaunchPath(), url),
);
ipcMain.handle('codiff:actOnPullRequestThread', (event, request) =>
  actOnPullRequestThread(windowRepositories.get(event.sender.id) || getLaunchPath(), request),
);

ipcMain.handle('codiff:submitPullRequestComment', async (event, request) => {
  const repositoryPath = windowRepositories.get(event.sender.id) || getLaunchPath();
  return publishDrafts(
    draftScope({ root: repositoryPath, source: request.source }),
    request.drafts,
    () => submitPullRequestComment(repositoryPath, request),
  );
});

ipcMain.handle('codiff:submitPullRequestReview', async (event, request) => {
  const repositoryPath = windowRepositories.get(event.sender.id) || getLaunchPath();
  return publishDrafts(
    draftScope({ root: repositoryPath, source: request.source }),
    request.drafts,
    () => submitPullRequestReview(repositoryPath, request),
  );
});

ipcMain.handle('codiff:setPullRequestFileViewed', async (event, request) => {
  const repositoryPath = windowRepositories.get(event.sender.id) || getLaunchPath();
  return setPullRequestFileViewed(repositoryPath, request);
});

ipcMain.handle('codiff:getDiffSectionContent', async (event, request) => {
  const repositoryPath = windowRepositories.get(event.sender.id) || getLaunchPath();
  return readDiffSectionContent(repositoryPath, {
    ...request,
    showWhitespace: request?.showWhitespace ?? config.settings.showWhitespace,
  });
});

ipcMain.handle('codiff:getDiffImageContent', async (event, request) => {
  const repositoryPath = windowRepositories.get(event.sender.id) || getLaunchPath();
  return readDiffImageContent(repositoryPath, request);
});

ipcMain.handle('codiff:getRepositoryHistory', async (event, limit, source) => {
  const repositoryPath = windowRepositories.get(event.sender.id) || getLaunchPath();
  return listRepositoryHistory(repositoryPath, limit, source);
});

ipcMain.handle('codiff:getReviewProjects', (event) =>
  readReviewProjects(windowRepositories.get(event.sender.id) || getLaunchPath()),
);

ipcMain.handle('codiff:listReviewRequests', (event, query) =>
  listReviewRequests(windowRepositories.get(event.sender.id) || getLaunchPath(), query),
);

ipcMain.handle('codiff:getGitIdentity', async (event) => {
  const repositoryPath = windowRepositories.get(event.sender.id) || getLaunchPath();
  return readGitIdentity(repositoryPath);
});

ipcMain.handle('codiff:getPreferences', (event) =>
  configToPreferences(getWindowConfig(event.sender.id)),
);

ipcMain.handle('codiff:getConfig', (event) => ({
  ...getWindowConfig(event.sender.id),
  supportsPreferencePatches: true,
}));

ipcMain.handle('codiff:getKeyboardLayout', () => readKeyboardLayout());

ipcMain.handle('codiff:isWindowFullScreen', (event) => {
  const window = BrowserWindow.fromWebContents(event.sender);
  return window?.isFullScreen() ?? false;
});

ipcMain.on('codiff:windowReady', (event) => {
  windowRevealControllers.get(event.sender.id)?.markContentReady();
});

ipcMain.handle('codiff:setDiffStyle', (_event, value) => {
  updateConfig({
    settings: {
      ...config.settings,
      diffStyle: value === 'unified' ? 'unified' : 'split',
    },
  });
});

ipcMain.handle('codiff:setDiffView', (_event, value) => {
  updateConfig({
    settings: {
      ...config.settings,
      diffView: normalizeDiffView(value),
    },
  });
});

ipcMain.handle('codiff:setShowOutdated', (_event, value) => {
  updateConfig({ settings: { ...config.settings, showOutdated: Boolean(value) } });
});

ipcMain.handle('codiff:setWordWrap', (_event, value) => {
  updateConfig({ settings: { ...config.settings, wordWrap: Boolean(value) } });
});

ipcMain.handle('codiff:increaseCodeFontSize', () => {
  increaseCodeFontSize();
});

ipcMain.handle('codiff:decreaseCodeFontSize', () => {
  decreaseCodeFontSize();
});

ipcMain.handle('codiff:resetCodeFontSize', () => {
  resetCodeFontSize();
});

ipcMain.handle('codiff:openConfigFile', () => openConfigFile());

ipcMain.handle('codiff:openRepositoryFolder', (event) =>
  openRepositoryFolder(BrowserWindow.fromWebContents(event.sender) ?? undefined),
);

ipcMain.handle('codiff:selectRepositoryFolder', (event, defaultPath) =>
  selectRepositoryFolder(BrowserWindow.fromWebContents(event.sender) ?? undefined, defaultPath),
);

ipcMain.handle('codiff:findDefinitions', (event, request) =>
  definitionSearchCoordinator.find(
    event.sender.id,
    getWindowRepositoryRoot(event.sender.id),
    request,
  ),
);

ipcMain.handle('codiff:openFile', async (event, filePath, lineNumber) => {
  const repositoryRoot = getWindowRepositoryRoot(event.sender.id);
  const repositoryFilePath = validateRepositoryPath(filePath);
  const absolutePath = resolve(repositoryRoot, repositoryFilePath);

  if (existsSync(absolutePath)) {
    await openFileInEditor(absolutePath, {
      lineNumber: Number.isSafeInteger(lineNumber) && lineNumber > 0 ? lineNumber : undefined,
      repoPath: repositoryRoot,
    });
  } else {
    await shell.openPath(repositoryRoot);
  }
});

ipcMain.handle('codiff:showInFolder', (event, filePath) => {
  const repositoryRoot = getWindowRepositoryRoot(event.sender.id);
  const repositoryFilePath = validateRepositoryPath(filePath);
  const absolutePath = resolve(repositoryRoot, repositoryFilePath);

  if (existsSync(absolutePath)) {
    shell.showItemInFolder(absolutePath);
  } else {
    void shell.openPath(repositoryRoot);
  }
});

ipcMain.handle('codiff:getRelativePath', (event, filePath) =>
  relative(getWindowRepositoryRoot(event.sender.id), filePath),
);
