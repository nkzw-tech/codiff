import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import react from '@vitejs/plugin-react';
import { build, type Plugin, type UserConfig } from 'vite-plus';

const root = import.meta.dirname;

// GitHub rejects attachments over 25 MB and the viewer alone is close to that, so it ships gzipped.
// An inline module, unlike a blob import, also runs where the page's policy forbids blob scripts.
const loader = String.raw`
const encoded = document.getElementById('codiff-viewer').textContent;
const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
const script = document.createElement('script');
script.type = 'module';
script.textContent = await new Response(stream).text();
document.body.append(script);
`;

const packScript = (code: string) =>
  `<script id="codiff-viewer" type="text/plain">${gzipSync(code, { level: 9 }).toString('base64')}</script>` +
  `<script type="module">${loader}</script>`;

/** Folds the emitted script and stylesheet into the page, leaving `export.html` on its own. */
const singleFile = (): Plugin => ({
  enforce: 'post',
  generateBundle: {
    handler(_options, bundle) {
      const page = bundle['index.html'];
      if (page?.type !== 'asset') {
        this.error('The export viewer did not emit a page.');
      }

      let html = String(page.source);
      for (const [fileName, output] of Object.entries(bundle)) {
        if (output === page) {
          continue;
        }
        const reference = new RegExp(
          String.raw`<(script|link)\b[^>]*"\./${RegExp.escape(fileName)}"[^>]*>(?:</script>)?`,
        );
        if (!reference.test(html)) {
          this.error(`The export viewer cannot inline ${fileName}.`);
        }
        html = html.replace(reference, () =>
          output.type === 'chunk'
            ? packScript(output.code)
            : `<style>${String(output.source)}</style>`,
        );
        delete bundle[fileName];
      }
      delete bundle['index.html'];
      this.emitFile({ fileName: 'export.html', source: html, type: 'asset' });
    },
    // Vite resolves its preload markers in this hook, so the script is only final afterwards.
    order: 'post',
  },
  name: 'codiff:single-file',
});

/** Builds the standalone viewer next to the desktop renderer, so every app build includes it. */
export const exportViewer = (resolveOptions: UserConfig['resolve']): Plugin => ({
  apply: 'build',
  async closeBundle(error?: Error) {
    if (error) {
      return;
    }
    await build({
      base: './',
      build: {
        assetsInlineLimit: () => true,
        chunkSizeWarningLimit: 20 * 1024,
        cssCodeSplit: false,
        emptyOutDir: false,
        modulePreload: false,
        outDir: resolve(root, '../../dist'),
        rolldownOptions: { output: { codeSplitting: false } },
      },
      configFile: false,
      plugins: [
        {
          enforce: 'pre',
          name: 'codiff:inline-worker',
          resolveId: (id) =>
            id === './code-view-worker.ts' ? resolve(root, 'worker.ts') : undefined,
        },
        react({ compiler: true }),
        singleFile(),
      ],
      resolve: resolveOptions,
      root,
    });
  },
  name: 'codiff:export-viewer',
});
