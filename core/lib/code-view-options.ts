import {
  getHighlighterOptions,
  preloadHighlighter,
  registerCustomTheme,
  setCustomExtension,
} from '@pierre/diffs';
import { getOrCreateWorkerPoolSingleton } from '@pierre/diffs/worker';
import type { CodeTheme } from '../config/types.ts';
import dunkelTheme from '../themes/dunkel.json' with { type: 'json' };
import lichtTheme from '../themes/licht.json' with { type: 'json' };
import type { DiffSection } from '../types.ts';

registerCustomTheme('Licht', async () => lichtTheme as never, 'zed');
registerCustomTheme('Dunkel', async () => dunkelTheme as never, 'zed');
setCustomExtension('cts', 'typescript');
setCustomExtension('mts', 'typescript');

export const sectionLabel: Record<DiffSection['kind'], string> = {
  commit: 'Commit',
  'pull-request': 'PR',
  staged: 'Staged',
  unstaged: 'Unstaged',
};

// 11px needed to account for the box shadow around individual diffs
export const DEFAULT_PADDING = 11;

export const codeViewLayout = {
  // 2px is used to account for a 10px gap with the 1px box shadows
  gap: 12,
  paddingBottom: DEFAULT_PADDING,
  paddingTop: DEFAULT_PADDING,
};

export const codeViewItemMetrics = {
  diffHeaderHeight: 54,
};

// Default-path line height for diff layout estimates. Runtime diff rendering
// may override --diffs-line-height through code font preferences.
export const DIFF_LINE_HEIGHT = 20;

export const diffContextExpansionLineCount = 100;
export const diffCollapsedContextThreshold = 12;

export const workerHighlighterOptions = {
  maxLineDiffLength: 2000,
  preferredHighlighter: 'highlights' as const,
  theme: {
    dark: 'Dunkel',
    light: 'Licht',
  },
  tokenizeMaxLineLength: 20_000,
  // Pierre's editor requires token metadata. Generate it in the workers so
  // entering edit mode can reuse the highlighted result without a local pass.
  useTokenTransformer: true,
};

const customOptions = new Map<
  string,
  Omit<typeof workerHighlighterOptions, 'theme'> & { theme: string }
>();

export function getCodeHighlighterOptions(theme?: CodeTheme) {
  if (!theme) {
    return workerHighlighterOptions;
  }
  const existing = customOptions.get(theme.name);
  if (existing) {
    return existing;
  }
  registerCustomTheme(theme.name, async () => theme, 'zed');
  const options = { ...workerHighlighterOptions, theme: theme.name };
  customOptions.set(theme.name, options);
  return options;
}

export type CodeHighlighterOptions = ReturnType<typeof getCodeHighlighterOptions>;

export const getCodeThemeStyle = (theme?: CodeTheme) => {
  if (!theme) {
    return;
  }
  const { style } = theme;
  const addition = style.created ?? style['terminal.ansi.green'];
  const deletion = style.deleted ?? style['terminal.ansi.red'];
  const modified = style.modified ?? style['terminal.ansi.blue'];
  const selection = style.players?.[0]?.selection ?? style['element.selected'];
  return {
    '--codiff-code-selection': selection,
    '--diff-addition': addition,
    '--diff-deletion': deletion,
    '--trees-git-added-color-override': addition,
    '--trees-git-deleted-color-override': deletion,
    '--trees-git-modified-color-override': modified,
    '--trees-git-untracked-color-override': addition,
  };
};

export const maxWorkerThreads = 3;

export const getCodeViewWorkerPoolOptions = () => ({
  mainThreadMaxCharacters: 100_000,
  poolSize: Math.min(
    maxWorkerThreads,
    Math.max(1, navigator.hardwareConcurrency || maxWorkerThreads),
  ),
  workerFactory: () =>
    new Worker(new URL('@pierre/diffs/worker/worker.js', import.meta.url), {
      type: 'module',
    }),
});

export const preloadCodeView = (highlighterOptions: CodeHighlighterOptions) => {
  void document.fonts.load('13px "Fira Code"').catch(() => {});
  void getOrCreateWorkerPoolSingleton({
    highlighterOptions,
    poolOptions: getCodeViewWorkerPoolOptions(),
  })
    .initialize()
    .catch(() => {});
  void preloadHighlighter(getHighlighterOptions('text', highlighterOptions)).catch(() => {});
};

export const codeViewUnsafeCSS = `
  :host {
    border-radius: var(--codiff-diff-radius, 28px);
    corner-shape: squircle;
    --codiff-selection-accent: var(--tree-selection-focus, var(--diffs-modified-base));
    --codiff-utility-size: calc(1lh - 4px);
    --diffs-font-family: var(--font-diff-mono, var(--font-mono));
    --diffs-header-font-family: var(--font-sans);
    --diffs-font-size: var(--font-diff-size, 13px);
    --diffs-line-height: var(--font-diff-line-height, 20px);
    --diffs-light-bg: var(--code-bg);
    --diffs-dark-bg: var(--code-bg);
    --diffs-bg-selection-override: var(--codiff-code-selection, rgb(61 135 245 / 0.34));
    --diffs-bg-selection-number-override: var(--codiff-code-selection, rgb(61 135 245 / 0.46));
  }

  [data-diff-type="split"][data-overflow="scroll"] {
    grid-template-columns: minmax(0, 42fr) minmax(0, 58fr);
  }

  [data-diffs-header="custom"][data-sticky] {
    background-color: transparent;
    border-radius: 0;
  }

  :host(.codiff-walkthrough-header-item) {
    background: var(--app-bg);
    border-radius: 0;
    box-shadow: none;
    corner-shape: initial;
    overflow: visible;
  }

  :host(.codiff-walkthrough-header-item) [data-file],
  :host(.codiff-walkthrough-header-item) pre,
  :host(.codiff-walkthrough-header-item) code,
  :host(.codiff-walkthrough-header-item) [data-code],
  :host(.codiff-walkthrough-header-item) [data-line-annotation] {
    background: var(--app-bg);
    border-radius: 0;
    box-shadow: none;
    overflow: visible;
  }

  :host(.codiff-walkthrough-header-item) [data-column-number],
  :host(.codiff-walkthrough-header-item) [data-line-number],
  :host(.codiff-walkthrough-header-item) [data-gutter],
  :host(.codiff-walkthrough-header-item) [data-gutter-buffer] {
    display: none;
  }

  .review-comment-thread {
    padding: 8px 0 8px 16px;
  }

  /* Align scrollbar with number column */
  [data-code]::-webkit-scrollbar-track {
    margin-left: var(--diffs-column-number-width);
  }

  /* Ensure right edge of scrollbar never gets cropped by rounded corners */
  [data-file] [data-code]::-webkit-scrollbar-track,
  [data-diff-type="single"] [data-code]::-webkit-scrollbar-track,
  [data-diff-type="split"] [data-code][data-additions]::-webkit-scrollbar-track {
    margin-right: 14px;
  }

  :host(.codiff-markdown-preview-item) [data-file] [data-code] {
    grid-column: 1 / -1;
  }

  :host(.codiff-markdown-preview-item) [data-file] [data-column-number="1"][data-line-index="0"][data-line-type="context"],
  :host(.codiff-markdown-preview-item) [data-gutter] > [data-gutter-utility-slot] {
    display: none;
    pointer-events: none;
  }

  :host(.codiff-image-preview-item) [data-file] {
    --diffs-code-grid: 1fr;
  }

  :host(.codiff-image-preview-item) [data-file] [data-code] {
    grid-column: 1 / -1;
    padding-block: 0;
  }

  :host(.codiff-image-preview-item) [data-file] [data-content] {
    grid-column: 1;
  }

  :host(.codiff-image-preview-item) [data-file] [data-gutter] {
    display: none;
    pointer-events: none;
  }

  /* CodeView treats a zero-height source row as unmeasured and skips the annotation below it. */
  :host(:is(.codiff-walkthrough-header-item, .codiff-markdown-preview-item, .codiff-image-preview-item))
    [data-file] [data-line="1"][data-line-index="0"][data-line-type="context"] {
    height: 1px;
    line-height: 1px;
    padding-block: 0;
    pointer-events: none;
    visibility: hidden;
  }

  :host(.codiff-loadable-summary-item) [data-file] [data-line],
  :host(.codiff-loadable-summary-item) [data-file] [data-column-number] {
    cursor: pointer;
  }

  :host(.codiff-loading-summary-item) [data-file] [data-line],
  :host(.codiff-loading-summary-item) [data-file] [data-column-number] {
    cursor: progress;
  }

  :host([data-codiff-definition-mode]) [data-codiff-identifier] {
    cursor: pointer;
    text-decoration-color: color-mix(in srgb, currentColor 38%, transparent);
    text-decoration-line: underline;
    text-decoration-style: dotted;
    text-decoration-thickness: 1px;
    text-underline-offset: 3px;
  }

  :host([data-codiff-definition-mode]) [data-codiff-identifier]:hover {
    text-decoration-color: currentColor;
    text-decoration-style: solid;
  }

  .codiff-search-mark {
    background: var(--diffs-find-highlight-bg, rgb(255 216 92 / 0.65));
    border-radius: 3px;
    color: inherit;
    padding: 0 1px;
  }

  .codiff-search-mark.active {
    background: var(--diffs-find-active-bg, rgb(255 176 46 / 0.96));
    box-shadow: 0 0 0 1px rgb(255 142 36 / 0.4);
  }

  @keyframes codiff-utility-pop {
    from {
      opacity: 0;
      transform: scale(0.75);
    }

    to {
      opacity: 1;
      transform: scale(1);
    }
  }

  [data-gutter-utility-slot] {
    align-items: flex-start;
  }

  [data-utility-button] {
    animation: codiff-utility-pop 120ms cubic-bezier(0.22, 1, 0.36, 1);
    background: var(--codiff-selection-accent);
    border: 0;
    border-radius: 4px;
    box-shadow: 0 1px 3px rgb(0 0 0 / 0.35);
    color: #fff;
    height: var(--codiff-utility-size);
    margin-right: calc(var(--codiff-utility-size) / -2 - 1px);
    margin-top: 2px;
    transform: none;
    transition:
      background-color 120ms ease,
      box-shadow 140ms ease,
      filter 120ms ease,
      transform 140ms cubic-bezier(0.22, 1, 0.36, 1);
    width: var(--codiff-utility-size);
  }

  [data-utility-button] svg {
    height: 12px;
    width: 12px;
  }

  [data-utility-button]:hover {
    filter: brightness(1.1);
    transform: scale(1.06);
  }

  [data-utility-button]:active {
    transform: scale(0.95);
  }

  :host([data-codiff-line-selecting]) [data-utility-button] {
    animation: none;
  }

  :host(:not([data-codiff-line-selecting])) [data-selected-line] [data-gutter-utility-slot] {
    display: none;
  }

  [data-column-number][data-selected-line] {
    border-right-color: var(--codiff-selection-accent);
  }

  :host([data-codiff-line-selecting]) [data-column-number][data-selected-line="single"] {
    border-right-color: var(--diffs-bg);
  }

  :host([data-codiff-line-selecting]) [data-column-number][data-selected-line="first"] {
    background-clip: border-box;
    background-image: linear-gradient(
      to bottom,
      transparent 0.5lh,
      var(--codiff-selection-accent) 0.5lh
    );
    background-origin: border-box;
    background-position: right top;
    background-repeat: no-repeat;
    background-size: 2px 100%;
    border-right-color: transparent;
  }

  :host([data-codiff-line-selecting]) [data-column-number][data-selected-line="last"] {
    background-clip: border-box;
    background-image: linear-gradient(
      to bottom,
      var(--codiff-selection-accent) 0.5lh,
      transparent 0.5lh
    );
    background-origin: border-box;
    background-position: right top;
    background-repeat: no-repeat;
    background-size: 2px 100%;
    border-right-color: transparent;
  }

  :host([data-codiff-line-selecting]) [data-column-number][data-selected-line="first"]::after {
    background-color: var(--codiff-selection-accent);
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='M8 3.25a.75.75 0 0 1 .75.75v3.25H12a.75.75 0 0 1 0 1.5H8.75V12a.75.75 0 0 1-1.5 0V8.75H4a.75.75 0 0 1 0-1.5h3.25V4a.75.75 0 0 1 .75-.75Z' fill='%23ffffff'/%3E%3C/svg%3E");
    background-position: center;
    background-repeat: no-repeat;
    background-size: 12px 12px;
    border-radius: 4px;
    box-shadow: 0 1px 3px rgb(0 0 0 / 0.35);
    content: '';
    height: var(--codiff-utility-size);
    pointer-events: none;
    position: absolute;
    right: calc(var(--codiff-utility-size) / -2 - 1px);
    top: 2px;
    width: var(--codiff-utility-size);
    z-index: 4;
  }

  :host([data-codiff-line-selecting="down"]) [data-line][data-selected-line="last"],
  :host([data-codiff-line-selecting="down"]) [data-line][data-selected-line="single"],
  :host([data-codiff-line-selecting="up"]) [data-line][data-selected-line="first"],
  :host([data-codiff-line-selecting="up"]) [data-line][data-selected-line="single"] {
    --mix-selection-dark: 66%;
    --mix-selection-light: 74%;
    border-radius: 2px;
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--codiff-selection-accent) 88%, transparent);
  }

  [data-line][data-codiff-comment-line] {
    --mix-selection-light: 82%;
    --mix-selection-dark: 75%;
    --diffs-computed-selected-line-bg: light-dark(
      color-mix(in lab, var(--diffs-computed-diff-line-bg) 82%, var(--diffs-selection-mix-target)),
      color-mix(in lab, var(--diffs-computed-diff-line-bg) 75%, var(--diffs-selection-mix-target))
    );
  }

  [data-column-number][data-codiff-comment-line] {
    --diffs-selection-mix-target: var(
      --diffs-bg-selection-number-override,
      var(--diffs-selection-base)
    );
    --diffs-computed-selected-line-bg: light-dark(
      color-mix(in lab, var(--diffs-computed-diff-line-bg) 75%, var(--diffs-selection-mix-target)),
      color-mix(in lab, var(--diffs-computed-diff-line-bg) 60%, var(--diffs-selection-mix-target))
    );
    border-right-color: var(--codiff-selection-accent);
    color: var(--diffs-selection-number-fg);
  }

  @media (prefers-reduced-motion: reduce) {
    [data-utility-button] {
      animation: none;
      transition: none;
    }
  }

  /* The imperative API wraps annotations in a node that resets white-space, but
     the React API slots them in bare, so they inherit "pre" from the shadow
     <pre> and prose never wraps. */
  [data-annotation-content] slot::slotted(*) {
    white-space: normal;
  }
`;
