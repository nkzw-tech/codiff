import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vite-plus/test';
import packageJson from '../../package.json' with { type: 'json' };
import schema from '../config/codiff-config.schema.json' with { type: 'json' };
import { createDefaultConfig } from '../config/defaults.ts';
import { createTemporaryDirectorySync, createTemporaryEnvironment } from './helpers/resources.ts';

const require = createRequire(import.meta.url);
const {
  createDefaultConfig: createElectronDefaultConfig,
  readConfig,
  watchConfig,
  writeConfig,
} = require('../../electron/config.cjs') as {
  createDefaultConfig: typeof createDefaultConfig;
  readConfig: () => ReturnType<typeof createDefaultConfig>;
  watchConfig: (onChange: (config: ReturnType<typeof createDefaultConfig>) => void) => () => void;
  writeConfig: (
    config: ReturnType<typeof createDefaultConfig>,
    options?: { saveInterface?: boolean },
  ) => void;
};

const readElectronConfig = (raw: unknown) => {
  using home = createTemporaryDirectorySync('codiff-config-home.');
  using _environment = createTemporaryEnvironment({ HOME: home.path });
  const configDirectory = join(home.path, '.codiff');
  mkdirSync(configDirectory);
  writeFileSync(join(configDirectory, 'codiff.jsonc'), `${JSON.stringify(raw)}\n`);
  return readConfig();
};

const readElectronConfigText = (text: string) => {
  using home = createTemporaryDirectorySync('codiff-config-home.');
  using _environment = createTemporaryEnvironment({ HOME: home.path });
  const configDirectory = join(home.path, '.codiff');
  mkdirSync(configDirectory);
  writeFileSync(join(configDirectory, 'codiff.jsonc'), text);
  return readConfig();
};

const getSchemaDefaults = (section: 'keymap' | 'settings') =>
  Object.fromEntries(
    Object.entries(schema.properties[section].properties).map(([key, property]) => [
      key,
      property.default,
    ]),
  );

test.each([
  ['custom', 'xdg', 'custom'],
  ['', 'xdg', 'xdg/codiff'],
  [undefined, undefined, '.codiff'],
  ['', '', '.codiff'],
  [undefined, 'relative', '.codiff'],
] as const)(
  'config directory precedence: CODIFF_CONFIG_DIR=%s, XDG_CONFIG_HOME=%s',
  (custom, xdg, target) => {
    using home = createTemporaryDirectorySync('codiff-config-path.');
    using _environment = createTemporaryEnvironment({
      CODIFF_CONFIG_DIR: custom ? join(home.path, custom) : custom,
      HOME: home.path,
      XDG_CONFIG_HOME: xdg === 'xdg' ? join(home.path, xdg) : xdg,
    });
    const config = createDefaultConfig();
    config.settings.codeFontSize = 19;
    writeConfig(config);
    expect(existsSync(join(home.path, target, 'codiff.jsonc'))).toBe(true);
    expect(readConfig().settings.codeFontSize).toBe(19);
  },
);

test('saving the settings keeps the terminal mode settings', () => {
  using home = createTemporaryDirectorySync('codiff-config-terminal.');
  using _environment = createTemporaryEnvironment({ HOME: home.path });
  const configDirectory = join(home.path, '.codiff');
  mkdirSync(configDirectory);
  const terminal = { keys: { quit: 'x' }, walkthrough: false };
  writeFileSync(join(configDirectory, 'codiff.jsonc'), `${JSON.stringify({ terminal })}\n`);

  const config = readConfig();
  config.settings.codeFontSize = 19;
  writeFileSync(join(configDirectory, 'codiff.jsonc'), '{');
  writeConfig(config);

  const configPath = join(configDirectory, 'codiff.jsonc');
  const saved = JSON.parse(readFileSync(configPath, 'utf8'));
  expect(saved.terminal).toEqual(terminal);
  expect(saved.settings.codeFontSize).toBe(19);

  // A file broken while it is edited by hand keeps the terminal mode settings last read.
  writeFileSync(configPath, '{ "terminal": ');
  writeConfig(config);
  expect(JSON.parse(readFileSync(configPath, 'utf8')).terminal).toEqual(terminal);
});

test('desktop saves preserve a launcher preference set after the window opened', () => {
  using directory = createTemporaryDirectorySync('codiff-interface.');
  using _environment = createTemporaryEnvironment({ CODIFF_CONFIG_DIR: directory.path });
  const config = readConfig();
  writeConfig(config);
  const path = join(directory.path, 'codiff.jsonc');
  expect(JSON.parse(readFileSync(path, 'utf8')).settings).not.toHaveProperty('interface');
  writeFileSync(path, '{"settings":{"interface":"tui"}}');
  writeConfig(config);
  expect(readConfig().settings.interface).toBe('tui');
});

test('changing the launcher preference explicitly keeps terminal settings', () => {
  using directory = createTemporaryDirectorySync('codiff-interface.');
  using _environment = createTemporaryEnvironment({ CODIFF_CONFIG_DIR: directory.path });
  const path = join(directory.path, 'codiff.jsonc');
  writeFileSync(path, '{"settings":{"interface":"tui"},"terminal":{"walkthrough":false}}');
  const config = readConfig();
  config.settings.interface = 'app';
  writeConfig(config, { saveInterface: true });
  expect(readConfig().settings.interface).toBe('app');
  delete config.settings.interface;
  writeConfig(config, { saveInterface: true });
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  expect(saved.settings).not.toHaveProperty('interface');
  expect(saved.terminal).toEqual({ walkthrough: false });
});

test('default view is saved separately from the launcher interface', () => {
  using directory = createTemporaryDirectorySync('codiff-default-view.');
  using _environment = createTemporaryEnvironment({ CODIFF_CONFIG_DIR: directory.path });
  const path = join(directory.path, 'codiff.jsonc');
  writeFileSync(path, '{"settings":{"interface":"tui","defaultView":"other"}}');
  const config = readConfig();
  expect(config.settings.defaultView).toBe('review');
  config.settings.defaultView = 'inbox';
  writeConfig(config);
  expect(readConfig().settings).toMatchObject({ defaultView: 'inbox', interface: 'tui' });
});

test('schema defaults match config defaults', () => {
  const defaults = createDefaultConfig();

  expect(getSchemaDefaults('settings')).toEqual(defaults.settings);
  expect(getSchemaDefaults('keymap')).toEqual(defaults.keymap);
});

test('electron and renderer defaults match', () => {
  expect(createElectronDefaultConfig()).toEqual(createDefaultConfig());
});

test('electron config normalizes diffView settings', () => {
  expect(readElectronConfig({}).settings.diffView).toBe('new');
  expect(readElectronConfig({ settings: { diffView: 'classic' } }).settings.diffView).toBe(
    'classic',
  );
  expect(readElectronConfig({ settings: { diffView: 'new' } }).settings.diffView).toBe('new');
  expect(readElectronConfig({ settings: { diffView: 'legacy' } }).settings.diffView).toBe('new');
  expect(readElectronConfig({ settings: { diffView: 42 } }).settings.diffView).toBe('new');
});

test('electron config normalizes code font settings', () => {
  expect(readElectronConfig({}).settings.codeFontFamily).toBe('');
  expect(readElectronConfig({}).settings.codeFontSize).toBe(13);

  expect(
    readElectronConfig({
      settings: {
        codeFontFamily: '  JetBrains Mono  ',
        codeFontSize: 14.6,
      },
    }).settings,
  ).toMatchObject({
    codeFontFamily: 'JetBrains Mono',
    codeFontSize: 15,
  });

  expect(
    readElectronConfig({ settings: { codeFontFamily: 42, codeFontSize: 'large' } }).settings,
  ).toMatchObject({
    codeFontFamily: '',
    codeFontSize: 13,
  });
  expect(readElectronConfig({ settings: { codeFontSize: 8 } }).settings.codeFontSize).toBe(10);
  expect(readElectronConfig({ settings: { codeFontSize: 99 } }).settings.codeFontSize).toBe(32);
});

test('older configs ignore the retired sidebar position without losing other preferences', () => {
  const { settings } = readElectronConfig({
    settings: { sidebarPosition: 'right', theme: 'dark' },
  });
  expect(settings).not.toHaveProperty('sidebarPosition');
  expect(settings.theme).toBe('dark');
});

test('old configurations retain automatic reasoning and custom values survive save and reload', async () => {
  expect(readElectronConfig({}).settings.openAIReasoningEffort).toBe('');
  expect(
    readElectronConfig({ settings: { openAIReasoningEffort: 42 } }).settings.openAIReasoningEffort,
  ).toBe('');
  using home = createTemporaryDirectorySync('codiff-model-config.');
  using _environment = createTemporaryEnvironment({ HOME: home.path });
  const configDirectory = join(home.path, '.codiff');
  mkdirSync(configDirectory);
  writeFileSync(
    join(configDirectory, 'codiff.jsonc'),
    JSON.stringify({ settings: { openAIModel: 'gpt-6.1-sol', openAIReasoningEffort: ' high ' } }),
  );
  const config = readConfig();
  expect(config.settings).toMatchObject({
    openAIModel: 'gpt-6.1-sol',
    openAIReasoningEffort: 'high',
  });
  let reloaded: ReturnType<typeof createDefaultConfig> | undefined;
  const stop = watchConfig((next) => {
    reloaded = next;
  });
  try {
    writeConfig({ ...config, settings: { ...config.settings, openAIReasoningEffort: 'ultra' } });
    expect(readConfig().settings).toMatchObject({
      openAIModel: 'gpt-6.1-sol',
      openAIReasoningEffort: 'ultra',
    });
    await vi.waitFor(
      () =>
        expect(reloaded?.settings).toMatchObject({
          openAIModel: 'gpt-6.1-sol',
          openAIReasoningEffort: 'ultra',
        }),
      { timeout: 5000 },
    );
  } finally {
    stop();
  }
});

test('electron config keeps custom walkthrough prompt text only when it is a string', () => {
  expect(
    readElectronConfig({
      settings: {
        walkthroughPrompt: 'Respond in German with product-review terminology.',
      },
    }).settings.walkthroughPrompt,
  ).toBe('Respond in German with product-review terminology.');

  expect(
    readElectronConfig({
      settings: {
        walkthroughPrompt: ['Respond in German'],
      },
    }).settings.walkthroughPrompt,
  ).toBe('');
});

test('electron config strips trailing commas without changing strings', () => {
  const config = readElectronConfigText(`{
    // JSONC comments and trailing commas remain supported.
    "settings": {
      "walkthroughPrompt": "Preserve comma,} and comma,] with an escaped quote: \\"",
      "wordWrap": false,
    },
    "keymap": {
      "nextHunk": ["j", "n",],
    },
  }`);

  expect(config.settings.walkthroughPrompt).toBe(
    'Preserve comma,} and comma,] with an escaped quote: "',
  );
  expect(config.settings.wordWrap).toBe(false);
  expect(config.keymap.nextHunk).toEqual(['j', 'n']);
});

test('electron defaults load from packaged app shape', () => {
  const packageRoot = mkdtempSync(join(tmpdir(), 'codiff-package-shape.'));
  mkdirSync(join(packageRoot, 'config'));
  mkdirSync(join(packageRoot, 'electron'));
  copyFileSync('config/defaults.json', join(packageRoot, 'config/defaults.json'));
  copyFileSync('electron/config-dir.cjs', join(packageRoot, 'electron/config-dir.cjs'));
  copyFileSync('electron/config.cjs', join(packageRoot, 'electron/config.cjs'));

  const packageRequire = createRequire(join(packageRoot, 'electron/config.cjs'));
  expect(packageRequire('./config.cjs').createDefaultConfig()).toEqual(createDefaultConfig());
});

test('npm package includes runtime config and bundled skills', () => {
  expect(packageJson.files).toContain('agy');
  expect(packageJson.files).toContain('config');
  expect(packageJson.files).toContain('codex');
  expect(packageJson.files).toContain('claude');
  expect(packageJson.files).toContain('opencode');
  expect(packageJson.files).toContain('pi');
});
