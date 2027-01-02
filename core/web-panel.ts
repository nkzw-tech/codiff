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
  const layout = window.matchMedia?.('(max-width: 720px)');
  const preferredStyle = startup.config.settings.diffStyle;
  let explicitStyle = false;
  let config = startup.config;
  const applyLayout = () => {
    if (explicitStyle) {
      return;
    }
    const diffStyle = layout?.matches ? 'unified' : preferredStyle;
    if (config.settings.diffStyle !== diffStyle) {
      config = { ...config, settings: { ...config.settings, diffStyle } };
      changes.dispatchEvent(new CustomEvent('config', { detail: config }));
    }
  };
  const changes = new EventTarget();
  applyLayout();
  layout?.addEventListener('change', applyLayout);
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

  // The synchronous editor advances its expected body on every edit. Retry a failed
  // write before its successor so the server never compares against a skipped body.
  type Edit = Parameters<NonNullable<Window['codiff']['changeReviewDraft']>>;
  let writes = Promise.resolve();
  let pending = 0;
  let sequence = 0;
  const unsaved = new Map<string, Array<{ args: Edit; sequence: number }>>();
  window.addEventListener('beforeunload', (event) => {
    if (pending || unsaved.size) {
      event.preventDefault();
    }
  });

  async function flush(key: string) {
    const queue = unsaved.get(key);
    if (!queue) {
      return;
    }
    while (queue.length) {
      const edit = queue[0];
      await invoke('changeReviewDraft', ...edit.args, edit.sequence);
      queue.shift();
    }
    unsaved.delete(key);
  }

  function save(write: () => Promise<void>) {
    pending++;
    writes = writes
      .then(write)
      .catch((error) => window.alert(String(error)))
      .finally(() => {
        pending--;
      });
    return writes;
  }

  function changeReviewDraft(...args: Edit) {
    const key = JSON.stringify(args.slice(0, 2));
    const edit = { args, sequence: ++sequence };
    void save(async () => {
      const queue = unsaved.get(key);
      if (queue) {
        // Keep the first unacknowledged edit and coalesce later keystrokes.
        const [scope, id, , draft] = args;
        queue[1] = { ...edit, args: [scope, id, queue[0].args[3]?.body ?? null, draft] };
      } else {
        unsaved.set(key, [edit]);
      }
      try {
        await flush(key);
      } catch (error) {
        if (!queue) {
          throw error;
        }
      }
    });
  }

  async function flushDrafts() {
    const retry = writes.then(async () => {
      for (const key of unsaved.keys()) {
        await flush(key);
      }
    });
    // Keep retries in the same queue, but let a failed refresh reject its caller.
    writes = retry.catch(() => {});
    await retry;
  }

  function subscribe<T>(name: string, callback: (event: T) => void) {
    const listener = (event: Event) => callback((event as CustomEvent<T>).detail);
    changes.addEventListener(name, listener);
    return () => changes.removeEventListener(name, listener);
  }
  const bridge = {
    askReviewAssistant: (request) => invoke('askReviewAssistant', request),
    changeReviewDraft,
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
      await flushDrafts();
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
    saveReviewProgress: (change) => save(() => invoke<void>('saveReviewProgress', change)),
    sendFeedback: (markdown, comments) => invoke('sendFeedback', markdown, comments),
    setDiffStyle: (diffStyle) => {
      explicitStyle = true;
      return update({ diffStyle });
    },
    setDiffView: (diffView) => update({ diffView }),
    setProductionFirst: (productionFirst) => update({ productionFirst }),
    setShowOutdated: (showOutdated) => update({ showOutdated }),
    setWordWrap: (wordWrap) => update({ wordWrap }),
    webPanel: true,
  } satisfies Partial<Window['codiff']>;
  Object.assign(window, { codiff: bridge });
}
