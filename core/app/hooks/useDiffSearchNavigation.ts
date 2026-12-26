import type { ScrollAnchor, SearchSession } from '@pierre/diffs';
import type { CodeViewHandle } from '@pierre/diffs/react';
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from 'react';
import type { CodeViewItemMetadata, ReviewAnnotationMetadata } from '../../lib/app-types.ts';

export type PathMatch = { id: string; path: string };

export type DiffSearchNavigation = {
  codeViewRef: RefObject<CodeViewHandle<ReviewAnnotationMetadata, undefined> | null>;
  firstItemByPath: ReadonlyMap<string, string>;
  itemMetadata: ReadonlyMap<string, CodeViewItemMetadata>;
  onPathMatchChange: (match: PathMatch | undefined) => void;
  prepareSearch: () => void;
  search: SearchSession;
};

// CodeView owns line matches, including matches in editors. Our custom headers
// aren't part of its index, so visit each matching file once after the lines.
export function useDiffSearchNavigation({
  codeViewRef,
  firstItemByPath,
  itemMetadata,
  onPathMatchChange,
  prepareSearch,
  search,
}: DiffSearchNavigation) {
  const {
    canReplace,
    caseSensitive,
    currentMatchIndex: lineIndex,
    matchCount: lineCount,
    searching,
    text,
  } = useSyncExternalStore(search.subscribe, search.getSnapshot, search.getSnapshot);
  const paths = useMemo(() => {
    const matches: Array<PathMatch> = [];
    // A focused editor scopes Find to its own document.
    if (!text || canReplace) {
      return matches;
    }
    const query = caseSensitive ? text : text.toLowerCase();
    const matchesPath = (path: string) =>
      (caseSensitive ? path : path.toLowerCase()).includes(query);
    for (const [path, id] of firstItemByPath) {
      const oldPath = itemMetadata.get(id)?.file.oldPath;
      if (matchesPath(path)) {
        matches.push({ id, path });
      } else if (oldPath && matchesPath(oldPath)) {
        matches.push({ id, path: oldPath });
      }
    }
    return matches;
  }, [canReplace, caseSensitive, firstItemByPath, itemMetadata, text]);

  const [selectedPath, setSelectedPath] = useState<string>();
  const lineAnchor = useRef<ScrollAnchor | undefined>(undefined);
  const pathIndex = selectedPath == null ? -1 : paths.findIndex(({ id }) => id === selectedPath);
  const activePath = paths[pathIndex] ?? (!searching && lineCount === 0 ? paths[0] : undefined);
  const currentMatchIndex = activePath ? lineCount + Math.max(0, pathIndex) : lineIndex;
  const matchCount = lineCount + paths.length;

  const activeId = activePath?.id;
  const activeName = activePath?.path;
  useLayoutEffect(() => {
    if (activeId && activeName) {
      onPathMatchChange({ id: activeId, path: activeName });
      codeViewRef.current?.scrollTo({
        align: 'start',
        behavior: 'smooth-auto',
        id: activeId,
        // Leave room for the floating search panel above the file header.
        offset: 56,
        type: 'item',
      });
    } else {
      onPathMatchChange(undefined);
    }
  }, [activeId, activeName, codeViewRef, onPathMatchChange]);

  const updateQuery = (change: { text: string } | { caseSensitive: boolean }) => {
    if ('text' in change && change.text && !text && !canReplace) {
      prepareSearch();
    }
    setSelectedPath(undefined);
    lineAnchor.current = undefined;
    search.setState(change);
  };

  const navigate = useCallback(
    (direction: 'next' | 'previous') => {
      if (paths.length === 0) {
        search.navigate(direction);
        return;
      }
      const forward = direction === 'next';
      const next =
        currentMatchIndex == null
          ? forward
            ? 0
            : matchCount - 1
          : (currentMatchIndex + (forward ? 1 : -1) + matchCount) % matchCount;
      const path = paths[next - lineCount];
      if (path) {
        if (!activeId) {
          lineAnchor.current = codeViewRef.current?.captureScrollAnchor();
        }
        setSelectedPath(path.id);
        return;
      }
      setSelectedPath(undefined);
      // Reversing at the boundary returns to the line CodeView still has selected.
      if (activeId && next === lineIndex && lineAnchor.current) {
        codeViewRef.current?.scrollToAnchor(lineAnchor.current, 'smooth-auto');
      } else {
        search.navigate(direction);
      }
    },
    [activeId, codeViewRef, currentMatchIndex, lineCount, lineIndex, matchCount, paths, search],
  );

  return {
    caseSensitive,
    currentMatchIndex,
    matchCount,
    navigate,
    searching,
    text,
    updateQuery,
  };
}
