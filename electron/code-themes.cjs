// @ts-check

const { createHash } = require('node:crypto');
const { existsSync, readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { homedir } = require('node:os');
const { extname, join, resolve } = require('node:path');
const { parseJsonc } = require('./config.cjs');
const { getConfigDir } = require('./config-dir.cjs');

/** @typedef {import('../core/config/types.ts').CodeTheme} CodeTheme */
/** @typedef {import('../core/config/types.ts').CodeThemeSetting} CodeThemeSetting */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** @param {unknown} theme @returns {theme is CodeTheme} */
const isTheme = (theme) =>
  isRecord(theme) &&
  typeof theme.name === 'string' &&
  (theme.appearance === 'light' || theme.appearance === 'dark') &&
  isRecord(theme.style);

/**
 * @param {CodeThemeSetting} [setting]
 * @param {string} [configDir]
 * @returns {Partial<Record<'dark' | 'light', CodeTheme>>}
 */
const readCodeThemes = (setting = '', configDir = getConfigDir()) => {
  const paths = typeof setting === 'string' ? { dark: setting, light: setting } : setting;
  /** @type {Partial<Record<'dark' | 'light', CodeTheme>>} */
  const result = {};
  for (const source of new Set([paths.light, paths.dark])) {
    if (!source) continue;
    try {
      const local = source.startsWith('~/')
        ? join(homedir(), source.slice(2))
        : resolve(configDir, source);
      const file = existsSync(local)
        ? local
        : createRequire(resolve(configDir, 'codiff.jsonc')).resolve(source);
      if (!['.json', '.jsonc'].includes(extname(file)))
        throw new Error('Expected a JSON theme file.');
      const raw = parseJsonc(readFileSync(file, 'utf8'));
      const themes =
        isRecord(raw) && Array.isArray(raw.themes)
          ? raw.themes.filter(isTheme)
          : [raw].filter(isTheme);
      if (!themes.length) throw new Error('Expected a Zed theme or theme family.');
      for (const mode of /** @type {const} */ (['light', 'dark'])) {
        if (paths[mode] !== source) continue;
        const theme =
          themes.length === 1 ? themes[0] : themes.find((entry) => entry.appearance === mode);
        if (theme) {
          // Pierre caches by name. Distinguish edits and unrelated files with the same display name.
          const hash = createHash('sha256').update(JSON.stringify(theme)).digest('hex');
          result[mode] = { ...theme, name: `codiff-${hash}` };
        }
      }
    } catch (error) {
      console.warn(`Could not load Codiff code theme "${source}".`, error);
    }
  }
  return result;
};

module.exports = { readCodeThemes };
