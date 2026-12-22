import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, test, vi } from 'vite-plus/test';
import { createDefaultConfig } from '../../core/config/defaults.ts';
import type { InboxRequest } from '../../core/inbox.ts';

function loadBridge(supportsPreferencePatches?: boolean) {
  let config = createDefaultConfig();
  const send = vi.fn(async (request: Extract<InboxRequest, { verb: 'preferences' }>) => {
    config = {
      keymap: { ...config.keymap, ...request.keymap },
      settings: { ...config.settings, ...request.settings },
    };
    return config;
  });
  const ipcRenderer = {
    invoke: async (channel: string, request: Parameters<typeof send>[0]) => {
      if (channel === 'codiff:getConfig') return { ...config, supportsPreferencePatches };
      if (channel === 'codiff:inbox') return send(request);
      return undefined;
    },
    on: vi.fn(),
  };
  const exposeInMainWorld = vi.fn<(_key: string, _api: Window['codiff']) => void>();
  runInNewContext(readFileSync(new URL('../preload.cjs', import.meta.url), 'utf8'), {
    document: { documentElement: { setAttribute: vi.fn() } },
    process: { platform: 'darwin' },
    require: () => ({ contextBridge: { exposeInMainWorld }, ipcRenderer }),
  });
  return { invoke: exposeInMainWorld.mock.calls[0][1].inbox!, send };
}

test('a reloaded window preserves themes and consecutive edits with an older main process', async () => {
  const { invoke, send } = loadBridge();
  const initial = createDefaultConfig();
  await Promise.all([
    invoke({ settings: { checkForUpdates: false }, verb: 'preferences' }),
    invoke({ settings: { interface: 'app' }, verb: 'preferences' }),
  ]);
  expect(send).toHaveBeenNthCalledWith(1, {
    keymap: initial.keymap,
    saveInterface: false,
    settings: { ...initial.settings, checkForUpdates: false },
    verb: 'preferences',
  });
  expect(send).toHaveBeenNthCalledWith(2, {
    keymap: initial.keymap,
    saveInterface: true,
    settings: { ...initial.settings, checkForUpdates: false, interface: 'app' },
    verb: 'preferences',
  });
});

test('current Electron receives just the changed preference', async () => {
  const { invoke, send } = loadBridge(true);
  const change = { settings: { checkForUpdates: false }, verb: 'preferences' } as const;
  await invoke(change);
  expect(send).toHaveBeenCalledWith(change);
});
