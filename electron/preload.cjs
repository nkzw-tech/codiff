// @ts-check

const { contextBridge, ipcRenderer } = require('electron');

// Initialize Chromium's storage connection before showing the native window
// can block the renderer's first synchronous settings read.
try {
  void localStorage.length;
  void sessionStorage.length;
} catch {
  // The bridge must still load when Chromium storage is unavailable.
}

const launchOptions = ipcRenderer.invoke('codiff:getLaunchOptions');
/** @type {Promise<import('../core/config/types.ts').CodiffConfig & { supportsPreferencePatches?: boolean }> | undefined} */
let initialConfig = ipcRenderer.invoke('codiff:getConfig');
const supportsPreferencePatches = initialConfig.then(
  (config) => config.supportsPreferencePatches === true,
  () => false,
);

// Reloading a development window replaces the preload and renderer while
// the previous main process can still require complete preferences.
let legacyWrite = Promise.resolve();
/** @param {Extract<import('../core/inbox.ts').InboxRequest, {verb: 'preferences'}>} request */
const savePreferences = async (request) => {
  if (await supportsPreferencePatches) return ipcRenderer.invoke('codiff:inbox', request);

  // Read after the previous write so rapid edits cannot undo one another.
  const result = legacyWrite.then(async () => {
    const current = await ipcRenderer.invoke('codiff:getConfig');
    return ipcRenderer.invoke('codiff:inbox', {
      ...request,
      keymap: { ...current.keymap, ...request.keymap },
      settings: { ...current.settings, ...request.settings },
      saveInterface: Object.hasOwn(request.settings, 'interface'),
    });
  });
  legacyWrite = result.then(
    () => {},
    () => {},
  );
  return result;
};
// First-run detection can finish between the renderer's initial config read and its subscription.
/** @type {import('../core/config/types.ts').CodiffConfig | undefined} */
let startupConfigChange;
/** @param {Electron.IpcRendererEvent} _event @param {import('../core/config/types.ts').CodiffConfig} nextConfig */
const rememberStartupConfigChange = (_event, nextConfig) => {
  startupConfigChange = nextConfig;
};
ipcRenderer.on('codiff:configChanged', rememberStartupConfigChange);
/** @type {Promise<import('../core/types.ts').RepositoryState> | undefined} */
let initialRepositoryState = ipcRenderer.invoke('codiff:getRepositoryState');
initialRepositoryState.catch(() => {});

const applyPlatformAttribute = () => {
  document.documentElement?.setAttribute('data-codiff-platform', process.platform);
};

if (document.documentElement) {
  applyPlatformAttribute();
} else {
  window.addEventListener('DOMContentLoaded', applyPlatformAttribute, { once: true });
}

/**
 * @param {string} scope
 * @returns {Array<import('./review-state.cjs').SavedDraft> | null}
 */
const readReviewDrafts = (scope) => {
  const result = ipcRenderer.sendSync('codiff:readReviewDrafts', scope);
  if (result.error) throw new Error(result.error);
  return result.drafts;
};

const draftStorageWarnings = new Set();

/** @type {Window['codiff']} */
const codiff = {
  inbox: (request) =>
    request.verb === 'preferences'
      ? savePreferences(request)
      : ipcRenderer.invoke('codiff:inbox', request),
  setInboxVisible: (visible) => ipcRenderer.send('codiff:setInboxVisible', visible),
  onInboxChanged: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('codiff:inboxChanged', listener);
    return () => ipcRenderer.removeListener('codiff:inboxChanged', listener);
  },
  onReviewLink: (callback) => {
    const take = () => ipcRenderer.send('codiff:takeReviewLink');
    /** @param {Electron.IpcRendererEvent} _event @param {{number:number,repo:string}} link */
    const receive = (_event, link) => callback(link);
    ipcRenderer.on('codiff:reviewLink', receive);
    ipcRenderer.on('codiff:reviewLinkAvailable', take);
    take();
    return () => {
      ipcRenderer.removeListener('codiff:reviewLink', receive);
      ipcRenderer.removeListener('codiff:reviewLinkAvailable', take);
    };
  },
  onInboxOpen: (callback) => {
    /** @param {Electron.IpcRendererEvent} _event @param {string} [id] */
    const listener = (_event, id) => callback(id);
    ipcRenderer.on('codiff:inboxOpen', listener);
    return () => ipcRenderer.removeListener('codiff:inboxOpen', listener);
  },
  applyUpdate: () => ipcRenderer.invoke('codiff:applyUpdate'),
  askReviewAssistant: (request) => ipcRenderer.invoke('codiff:askReviewAssistant', request),
  dismissUpdate: () => ipcRenderer.invoke('codiff:dismissUpdate'),
  createWalkthroughCommit: (request) =>
    ipcRenderer.invoke('codiff:createWalkthroughCommit', request),
  updateWalkthroughCommitMessage: (request) =>
    ipcRenderer.invoke('codiff:updateWalkthroughCommitMessage', request),
  getAgentSkillStatus: () => ipcRenderer.invoke('codiff:getAgentSkillStatus'),
  getConfig: () => {
    const initial = initialConfig;
    initialConfig = undefined;
    return initial ?? ipcRenderer.invoke('codiff:getConfig');
  },
  decreaseCodeFontSize: () => ipcRenderer.invoke('codiff:decreaseCodeFontSize'),
  getDiffSectionContent: (request) => ipcRenderer.invoke('codiff:getDiffSectionContent', request),
  getFeatureFlags: () => ipcRenderer.invoke('codiff:getFeatureFlags'),
  getDiffImageContent: (request) => ipcRenderer.invoke('codiff:getDiffImageContent', request),
  getGitIdentity: () => ipcRenderer.invoke('codiff:getGitIdentity'),
  getKeyboardLayout: () => ipcRenderer.invoke('codiff:getKeyboardLayout'),
  getLaunchOptions: () => launchOptions,
  getMarkdownDocument: (request) => ipcRenderer.invoke('codiff:getMarkdownDocument', request),
  getRepositoryFile: (path) => ipcRenderer.invoke('codiff:getRepositoryFile', path),
  getPreferences: () => ipcRenderer.invoke('codiff:getPreferences'),
  getPreviousCommit: () => ipcRenderer.invoke('codiff:getPreviousCommit'),
  getRepositoryHistory: (limit, source) =>
    ipcRenderer.invoke('codiff:getRepositoryHistory', limit, source),
  getReviewProjects: () => ipcRenderer.invoke('codiff:getReviewProjects'),
  listReviewRequests: (query) => ipcRenderer.invoke('codiff:listReviewRequests', query),
  readReviewDrafts: (scope) =>
    readReviewDrafts(scope)?.filter((draft) => 'filePath' in draft) ?? null,
  readReviewSummary: (scope, id) =>
    readReviewDrafts(scope)?.find((draft) => draft.id === id) ?? null,
  changeReviewDraft: (scope, id, previousBody, draft) => {
    const result = ipcRenderer.sendSync('codiff:changeReviewDraft', scope, id, previousBody, draft);
    if (typeof result === 'string') throw new Error(result);
    if (result?.inMemory && !draftStorageWarnings.has(scope)) {
      draftStorageWarnings.add(scope);
      window.alert(
        'Codiff could not save this draft to disk. Your edits are in memory. Copy them before quitting or retry once storage is available.',
      );
    }
  },
  saveReviewProgress: (change) => ipcRenderer.invoke('codiff:saveReviewProgress', change),
  getRepositoryState: (source) => {
    const initial = source ? undefined : initialRepositoryState;
    initialRepositoryState = undefined;
    return initial
      ? initial.then((state) => state ?? ipcRenderer.invoke('codiff:getRepositoryState', source))
      : ipcRenderer.invoke('codiff:getRepositoryState', source);
  },
  getTerminalHelperStatus: () => ipcRenderer.invoke('codiff:getTerminalHelperStatus'),
  getUpdateStatus: () => ipcRenderer.invoke('codiff:getUpdateStatus'),
  getNarrativeWalkthrough: (source, options) =>
    ipcRenderer.invoke('codiff:getNarrativeWalkthrough', source, options),
  installAgentSkill: () => ipcRenderer.invoke('codiff:installAgentSkill'),
  installTerminalHelper: () => ipcRenderer.invoke('codiff:installTerminalHelper'),
  increaseCodeFontSize: () => ipcRenderer.invoke('codiff:increaseCodeFontSize'),
  isWindowFullScreen: () => ipcRenderer.invoke('codiff:isWindowFullScreen'),
  markWindowReady: () => ipcRenderer.send('codiff:windowReady'),
  onConfigChanged: (callback) => {
    /** @param {Electron.IpcRendererEvent} _event @param {import('../core/config/types.ts').CodiffConfig} nextConfig */
    const listener = (_event, nextConfig) => callback(nextConfig);
    ipcRenderer.removeListener('codiff:configChanged', rememberStartupConfigChange);
    ipcRenderer.on('codiff:configChanged', listener);
    if (startupConfigChange) {
      callback(startupConfigChange);
      startupConfigChange = undefined;
    }
    return () => ipcRenderer.removeListener('codiff:configChanged', listener);
  },
  onCopyPendingCommentsRequest: (callback) => {
    /** @param {Electron.IpcRendererEvent} _event @param {number} requestId */
    const listener = (_event, requestId) => {
      Promise.resolve(callback()).then(
        (markdown) => {
          ipcRenderer.send(
            'codiff:copyPendingCommentsResult',
            requestId,
            typeof markdown === 'string' ? markdown : '',
          );
        },
        () => {
          ipcRenderer.send('codiff:copyPendingCommentsResult', requestId, '');
        },
      );
    };
    ipcRenderer.on('codiff:copyPendingCommentsRequest', listener);
    return () => ipcRenderer.removeListener('codiff:copyPendingCommentsRequest', listener);
  },
  onFindInDiffs: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('codiff:findInDiffs', listener);
    return () => ipcRenderer.removeListener('codiff:findInDiffs', listener);
  },
  onKeyboardLayoutChanged: (callback) => {
    /** @param {Electron.IpcRendererEvent} _event @param {import('../core/config/keyboard-layout.ts').NativeKeyboardLayout} layout */
    const listener = (_event, layout) => callback(layout);
    ipcRenderer.on('codiff:keyboardLayoutChanged', listener);
    return () => ipcRenderer.removeListener('codiff:keyboardLayoutChanged', listener);
  },
  onOpenReviewSource: (callback) => {
    /** @param {Electron.IpcRendererEvent} _event @param {import('../core/types.ts').OpenReviewSourceKind} kind */
    const listener = (_event, kind) => callback(kind);
    ipcRenderer.on('codiff:openReviewSource', listener);
    return () => ipcRenderer.removeListener('codiff:openReviewSource', listener);
  },
  onMarkdownDocumentChanged: (callback) => {
    const listener = (_event, change) => callback(change);
    ipcRenderer.on('codiff:markdownDocumentChanged', listener);
    return () => ipcRenderer.removeListener('codiff:markdownDocumentChanged', listener);
  },
  onWalkthroughCommitOutput: (callback) => {
    /** @param {Electron.IpcRendererEvent} _event @param {string} chunk */
    const listener = (_event, chunk) => callback(String(chunk));
    ipcRenderer.on('codiff:walkthroughCommitOutput', listener);
    return () => ipcRenderer.removeListener('codiff:walkthroughCommitOutput', listener);
  },
  onWindowFullScreenChanged: (callback) => {
    /** @param {Electron.IpcRendererEvent} _event @param {boolean} isFullScreen */
    const listener = (_event, isFullScreen) => callback(Boolean(isFullScreen));
    ipcRenderer.on('codiff:windowFullScreenChanged', listener);
    return () => ipcRenderer.removeListener('codiff:windowFullScreenChanged', listener);
  },
  onRepositoryChanged: (callback) => {
    /** @param {Electron.IpcRendererEvent} _event @param {{root: string}} change */
    const listener = (_event, change) => callback(change);
    ipcRenderer.on('codiff:repositoryChanged', listener);
    return () => ipcRenderer.removeListener('codiff:repositoryChanged', listener);
  },
  onWalkthroughProgress: (callback) => {
    /** @param {Electron.IpcRendererEvent} _event @param {import('../core/types.ts').WalkthroughProgressEvent} progress */
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('codiff:walkthroughProgress', listener);
    return () => ipcRenderer.removeListener('codiff:walkthroughProgress', listener);
  },
  onRefreshRequest: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('codiff:refreshRequest', listener);
    return () => ipcRenderer.removeListener('codiff:refreshRequest', listener);
  },
  onUpdateStatusChanged: (callback) => {
    /** @param {Electron.IpcRendererEvent} _event @param {import('../core/types.ts').CodiffUpdateStatus} status */
    const listener = (_event, status) => callback(status);
    ipcRenderer.on('codiff:updateStatusChanged', listener);
    return () => ipcRenderer.removeListener('codiff:updateStatusChanged', listener);
  },
  findDefinitions: (request) => ipcRenderer.invoke('codiff:findDefinitions', request),
  openConfigFile: () => ipcRenderer.invoke('codiff:openConfigFile'),
  openReleasePage: () => ipcRenderer.invoke('codiff:openReleasePage'),
  openFile: (path, lineNumber) => ipcRenderer.invoke('codiff:openFile', path, lineNumber),
  openRepositoryFolder: () => ipcRenderer.invoke('codiff:openRepositoryFolder'),
  selectRepositoryFolder: (defaultPath) =>
    ipcRenderer.invoke('codiff:selectRepositoryFolder', defaultPath),
  findPullRequestAlternatives: (url) =>
    ipcRenderer.invoke('codiff:findPullRequestAlternatives', url),
  resolvePullRequestUrl: (value) => ipcRenderer.invoke('codiff:resolvePullRequestUrl', value),
  setDiffStyle: (value) => ipcRenderer.invoke('codiff:setDiffStyle', value),
  setDiffView: (value) => ipcRenderer.invoke('codiff:setDiffView', value),
  setShowOutdated: (value) => ipcRenderer.invoke('codiff:setShowOutdated', value),
  setWordWrap: (value) => ipcRenderer.invoke('codiff:setWordWrap', value),
  shareWalkthrough: (snapshot) => ipcRenderer.invoke('codiff:shareWalkthrough', snapshot),
  resetCodeFontSize: () => ipcRenderer.invoke('codiff:resetCodeFontSize'),
  saveMarkdownDocument: (request) => ipcRenderer.invoke('codiff:saveMarkdownDocument', request),
  saveRepositoryFile: (request) => ipcRenderer.invoke('codiff:saveRepositoryFile', request),
  showInFolder: (path) => ipcRenderer.invoke('codiff:showInFolder', path),
  readPullRequestDiscussion: (url) => ipcRenderer.invoke('codiff:readPullRequestDiscussion', url),
  actOnPullRequestThread: (request) => ipcRenderer.invoke('codiff:actOnPullRequestThread', request),
  submitPullRequestComment: (request) =>
    ipcRenderer.invoke('codiff:submitPullRequestComment', request),
  submitPullRequestReview: (request) =>
    ipcRenderer.invoke('codiff:submitPullRequestReview', request),
  setPullRequestFileViewed: (request) =>
    ipcRenderer.invoke('codiff:setPullRequestFileViewed', request),
};

contextBridge.exposeInMainWorld('codiff', codiff);
