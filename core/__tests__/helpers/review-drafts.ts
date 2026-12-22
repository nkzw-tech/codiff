import { createRequire } from 'node:module';
import { createTemporaryDirectorySync, createTemporaryEnvironment } from './resources.ts';

const { changeDraft, publishDrafts, readDrafts } = createRequire(import.meta.url)(
  '../../../electron/review-state.cjs',
) as typeof import('../../../electron/review-state.cjs');

// Exercise the same SQLite compare-and-swap as Electron and the Rust TUI.
export function createReviewDraftStore() {
  const dir = createTemporaryDirectorySync('codiff-review-');
  const env = createTemporaryEnvironment({ CODIFF_CONFIG_DIR: dir.path });
  return {
    bridge: {
      changeReviewDraft: changeDraft,
      readReviewDrafts: (scope: string) => readDrafts(scope).filter((draft) => 'filePath' in draft),
      readReviewSummary: (scope: string, id: string) =>
        readDrafts(scope).find((draft) => draft.id === id) ?? null,
    },
    publishDrafts,
    [Symbol.dispose]() {
      env[Symbol.dispose]();
      dir[Symbol.dispose]();
    },
  };
}
