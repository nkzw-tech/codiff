import { readdir, readFile } from 'node:fs/promises';
import { expect, test } from 'vitest';

const readBuildFile = (path: string) =>
  readFile(new URL(`../web/dist/${path}`, import.meta.url), 'utf8');

const iconPaths = (svg: string) =>
  Array.from(svg.matchAll(/<path\b[^>]*\sd="([^"]+)"/g), ([, d]) => d);

test('the dark web icon uses the desktop artwork paths', async () => {
  const source = await readFile(
    new URL('../electron/icons/Codiff.icon/Assets/codiff.svg', import.meta.url),
    'utf8',
  );
  const original = iconPaths(source);
  expect(original.length).toBeGreaterThan(0);
  expect(iconPaths(await readBuildFile('client/icon-dark.svg'))).toEqual(original);
});

test('serves built assets outside the Worker', async () => {
  const config = JSON.parse(await readBuildFile('ssr/wrangler.json'));
  expect(config.compatibility_flags).toContain('new_module_registry');
  expect(config.assets.run_worker_first).toEqual(
    expect.arrayContaining([
      '/**',
      '!/__assets-v2/*',
      '!/fonts/*',
      '!/guide/index.md',
      '!/guide/llms.txt',
      '!/guide/llms-full.txt',
      '!/llms.txt',
      '!/icon.png',
      '!/icon-dark.svg',
      '!/apple-touch-icon.png',
    ]),
  );
  expect(config.assets.run_worker_first).not.toContain('!/guide/*');
  const headers = await readBuildFile('client/_headers');
  expect(headers).toContain(
    '/__assets-v2/*\n  Cache-Control: public, max-age=31536000, immutable\n',
  );
});

test('deploys the same asset routing, cache headers and preload manifest as the local build', async () => {
  const worker = new URL('../web/.cloudflare/output/v1/workers/default/', import.meta.url);
  const deployed = JSON.parse(await readFile(new URL('worker.config.json', worker), 'utf8'));
  const wrangler = JSON.parse(await readBuildFile('ssr/wrangler.json'));
  expect(deployed.assets.runWorkerFirst).toEqual(wrangler.assets.run_worker_first);
  for (const file of [
    '_headers',
    '.vite/manifest.json',
    'llms.txt',
    'guide/index.md',
    'guide/llms-full.txt',
  ]) {
    expect(await readFile(new URL('assets/' + file, worker), 'utf8')).toBe(
      await readBuildFile('client/' + file),
    );
  }
});

test('llms.txt lists every page of the guide', async () => {
  const pages = (await readdir(new URL('../web/guide/', import.meta.url))).filter((name) =>
    name.endsWith('.md'),
  );
  const index = await readBuildFile('client/llms.txt');
  expect(await readBuildFile('client/guide/llms.txt')).toBe(index);
  const full = await readBuildFile('client/guide/llms-full.txt');
  for (const page of pages) {
    expect(index).toContain(`](https://codiff.dev/guide/${page}): `);
    expect(full).toContain(await readBuildFile(`client/guide/${page}`));
  }
});
