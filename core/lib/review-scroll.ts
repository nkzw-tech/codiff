import type { ChangedFile } from '../types.ts';
import type { CodeViewInstance } from './app-types.ts';
import { DEFAULT_PADDING } from './code-view-options.ts';
import { getFirstVisibleSection, getItemId } from './diff.ts';

type ReviewScrollViewer = Pick<CodeViewInstance, 'getScrollTop' | 'getTopForItem'>;

export function activeScrollItem<T>(
  viewer: ReviewScrollViewer,
  items: ReadonlyArray<T>,
  getId: (item: T) => string | undefined,
) {
  if (!items.length) {
    return;
  }
  const activationTop = viewer.getScrollTop() + DEFAULT_PADDING;
  // CodeView lays out sections in file order. Search the current geometry
  // directly so expanding a hunk never leaves behind stale offsets.
  let active: T | undefined;
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    let index = middle;
    let top;
    // During a layout change some items may not have a position yet.
    while (index < high) {
      const id = getId(items[index]);
      top = id == null ? undefined : viewer.getTopForItem(id);
      if (top != null) {
        break;
      }
      index++;
    }
    if (top == null || top > activationTop) {
      high = middle;
    } else {
      active = items[index];
      low = index + 1;
    }
  }
  return active;
}

export const getSelectedPathFromScroll = (
  viewer: ReviewScrollViewer,
  files: ReadonlyArray<ChangedFile>,
  showWhitespace: boolean,
) => {
  const active = activeScrollItem(viewer, files, (file) => {
    const section = getFirstVisibleSection(file, showWhitespace);
    return section ? getItemId(section) : undefined;
  });
  return active?.path ?? files[0]?.path ?? null;
};
