import { createRequire } from 'node:module';
import { expect, test } from 'vite-plus/test';

const require = createRequire(import.meta.url);
const { packagerConfig } = require('../../forge.config.cjs') as {
  packagerConfig: { ignore: ReadonlyArray<RegExp> };
};

const ignored = (path: string) => packagerConfig.ignore.some((pattern) => pattern.test(path));

test('desktop packages exclude local web state and agent runs', () => {
  for (const path of [
    '/.env',
    '/web',
    '/web/.env',
    '/web/.wrangler/state',
    '/service',
    '/test',
    '/evals/runs',
    '/config/.env.local',
    '/electron/.dev.vars',
    '/electron/__tests__',
  ]) {
    expect(ignored(path), path).toBe(true);
  }
  for (const path of [
    '/package.json',
    '/electron/main.cjs',
    '/dist/index.html',
    '/bin/codiff-app',
    '/config',
    '/codex',
    '/node_modules',
  ]) {
    expect(ignored(path), path).toBe(false);
  }
});
