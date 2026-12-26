import type { DiffSearchMatch } from './app-types.ts';
import { findDiffSearchMatches, type DiffSearchOptions } from './diff-search.ts';
import { clearIdentifierNavigationWrappers } from './identifier-navigation.ts';

const searchMarkSelector = 'mark.codiff-search-mark';

const clearSearchHighlights = (root: ParentNode) => {
  for (const mark of Array.from(root.querySelectorAll<HTMLElement>(searchMarkSelector))) {
    const parent = mark.parentElement;
    mark.replaceWith(document.createTextNode(mark.textContent ?? ''));
    parent?.normalize();
  }
};

const getSearchableRoots = (element: HTMLElement): Array<ParentNode> => {
  const roots: Array<ParentNode> = [element];
  if (element.shadowRoot) {
    roots.push(element.shadowRoot);
  }
  return roots;
};

const isNodeInsideSearchMark = (node: Node) =>
  node.parentElement?.closest(searchMarkSelector) != null;

const highlightTextContainer = (
  container: HTMLElement,
  query: string,
  activeMatch: DiffSearchMatch | null,
  options: DiffSearchOptions,
) => {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const textNodes: Array<Text> = [];
  let node = walker.nextNode();
  while (node) {
    if (!isNodeInsideSearchMark(node) && node.textContent) {
      textNodes.push(node as Text);
    }
    node = walker.nextNode();
  }

  if (textNodes.length === 0) {
    return;
  }

  // Match across the full line text so whole-word boundaries and multi-span
  // syntax-highlighted tokens behave identically to diff-search line matching.
  const fullText = textNodes.map((textNode) => textNode.textContent ?? '').join('');
  const ranges = findDiffSearchMatches(fullText, query, options);
  if (ranges.length === 0) {
    return;
  }

  const codeColumn = container.closest<HTMLElement>('[data-code]');
  const side: 'additions' | 'deletions' = codeColumn?.hasAttribute('data-deletions')
    ? 'deletions'
    : 'additions';
  const isActiveLine =
    activeMatch?.lineNumber != null &&
    Number(container.dataset.line) === activeMatch.lineNumber &&
    activeMatch.side === side;

  let lineOffset = 0;
  let rangeIndex = 0;

  for (const textNode of textNodes) {
    const text = textNode.textContent ?? '';
    const nodeStart = lineOffset;
    const nodeEnd = nodeStart + text.length;
    lineOffset = nodeEnd;

    while (rangeIndex < ranges.length && ranges[rangeIndex][1] <= nodeStart) {
      rangeIndex += 1;
    }

    if (rangeIndex >= ranges.length || ranges[rangeIndex][0] >= nodeEnd) {
      continue;
    }

    const fragment = document.createDocumentFragment();
    let localOffset = 0;
    let index = rangeIndex;

    while (index < ranges.length && ranges[index][0] < nodeEnd) {
      const [matchStart, matchEnd] = ranges[index];
      const start = Math.max(matchStart, nodeStart) - nodeStart;
      const end = Math.min(matchEnd, nodeEnd) - nodeStart;

      if (start > localOffset) {
        fragment.append(document.createTextNode(text.slice(localOffset, start)));
      }
      if (end > start) {
        const mark = document.createElement('mark');
        mark.className = `codiff-search-mark${isActiveLine ? ' active' : ''}`;
        mark.textContent = text.slice(start, end);
        fragment.append(mark);
        localOffset = end;
      }

      if (matchEnd > nodeEnd) {
        break;
      }
      index += 1;
    }

    if (localOffset < text.length) {
      fragment.append(document.createTextNode(text.slice(localOffset)));
    }

    textNode.replaceWith(fragment);
  }
};

export const applySearchHighlights = (
  renderedItems: ReadonlyArray<{ element: HTMLElement; id: string }>,
  query: string,
  activeMatch: DiffSearchMatch | null,
  options: DiffSearchOptions = {},
) => {
  const trimmedQuery = query.trim();

  for (const { element, id } of renderedItems) {
    for (const root of getSearchableRoots(element)) {
      // Inactive navigation spans persist to preserve text selections. Remove
      // them when searching so queries can still span adjacent identifiers.
      if (trimmedQuery) {
        clearIdentifierNavigationWrappers(root);
      }
      clearSearchHighlights(root);

      if (!trimmedQuery) {
        continue;
      }

      const matchForItem = activeMatch && activeMatch.itemId === id ? activeMatch : null;

      for (const container of Array.from(
        root.querySelectorAll<HTMLElement>('[data-code] [data-line]'),
      )) {
        highlightTextContainer(container, trimmedQuery, matchForItem, options);
      }
    }
  }
};
