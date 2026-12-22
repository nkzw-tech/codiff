import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getHighlighterThemeStyles, getSharedHighlighter } from '@pierre/diffs';
import { expect, test, vi } from 'vite-plus/test';
import { readCodeThemes } from '../../electron/code-themes.cjs';
import { readConfig } from '../../electron/config.cjs';
import { getCodeHighlighterOptions, getCodeThemeStyle } from '../lib/code-view-options.ts';
import { createTemporaryDirectorySync } from './helpers/resources.ts';

const night = {
  appearance: 'dark',
  name: 'Example',
  style: { created: '#3580cc', deleted: '#dc7111', 'editor.background': '#222222' },
};
const day = { ...night, appearance: 'light', style: { created: '#005599' } };

test('an omitted code theme uses the built-in colors', () => {
  expect(readCodeThemes(undefined)).toEqual({});
});

test('one installed JSON theme works in both appearances and supplies the diff and sidebar colors', async () => {
  using dir = createTemporaryDirectorySync('codiff-code-theme.');
  const pkg = join(dir.path, 'node_modules', 'example-theme');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ exports: './theme.json' }));
  writeFileSync(join(pkg, 'theme.json'), JSON.stringify(night));
  writeFileSync(
    join(dir.path, 'codiff.jsonc'),
    JSON.stringify({ settings: { codeTheme: 'example-theme' } }),
  );
  const config = readConfig(dir.path);
  const themes = readCodeThemes(config.settings.codeTheme, dir.path);
  expect(themes.dark).toEqual(themes.light);
  expect(themes.light?.style).toEqual(night.style);
  expect(getCodeThemeStyle(themes.light)).toMatchObject({
    '--diff-deletion': night.style.deleted,
    '--trees-git-added-color-override': night.style.created,
  });
  const { preferredHighlighter, theme } = getCodeHighlighterOptions(themes.light);
  expect(typeof theme).toBe('string');
  const highlighter = await getSharedHighlighter({
    langs: ['text'],
    preferredHighlighter,
    themes: [themes.light!.name],
  });
  const css = getHighlighterThemeStyles({ highlighter, theme });
  expect(css).toContain('--diffs-addition-color:#3580cc');
  expect(css).toContain('--diffs-deletion-color:#dc7111');
  expect(css).toContain('--diffs-bg:#222222');
});

test('loads family variants by appearance, detects edits, and falls back per mode', () => {
  using dir = createTemporaryDirectorySync('codiff-code-theme.');
  const file = join(dir.path, 'family.json');
  writeFileSync(file, JSON.stringify({ themes: [night, day] }));
  const original = readCodeThemes('family.json', dir.path);
  expect(original.dark?.style).toEqual(night.style);
  expect(original.light?.style).toEqual(day.style);
  expect(original.light?.name).not.toBe(original.dark?.name);
  writeFileSync(file, JSON.stringify({ ...night, style: { created: '#aabbcc' } }));
  writeFileSync(join(dir.path, 'invalid.json'), '{}');
  using warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const next = readCodeThemes({ dark: file, light: 'invalid.json' }, dir.path);
  expect(warn).toHaveBeenCalledOnce();
  expect(next.light).toBeUndefined();
  expect(next.dark?.name).not.toBe(original.dark?.name);
  expect(getCodeHighlighterOptions(next.light).theme).toEqual({ dark: 'Dunkel', light: 'Licht' });
  expect(readCodeThemes({ dark: 'missing.json' }, dir.path)).toEqual({});
  expect(readCodeThemes({ light: file }, dir.path)).toEqual({ light: next.dark });
  expect(readCodeThemes('', dir.path)).toEqual({});
});
