import type { ChangedFile, RepositoryState, ReviewProgressChange } from '../types.ts';
import {
  getHunkViewedKey,
  getSectionReviewHunkIds,
  getWalkthroughReviewKeyPrefix,
} from './review-identity.ts';
import { usesViewedFileState } from './source.ts';

const getViewedKey = (root: string) => `codiff:viewed:${root}`;

export const readViewed = (root: string): Record<string, string> => {
  try {
    return JSON.parse(localStorage.getItem(getViewedKey(root)) || '{}') as Record<string, string>;
  } catch {
    return {};
  }
};

export const writeViewed = (root: string, viewed: Record<string, string>) => {
  localStorage.setItem(getViewedKey(root), JSON.stringify(viewed));
};

export const reviewProgressChange = (
  root: string,
  file: ChangedFile,
  next: Record<string, string>,
  changedIds?: ReadonlyArray<string>,
): ReviewProgressChange | undefined => {
  if (!file.reviewFingerprint) {
    return;
  }
  const ids = file.sections.flatMap((section) => getSectionReviewHunkIds(file, section));
  return {
    fingerprint: file.reviewFingerprint,
    hunks: ids.map((id) => ({
      changed: !changedIds || changedIds.includes(id),
      id,
      viewed:
        next[file.path] === file.fingerprint ||
        next[getHunkViewedKey(file.path, id)] === file.fingerprint,
    })),
    path: file.path,
    root,
  };
};

export const readViewedForState = (
  state: RepositoryState,
  previous: Readonly<Record<string, string>> = {},
): Record<string, string> => {
  if (state.source.type !== 'pull-request') {
    const marks = usesViewedFileState(state.source) ? readViewed(state.root) : { ...previous };
    for (const file of state.files) {
      if (!file.sharedViewedHunks) {
        continue;
      }
      const prefix = getWalkthroughReviewKeyPrefix(file.path);
      delete marks[file.path];
      for (const key of Object.keys(marks)) {
        if (key.startsWith(prefix)) {
          delete marks[key];
        }
      }
      const viewed = new Set(file.sharedViewedHunks);
      const ids = file.sections.flatMap((section) => getSectionReviewHunkIds(file, section));
      if (ids.length && ids.every((id) => viewed.has(id))) {
        marks[file.path] = file.fingerprint;
      } else {
        for (const id of ids) {
          if (viewed.has(id)) {
            marks[getHunkViewedKey(file.path, id)] = file.fingerprint;
          }
        }
      }
    }
    return marks;
  }
  if (!state.viewedFiles) {
    return { ...previous };
  }
  // GitHub owns whole-file progress; keep local partial walkthrough progress
  // only while the file is unchanged and remains unviewed on GitHub.
  const partial: Record<string, string> = {};
  for (const file of state.files) {
    if (state.viewedFiles[file.path] || previous[file.path] === file.fingerprint) {
      continue;
    }
    const prefix = getWalkthroughReviewKeyPrefix(file.path);
    for (const [key, fingerprint] of Object.entries(previous)) {
      if (key.startsWith(prefix) && fingerprint === file.fingerprint) {
        partial[key] = fingerprint;
      }
    }
  }
  return { ...partial, ...state.viewedFiles };
};
