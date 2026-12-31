import { readdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  getWorkerAssetsDir,
  getWorkerConfigPath,
  writeAssets,
} from '@cloudflare/build-output-utils';
import { writeGuide } from './guide.ts';

// Void emits individual Cloudflare bypass rules, but Codiff has more chunks than
// Cloudflare's 100-rule limit. Exclude the fingerprinted directory as a whole.
export const optimizeBuild = async (root: string, assetsDir: string) => {
  const clientDir = resolve(root, 'dist/client');
  const wranglerPath = resolve(root, 'dist/ssr/wrangler.json');
  const workerConfigPath = getWorkerConfigPath(root);

  const downloads = await writeGuide(root, clientDir);
  await writeAssets({ root, sourceDirectory: clientDir });

  // Auth middleware can apply private/no-store headers to signed-in asset requests. Bypass the
  // Worker for emitted files and let the asset layer cache fingerprinted files for a year.
  const entries = await readdir(clientDir, { withFileTypes: true });
  const exclusions = entries
    .filter(({ name }) => !name.startsWith('.') && name !== '_headers' && name !== 'guide')
    .map((entry) => (entry.isDirectory() ? `!/${entry.name}/*` : `!/${entry.name}`))
    .concat(downloads.map((file) => '!/guide/' + file))
    .toSorted();
  const wrangler = JSON.parse(await readFile(wranglerPath, 'utf8'));
  // Void deploys Cloudflare Build Output and checks its settings against the Wrangler config.
  const worker = JSON.parse(await readFile(workerConfigPath, 'utf8'));
  const runWorkerFirst = ['/**', ...exclusions];
  wrangler.assets.run_worker_first = runWorkerFirst;
  worker.assets.runWorkerFirst = runWorkerFirst;
  await writeFile(wranglerPath, `${JSON.stringify(wrangler, null, 2)}\n`);
  await writeFile(workerConfigPath, `${JSON.stringify(worker)}\n`);

  for (const dir of [clientDir, getWorkerAssetsDir(root)]) {
    await writeFile(
      resolve(dir, '_headers'),
      `/${assetsDir}/*\n  Cache-Control: public, max-age=31536000, immutable\n`,
    );
  }
};
