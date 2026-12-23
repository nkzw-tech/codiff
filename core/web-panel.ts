import {
  CODE_FONT_SIZE_DEFAULT,
  normalizeCodeFontSizePreference,
} from './app/hooks/useDocumentAppearance.ts';
import type { CodiffConfig, CodiffSettings } from './config/types.ts';
import { defaultAgentSkillStatus, defaultTerminalHelperStatus } from './lib/app-constants.ts';
import type { CodiffLaunchOptions } from './types.ts';

const noEvents = () => () => {};

function disconnected() {
  const notice = document.createElement('div');
  notice.setAttribute('role', 'alert');
  notice.className = 'panel-disconnected';
  notice.textContent = 'Codiff disconnected. Copy unsaved comments before reloading.';
  document.body.prepend(notice);
}

export async function connectWebPanel() {
  const token = location.hash.slice(1);
  if (!token) {
    throw new Error('Open the full private URL printed by codiff --web.');
  }
  window.addEventListener('hashchange', () => {
    if (/^#[\w-]{43}$/.test(location.hash)) {
      location.reload();
    }
  });
  const headers = new Headers({ Authorization: `Bearer ${token}` });
  const connection = await fetch('/connect', { headers, method: 'POST' });
  const client = connection.headers.get('X-Codiff-Client');
  if (!connection.ok || !connection.body || !client) {
    throw new Error('Invalid or expired Codiff URL.');
  }
  headers.set('X-Codiff-Client', client);
  headers.set('Content-Type', 'application/json');

  async function invoke<T>(method: string, ...args: Array<unknown>): Promise<T> {
    const response = await fetch(`/api/${method}`, {
      body: JSON.stringify(args),
      headers,
      method: 'POST',
    });
    if (!response.ok) {
      const failure = (await response.json().catch(() => null)) as { error?: string } | null;
      throw new Error(failure?.error ?? 'Review disconnected. Reload the panel to reconnect.');
    }
    return response.json();
  }

  const startup = await invoke<{ config: CodiffConfig; launchOptions: CodiffLaunchOptions }>(
    'bootstrap',
  );
  let config = startup.config;
  const changes = new EventTarget();
  const reader = connection.body.pipeThrough(new TextDecoderStream()).getReader();
  async function listen() {
    let buffer = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      const lines = (buffer + value).split('\n');
      buffer = lines.pop()!;
      for (const line of lines) {
        if (line) {
          const detail = JSON.parse(line);
          changes.dispatchEvent(
            new CustomEvent(detail.phase ? 'progress' : 'repository', { detail }),
          );
        }
      }
    }
  }
  void listen().then(disconnected, disconnected);

  async function update(settings: Partial<CodiffSettings>) {
    config = { ...config, settings: { ...config.settings, ...settings } };
    changes.dispatchEvent(new CustomEvent('config', { detail: config }));
    await invoke('saveSettings', settings);
  }
  const zoom = (delta: number) =>
    update({ codeFontSize: normalizeCodeFontSizePreference(config.settings.codeFontSize + delta) });

  let writes = Promise.resolve();
  let pending = 0;
  const unsavedDrafts = new Set<string>();
  window.addEventListener('beforeunload', (event) => {
    if (pending || unsavedDrafts.size > 0) {
      event.preventDefault();
    }
  });
  function save(method: string, args: Array<unknown>, draftId?: string) {
    pending++;
    writes = writes
      .then(() => invoke<void>(method, ...args))
      .then(() => {
        if (draftId) {
          unsavedDrafts.delete(draftId);
        }
      })
      .catch((error) => {
        if (draftId && unsavedDrafts.has(draftId)) {
          return;
        }
        if (draftId) {
          unsavedDrafts.add(draftId);
        }
        window.alert(String(error));
      })
      .finally(() => {
        pending--;
      });
    return writes;
  }

  function subscribe<T>(name: string, callback: (event: T) => void) {
    const listener = (event: Event) => callback((event as CustomEvent<T>).detail);
    changes.addEventListener(name, listener);
    return () => changes.removeEventListener(name, listener);
  }
  const bridge = {
    askReviewAssistant: (request) => invoke('askReviewAssistant', request),
    changeReviewDraft: (...args) => {
      void save('changeReviewDraft', args, args[1]);
    },
    decreaseCodeFontSize: () => zoom(-1),
    getAgentSkillStatus: async () => defaultAgentSkillStatus,
    getConfig: async () => config,
    getDiffImageContent: (request) => invoke('getDiffImageContent', request),
    getDiffSectionContent: (request) => invoke('getDiffSectionContent', request),
    getFeatureFlags: async () => ({ walkthroughSharing: false }),
    getGitIdentity: () => invoke('getGitIdentity'),
    getKeyboardLayout: async () => null,
    getLaunchOptions: async () => startup.launchOptions,
    getNarrativeWalkthrough: (...args) => invoke('getNarrativeWalkthrough', ...args),
    getRepositoryHistory: (...args) => invoke('getRepositoryHistory', ...args),
    getRepositoryState: async (source) => {
      await writes;
      return invoke('getRepositoryState', source);
    },
    getReviewProjects: async () => [],
    getTerminalHelperStatus: async () => defaultTerminalHelperStatus,
    getUpdateStatus: async () => ({ currentVersion: '', phase: 'idle' }),
    increaseCodeFontSize: () => zoom(1),
    isWindowFullScreen: async () => true,
    markWindowReady: () => {},
    onConfigChanged: (callback) => subscribe('config', callback),
    onCopyPendingCommentsRequest: noEvents,
    onFindInDiffs: noEvents,
    onKeyboardLayoutChanged: noEvents,
    onOpenReviewSource: noEvents,
    onRefreshRequest: noEvents,
    onRepositoryChanged: (callback) => subscribe('repository', callback),
    onUpdateStatusChanged: noEvents,
    onWalkthroughProgress: (callback) => subscribe('progress', callback),
    onWindowFullScreenChanged: noEvents,
    resetCodeFontSize: () => update({ codeFontSize: CODE_FONT_SIZE_DEFAULT }),
    saveReviewProgress: (change) => save('saveReviewProgress', [change]),
    sendFeedback: (markdown) => invoke('sendFeedback', markdown),
    setDiffStyle: (diffStyle) => update({ diffStyle }),
    setProductionFirst: (productionFirst) => update({ productionFirst }),
    setShowOutdated: (showOutdated) => update({ showOutdated }),
    setWordWrap: (wordWrap) => update({ wordWrap }),
    webPanel: true,
  } satisfies Partial<Window['codiff']>;
  Object.assign(window, { codiff: bridge });
}
