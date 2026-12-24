import type { FileTreeRowDecorationRenderer } from '@pierre/trees';
import { FileTree as PierreFileTree, useFileTree } from '@pierre/trees/react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type MouseEvent,
  type RefObject,
} from 'react';
import { getDiffFileCategory } from '../../lib/diff-summary.ts';
import { formatTreeLineCount, getDiffLineCount, getDiffLineCountTitle } from '../../lib/diff.ts';
import { fileTreeSort, groupedTreeSort, groupedPath, statusForTree } from '../../lib/files.ts';
import type { ChangedFile } from '../../types.ts';

const emptyPaths = new Set<string>();
const emptyViewed: Readonly<Record<string, string>> = {};
const reloadDeltaGitStatusStyleAttribute = 'data-codiff-reload-delta-git-status';
const viewedRowStyleAttribute = 'data-codiff-viewed-rows';

type TreeProps = {
  files: ReadonlyArray<ChangedFile>;
  onActivatePath: (path: string) => void;
  reloadDeltaPaths?: ReadonlySet<string>;
  scrollSelectedPathIntoView?: boolean;
  selectedPath: string | null;
  showWhitespace: boolean;
  viewed?: Readonly<Record<string, string>>;
};
export function ReviewFileTree({
  files,
  productionFirst,
  ...props
}: TreeProps & { productionFirst?: boolean }) {
  const { reloadDeltaPaths, selectedPath, viewed } = props;
  // Prefix only the presentation paths. Source lookups, viewed state and navigation use repository paths.
  const groupedFiles = useMemo(() => {
    if (!productionFirst || files.length < 2) {
      return null;
    }
    // The review already arrives in category order. A single-category
    // review needs no path prefixes or copies of its file objects.
    if (getDiffFileCategory(files[0].path) === getDiffFileCategory(files.at(-1)!.path)) {
      return null;
    }
    return files.map((file) => ({ ...file, path: groupedPath(file.path) }));
  }, [files, productionFirst]);
  if (!groupedFiles) {
    return <Tree {...props} files={files} grouped={false} key="paths" />;
  }
  return (
    <Tree
      {...props}
      files={groupedFiles}
      grouped
      key="categories"
      onActivatePath={(path) => props.onActivatePath(path.slice(path.indexOf('/') + 1))}
      reloadDeltaPaths={new Set(Array.from(reloadDeltaPaths ?? [], groupedPath))}
      selectedPath={selectedPath ? groupedPath(selectedPath) : null}
      viewed={Object.fromEntries(
        Object.entries(viewed ?? {}).map(([path, version]) => [groupedPath(path), version]),
      )}
    />
  );
}

function Tree({
  files,
  grouped,
  onActivatePath,
  reloadDeltaPaths = emptyPaths,
  scrollSelectedPathIntoView = false,
  selectedPath,
  showWhitespace,
  viewed = emptyViewed,
}: TreeProps & { grouped: boolean }) {
  const treeHostRef = useRef<HTMLDivElement>(null);
  const paths = useMemo(() => files.map((file) => file.path), [files]);
  const filePathSet = useMemo(() => new Set(paths), [paths]);
  const lineCountsByPath = useMemo(
    () => new Map(files.map((file) => [file.path, getDiffLineCount(file, showWhitespace)])),
    [files, showWhitespace],
  );
  const lineCountsByPathRef = useRef(lineCountsByPath);
  const reloadDeltaGitStatusCSS = useMemo(
    () => getReloadDeltaGitStatusCSS(reloadDeltaPaths),
    [reloadDeltaPaths],
  );
  const viewedRowCSS = useMemo(() => getViewedRowCSS(files, viewed), [files, viewed]);
  const renderTreeRowDecoration = useCallback<FileTreeRowDecorationRenderer>(({ item }) => {
    const lineCount = lineCountsByPathRef.current.get(item.path);
    return lineCount?.countable
      ? {
          text: formatTreeLineCount(lineCount),
          title: getDiffLineCountTitle(lineCount),
        }
      : null;
  }, []);
  const status = useMemo(
    () =>
      files.map((file) => ({
        path: file.path,
        status: statusForTree[file.status],
      })),
    [files],
  );
  const { model } = useFileTree({
    flattenEmptyDirectories: !grouped,
    gitStatus: status,
    initialExpansion: 'open',
    initialSelectedPaths: selectedPath ? [selectedPath] : [],
    itemHeight: 30,
    paths,
    renderRowDecoration: renderTreeRowDecoration,
    sort: grouped ? groupedTreeSort : fileTreeSort,
    unsafeCSS: `
      ${
        grouped
          ? `
        button[data-item-type="folder"][aria-level="1"] {
          font-weight: 630;
          background-color: var(--hover-wash) !important;
        }
      `
          : ''
      }
      :host {
        --trees-bg-override: transparent;
        --trees-bg-muted-override: var(--hover-wash);
        --trees-border-color-override: var(--sidebar-border);
        --trees-fg-muted-override: var(--muted);
        --trees-fg-override: var(--sidebar-text);
        --trees-focus-ring-color-override: var(--tree-selection-focus);
        --trees-padding-inline-override: 4px;
        --trees-search-bg-override: rgb(127 127 127 / 0.1);
        --trees-search-fg-override: var(--sidebar-text);
        --trees-selected-bg-override: color-mix(in srgb, var(--tree-selection-bg) 46%, transparent);
        --trees-selected-fg-override: var(--sidebar-text);
        --trees-selected-focused-border-color-override: color-mix(in srgb, var(--tree-selection-focus) 42%, transparent);
        --truncate-marker-background-color: transparent;
        color-scheme: var(--codiff-tree-color-scheme, light dark);
        color: var(--sidebar-text);
        font: 13px/1.35 var(--font-sans);
      }

      button[data-type='item'] {
        background-color: transparent;
        border-radius: calc(14px * var(--nkzw-radius-scale));
        corner-shape: var(--nkzw-shape);
      }

      [data-item-section='decoration']:not(:empty) {
        flex:none;
        margin-left:auto;
        width:auto;
        color: var(--muted);
        font: 600 11px/1 var(--font-mono);
        font-variant-numeric:tabular-nums;
        background:var(--hover-wash);
        border-radius:7px;
        padding:2px 6px;
        letter-spacing: 0;
      }
    `,
  });

  useTreeShadowStyle(treeHostRef, reloadDeltaGitStatusStyleAttribute, reloadDeltaGitStatusCSS);
  useTreeShadowStyle(treeHostRef, viewedRowStyleAttribute, viewedRowCSS);

  useLayoutEffect(() => {
    lineCountsByPathRef.current = lineCountsByPath;
    if (model.getFileTreeContainer()) {
      model.render({});
    }
  }, [lineCountsByPath, model]);

  useEffect(() => {
    model.resetPaths(paths);
  }, [model, paths]);

  useEffect(() => {
    model.setGitStatus(status);
  }, [model, status]);

  const scrollPathIntoView = useCallback(
    (path: string) => {
      model.focusPath(path);
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const host = treeHostRef.current?.querySelector('file-tree-container');
          const row = Array.from(
            host?.shadowRoot?.querySelectorAll<HTMLElement>('[data-item-path]') ?? [],
          ).find((element) => element.getAttribute('data-item-path') === path);
          row?.scrollIntoView({
            behavior: 'smooth',
            block: 'center',
          });
        });
      });
    },
    [model],
  );

  useEffect(() => {
    if (!selectedPath) {
      return;
    }

    const selectedPaths = model.getSelectedPaths();
    if (selectedPaths.length === 1 && selectedPaths[0] === selectedPath) {
      return;
    }

    model.restoreSelection([selectedPath], selectedPath);
    if (scrollSelectedPathIntoView) {
      requestAnimationFrame(() => scrollPathIntoView(selectedPath));
    }
  }, [model, scrollPathIntoView, scrollSelectedPathIntoView, selectedPath]);

  const handleTreeClick = useCallback(
    (event: MouseEvent<HTMLElement>) => {
      for (const target of event.nativeEvent.composedPath()) {
        if (!('getAttribute' in target) || typeof target.getAttribute !== 'function') {
          continue;
        }

        const path = target.getAttribute('data-item-path');
        if (path && filePathSet.has(path)) {
          onActivatePath(path);
          return;
        }
      }
    },
    [filePathSet, onActivatePath],
  );

  return (
    <div className="file-tree-shell" ref={treeHostRef}>
      <PierreFileTree className="file-tree" model={model} onClick={handleTreeClick} />
    </div>
  );
}

const escapeCSSString = (value: string) =>
  value
    .replaceAll('\\', String.raw`\\`)
    .replaceAll('\n', String.raw`\a `)
    .replaceAll('\r', String.raw`\d `)
    .replaceAll('\f', String.raw`\c `)
    .replaceAll('"', String.raw`\"`);

const getReloadDeltaGitStatusCSS = (paths: ReadonlySet<string>) =>
  [...paths]
    .map(
      (path) => `
        [data-item-path="${escapeCSSString(path)}"][data-item-git-status] > [data-item-section='git'] {
          color: var(--sidebar-ref);
        }
      `,
    )
    .join('\n');

const getViewedRowCSS = (
  files: ReadonlyArray<ChangedFile>,
  viewed: Readonly<Record<string, string>>,
) =>
  getViewedRowCSSFromSelectors(
    files
      .filter((file) => viewed[file.path] === file.fingerprint)
      .map((file) => `[data-item-path="${escapeCSSString(file.path)}"]`),
  );

const getViewedRowCSSFromSelectors = (selectors: ReadonlyArray<string>) => {
  if (selectors.length === 0) {
    return '';
  }

  const rowContent = selectors
    .flatMap((selector) => [
      `${selector} > [data-item-section='icon']`,
      `${selector} > [data-item-section='icon'] > :where(:not([data-icon-name='file-tree-icon-chevron']))`,
      `${selector} > [data-item-section='content']`,
      `${selector} > [data-item-section='decoration']`,
      `${selector} > [data-item-section='git']`,
    ])
    .join(',\n');

  return `
    ${rowContent} {
      color: var(--muted);
    }
  `;
};

const useTreeShadowStyle = (
  treeHostRef: RefObject<HTMLElement | null>,
  styleAttribute: string,
  css: string,
) => {
  useEffect(() => {
    // Tree unsafeCSS is constructor-time; keep dynamic row styling in a shadow style tag.
    if (syncTreeShadowStyle(treeHostRef.current, styleAttribute, css)) {
      return;
    }

    const frame = window.requestAnimationFrame(() => {
      syncTreeShadowStyle(treeHostRef.current, styleAttribute, css);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [css, styleAttribute, treeHostRef]);
};

const syncTreeShadowStyle = (treeHost: HTMLElement | null, styleAttribute: string, css: string) => {
  const shadowRoot = treeHost?.querySelector('file-tree-container')?.shadowRoot;
  if (!shadowRoot) {
    return false;
  }

  const existingStyle = shadowRoot.querySelector<HTMLStyleElement>(`style[${styleAttribute}]`);
  if (css.length === 0) {
    existingStyle?.remove();
    return true;
  }

  const style = existingStyle ?? document.createElement('style');
  style.setAttribute(styleAttribute, '');
  style.textContent = css;
  if (!existingStyle) {
    shadowRoot.append(style);
  }
  return true;
};
