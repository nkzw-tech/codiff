import { availableParallelism } from 'node:os';
import { resolve } from 'node:path';
import nkzw from '@nkzw/oxlint-config/vite-plus/with-sorting';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite-plus';

const testWorkers = Math.max(1, Math.min(4, Math.floor(availableParallelism() / 6)));

export default defineConfig({
  base: './',
  build: {
    chunkSizeWarningLimit: 10 * 1024,
  },
  fmt: {
    experimentalSortImports: {
      newlinesBetween: false,
    },
    experimentalSortPackageJson: {
      sortScripts: true,
    },
    ignorePatterns: [
      'coverage/',
      'dist/',
      'index.html',
      'pnpm-lock.yaml',
      'core/__generated__/',
      'core/node_modules/',
      'service/node_modules/',
      'service/dist/',
      'web/.fate/',
      'web/.void/',
      'web/.wrangler/',
      'web/node_modules/',
    ],
    singleQuote: true,
  },
  lint: {
    env: nkzw.env,
    extends: [nkzw],
    ignorePatterns: [
      'bin/',
      'dist/',
      'electron/',
      'core/node_modules/',
      'service/node_modules/',
      'service/dist/',
      'web/.fate/',
      'web/.void/',
      'web/.wrangler/',
      'web/node_modules/',
      'vite.config.ts.timestamp-*',
    ],
    options: { typeAware: true, typeCheck: true },
    // Enable these v3 rules individually as existing findings are addressed.
    rules: {
      'quality/no-array-filter-map': 'off',
      'quality/no-chained-type-assertions': 'off',
      'quality/no-conditional-empty-object-spread': 'off',
      'quality/no-known-value-widening': 'off',
      'quality/no-unknown-returns': 'off',
      'quality/no-unsafe-dictionary-type': 'off',
    },
  },
  optimizeDeps: {
    // ghostty-web inlines its WASM binary as a huge base64 data URL, which
    // stalls the dep optimizer; it ships as plain ESM, so skip prebundling.
    exclude: ['ghostty-web'],
  },
  pack: {
    copy: [
      // The bundled Apollo stylesheet references ./fonts/FiraCode-*.woff2.
      { from: 'fonts/firacode', rename: 'fonts', to: 'dist' },
      { from: 'App.css.d.ts', rename: 'styles.css.d.ts', to: 'dist' },
    ],
    deps: {
      // tsdown <0.23 compatibility: resolve external dependency subpaths.
      // Remove to preserve subpath imports as written (the new default).
      // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
      resolveDepSubpath: true,
    },
    dts: false,
    loader: {
      '.svg': 'dataurl',
    },
  },
  plugins: [react({ compiler: true })],
  resolve: {
    alias: [
      { find: /^react$/, replacement: resolve(__dirname, 'node_modules/react') },
      { find: /^react\/(.*)$/, replacement: `${resolve(__dirname, 'node_modules/react')}/$1` },
      { find: /^react-dom$/, replacement: resolve(__dirname, 'node_modules/react-dom') },
      {
        find: /^react-dom\/(.*)$/,
        replacement: `${resolve(__dirname, 'node_modules/react-dom')}/$1`,
      },
    ],
    conditions: ['@nkzw/codiff-source', 'module', 'browser', 'development|production'],
    dedupe: [
      '@base-ui/react',
      '@base-ui/utils',
      '@floating-ui/react-dom',
      '@nkzw/typeahead',
      '@phosphor-icons/react',
      'react',
      'react-dom',
    ],
  },
  run: {
    tasks: {
      'test:all': {
        command: 'vp check && vp test',
      },
    },
  },
  staged: {
    '*': 'vp check --fix',
  },
  test: {
    include: [
      'core/**/*.test.{ts,tsx}',
      'electron/**/*.test.ts',
      'service/**/*.test.ts',
      'web/**/*.test.{ts,tsx}',
    ],
    maxWorkers: testWorkers,
    // Resolve Apollo and its UI dependencies against the renderer’s React instance.
    server: {
      deps: {
        inline: [
          /use-sync-external-store/,
          /react-is/,
          /@base-ui/,
          /@floating-ui/,
          /@nkzw\/typeahead/,
          /@phosphor-icons/,
        ],
      },
    },
    setupFiles: ['./core/__tests__/setup.ts'],
  },
  worker: {
    format: 'es',
  },
});
