import { readFile } from 'node:fs/promises';
import { expect, test } from 'vitest';

const readBuildFile = (path: string) =>
  readFile(new URL(`../web/dist/${path}`, import.meta.url), 'utf8');

test('serves built assets outside the Worker and preloads only the shared layout', async () => {
  const config = JSON.parse(await readBuildFile('ssr/wrangler.json'));
  expect(config.compatibility_flags).toContain('new_module_registry');
  expect(config.assets.run_worker_first).toEqual(
    expect.arrayContaining([
      '/**',
      '!/__assets-v2/*',
      '!/fonts/*',
      '!/icon.png',
      '!/apple-touch-icon.png',
    ]),
  );
  expect(await readBuildFile('client/_headers')).toContain(
    '/__assets-v2/*\n  Cache-Control: public, max-age=31536000, immutable\n',
  );
  const manifest = JSON.parse(await readBuildFile('client/.vite/manifest.json'));
  const entry = manifest['virtual:void-pages-client'];
  expect(entry.imports).toContain('pages/layout.tsx');
  expect(entry.imports).not.toContain('pages/p/[slug].tsx');
  expect(entry.imports).not.toContain('pages/w/[slug].tsx');
  expect(entry.dynamicImports).toEqual(
    expect.arrayContaining([
      'pages/index.tsx',
      'pages/stats.tsx',
      'pages/connect/[code].tsx',
      'pages/p/[slug].tsx',
      'pages/w/[slug].tsx',
    ]),
  );
});

test('deploys the same asset routing, cache headers and preload manifest as the local build', async () => {
  const worker = new URL('../web/.cloudflare/output/v1/workers/default/', import.meta.url);
  const deployed = JSON.parse(await readFile(new URL('worker.config.json', worker), 'utf8'));
  const wrangler = JSON.parse(await readBuildFile('ssr/wrangler.json'));
  expect(deployed.assets.runWorkerFirst).toEqual(wrangler.assets.run_worker_first);
  for (const file of ['_headers', '.vite/manifest.json']) {
    expect(await readFile(new URL('assets/' + file, worker), 'utf8')).toBe(
      await readBuildFile('client/' + file),
    );
  }
});
