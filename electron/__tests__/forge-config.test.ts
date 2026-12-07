import { createRequire } from 'node:module';
import { expect, test } from 'vite-plus/test';

const require = createRequire(import.meta.url);
const config = require('../../forge.config.cjs') as {
  packagerConfig: { ignore: ReadonlyArray<RegExp> };
};

test('desktop packaging excludes deterministic examples and screenshots', () => {
  expect(config.packagerConfig.ignore.some((pattern) => pattern.test('/examples'))).toBe(true);
  expect(
    config.packagerConfig.ignore.some((pattern) =>
      pattern.test('/examples/definition-navigation/screenshots/command-click.png'),
    ),
  ).toBe(true);
});

test('desktop packaging excludes the terminal mode sources and their builds', () => {
  for (const path of [
    '/crates/codiff/src/main.rs',
    '/target/debug/codiff',
    '/Cargo.toml',
    '/Cargo.lock',
    '/rust-toolchain.toml',
    '/.rustfmt.toml',
  ]) {
    expect(config.packagerConfig.ignore.some((pattern) => pattern.test(path))).toBe(true);
  }
});

test('desktop packaging includes bundled Antigravity skills', () => {
  expect(config.packagerConfig.ignore.some((pattern) => pattern.test('/agy'))).toBe(false);
  expect(
    config.packagerConfig.ignore.some((pattern) => pattern.test('/agy/skills/codiff/SKILL.md')),
  ).toBe(false);
});
