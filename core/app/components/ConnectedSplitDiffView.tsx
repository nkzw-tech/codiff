import { ArrowDownIcon as ArrowDown } from '@phosphor-icons/react/ArrowDown';
import { ArrowUpIcon as ArrowUp } from '@phosphor-icons/react/ArrowUp';
import { CaretDownIcon as CaretDown } from '@phosphor-icons/react/CaretDown';
import { CaretUpDownIcon as CaretUpDown } from '@phosphor-icons/react/CaretUpDown';
import { LockIcon as Lock } from '@phosphor-icons/react/Lock';
import {
  compileSearchQuery,
  hydratePartialDiff,
  matchSearchLine,
  type CodeViewDiffItem,
  type CodeViewItem,
  type CodeViewLineSelection,
  type CodeViewOpenSearchOptions,
  type CodeViewOptions,
  type CodeViewScrollBehavior,
  type CodeViewScrollTarget,
  type DiffLineAnnotation,
  type FileDiffMetadata,
  type LineAnnotation,
  type ScrollAnchor,
  type SearchPanelInputs,
  type SearchPanelState,
  type SearchSession,
  type SelectedLineRange,
} from '@pierre/diffs';
import type { CodeViewHandle } from '@pierre/diffs/react';
import {
  Fragment,
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent as ReactFocusEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import type {
  CodeViewInstance,
  CodeViewItemMetadata,
  ReviewAnnotationMetadata,
} from '../../lib/app-types.ts';
import {
  DEFAULT_PADDING,
  DIFF_LINE_HEIGHT,
  diffCollapsedContextThreshold,
  diffContextExpansionLineCount,
  workerHighlighterOptions,
  type CodeHighlighterOptions,
} from '../../lib/code-view-options.ts';
import {
  collectFixedHeightConnectors,
  collectWrappedConnectors,
  connectorsMatch,
  paintConnectedBridgeCanvas,
  resolveConnectorPalette,
  type ConnectorPalette,
  type PaintedConnector,
} from '../../lib/connected-split-canvas.ts';
import {
  SPLIT_CODE_PAD_LEFT_PX,
  buildConnectedDiffDocument,
  buildSplitSideHeaderInfo,
  computeSplitColumnsLayout,
  estimateConnectedDiffLayout,
  getContextDeletionLineMap,
  growHunkExpansionRegion,
  partitionPoint,
  type BlockFoldRow,
  type BlockLineRow,
  type BlockSideRow,
  type ConnectedBlock,
  type ConnectedDiffDocument,
  type FoldExpansionDirection,
  type HunkExpansionRegion,
  type SplitColumnsLayout,
  type SplitSide,
  type SplitSideHeaderInfo,
} from '../../lib/connected-split-diff.ts';
import {
  getCachedHighlightedDiffLines,
  highlightConnectedDiffLines,
  mergeCodeHighlightLayers,
  type HighlightedDiffLines,
  type LineSearchHighlight,
  type SyntaxTokenRun,
} from '../../lib/connected-split-highlight.ts';
import type { CodiffPreferences, ReviewSource } from '../../types.ts';

const DEFAULT_FALLBACK_VIEWPORT_WIDTH = 960;
const DEFAULT_FALLBACK_VIEWPORT_HEIGHT = 720;
const SIDE_HEADER_HEIGHT = 28;
const ROW_WINDOW_OVERSCAN = 20;
const ROW_WINDOW_CHUNK = 12;
const CANVAS_OVERSCAN_ROWS = 4;
const CANVAS_BUFFER_MAX_HEIGHT = 2560;
const BLOCK_CULL_MARGIN_PX = 480;
const CARD_MOUNT_BUFFER_PX = 2000;
const CARD_REQUIRED_MARGIN_PX = 900;
const CARD_UNMOUNT_MARGIN_PX = 3200;
const HIGHLIGHT_DEFER_MS = 24;
const MAX_SEARCH_MATCHES = 10_000;

type ScrollViewportSnapshot = {
  scrollerBottom: number;
  scrollerTop: number;
  scrollTop: number;
  viewportHeight: number;
};

type ScrollSubscriber = {
  read: (snapshot: ScrollViewportSnapshot) => void;
  write: () => void;
};

type ConnectedSearchMatch = {
  contextDeletionLineNumber?: number;
  end: number;
  itemId: string;
  lineNumber: number;
  side: SplitSide;
  start: number;
};

type LineMatchMap = Map<string, Array<LineSearchHighlight>>;

type NormalizedSelectionRange = {
  end: number;
  side: SplitSide;
  start: number;
};

type CardLayoutSnapshot = {
  document: ConnectedDiffDocument<ReviewAnnotationMetadata>;
  segmentOffsets: ReadonlyArray<number>;
  sideHeaderHeight: number;
};

type MeasuredCardHeight = {
  height: number;
  key: string;
};

type CardGeometry = {
  heights: ReadonlyArray<number>;
  indexById: ReadonlyMap<string, number>;
  topById: ReadonlyMap<string, number>;
  tops: ReadonlyArray<number>;
  totalHeight: number;
};

type ExpandedHunksEntry = {
  fileDiff: FileDiffMetadata;
  regions: ReadonlyMap<number, HunkExpansionRegion>;
};

type ConnectedSplitDiffViewProps = {
  className?: string;
  containerRef?: (node: HTMLDivElement | null) => void;
  diffLineHeight?: number;
  highlighterOptions?: CodeHighlighterOptions;
  itemMetadata: ReadonlyMap<string, CodeViewItemMetadata>;
  items: ReadonlyArray<CodeViewItem<ReviewAnnotationMetadata>>;
  onScroll?: (scrollTop: number, viewer: CodeViewInstance) => void;
  onSelectedLinesChange?: (selection: CodeViewLineSelection | null) => void;
  options: CodeViewOptions<ReviewAnnotationMetadata, undefined>;
  renderAnnotation?: (
    annotation:
      | DiffLineAnnotation<ReviewAnnotationMetadata>
      | LineAnnotation<ReviewAnnotationMetadata>,
    fileOrDiff: unknown,
    item: CodeViewItem<ReviewAnnotationMetadata>,
  ) => ReactNode;
  renderCodeViewHeader?: () => ReactNode;
  renderCustomHeader?: (item: CodeViewItem<ReviewAnnotationMetadata>) => ReactNode;
  renderSearchPanel?: (
    search: SearchSession,
    inputRef: (node: HTMLInputElement | null) => void,
  ) => ReactNode;
  selectedHeaderItemIds?: ReadonlySet<string>;
  selectedPath?: string | null;
  source: ReviewSource;
  style?: CSSProperties;
  theme?: CodiffPreferences['theme'];
  wordWrap: boolean;
};

function resolveSystemDarkTheme(): boolean {
  if (typeof document !== 'undefined') {
    const docTheme = document.documentElement.dataset.theme;
    if (docTheme === 'dark') {
      return true;
    }
    if (docTheme === 'light') {
      return false;
    }
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  }
  return false;
}

function useResolvedDarkTheme(theme: CodiffPreferences['theme'] | undefined): boolean {
  const [systemDark, setSystemDark] = useState(resolveSystemDarkTheme);
  useEffect(() => {
    if (theme !== 'system' && theme != null) {
      return;
    }
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => setSystemDark(resolveSystemDarkTheme());
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [theme]);
  if (theme === 'dark') {
    return true;
  }
  if (theme === 'light') {
    return false;
  }
  return systemDark;
}

const FONT_STYLE_ITALIC = 1;
const FONT_STYLE_BOLD = 2;
const FONT_STYLE_UNDERLINE = 4;

const tokenStyleCache = new Map<string, CSSProperties>();

function getTokenInlineStyle(
  color?: string,
  fontStyle?: number,
  backgroundColor?: string,
): CSSProperties | undefined {
  if (!color && !fontStyle && !backgroundColor) {
    return undefined;
  }
  const key = `${color ?? ''}|${fontStyle ?? 0}|${backgroundColor ?? ''}`;
  let cached = tokenStyleCache.get(key);
  if (!cached) {
    cached = {};
    if (color) {
      cached.color = color;
    }
    if (backgroundColor) {
      cached.backgroundColor = backgroundColor;
    }
    if (fontStyle) {
      if (fontStyle & FONT_STYLE_ITALIC) {
        cached.fontStyle = 'italic';
      }
      if (fontStyle & FONT_STYLE_BOLD) {
        cached.fontWeight = 600;
      }
      if (fontStyle & FONT_STYLE_UNDERLINE) {
        cached.textDecoration = 'underline';
      }
    }
    if (tokenStyleCache.size < 1024) {
      tokenStyleCache.set(key, cached);
    }
  }
  return cached;
}

function getClosestElement<T extends Element = HTMLElement>(
  target: EventTarget | null,
  selector: string,
): T | null {
  const node = target as {
    closest?: (sel: string) => T | null;
    parentElement?: HTMLElement | null;
  } | null;
  if (!node) {
    return null;
  }
  if (typeof node.closest === 'function') {
    return node.closest(selector);
  }
  return node.parentElement?.closest<T>(selector) ?? null;
}

const stripLineEndingFast = (line: string): string =>
  line.endsWith('\r\n') ? line.slice(0, -2) : line.endsWith('\n') ? line.slice(0, -1) : line;

const getHunkSideStartBoundary = (start: number, count: number) => start - (count === 0 ? 0 : 1);

const getHunkSideEndBoundary = (start: number, count: number) =>
  getHunkSideStartBoundary(start, count) + count;

const quantizeWindowStart = (rowIndex: number, total: number) =>
  Math.min(total, Math.max(0, Math.floor(rowIndex / ROW_WINDOW_CHUNK) * ROW_WINDOW_CHUNK));

const quantizeWindowEnd = (rowIndex: number, total: number) =>
  Math.min(total, Math.max(0, Math.ceil(rowIndex / ROW_WINDOW_CHUNK) * ROW_WINDOW_CHUNK));

const emptySyntaxTokens: ReadonlyArray<SyntaxTokenRun> = [];
const emptySearchHighlights: ReadonlyArray<LineSearchHighlight> = [];
const emptyExpansionRegions: ReadonlyMap<number, HunkExpansionRegion> = new Map();
const emptyAnnotations: ReadonlyArray<DiffLineAnnotation<ReviewAnnotationMetadata>> = [];

function getExpandedHunksDigest(expandedHunks: ReadonlyMap<number, HunkExpansionRegion>): string {
  if (expandedHunks.size === 0) {
    return '';
  }
  const parts: Array<string> = [];
  for (const [hunkIndex, region] of expandedHunks) {
    parts.push(`${hunkIndex}:${region.fromStart},${region.fromEnd}`);
  }
  parts.sort();
  return parts.join(';');
}

function estimateCardHeight(
  item: CodeViewItem<ReviewAnnotationMetadata>,
  headerHeight: number,
  rowHeight: number,
  viewportHeight: number,
  collapsedContextThreshold: number,
  expandUnchanged: boolean,
  canHydrateContext: boolean,
  expandedHunks: ReadonlyMap<number, HunkExpansionRegion>,
): number {
  if (item.collapsed) {
    return headerHeight;
  }
  if (item.type === 'file') {
    return item.id.endsWith(':walkthrough-header') ? 80 : headerHeight + 160;
  }
  const annotationsCount = Array.isArray(item.annotations) ? item.annotations.length : 0;
  const layout = estimateConnectedDiffLayout({
    canHydrateContext,
    collapsedContextThreshold,
    expandedHunks,
    expandUnchanged,
    fileDiff: item.fileDiff,
  });
  if (layout.hasNoRows) {
    return headerHeight + 48 + annotationsCount * 120;
  }
  const effectiveVp = Math.max(
    rowHeight * 4,
    (viewportHeight > 0 ? viewportHeight : DEFAULT_FALLBACK_VIEWPORT_HEIGHT) -
      headerHeight -
      SIDE_HEADER_HEIGHT,
  );
  return (
    headerHeight +
    SIDE_HEADER_HEIGHT +
    layout.curve.totalHeight(rowHeight, effectiveVp) +
    annotationsCount * 120
  );
}

function getMeasureKey(
  item: CodeViewItem<ReviewAnnotationMetadata>,
  headerHeight: number,
  rowHeight: number,
  wordWrap: boolean,
  cardWidth: number,
  expandUnchanged: boolean,
  collapsedContextThreshold: number,
  canHydrateContext: boolean,
  expandedHunks: ReadonlyMap<number, HunkExpansionRegion>,
): string {
  const annotationsCount = Array.isArray(item.annotations) ? item.annotations.length : 0;
  const diffDigest =
    item.type === 'diff'
      ? `${item.fileDiff.isPartial ? 1 : 0}:${item.fileDiff.hunks.length}:${item.fileDiff.deletionLines.length}:${item.fileDiff.additionLines.length}:${getExpandedHunksDigest(expandedHunks)}`
      : '';
  return `${item.version ?? ''}:${item.collapsed ? 1 : 0}:${wordWrap ? Math.round(cardWidth) : 0}:${rowHeight}:${headerHeight}:${expandUnchanged ? 1 : 0}:${collapsedContextThreshold}:${canHydrateContext ? 1 : 0}:${annotationsCount}:${diffDigest}`;
}

function findVisibleCardRange(
  tops: ReadonlyArray<number>,
  heights: ReadonlyArray<number>,
  minY: number,
  maxY: number,
): readonly [startIndex: number, endIndex: number] {
  const len = tops.length;
  if (len === 0) {
    return [0, 0];
  }
  // Find first card whose bottom >= minY.
  let lo = 0;
  let hi = len;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (tops[mid]! + heights[mid]! < minY) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const startIndex = lo;
  // Find first card whose top > maxY.
  const endIndex = partitionPoint(tops, (top) => top <= maxY, startIndex, len);
  return [startIndex, endIndex];
}

const SplitCodeRow = memo(function SplitCodeRow({
  changeInlineBg,
  enableGutterUtility,
  isSelected,
  isSelectionEnd,
  line,
  searchHighlights,
  side,
  syntaxTokens,
  top,
  wordWrap,
}: {
  changeInlineBg?: string;
  enableGutterUtility: boolean;
  isSelected: boolean;
  isSelectionEnd: boolean;
  line: BlockLineRow;
  searchHighlights: ReadonlyArray<LineSearchHighlight>;
  side: SplitSide;
  syntaxTokens: ReadonlyArray<SyntaxTokenRun>;
  top: number | undefined;
  wordWrap: boolean;
}) {
  const spans = useMemo(
    () =>
      mergeCodeHighlightLayers(line.text, syntaxTokens, line.inlineChangedRanges, searchHighlights),
    [line.inlineChangedRanges, line.text, searchHighlights, syntaxTokens],
  );

  const lineType =
    line.changeKind === 'added'
      ? 'change-addition'
      : line.changeKind === 'deleted'
        ? 'change-deletion'
        : line.changeKind === 'modified'
          ? side === 'deletions'
            ? 'change-deletion'
            : 'change-addition'
          : 'context';

  const gutterCell = (
    <div
      className={`connected-diff-gutter${line.changeKind ? ' is-changed' : ''}${
        isSelected ? ' is-selected' : ''
      }`}
      data-column-number={line.lineNumber}
      data-line-type={lineType}
      data-selected-line={isSelected ? '' : undefined}
    >
      {enableGutterUtility ? (
        <button
          aria-label={`Add comment on ${side === 'deletions' ? 'old' : 'new'} line ${line.lineNumber}`}
          className={`connected-diff-add-btn${isSelectionEnd ? ' is-pinned' : ''}`}
          data-utility-button=""
          title={`Comment on line ${line.lineNumber}`}
          type="button"
        />
      ) : null}
      <span className="connected-diff-line-number">{line.lineNumber}</span>
    </div>
  );

  const codeCell = (
    <div
      className={`connected-diff-code-cell${wordWrap ? ' is-wrapped' : ''}${
        isSelected ? ' is-selected' : ''
      }`}
      data-line={line.lineNumber}
      data-line-type={lineType}
      data-selected-line={isSelected ? '' : undefined}
    >
      <span className="connected-diff-code-text">
        {spans.length === 0
          ? '\u200B'
          : spans.map((span, index) => {
              if (span.searchMatch !== 'none') {
                return (
                  <mark
                    className={`connected-diff-search-mark${
                      span.searchMatch === 'current' ? ' is-current' : ''
                    }`}
                    data-search-match={span.searchMatch}
                    key={index}
                    style={getTokenInlineStyle(span.color, span.fontStyle)}
                  >
                    {span.text}
                  </mark>
                );
              }
              if (span.inlineChanged) {
                return (
                  <span
                    className="connected-diff-inline-change"
                    data-diff-span=""
                    key={index}
                    style={getTokenInlineStyle(span.color, span.fontStyle, changeInlineBg)}
                  >
                    {span.text}
                  </span>
                );
              }
              const style = getTokenInlineStyle(span.color, span.fontStyle);
              if (style) {
                return (
                  <span key={index} style={style}>
                    {span.text}
                  </span>
                );
              }
              return <Fragment key={index}>{span.text}</Fragment>;
            })}
        {line.noNewlineAtEnd ? (
          <span className="connected-diff-no-eof" title="No newline at end of file">
            {' '}
            No newline
          </span>
        ) : null}
      </span>
    </div>
  );

  return (
    <div
      className={`connected-diff-row connected-diff-row-${side}${
        isSelected ? ' is-selected' : ''
      }${line.changeKind ? ` is-${line.changeKind}` : ''}${
        line.groupStart ? ' is-group-start' : ''
      }${line.groupEnd ? ' is-group-end' : ''}`}
      data-change-kind={line.changeKind ?? undefined}
      style={top !== undefined ? { top } : undefined}
    >
      {side === 'deletions' ? (
        <>
          {codeCell}
          {gutterCell}
        </>
      ) : (
        <>
          {gutterCell}
          {codeCell}
        </>
      )}
    </div>
  );
});

const SplitFoldRow = memo(function SplitFoldRow({
  expansionLineCount,
  isLoading,
  row,
  side,
  top,
}: {
  expansionLineCount: number;
  isLoading: boolean;
  row: BlockFoldRow;
  side: SplitSide;
  top: number | undefined;
}) {
  const count = row.collapsedLines;
  const partial = count === 'unknown' || count > expansionLineCount;
  const label =
    count === 'unknown'
      ? 'Show unchanged lines'
      : `${count} unchanged ${count === 1 ? 'line' : 'lines'}`;

  return (
    <div
      className={`connected-diff-fold-row ${side === 'deletions' ? 'is-left' : 'is-right'}${
        isLoading ? ' is-loading' : ''
      }`}
      data-separator="line-info-basic"
      style={top !== undefined ? { top } : undefined}
    >
      {row.isExpandable ? (
        <>
          {partial && row.hasSourceAbove ? (
            <button
              aria-label={`Expand ${expansionLineCount} lines down`}
              className="connected-diff-fold-chip"
              data-expand-button=""
              data-expand-direction="up"
              data-expand-down=""
              data-hunk-index={row.hunkIndex}
              disabled={isLoading}
              title={`Expand ${expansionLineCount} lines down`}
              type="button"
            >
              <ArrowDown aria-hidden size={11} weight="bold" />
            </button>
          ) : null}
          {partial && row.hasSourceBelow ? (
            <button
              aria-label={`Expand ${expansionLineCount} lines up`}
              className="connected-diff-fold-chip"
              data-expand-button=""
              data-expand-direction="down"
              data-expand-up=""
              data-hunk-index={row.hunkIndex}
              disabled={isLoading}
              title={`Expand ${expansionLineCount} lines up`}
              type="button"
            >
              <ArrowUp aria-hidden size={11} weight="bold" />
            </button>
          ) : null}
          <button
            aria-label={label}
            className="connected-diff-fold-chip connected-diff-fold-chip-label"
            data-expand-all="1"
            data-expand-both=""
            data-expand-button=""
            data-expand-direction="both"
            data-hunk-index={row.hunkIndex}
            disabled={isLoading}
            title={count === 'unknown' ? 'Load and show unchanged lines' : `Expand ${label}`}
            type="button"
          >
            {partial ? (
              <CaretUpDown aria-hidden size={11} weight="bold" />
            ) : (
              <CaretDown aria-hidden size={11} weight="bold" />
            )}
            <span>{isLoading ? 'Loading…' : label}</span>
          </button>
        </>
      ) : (
        <span className="connected-diff-fold-static">{label}</span>
      )}
    </div>
  );
});

const SplitSideHeaderBar = memo(function SplitSideHeaderBar({
  cols,
  info,
}: {
  cols: SplitColumnsLayout;
  info: SplitSideHeaderInfo;
}) {
  const leftOffsetWidth = cols.leftPaneWidth + cols.bridgeWidth + cols.gutterWidth;
  return (
    <div className="connected-split-side-header" style={{ height: SIDE_HEADER_HEIGHT }}>
      <div
        className="connected-split-side-header-left"
        style={{
          paddingLeft: SPLIT_CODE_PAD_LEFT_PX,
          width: leftOffsetWidth,
        }}
      >
        {info.leftLocked ? <Lock aria-hidden className="connected-split-lock" size={11} /> : null}
        <span className="connected-split-side-label">{info.leftLabel}</span>
        {info.leftSha ? <span className="connected-split-side-sha">· {info.leftSha}</span> : null}
      </div>
      <div
        className="connected-split-side-header-right"
        style={{ paddingLeft: SPLIT_CODE_PAD_LEFT_PX }}
      >
        <div className="connected-split-side-right-title">
          <span className="connected-split-side-label is-right">{info.rightLabel}</span>
          {info.rightSha ? (
            <span className="connected-split-side-sha">· {info.rightSha}</span>
          ) : null}
        </div>
        <div className="connected-split-side-stats">
          {info.totalHunks > 0 ? (
            <span className="connected-split-hunk-count">
              {info.totalHunks} {info.totalHunks === 1 ? 'hunk' : 'hunks'}
            </span>
          ) : null}
          {info.additions > 0 ? (
            <span className="connected-split-stat-add">+{info.additions}</span>
          ) : null}
          {info.deletions > 0 ? (
            <span className="connected-split-stat-del">−{info.deletions}</span>
          ) : null}
        </div>
      </div>
    </div>
  );
});

type RowWindow = {
  leftEnd: number;
  leftStart: number;
  rightEnd: number;
  rightStart: number;
};

type LastPaintedCanvasState = {
  canvasTop: number;
  connectors: ReadonlyArray<PaintedConnector>;
  dpr: number;
  height: number;
  leftBaseY: number;
  palette: ConnectorPalette;
  rightBaseY: number;
  width: number;
};

const ConnectedBlockView = memo(function ConnectedBlockView({
  block,
  cols,
  enableGutterUtility,
  enableLineSelection,
  expansionLineCount,
  headerOffset,
  highlighted,
  loadingFoldHunkIndex,
  onBeginSelection,
  onDragSelection,
  onExpandFold,
  onGutterUtilityClick,
  onHorizontalWheel,
  onLineClick,
  palette,
  rowHeight,
  scrollContainerRef,
  scrollerRectRef,
  searchHighlightsBySideLine,
  selectedRange,
  subscribeScroll,
  viewportHeight,
  wordWrap,
}: {
  block: ConnectedBlock;
  cols: SplitColumnsLayout;
  enableGutterUtility: boolean;
  enableLineSelection: boolean;
  expansionLineCount: number;
  headerOffset: number;
  highlighted: HighlightedDiffLines | null;
  loadingFoldHunkIndex: number | null;
  onBeginSelection: (side: SplitSide, lineNumber: number, shiftKey: boolean) => void;
  onDragSelection: (side: SplitSide, lineNumber: number) => void;
  onExpandFold: (hunkIndex: number, direction: FoldExpansionDirection, expandAll?: boolean) => void;
  onGutterUtilityClick: (side: SplitSide, lineNumber: number) => void;
  onHorizontalWheel: (deltaX: number) => void;
  onLineClick: (
    side: SplitSide,
    lineNumber: number,
    event: ReactMouseEvent<HTMLDivElement>,
    lineElement: HTMLElement,
  ) => void;
  palette: ConnectorPalette;
  rowHeight: number;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  scrollerRectRef: RefObject<{ bottom: number; height: number; top: number } | null>;
  searchHighlightsBySideLine: LineMatchMap | undefined;
  selectedRange: NormalizedSelectionRange | null;
  subscribeScroll: (listener: ScrollSubscriber) => () => void;
  viewportHeight: number;
  wordWrap: boolean;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const canvasCtxRef = useRef<{
    canvas: HTMLCanvasElement;
    ctx: CanvasRenderingContext2D;
  } | null>(null);
  const leftColRef = useRef<HTMLDivElement>(null);
  const rightColRef = useRef<HTMLDivElement>(null);
  const lastPaintedRef = useRef<LastPaintedCanvasState | null>(null);
  const lastCanvasTopRef = useRef<number>(-1);
  const lastLeftBaseYRef = useRef<number>(0);
  const lastRightBaseYRef = useRef<number>(0);
  const pendingScrollReadRef = useRef<{
    hasLayout: boolean;
    hostTop: number;
    scrollerTop: number;
    viewportHeight: number;
  } | null>(null);

  const hasConnectors = block.groups.length > 0 || block.foldConnectors.length > 0;
  const effectiveViewportHeight = Math.max(
    rowHeight * 4,
    (viewportHeight > 0 ? viewportHeight : DEFAULT_FALLBACK_VIEWPORT_HEIGHT) - headerOffset,
  );
  const totalHeight = block.curve.totalHeight(rowHeight, effectiveViewportHeight);
  const usesDualScroll =
    !wordWrap && block.curve.usesDualScroll(rowHeight, effectiveViewportHeight);

  // Overscanned fixed-size bridge canvas buffer (up to ~2.5x viewport, capped at 2560px).
  // Blocks that fit inside the buffer paint ONCE and never shift or repaint during scroll.
  // Taller blocks reposition/repaint only when the viewport approaches the buffer's overscan edge.
  const canvasBoxHeight = useMemo(() => {
    const minNeeded = Math.ceil(effectiveViewportHeight + rowHeight * CANVAS_OVERSCAN_ROWS * 2);
    const target = Math.max(
      minNeeded,
      Math.min(CANVAS_BUFFER_MAX_HEIGHT, Math.ceil(effectiveViewportHeight * 2.5)),
    );
    return Math.max(1, Math.min(Math.ceil(totalHeight), target));
  }, [effectiveViewportHeight, rowHeight, totalHeight]);

  const maxCanvasTop = Math.max(0, totalHeight - canvasBoxHeight);
  const canvasIsMovable = maxCanvasTop > 0;

  // Initial row window computed without touching refs (React Compiler clean).
  const initialWindow = useMemo<RowWindow>(() => {
    const leftLen = block.leftRows.length;
    const rightLen = block.rightRows.length;
    if (wordWrap || totalHeight <= effectiveViewportHeight * 1.5) {
      return {
        leftEnd: leftLen,
        leftStart: 0,
        rightEnd: rightLen,
        rightStart: 0,
      };
    }
    const visBottom = Math.min(
      totalHeight,
      effectiveViewportHeight + rowHeight * ROW_WINDOW_OVERSCAN,
    );
    return {
      leftEnd: quantizeWindowEnd(Math.ceil(visBottom / rowHeight), leftLen),
      leftStart: 0,
      rightEnd: quantizeWindowEnd(Math.ceil(visBottom / rowHeight), rightLen),
      rightStart: 0,
    };
  }, [
    block.leftRows.length,
    block.rightRows.length,
    effectiveViewportHeight,
    rowHeight,
    totalHeight,
    wordWrap,
  ]);

  const windowKey = `${block.id}:${block.leftRows.length}:${block.rightRows.length}:${Math.round(totalHeight)}:${Math.round(effectiveViewportHeight)}:${wordWrap ? 1 : 0}`;
  const [scrolledWindow, setScrolledWindow] = useState<{
    key: string;
    window: RowWindow;
  } | null>(null);
  const rowWindow = scrolledWindow?.key === windowKey ? scrolledWindow.window : initialWindow;

  // Phase 1 (read-only): measure host position with zero DOM writes to avoid forced reflows.
  const readForScroll = useCallback(
    (snapshot: ScrollViewportSnapshot) => {
      if (wordWrap) {
        return;
      }
      const host = hostRef.current;
      if (!host) {
        pendingScrollReadRef.current = null;
        return;
      }
      const hostRect = host.getBoundingClientRect();
      pendingScrollReadRef.current = {
        hasLayout: snapshot.viewportHeight > 0 && hostRect.height > 0,
        hostTop: hostRect.top,
        scrollerTop: snapshot.scrollerTop,
        viewportHeight: snapshot.viewportHeight,
      };
    },
    [wordWrap],
  );

  // Phase 2 (write-only): transforms dual-scroll layers + repaints overscanned 48px bridge canvas
  // ONLY when quantized buffer edges or dual-scroll base offsets actually move.
  const writeForScroll = useCallback(
    (forceRepaint = false) => {
      if (wordWrap) {
        return;
      }
      const measured = pendingScrollReadRef.current;
      if (!measured) {
        return;
      }

      const { hasLayout, hostTop, scrollerTop, viewportHeight: measuredVpH } = measured;
      const blockTopInViewport = hasLayout ? hostTop - scrollerTop : 0;
      const blockBottomInViewport = blockTopInViewport + totalHeight;
      const isOffscreen =
        hasLayout &&
        (blockBottomInViewport < -BLOCK_CULL_MARGIN_PX ||
          blockTopInViewport > measuredVpH + BLOCK_CULL_MARGIN_PX);

      if (isOffscreen) {
        setScrolledWindow((previous) => {
          const current = previous?.key === windowKey ? previous.window : null;
          if (
            current &&
            current.leftStart === 0 &&
            current.leftEnd === 0 &&
            current.rightStart === 0 &&
            current.rightEnd === 0
          ) {
            return previous;
          }
          return {
            key: windowKey,
            window: { leftEnd: 0, leftStart: 0, rightEnd: 0, rightStart: 0 },
          };
        });
        return;
      }

      const maxS = Math.max(0, totalHeight - effectiveViewportHeight);
      const offsetInBlock = hasLayout ? headerOffset - blockTopInViewport : 0;
      const sPx = usesDualScroll ? Math.max(0, Math.min(maxS, offsetInBlock)) : 0;
      const [leftBaseY, rightBaseY] = usesDualScroll
        ? block.curve.sideBaseYs(sPx, rowHeight, effectiveViewportHeight)
        : [0, 0];

      // Move dual-scroll columns imperatively (zero React re-render!).
      const leftLayer = leftColRef.current;
      if (leftLayer && (forceRepaint || Math.abs(lastLeftBaseYRef.current - leftBaseY) >= 0.25)) {
        lastLeftBaseYRef.current = leftBaseY;
        leftLayer.style.transform = leftBaseY === 0 ? '' : `translate3d(0, ${leftBaseY}px, 0)`;
      }
      const rightLayer = rightColRef.current;
      if (
        rightLayer &&
        (forceRepaint || Math.abs(lastRightBaseYRef.current - rightBaseY) >= 0.25)
      ) {
        lastRightBaseYRef.current = rightBaseY;
        rightLayer.style.transform = rightBaseY === 0 ? '' : `translate3d(0, ${rightBaseY}px, 0)`;
      }

      // Position overscanned 48px bridge canvas with hysteresis so scrolling within the buffer
      // does ZERO canvas repositioning, ZERO connector collection, and ZERO 2D repaints.
      const canvas = hasConnectors ? canvasRef.current : null;
      if (canvas) {
        let canvasTop: number;
        if (maxCanvasTop <= 0) {
          canvasTop = 0;
        } else {
          const slack = Math.max(0, canvasBoxHeight - effectiveViewportHeight);
          const safetyPad = Math.min(Math.floor(slack * 0.2), rowHeight * CANVAS_OVERSCAN_ROWS);
          const visTop = Math.max(0, offsetInBlock);
          const visBot = Math.min(totalHeight, offsetInBlock + effectiveViewportHeight);
          const desiredTop = Math.max(0, visTop - safetyPad);
          const desiredBot = Math.min(totalHeight, visBot + safetyPad);
          const prevTop = lastCanvasTopRef.current;
          if (
            !forceRepaint &&
            prevTop >= 0 &&
            prevTop <= maxCanvasTop &&
            prevTop <= desiredTop &&
            prevTop + canvasBoxHeight >= desiredBot
          ) {
            canvasTop = prevTop;
          } else {
            const halfSlack = Math.floor(slack * 0.5);
            canvasTop = Math.max(0, Math.min(maxCanvasTop, Math.floor(offsetInBlock - halfSlack)));
          }
        }

        if (forceRepaint || lastCanvasTopRef.current !== canvasTop) {
          lastCanvasTopRef.current = canvasTop;
          canvas.style.transform = canvasTop === 0 ? '' : `translate3d(0, ${canvasTop}px, 0)`;
        }

        const width = Math.max(1, Math.round(cols.bridgeWidth));
        const height = canvasBoxHeight;
        const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
        const pixelWidth = Math.round(width * dpr);
        const pixelHeight = Math.round(height * dpr);
        const sizeChanged = canvas.width !== pixelWidth || canvas.height !== pixelHeight;
        if (sizeChanged) {
          canvas.width = pixelWidth;
          canvas.height = pixelHeight;
        }

        const prev = lastPaintedRef.current;
        const needsCheck =
          forceRepaint ||
          sizeChanged ||
          !prev ||
          prev.canvasTop !== canvasTop ||
          prev.dpr !== dpr ||
          prev.width !== width ||
          prev.height !== height ||
          prev.palette !== palette ||
          Math.abs(prev.leftBaseY - leftBaseY) >= 0.05 ||
          Math.abs(prev.rightBaseY - rightBaseY) >= 0.05;

        if (needsCheck) {
          const connectors = collectFixedHeightConnectors({
            blockBotInCanvas: totalHeight - canvasTop,
            blockTopInCanvas: -canvasTop,
            canvasHeight: height,
            foldConnectors: block.foldConnectors,
            groups: block.groups,
            leftOriginY: leftBaseY - canvasTop,
            palette,
            rightOriginY: rightBaseY - canvasTop,
            rowHeight,
          });

          if (
            forceRepaint ||
            sizeChanged ||
            !prev ||
            prev.dpr !== dpr ||
            prev.width !== width ||
            prev.height !== height ||
            prev.palette !== palette ||
            !connectorsMatch(prev.connectors, connectors)
          ) {
            let ctx = canvasCtxRef.current?.canvas === canvas ? canvasCtxRef.current.ctx : null;
            if (!ctx) {
              const acquired = canvas.getContext('2d');
              if (acquired) {
                canvasCtxRef.current = { canvas, ctx: acquired };
                ctx = acquired;
              }
            }
            if (ctx && typeof ctx.clearRect === 'function' && typeof ctx.beginPath === 'function') {
              ctx.setTransform?.(dpr, 0, 0, dpr, 0, 0);
              paintConnectedBridgeCanvas(ctx, width, height, connectors);
              lastPaintedRef.current = {
                canvasTop,
                connectors,
                dpr,
                height,
                leftBaseY,
                palette,
                rightBaseY,
                width,
              };
            }
          } else {
            lastPaintedRef.current = {
              ...prev,
              canvasTop,
              leftBaseY,
              rightBaseY,
            };
          }
        }
      }

      // Quantized row windowing: React ONLY re-renders when crossing a 12-row boundary!
      const leftLen = block.leftRows.length;
      const rightLen = block.rightRows.length;
      let nextWindow: RowWindow;
      if (!usesDualScroll && totalHeight <= effectiveViewportHeight * 1.5) {
        nextWindow = {
          leftEnd: leftLen,
          leftStart: 0,
          rightEnd: rightLen,
          rightStart: 0,
        };
      } else {
        const pad = rowHeight * ROW_WINDOW_OVERSCAN;
        const visTop = Math.max(0, offsetInBlock - pad);
        const visBottom = Math.min(totalHeight, offsetInBlock + effectiveViewportHeight + pad);
        nextWindow = {
          leftEnd: quantizeWindowEnd(Math.ceil((visBottom - leftBaseY) / rowHeight), leftLen),
          leftStart: quantizeWindowStart(Math.floor((visTop - leftBaseY) / rowHeight), leftLen),
          rightEnd: quantizeWindowEnd(Math.ceil((visBottom - rightBaseY) / rowHeight), rightLen),
          rightStart: quantizeWindowStart(Math.floor((visTop - rightBaseY) / rowHeight), rightLen),
        };
      }

      setScrolledWindow((previous) => {
        const current = previous?.key === windowKey ? previous.window : initialWindow;
        if (
          previous?.key === windowKey &&
          current.leftStart === nextWindow.leftStart &&
          current.leftEnd === nextWindow.leftEnd &&
          current.rightStart === nextWindow.rightStart &&
          current.rightEnd === nextWindow.rightEnd
        ) {
          return previous;
        }
        if (
          previous == null &&
          initialWindow.leftStart === nextWindow.leftStart &&
          initialWindow.leftEnd === nextWindow.leftEnd &&
          initialWindow.rightStart === nextWindow.rightStart &&
          initialWindow.rightEnd === nextWindow.rightEnd
        ) {
          return previous;
        }
        return { key: windowKey, window: nextWindow };
      });
    },
    [
      block.curve,
      block.foldConnectors,
      block.groups,
      block.leftRows.length,
      block.rightRows.length,
      canvasBoxHeight,
      cols.bridgeWidth,
      effectiveViewportHeight,
      hasConnectors,
      headerOffset,
      initialWindow,
      maxCanvasTop,
      palette,
      rowHeight,
      totalHeight,
      usesDualScroll,
      windowKey,
      wordWrap,
    ],
  );

  // Initial synchronous canvas paint on mount/geometry/theme change (zero flicker).
  useLayoutEffect(() => {
    if (wordWrap) {
      return;
    }
    const scroller = scrollContainerRef.current;
    const cachedRect = scrollerRectRef.current;
    const scrollerRect =
      cachedRect && cachedRect.height > 0 ? cachedRect : scroller?.getBoundingClientRect();
    const snapshot: ScrollViewportSnapshot = {
      scrollerBottom: scrollerRect?.bottom ?? effectiveViewportHeight,
      scrollerTop: scrollerRect?.top ?? 0,
      scrollTop: scroller?.scrollTop ?? 0,
      viewportHeight: scrollerRect?.height ?? 0,
    };
    readForScroll(snapshot);
    writeForScroll(true);
  }, [
    effectiveViewportHeight,
    readForScroll,
    scrollContainerRef,
    scrollerRectRef,
    wordWrap,
    writeForScroll,
  ]);

  useEffect(() => {
    if (wordWrap) {
      return;
    }
    return subscribeScroll({
      read: readForScroll,
      write: () => writeForScroll(false),
    });
  }, [readForScroll, subscribeScroll, wordWrap, writeForScroll]);

  // Measure actual wrapped row bounds and repaint pixel-exact wrapped Bézier connectors.
  const paintWrappedCanvas = useCallback(() => {
    if (!wordWrap || !hasConnectors) {
      return;
    }
    const host = hostRef.current;
    const canvas = canvasRef.current;
    const leftCol = leftColRef.current;
    const rightCol = rightColRef.current;
    if (!host || !canvas || !leftCol || !rightCol) {
      return;
    }
    const width = Math.max(1, Math.round(cols.bridgeWidth));
    const height = Math.max(
      1,
      Math.ceil(Math.max(leftCol.offsetHeight, rightCol.offsetHeight, host.clientHeight)),
    );
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const pixelWidth = Math.round(width * dpr);
    const pixelHeight = Math.round(height * dpr);
    if (canvas.width !== pixelWidth) {
      canvas.width = pixelWidth;
    }
    if (canvas.height !== pixelHeight) {
      canvas.height = pixelHeight;
    }
    canvas.style.height = `${height}px`;
    let ctx = canvasCtxRef.current?.canvas === canvas ? canvasCtxRef.current.ctx : null;
    if (!ctx) {
      const acquired = canvas.getContext('2d');
      if (acquired) {
        canvasCtxRef.current = { canvas, ctx: acquired };
        ctx = acquired;
      }
    }
    if (!ctx || typeof ctx.clearRect !== 'function' || typeof ctx.beginPath !== 'function') {
      return;
    }
    ctx.setTransform?.(dpr, 0, 0, dpr, 0, 0);

    const measureColumn = (column: HTMLElement): Array<readonly [number, number] | undefined> => {
      const bounds: Array<readonly [number, number] | undefined> = [];
      for (const child of Array.from(column.children)) {
        const el = child as HTMLElement;
        if (typeof el.offsetTop === 'number' && typeof el.offsetHeight === 'number') {
          bounds.push([el.offsetTop, el.offsetTop + el.offsetHeight]);
        }
      }
      return bounds;
    };

    const leftBounds = measureColumn(leftCol);
    const rightBounds = measureColumn(rightCol);
    const connectors = collectWrappedConnectors({
      blockHeight: height,
      foldConnectors: block.foldConnectors,
      groups: block.groups,
      leftBounds,
      leftCount: block.leftRows.length,
      palette,
      rightBounds,
      rightCount: block.rightRows.length,
    });
    paintConnectedBridgeCanvas(ctx, width, height, connectors);
  }, [
    block.foldConnectors,
    block.groups,
    block.leftRows.length,
    block.rightRows.length,
    cols.bridgeWidth,
    hasConnectors,
    palette,
    wordWrap,
  ]);

  useLayoutEffect(() => {
    if (!wordWrap || !hasConnectors) {
      return;
    }
    paintWrappedCanvas();
    const host = hostRef.current;
    if (!host || typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(paintWrappedCanvas);
    observer.observe(host);
    if (leftColRef.current) {
      observer.observe(leftColRef.current);
    }
    if (rightColRef.current) {
      observer.observe(rightColRef.current);
    }
    return () => observer.disconnect();
  }, [hasConnectors, paintWrappedCanvas, wordWrap]);

  const handleWheel = useCallback(
    (event: ReactWheelEvent<HTMLDivElement>) => {
      if (wordWrap || Math.abs(event.deltaX) <= Math.abs(event.deltaY) || event.deltaX === 0) {
        return;
      }
      onHorizontalWheel(event.deltaX);
    },
    [onHorizontalWheel, wordWrap],
  );

  // Delegated click handler covering gutter '+' utility buttons, fold expand chips, and code lines.
  const handleBlockClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      const utilityBtn = getClosestElement<HTMLElement>(event.target, '[data-utility-button]');
      if (utilityBtn) {
        event.stopPropagation();
        const gutter = utilityBtn.closest<HTMLElement>('[data-column-number]');
        const sideEl = utilityBtn.closest<HTMLElement>('[data-code]');
        const lineNumber = Number(gutter?.dataset.columnNumber);
        if (Number.isInteger(lineNumber) && sideEl) {
          const side: SplitSide = sideEl.hasAttribute('data-deletions') ? 'deletions' : 'additions';
          onGutterUtilityClick(side, lineNumber);
        }
        return;
      }

      const expandBtn = getClosestElement<HTMLButtonElement>(event.target, '[data-expand-button]');
      if (expandBtn) {
        if (expandBtn.disabled) {
          return;
        }
        event.stopPropagation();
        const hunkIndex = Number(expandBtn.dataset.hunkIndex);
        const direction = expandBtn.dataset.expandDirection as FoldExpansionDirection | undefined;
        const expandAll = expandBtn.dataset.expandAll === '1';
        if (Number.isInteger(hunkIndex) && direction) {
          onExpandFold(hunkIndex, direction, expandAll);
        }
        return;
      }

      const codeCell = getClosestElement<HTMLElement>(event.target, '[data-line]');
      if (codeCell) {
        const sideEl = codeCell.closest<HTMLElement>('[data-code]');
        const lineNumber = Number(codeCell.dataset.line);
        if (Number.isInteger(lineNumber) && sideEl) {
          const side: SplitSide = sideEl.hasAttribute('data-deletions') ? 'deletions' : 'additions';
          onLineClick(side, lineNumber, event, codeCell);
        }
      }
    },
    [onExpandFold, onGutterUtilityClick, onLineClick],
  );

  // Delegated gutter drag selection start.
  const handleBlockPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (getClosestElement(event.target, '[data-utility-button]')) {
        event.stopPropagation();
        return;
      }
      if (!enableLineSelection || event.button !== 0) {
        return;
      }
      const gutter = getClosestElement<HTMLElement>(event.target, '[data-column-number]');
      if (!gutter) {
        return;
      }
      const sideEl = gutter.closest<HTMLElement>('[data-code]');
      const lineNumber = Number(gutter.dataset.columnNumber);
      if (!Number.isInteger(lineNumber) || !sideEl) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const side: SplitSide = sideEl.hasAttribute('data-deletions') ? 'deletions' : 'additions';
      onBeginSelection(side, lineNumber, event.shiftKey);
    },
    [enableLineSelection, onBeginSelection],
  );

  // Delegated gutter drag selection continuation (handles both pointermove and pointerover).
  const handleBlockPointerDrag = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!enableLineSelection || (event.buttons & 1) === 0) {
        return;
      }
      const gutter = getClosestElement<HTMLElement>(event.target, '[data-column-number]');
      if (!gutter) {
        return;
      }
      const sideEl = gutter.closest<HTMLElement>('[data-code]');
      const lineNumber = Number(gutter.dataset.columnNumber);
      if (!Number.isInteger(lineNumber) || !sideEl) {
        return;
      }
      const side: SplitSide = sideEl.hasAttribute('data-deletions') ? 'deletions' : 'additions';
      onDragSelection(side, lineNumber);
    },
    [enableLineSelection, onDragSelection],
  );

  const renderSideRow = (
    side: SplitSide,
    row: BlockSideRow,
    localIx: number,
    top: number | undefined,
  ) => {
    if (row.type === 'fold') {
      return (
        <SplitFoldRow
          expansionLineCount={expansionLineCount}
          isLoading={loadingFoldHunkIndex === row.hunkIndex}
          key={`f-${localIx}`}
          row={row}
          side={side}
          top={top}
        />
      );
    }

    const tokenList =
      side === 'deletions'
        ? (highlighted?.deletionLines[row.lineIndex] ?? emptySyntaxTokens)
        : (highlighted?.additionLines[row.lineIndex] ?? emptySyntaxTokens);
    const searchHighlights =
      searchHighlightsBySideLine?.get(`${side}:${row.lineNumber}`) ?? emptySearchHighlights;
    const changeInlineBg =
      row.changeKind === 'modified'
        ? palette.modified.inlineBg
        : row.changeKind === 'added'
          ? palette.added.inlineBg
          : row.changeKind === 'deleted'
            ? palette.deleted.inlineBg
            : undefined;
    const isSelected =
      selectedRange != null &&
      selectedRange.side === side &&
      row.lineNumber >= selectedRange.start &&
      row.lineNumber <= selectedRange.end;
    const isSelectionEnd =
      selectedRange != null && selectedRange.side === side && row.lineNumber === selectedRange.end;

    return (
      <SplitCodeRow
        changeInlineBg={changeInlineBg}
        enableGutterUtility={enableGutterUtility}
        isSelected={isSelected}
        isSelectionEnd={isSelectionEnd}
        key={`l-${localIx}`}
        line={row}
        searchHighlights={searchHighlights}
        side={side}
        syntaxTokens={tokenList}
        top={top}
        wordWrap={wordWrap}
      />
    );
  };

  if (wordWrap) {
    return (
      <div
        className="connected-diff-block is-wrapped"
        data-block-id={block.id}
        onClick={handleBlockClick}
        onPointerDown={handleBlockPointerDown}
        onPointerMove={handleBlockPointerDrag}
        onPointerOver={handleBlockPointerDrag}
        ref={hostRef}
      >
        {hasConnectors ? (
          <canvas
            aria-hidden
            className="connected-diff-canvas"
            ref={canvasRef}
            style={{ left: cols.leftPaneWidth, width: cols.bridgeWidth }}
          />
        ) : null}
        <div className="connected-diff-wrap-columns">
          <div
            className="connected-diff-column"
            data-code=""
            data-deletions=""
            ref={leftColRef}
            style={{ width: cols.leftPaneWidth }}
          >
            {block.leftRows.map((row, localIx) =>
              renderSideRow('deletions', row, localIx, undefined),
            )}
          </div>
          <div aria-hidden className="connected-diff-bridge" style={{ width: cols.bridgeWidth }} />
          <div
            className="connected-diff-column"
            data-additions=""
            data-code=""
            ref={rightColRef}
            style={{ width: cols.rightPaneWidth }}
          >
            {block.rightRows.map((row, localIx) =>
              renderSideRow('additions', row, localIx, undefined),
            )}
          </div>
        </div>
      </div>
    );
  }

  const rightX = cols.leftPaneWidth + cols.bridgeWidth;
  const clampedLeftStart = Math.min(rowWindow.leftStart, block.leftRows.length);
  const clampedLeftEnd = Math.min(rowWindow.leftEnd, block.leftRows.length);
  const leftVisible: Array<ReactNode> = [];
  for (let localIx = clampedLeftStart; localIx < clampedLeftEnd; localIx += 1) {
    leftVisible.push(
      renderSideRow('deletions', block.leftRows[localIx]!, localIx, localIx * rowHeight),
    );
  }

  const clampedRightStart = Math.min(rowWindow.rightStart, block.rightRows.length);
  const clampedRightEnd = Math.min(rowWindow.rightEnd, block.rightRows.length);
  const rightVisible: Array<ReactNode> = [];
  for (let localIx = clampedRightStart; localIx < clampedRightEnd; localIx += 1) {
    rightVisible.push(
      renderSideRow('additions', block.rightRows[localIx]!, localIx, localIx * rowHeight),
    );
  }

  const leftPinRules: Array<ReactNode> = [];
  const rightPinRules: Array<ReactNode> = [];
  for (let idx = 0; idx < block.groups.length; idx += 1) {
    const group = block.groups[idx]!;
    if (
      group.kind === 'added' &&
      group.leftStart >= clampedLeftStart &&
      group.leftStart <= clampedLeftEnd
    ) {
      const y = Math.min(Math.max(0, group.leftStart * rowHeight), Math.max(0, totalHeight - 1));
      leftPinRules.push(
        <div
          aria-hidden
          className="connected-diff-pin-rule is-added"
          key={`pin-l-${idx}`}
          style={{ top: y }}
        />,
      );
    } else if (
      group.kind === 'deleted' &&
      group.rightStart >= clampedRightStart &&
      group.rightStart <= clampedRightEnd
    ) {
      const y = Math.min(Math.max(0, group.rightStart * rowHeight), Math.max(0, totalHeight - 1));
      rightPinRules.push(
        <div
          aria-hidden
          className="connected-diff-pin-rule is-deleted"
          key={`pin-r-${idx}`}
          style={{ top: y }}
        />,
      );
    }
  }

  const sideLayerClass = usesDualScroll
    ? 'connected-diff-side-layer is-dual-scroll'
    : 'connected-diff-side-layer';

  return (
    <div
      className="connected-diff-block"
      data-block-id={block.id}
      onClick={handleBlockClick}
      onPointerDown={handleBlockPointerDown}
      onPointerMove={handleBlockPointerDrag}
      onPointerOver={handleBlockPointerDrag}
      onWheel={handleWheel}
      ref={hostRef}
      style={{ height: totalHeight }}
    >
      {hasConnectors ? (
        <canvas
          aria-hidden
          className={`connected-diff-canvas${canvasIsMovable ? ' is-movable' : ''}`}
          ref={canvasRef}
          style={{
            height: canvasBoxHeight,
            left: cols.leftPaneWidth,
            width: cols.bridgeWidth,
          }}
        />
      ) : null}
      <div
        className={sideLayerClass}
        data-code=""
        data-deletions=""
        ref={leftColRef}
        style={{ left: 0, width: cols.leftPaneWidth }}
      >
        {leftVisible}
        {leftPinRules}
      </div>
      <div
        className={sideLayerClass}
        data-additions=""
        data-code=""
        ref={rightColRef}
        style={{ left: rightX, width: cols.rightPaneWidth }}
      >
        {rightVisible}
        {rightPinRules}
      </div>
    </div>
  );
});

// Isolated from `renderCustomHeader` and `isSelected` so scrolling across file
// boundaries never reconciles diff bodies, blocks, or rows.
const ConnectedDiffBody = memo(function ConnectedDiffBody({
  cardWidth,
  collapsedContextThreshold,
  enableGutterUtility,
  enableLineSelection,
  expandedHunks,
  expandUnchanged,
  expansionLineCount,
  fileDiff,
  fontSize,
  headerHeight,
  highlighterOptions,
  isDark,
  item,
  loadDiffFiles,
  meta,
  onBeginSelection,
  onDragSelection,
  onExpandHunksChange,
  onGutterUtilityClick,
  onHydrateFileDiff,
  onLayoutChange,
  onLineClick,
  palette,
  renderAnnotation,
  rowHeight,
  scrollContainerRef,
  scrollerRectRef,
  searchHighlightsBySideLine,
  selectedRange,
  source,
  subscribeScroll,
  viewportHeight,
  wordWrap,
}: {
  cardWidth: number;
  collapsedContextThreshold: number;
  enableGutterUtility: boolean;
  enableLineSelection: boolean;
  expandedHunks: ReadonlyMap<number, HunkExpansionRegion>;
  expandUnchanged: boolean;
  expansionLineCount: number;
  fileDiff: FileDiffMetadata;
  fontSize: number;
  headerHeight: number;
  highlighterOptions: CodeHighlighterOptions;
  isDark: boolean;
  item: CodeViewDiffItem<ReviewAnnotationMetadata>;
  loadDiffFiles?: (fileDiff: FileDiffMetadata) => Promise<{
    newFile: { contents: string; name: string };
    oldFile: { contents: string; name: string } | null;
  }>;
  meta: CodeViewItemMetadata | undefined;
  onBeginSelection: (
    itemId: string,
    side: SplitSide,
    lineNumber: number,
    shiftKey: boolean,
  ) => void;
  onDragSelection: (itemId: string, side: SplitSide, lineNumber: number) => void;
  onExpandHunksChange: (
    itemId: string,
    fileDiff: FileDiffMetadata,
    hunkIndex: number,
    direction: FoldExpansionDirection,
    lineStep: number,
  ) => void;
  onGutterUtilityClick: (
    item: CodeViewItem<ReviewAnnotationMetadata>,
    side: SplitSide,
    lineNumber: number,
  ) => void;
  onHydrateFileDiff?: (fileDiff: FileDiffMetadata) => Promise<void>;
  onLayoutChange: (itemId: string, snapshot: CardLayoutSnapshot | null) => void;
  onLineClick: (
    item: CodeViewItem<ReviewAnnotationMetadata>,
    side: SplitSide,
    lineNumber: number,
    event: ReactMouseEvent<HTMLDivElement>,
    lineElement: HTMLElement,
  ) => void;
  palette: ConnectorPalette;
  renderAnnotation?: ConnectedSplitDiffViewProps['renderAnnotation'];
  rowHeight: number;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  scrollerRectRef: RefObject<{ bottom: number; height: number; top: number } | null>;
  searchHighlightsBySideLine: LineMatchMap | undefined;
  selectedRange: SelectedLineRange | null;
  source: ReviewSource;
  subscribeScroll: (listener: ScrollSubscriber) => () => void;
  viewportHeight: number;
  wordWrap: boolean;
}) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const hScrollBarRef = useRef<HTMLDivElement>(null);
  const hOffsetRef = useRef(0);
  const [hydrationVersion, setHydrationVersion] = useState(0);
  const [loadingFoldHunkIndex, setLoadingFoldHunkIndex] = useState<number | null>(null);

  const diffAnnotations = useMemo(
    () =>
      Array.isArray(item.annotations)
        ? (item.annotations as ReadonlyArray<DiffLineAnnotation<ReviewAnnotationMetadata>>)
        : emptyAnnotations,
    [item.annotations],
  );

  const document = useMemo(() => {
    void hydrationVersion;
    return buildConnectedDiffDocument({
      annotations: diffAnnotations,
      canHydrateContext: loadDiffFiles != null,
      collapsedContextThreshold,
      expandedHunks,
      expandUnchanged,
      fileDiff,
    });
  }, [
    collapsedContextThreshold,
    diffAnnotations,
    expandUnchanged,
    expandedHunks,
    fileDiff,
    hydrationVersion,
    loadDiffFiles,
  ]);

  const highlightKey = `${fileDiff.cacheKey ?? fileDiff.name}:${hydrationVersion}:${isDark ? 'd' : 'l'}:${
    typeof highlighterOptions.theme === 'string'
      ? highlighterOptions.theme
      : `${highlighterOptions.theme.dark}:${highlighterOptions.theme.light}`
  }`;
  const cachedHighlight = useMemo(() => {
    void hydrationVersion;
    return getCachedHighlightedDiffLines(fileDiff, highlighterOptions, isDark);
  }, [fileDiff, highlighterOptions, hydrationVersion, isDark]);
  const [asyncHighlight, setAsyncHighlight] = useState<{
    key: string;
    lines: HighlightedDiffLines;
  } | null>(null);
  const highlighted =
    cachedHighlight ?? (asyncHighlight?.key === highlightKey ? asyncHighlight.lines : null);

  // Trigger cooperative time-sliced highlighting for mounted cards with AbortController
  // cancellation + short scroll-fling debounce so rapidly scrolling past files does zero work.
  useEffect(() => {
    if (cachedHighlight) {
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      if (controller.signal.aborted) {
        return;
      }
      void highlightConnectedDiffLines(fileDiff, highlighterOptions, isDark, {
        onProgress: (partial) => {
          if (!controller.signal.aborted) {
            setAsyncHighlight({ key: highlightKey, lines: partial });
          }
        },
        priority: 'high',
        signal: controller.signal,
      }).then((result) => {
        if (!controller.signal.aborted && result) {
          setAsyncHighlight({ key: highlightKey, lines: result });
        }
      });
    }, HIGHLIGHT_DEFER_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [cachedHighlight, fileDiff, highlightKey, highlighterOptions, isDark]);

  const effectiveWidth = Math.max(320, cardWidth || DEFAULT_FALLBACK_VIEWPORT_WIDTH);
  const cols = useMemo(
    () => computeSplitColumnsLayout(effectiveWidth, fontSize, document.lineNumberDigits),
    [document.lineNumberDigits, effectiveWidth, fontSize],
  );

  // Estimate widest code line in this file so horizontal scrolling stops cleanly at the end.
  const maxCodeWidth = useMemo(() => {
    if (wordWrap) {
      return 0;
    }
    let maxChars = 0;
    for (const segment of document.segments) {
      if (segment.type !== 'block') {
        continue;
      }
      for (const row of segment.block.leftRows) {
        if (row.type === 'line' && row.text.length > maxChars) {
          maxChars = row.text.length;
        }
      }
      for (const row of segment.block.rightRows) {
        if (row.type === 'line' && row.text.length > maxChars) {
          maxChars = row.text.length;
        }
      }
    }
    return Math.ceil(maxChars * fontSize * 0.62 + SPLIT_CODE_PAD_LEFT_PX + 28);
  }, [document, fontSize, wordWrap]);

  const maxHOffset = useMemo(() => {
    if (wordWrap) {
      return 0;
    }
    const codeColWidth = Math.min(cols.leftCodeWidth, cols.rightCodeWidth);
    return Math.max(0, maxCodeWidth - codeColWidth);
  }, [cols.leftCodeWidth, cols.rightCodeWidth, maxCodeWidth, wordWrap]);

  const applyHorizontalOffset = useCallback(
    (nextOffset: number, syncBar: boolean) => {
      const clamped = Math.max(0, Math.min(maxHOffset, nextOffset));
      if (Math.abs(hOffsetRef.current - clamped) < 0.5) {
        return;
      }
      hOffsetRef.current = clamped;
      const body = bodyRef.current;
      if (body) {
        if (clamped > 0) {
          body.style.setProperty('--connected-h-offset', `${-clamped}px`);
          body.classList.add('is-h-scrolled');
        } else {
          body.style.removeProperty('--connected-h-offset');
          body.classList.remove('is-h-scrolled');
        }
      }
      if (syncBar && hScrollBarRef.current) {
        hScrollBarRef.current.scrollLeft = clamped;
      }
    },
    [maxHOffset],
  );

  useEffect(() => {
    if (hOffsetRef.current > maxHOffset) {
      applyHorizontalOffset(maxHOffset, true);
    }
  }, [applyHorizontalOffset, maxHOffset]);

  const handleHorizontalWheel = useCallback(
    (deltaX: number) => {
      if (maxHOffset <= 0) {
        return;
      }
      applyHorizontalOffset(hOffsetRef.current + deltaX, true);
    },
    [applyHorizontalOffset, maxHOffset],
  );

  const handleExpandFold = useCallback(
    (hunkIndex: number, direction: FoldExpansionDirection, expandAll = false) => {
      const lineStep = expandAll ? 1_000_000 : expansionLineCount;
      if (fileDiff.isPartial && onHydrateFileDiff) {
        setLoadingFoldHunkIndex(hunkIndex);
        void onHydrateFileDiff(fileDiff)
          .then(() => {
            onExpandHunksChange(item.id, fileDiff, hunkIndex, direction, lineStep);
            setHydrationVersion((version) => version + 1);
          })
          .catch(() => {
            // Keep fold interactive on transient load failure.
          })
          .finally(() => {
            setLoadingFoldHunkIndex((current) => (current === hunkIndex ? null : current));
          });
        return;
      }

      onExpandHunksChange(item.id, fileDiff, hunkIndex, direction, lineStep);
    },
    [expansionLineCount, fileDiff, item.id, onExpandHunksChange, onHydrateFileDiff],
  );

  const showSideHeader = Boolean(!document.hasNoRows && meta);
  const sideHeaderInfo = useMemo<SplitSideHeaderInfo | null>(() => {
    if (!showSideHeader || !meta) {
      return null;
    }
    return buildSplitSideHeaderInfo({
      additions: document.additions,
      deletions: document.deletions,
      file: meta.file,
      section: meta.section,
      source,
      totalHunks: document.totalHunks,
    });
  }, [document.additions, document.deletions, document.totalHunks, meta, showSideHeader, source]);

  // Report per-segment vertical offsets for accurate line scrolling.
  useLayoutEffect(() => {
    const effectiveViewport = Math.max(
      rowHeight * 4,
      (viewportHeight > 0 ? viewportHeight : DEFAULT_FALLBACK_VIEWPORT_HEIGHT) -
        headerHeight -
        (showSideHeader ? SIDE_HEADER_HEIGHT : 0),
    );
    const offsets: Array<number> = [];
    let cursor = headerHeight + (showSideHeader ? SIDE_HEADER_HEIGHT : 0);
    for (const segment of document.segments) {
      offsets.push(cursor);
      if (segment.type === 'block') {
        cursor += segment.block.curve.totalHeight(rowHeight, effectiveViewport);
      } else {
        cursor += 120;
      }
    }
    onLayoutChange(item.id, {
      document,
      segmentOffsets: offsets,
      sideHeaderHeight: showSideHeader ? SIDE_HEADER_HEIGHT : 0,
    });
    return () => {
      onLayoutChange(item.id, null);
    };
  }, [document, headerHeight, item.id, onLayoutChange, rowHeight, showSideHeader, viewportHeight]);

  const selectionRangeNormalized = useMemo<NormalizedSelectionRange | null>(() => {
    if (!selectedRange) {
      return null;
    }
    const side: SplitSide = selectedRange.side ?? selectedRange.endSide ?? 'additions';
    return {
      end: Math.max(selectedRange.start, selectedRange.end),
      side,
      start: Math.min(selectedRange.start, selectedRange.end),
    };
  }, [selectedRange]);

  const handleRowBeginSelection = useCallback(
    (side: SplitSide, lineNumber: number, shiftKey: boolean) => {
      onBeginSelection(item.id, side, lineNumber, shiftKey);
    },
    [item.id, onBeginSelection],
  );

  const handleRowDragSelection = useCallback(
    (side: SplitSide, lineNumber: number) => {
      onDragSelection(item.id, side, lineNumber);
    },
    [item.id, onDragSelection],
  );

  const handleRowGutterClick = useCallback(
    (side: SplitSide, lineNumber: number) => {
      onGutterUtilityClick(item, side, lineNumber);
    },
    [item, onGutterUtilityClick],
  );

  const handleRowLineClick = useCallback(
    (
      side: SplitSide,
      lineNumber: number,
      event: ReactMouseEvent<HTMLDivElement>,
      lineElement: HTMLElement,
    ) => {
      onLineClick(item, side, lineNumber, event, lineElement);
    },
    [item, onLineClick],
  );

  const bodyStyle = useMemo(
    () => ({ '--connected-gutter-width': `${cols.gutterWidth}px` }) as CSSProperties,
    [cols.gutterWidth],
  );

  return (
    <div className="connected-diff-body" ref={bodyRef} style={bodyStyle}>
      {sideHeaderInfo ? <SplitSideHeaderBar cols={cols} info={sideHeaderInfo} /> : null}

      {document.fileAnnotations.length > 0 ? (
        <div className="connected-diff-annotation-band is-file-level">
          {document.fileAnnotations.map((annotation, index) => (
            <Fragment key={index}>{renderAnnotation?.(annotation, fileDiff, item)}</Fragment>
          ))}
        </div>
      ) : null}

      {document.hasNoRows ? (
        <div
          className="connected-diff-empty-notice"
          onClick={(event) => onLineClick(item, 'additions', 1, event, event.currentTarget)}
        >
          {meta?.section.summary?.reason ?? 'No textual diff lines to display.'}
        </div>
      ) : (
        document.segments.map((segment) => {
          if (segment.type === 'annotation') {
            return (
              <div className="connected-diff-annotation-band" key={segment.id}>
                {segment.annotations.map((annotation, index) => (
                  <Fragment key={index}>{renderAnnotation?.(annotation, fileDiff, item)}</Fragment>
                ))}
              </div>
            );
          }
          return (
            <ConnectedBlockView
              block={segment.block}
              cols={cols}
              enableGutterUtility={enableGutterUtility}
              enableLineSelection={enableLineSelection}
              expansionLineCount={expansionLineCount}
              headerOffset={headerHeight + (showSideHeader ? SIDE_HEADER_HEIGHT : 0)}
              highlighted={highlighted}
              key={segment.block.id}
              loadingFoldHunkIndex={loadingFoldHunkIndex}
              onBeginSelection={handleRowBeginSelection}
              onDragSelection={handleRowDragSelection}
              onExpandFold={handleExpandFold}
              onGutterUtilityClick={handleRowGutterClick}
              onHorizontalWheel={handleHorizontalWheel}
              onLineClick={handleRowLineClick}
              palette={palette}
              rowHeight={rowHeight}
              scrollContainerRef={scrollContainerRef}
              scrollerRectRef={scrollerRectRef}
              searchHighlightsBySideLine={searchHighlightsBySideLine}
              selectedRange={selectionRangeNormalized}
              subscribeScroll={subscribeScroll}
              viewportHeight={viewportHeight}
              wordWrap={wordWrap}
            />
          );
        })
      )}

      {!wordWrap && maxHOffset > 0 ? (
        <div
          aria-label="Horizontal diff scroll"
          className="connected-diff-hscroll-bar"
          onScroll={(event) => {
            applyHorizontalOffset(event.currentTarget.scrollLeft, false);
          }}
          ref={hScrollBarRef}
        >
          <div
            style={{
              height: 1,
              width: effectiveWidth + maxHOffset,
            }}
          />
        </div>
      ) : null}
    </div>
  );
});

const ConnectedDiffCard = memo(function ConnectedDiffCard({
  cardWidth,
  collapsedContextThreshold,
  enableGutterUtility,
  enableLineSelection,
  expandedHunks,
  expandUnchanged,
  expansionLineCount,
  fontSize,
  headerHeight,
  highlighterOptions,
  isDark,
  isSelected,
  item,
  loadDiffFiles,
  meta,
  onBeginSelection,
  onCardElementChange,
  onCardPostRenderUpdate,
  onDragSelection,
  onExpandHunksChange,
  onGutterUtilityClick,
  onHydrateFileDiff,
  onLayoutChange,
  onLineClick,
  palette,
  renderAnnotation,
  renderCustomHeader,
  rowHeight,
  scrollContainerRef,
  scrollerRectRef,
  searchHighlightsBySideLine,
  selectedRange,
  source,
  subscribeScroll,
  viewportHeight,
  wordWrap,
}: {
  cardWidth: number;
  collapsedContextThreshold: number;
  enableGutterUtility: boolean;
  enableLineSelection: boolean;
  expandedHunks: ReadonlyMap<number, HunkExpansionRegion>;
  expandUnchanged: boolean;
  expansionLineCount: number;
  fontSize: number;
  headerHeight: number;
  highlighterOptions: CodeHighlighterOptions;
  isDark: boolean;
  isSelected: boolean;
  item: CodeViewItem<ReviewAnnotationMetadata>;
  loadDiffFiles?: (fileDiff: FileDiffMetadata) => Promise<{
    newFile: { contents: string; name: string };
    oldFile: { contents: string; name: string } | null;
  }>;
  meta: CodeViewItemMetadata | undefined;
  onBeginSelection: (
    itemId: string,
    side: SplitSide,
    lineNumber: number,
    shiftKey: boolean,
  ) => void;
  onCardElementChange: (itemId: string, element: HTMLDivElement | null) => void;
  onCardPostRenderUpdate: (
    node: HTMLDivElement,
    item: CodeViewItem<ReviewAnnotationMetadata>,
  ) => void;
  onDragSelection: (itemId: string, side: SplitSide, lineNumber: number) => void;
  onExpandHunksChange: (
    itemId: string,
    fileDiff: FileDiffMetadata,
    hunkIndex: number,
    direction: FoldExpansionDirection,
    lineStep: number,
  ) => void;
  onGutterUtilityClick: (
    item: CodeViewItem<ReviewAnnotationMetadata>,
    side: SplitSide,
    lineNumber: number,
  ) => void;
  onHydrateFileDiff?: (fileDiff: FileDiffMetadata) => Promise<void>;
  onLayoutChange: (itemId: string, snapshot: CardLayoutSnapshot | null) => void;
  onLineClick: (
    item: CodeViewItem<ReviewAnnotationMetadata>,
    side: SplitSide,
    lineNumber: number,
    event: ReactMouseEvent<HTMLDivElement>,
    lineElement: HTMLElement,
  ) => void;
  palette: ConnectorPalette;
  renderAnnotation?: ConnectedSplitDiffViewProps['renderAnnotation'];
  renderCustomHeader?: ConnectedSplitDiffViewProps['renderCustomHeader'];
  rowHeight: number;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  scrollerRectRef: RefObject<{ bottom: number; height: number; top: number } | null>;
  searchHighlightsBySideLine: LineMatchMap | undefined;
  selectedRange: SelectedLineRange | null;
  source: ReviewSource;
  subscribeScroll: (listener: ScrollSubscriber) => () => void;
  viewportHeight: number;
  wordWrap: boolean;
}) {
  const cardRef = useRef<HTMLDivElement>(null);

  // Register DOM node on mount; unmount notification is handled inside `onCardElementChange`.
  useLayoutEffect(() => {
    const node = cardRef.current;
    onCardElementChange(item.id, node);
    return () => {
      onCardElementChange(item.id, null);
    };
  }, [item.id, onCardElementChange]);

  // Notify ReviewCodeView's `onPostRender` on updates without firing spurious `'unmount'` cycles.
  useLayoutEffect(() => {
    const node = cardRef.current;
    if (!node) {
      return;
    }
    void isSelected;
    void meta;
    void renderCustomHeader;
    onCardPostRenderUpdate(node, item);
  }, [isSelected, item, meta, onCardPostRenderUpdate, renderCustomHeader]);

  const customHeader = renderCustomHeader?.(item);
  const isWalkthroughHeader = item.id.endsWith(':walkthrough-header');
  const fileItemAnnotations =
    item.type === 'file' && Array.isArray(item.annotations) ? item.annotations : [];

  return (
    <div
      className={`connected-diff-card${isWalkthroughHeader ? ' codiff-walkthrough-header-item' : ''}`}
      data-item-id={item.id}
      ref={cardRef}
    >
      {customHeader != null ? (
        <div className="connected-diff-header-slot" slot="header-custom">
          {customHeader}
        </div>
      ) : null}

      {!item.collapsed && item.type === 'file' ? (
        <div className="connected-diff-file-body">
          {fileItemAnnotations.map((annotation, index) => (
            <div className="connected-diff-annotation-band is-file-item" key={index}>
              {renderAnnotation?.(annotation, item.file, item)}
            </div>
          ))}
        </div>
      ) : null}

      {!item.collapsed && item.type === 'diff' ? (
        <ConnectedDiffBody
          cardWidth={cardWidth}
          collapsedContextThreshold={collapsedContextThreshold}
          enableGutterUtility={enableGutterUtility}
          enableLineSelection={enableLineSelection}
          expandedHunks={expandedHunks}
          expandUnchanged={expandUnchanged}
          expansionLineCount={expansionLineCount}
          fileDiff={item.fileDiff}
          fontSize={fontSize}
          headerHeight={headerHeight}
          highlighterOptions={highlighterOptions}
          isDark={isDark}
          item={item}
          loadDiffFiles={loadDiffFiles}
          meta={meta}
          onBeginSelection={onBeginSelection}
          onDragSelection={onDragSelection}
          onExpandHunksChange={onExpandHunksChange}
          onGutterUtilityClick={onGutterUtilityClick}
          onHydrateFileDiff={onHydrateFileDiff}
          onLayoutChange={onLayoutChange}
          onLineClick={onLineClick}
          palette={palette}
          renderAnnotation={renderAnnotation}
          rowHeight={rowHeight}
          scrollContainerRef={scrollContainerRef}
          scrollerRectRef={scrollerRectRef}
          searchHighlightsBySideLine={searchHighlightsBySideLine}
          selectedRange={selectedRange}
          source={source}
          subscribeScroll={subscribeScroll}
          viewportHeight={viewportHeight}
          wordWrap={wordWrap}
        />
      ) : null}
    </div>
  );
});

const INITIAL_SEARCH_STATE: SearchPanelState = {
  canReplace: false,
  caseSensitive: false,
  currentMatchIndex: undefined,
  matchCount: 0,
  mode: 'find',
  regex: false,
  replaceText: '',
  searching: false,
  text: '',
  wholeWord: false,
};

function scanDocumentMatches(
  itemId: string,
  doc: ConnectedDiffDocument<ReviewAnnotationMetadata>,
  compiled: NonNullable<ReturnType<typeof compileSearchQuery>>,
  wholeWord: boolean,
  matches: Array<ConnectedSearchMatch>,
): boolean {
  for (const segment of doc.segments) {
    if (segment.type !== 'block') {
      continue;
    }
    const contextDeletionByRow = getContextDeletionLineMap(segment.block);

    for (const row of segment.block.leftRows) {
      if (row.type !== 'line' || row.changeKind === null) {
        continue;
      }
      const stopped = matchSearchLine(compiled, row.text, wholeWord, (start, end) => {
        matches.push({
          end,
          itemId,
          lineNumber: row.lineNumber,
          side: 'deletions',
          start,
        });
        return matches.length >= MAX_SEARCH_MATCHES;
      });
      if (stopped) {
        return true;
      }
    }
    for (let rowIx = 0; rowIx < segment.block.rightRows.length; rowIx += 1) {
      const row = segment.block.rightRows[rowIx]!;
      if (row.type !== 'line') {
        continue;
      }
      const contextDeletionLineNumber =
        row.changeKind === null ? contextDeletionByRow.get(rowIx) : undefined;
      const stopped = matchSearchLine(compiled, row.text, wholeWord, (start, end) => {
        matches.push({
          contextDeletionLineNumber,
          end,
          itemId,
          lineNumber: row.lineNumber,
          side: 'additions',
          start,
        });
        return matches.length >= MAX_SEARCH_MATCHES;
      });
      if (stopped) {
        return true;
      }
    }
  }
  return false;
}

function scanFileDiffDirectMatches(
  itemId: string,
  fileDiff: FileDiffMetadata,
  compiled: NonNullable<ReturnType<typeof compileSearchQuery>>,
  wholeWord: boolean,
  collapsedContextThreshold: number,
  expandUnchanged: boolean,
  matches: Array<ConnectedSearchMatch>,
): boolean {
  const { additionLines, deletionLines, hunks } = fileDiff;

  const scanContextLine = (addIdx: number, addNum: number, delNum: number): boolean => {
    const raw = additionLines[addIdx];
    if (raw == null) {
      return false;
    }
    return matchSearchLine(compiled, stripLineEndingFast(raw), wholeWord, (start, end) => {
      matches.push({
        contextDeletionLineNumber: delNum,
        end,
        itemId,
        lineNumber: addNum,
        side: 'additions',
        start,
      });
      return matches.length >= MAX_SEARCH_MATCHES;
    });
  };

  if (hunks.length === 0) {
    if (fileDiff.isPartial) {
      return false;
    }
    const count = Math.min(deletionLines.length, additionLines.length);
    for (let idx = 0; idx < count; idx += 1) {
      if (scanContextLine(idx, idx + 1, idx + 1)) {
        return true;
      }
    }
    return false;
  }

  for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex += 1) {
    const hunk = hunks[hunkIndex]!;
    const deletionBoundary = getHunkSideStartBoundary(hunk.deletionStart, hunk.deletionCount);
    const additionBoundary = getHunkSideStartBoundary(hunk.additionStart, hunk.additionCount);
    let delIdx =
      !fileDiff.isPartial && hunk.deletionCount === 0 ? deletionBoundary : hunk.deletionLineIndex;
    let addIdx =
      !fileDiff.isPartial && hunk.additionCount === 0 ? additionBoundary : hunk.additionLineIndex;
    let delNum = deletionBoundary + 1;
    let addNum = additionBoundary + 1;

    const rangeSize = Math.max(hunk.collapsedBefore, 0);
    if (
      !fileDiff.isPartial &&
      rangeSize > 0 &&
      (expandUnchanged || rangeSize <= collapsedContextThreshold)
    ) {
      const gapAddIdx = addIdx - rangeSize;
      const gapAddNum = addNum - rangeSize;
      const gapDelNum = delNum - rangeSize;
      for (let off = 0; off < rangeSize; off += 1) {
        if (scanContextLine(gapAddIdx + off, gapAddNum + off, gapDelNum + off)) {
          return true;
        }
      }
    }

    for (let c = 0; c < hunk.hunkContent.length; c += 1) {
      const content = hunk.hunkContent[c]!;
      if (content.type === 'context') {
        for (let off = 0; off < content.lines; off += 1) {
          if (scanContextLine(addIdx + off, addNum + off, delNum + off)) {
            return true;
          }
        }
        delIdx += content.lines;
        addIdx += content.lines;
        delNum += content.lines;
        addNum += content.lines;
      } else {
        for (let off = 0; off < content.deletions; off += 1) {
          const raw = deletionLines[delIdx + off];
          if (raw == null) {
            continue;
          }
          const lineNumber = delNum + off;
          if (
            matchSearchLine(compiled, stripLineEndingFast(raw), wholeWord, (start, end) => {
              matches.push({
                end,
                itemId,
                lineNumber,
                side: 'deletions',
                start,
              });
              return matches.length >= MAX_SEARCH_MATCHES;
            })
          ) {
            return true;
          }
        }
        for (let off = 0; off < content.additions; off += 1) {
          const raw = additionLines[addIdx + off];
          if (raw == null) {
            continue;
          }
          const lineNumber = addNum + off;
          if (
            matchSearchLine(compiled, stripLineEndingFast(raw), wholeWord, (start, end) => {
              matches.push({
                end,
                itemId,
                lineNumber,
                side: 'additions',
                start,
              });
              return matches.length >= MAX_SEARCH_MATCHES;
            })
          ) {
            return true;
          }
        }
        delIdx += content.deletions;
        addIdx += content.additions;
        delNum += content.deletions;
        addNum += content.additions;
      }
    }
  }

  if (!fileDiff.isPartial && additionLines.length > 0 && deletionLines.length > 0) {
    const lastHunk = hunks.at(-1)!;
    const addEnd = getHunkSideEndBoundary(lastHunk.additionStart, lastHunk.additionCount);
    const delEnd = getHunkSideEndBoundary(lastHunk.deletionStart, lastHunk.deletionCount);
    const rem = Math.min(additionLines.length - addEnd, deletionLines.length - delEnd);
    if (rem > 0 && (expandUnchanged || rem <= collapsedContextThreshold)) {
      for (let off = 0; off < rem; off += 1) {
        if (scanContextLine(addEnd + off, addEnd + 1 + off, delEnd + 1 + off)) {
          return true;
        }
      }
    }
  }

  return false;
}

function scanConnectedDiffMatches(
  items: ReadonlyArray<CodeViewItem<ReviewAnnotationMetadata>>,
  state: SearchPanelState,
  cardLayouts: ReadonlyMap<string, CardLayoutSnapshot>,
  collapsedContextThreshold: number,
  expandUnchanged: boolean,
): Array<ConnectedSearchMatch> {
  if (!state.text) {
    return [];
  }
  const compiled = compileSearchQuery({
    caseSensitive: state.caseSensitive,
    regex: state.regex,
    replaceText: state.replaceText,
    text: state.text,
    wholeWord: state.wholeWord,
  });
  if (!compiled) {
    return [];
  }

  const matches: Array<ConnectedSearchMatch> = [];
  for (const item of items) {
    if (item.type !== 'diff') {
      continue;
    }
    const existingLayout = cardLayouts.get(item.id);
    const stopped = existingLayout
      ? scanDocumentMatches(item.id, existingLayout.document, compiled, state.wholeWord, matches)
      : scanFileDiffDirectMatches(
          item.id,
          item.fileDiff,
          compiled,
          state.wholeWord,
          collapsedContextThreshold,
          expandUnchanged,
          matches,
        );
    if (stopped) {
      return matches;
    }
  }
  return matches;
}

export const ConnectedSplitDiffView = forwardRef<
  CodeViewHandle<ReviewAnnotationMetadata, undefined>,
  ConnectedSplitDiffViewProps
>(function ConnectedSplitDiffView(
  {
    className,
    containerRef,
    diffLineHeight = DIFF_LINE_HEIGHT,
    highlighterOptions = workerHighlighterOptions,
    itemMetadata,
    items,
    onScroll,
    onSelectedLinesChange,
    options,
    renderAnnotation,
    renderCodeViewHeader,
    renderCustomHeader,
    renderSearchPanel,
    selectedHeaderItemIds,
    selectedPath,
    source,
    style,
    theme = 'system',
    wordWrap,
  },
  ref,
) {
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const codeViewHeaderRef = useRef<HTMLDivElement>(null);
  const scrollerRectRef = useRef<{ bottom: number; height: number; top: number } | null>(null);
  const itemsRef = useRef(items);
  const optionsRef = useRef(options);
  const onPostRenderRef = useRef(options.onPostRender);
  useLayoutEffect(() => {
    itemsRef.current = items;
    optionsRef.current = options;
    onPostRenderRef.current = options.onPostRender;
  }, [items, options]);

  const cardElementsRef = useRef(new Map<string, HTMLDivElement>());
  const cardLayoutsRef = useRef(new Map<string, CardLayoutSnapshot>());
  const scrollListenersRef = useRef(new Set<ScrollSubscriber>());
  const scrollFrameRef = useRef<number | null>(null);
  const cardResizeObserverRef = useRef<ResizeObserver | null>(null);

  const [viewportMetrics, setViewportMetrics] = useState({
    fontSize: 13,
    height: DEFAULT_FALLBACK_VIEWPORT_HEIGHT,
    width: DEFAULT_FALLBACK_VIEWPORT_WIDTH,
  });
  const [codeViewHeaderHeight, setCodeViewHeaderHeight] = useState(0);
  const [measuredHeights, setMeasuredHeights] = useState<ReadonlyMap<string, MeasuredCardHeight>>(
    () => new Map(),
  );
  const [expandedHunksByItem, setExpandedHunksByItem] = useState<
    ReadonlyMap<string, ExpandedHunksEntry>
  >(() => new Map());
  const expandedHunksByItemRef = useRef(expandedHunksByItem);
  useLayoutEffect(() => {
    expandedHunksByItemRef.current = expandedHunksByItem;
  }, [expandedHunksByItem]);

  const [viewportScrollAnchor, setViewportScrollAnchor] = useState(0);
  const mountedWindowRef = useRef<{ endIndex: number; startIndex: number }>({
    endIndex: 0,
    startIndex: 0,
  });
  const [focusedCardId, setFocusedCardId] = useState<string | null>(null);
  const [pinnedItemId, setPinnedItemId] = useState<string | null>(null);
  const pinnedItemIdRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    pinnedItemIdRef.current = pinnedItemId;
  }, [pinnedItemId]);

  const isDark = useResolvedDarkTheme(theme);
  const [palette, setPalette] = useState<ConnectorPalette>(() =>
    resolveConnectorPalette(null, isDark),
  );

  // Selection state (supports both drag-to-select on gutter and navigated hunk highlight).
  const [selectedLines, setSelectedLinesState] = useState<CodeViewLineSelection | null>(null);
  const selectedLinesRef = useRef<CodeViewLineSelection | null>(null);
  const draggingSelectionRef = useRef<{
    anchorLine: number;
    currentEnd: number;
    itemId: string;
    side: SplitSide;
  } | null>(null);

  // In-diff search state implementing `@pierre/diffs`'s `SearchSession`.
  const [searchOpen, setSearchOpen] = useState(false);
  const searchOpenRef = useRef(false);
  const [searchState, setSearchState] = useState<SearchPanelState>(INITIAL_SEARCH_STATE);
  const searchStateRef = useRef<SearchPanelState>(INITIAL_SEARCH_STATE);
  const [searchMatches, setSearchMatches] = useState<ReadonlyArray<ConnectedSearchMatch>>([]);
  const searchMatchesRef = useRef<ReadonlyArray<ConnectedSearchMatch>>([]);
  const [searchInputElement, setSearchInputElement] = useState<HTMLInputElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  useLayoutEffect(() => {
    searchInputRef.current = searchInputElement;
  }, [searchInputElement]);
  const searchListenersRef = useRef(new Set<(state: Readonly<SearchPanelState>) => void>());
  const searchPanelElementRef = useRef<HTMLElement | null>(null);

  const enableGutterUtility = options.enableGutterUtility ?? false;
  const enableLineSelection = options.enableLineSelection ?? false;
  const expandUnchanged = options.expandUnchanged ?? false;
  const expansionLineCount = options.expansionLineCount ?? diffContextExpansionLineCount;
  const collapsedContextThreshold =
    options.collapsedContextThreshold ?? diffCollapsedContextThreshold;
  const canHydrateContext = options.loadDiffFiles != null;
  const headerHeight = options.itemMetrics?.diffHeaderHeight ?? 54;
  const paddingTop = options.layout?.paddingTop ?? DEFAULT_PADDING;
  const paddingBottom = options.layout?.paddingBottom ?? DEFAULT_PADDING;
  const itemGap = options.layout?.gap ?? 12;

  const measureContextRef = useRef({
    canHydrateContext,
    cardWidth: viewportMetrics.width,
    collapsedContextThreshold,
    expandUnchanged,
    headerHeight,
    rowHeight: diffLineHeight,
    wordWrap,
  });
  useLayoutEffect(() => {
    measureContextRef.current = {
      canHydrateContext,
      cardWidth: viewportMetrics.width,
      collapsedContextThreshold,
      expandUnchanged,
      headerHeight,
      rowHeight: diffLineHeight,
      wordWrap,
    };
  }, [
    canHydrateContext,
    collapsedContextThreshold,
    diffLineHeight,
    expandUnchanged,
    headerHeight,
    viewportMetrics.width,
    wordWrap,
  ]);

  const setContainerNode = useCallback(
    (node: HTMLDivElement | null) => {
      scrollContainerRef.current = node;
      containerRef?.(node);
    },
    [containerRef],
  );

  const subscribeScroll = useCallback((listener: ScrollSubscriber) => {
    scrollListenersRef.current.add(listener);
    return () => {
      scrollListenersRef.current.delete(listener);
    };
  }, []);

  // Fast O(hunks) exact-to-pixel height estimation for fixed-height diff cards.
  const estimatedHeights = useMemo(
    () =>
      items.map((item) => {
        const expandedEntry = item.type === 'diff' ? expandedHunksByItem.get(item.id) : undefined;
        const expandedHunks =
          item.type === 'diff' && expandedEntry?.fileDiff === item.fileDiff
            ? expandedEntry.regions
            : emptyExpansionRegions;
        return estimateCardHeight(
          item,
          headerHeight,
          diffLineHeight,
          viewportMetrics.height,
          collapsedContextThreshold,
          expandUnchanged,
          canHydrateContext,
          expandedHunks,
        );
      }),
    [
      canHydrateContext,
      collapsedContextThreshold,
      diffLineHeight,
      expandUnchanged,
      expandedHunksByItem,
      headerHeight,
      items,
      viewportMetrics.height,
    ],
  );

  const cardGeometry = useMemo<CardGeometry>(() => {
    const tops: Array<number> = new Array(items.length);
    const heights: Array<number> = new Array(items.length);
    const topById = new Map<string, number>();
    const indexById = new Map<string, number>();
    let y = codeViewHeaderHeight + paddingTop;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const expandedEntry = item.type === 'diff' ? expandedHunksByItem.get(item.id) : undefined;
      const expandedHunks =
        item.type === 'diff' && expandedEntry?.fileDiff === item.fileDiff
          ? expandedEntry.regions
          : emptyExpansionRegions;
      const measureKey = getMeasureKey(
        item,
        headerHeight,
        diffLineHeight,
        wordWrap,
        viewportMetrics.width,
        expandUnchanged,
        collapsedContextThreshold,
        canHydrateContext,
        expandedHunks,
      );
      const measured = measuredHeights.get(item.id);
      const height =
        measured && measured.key === measureKey ? measured.height : estimatedHeights[i]!;
      tops[i] = y;
      heights[i] = height;
      topById.set(item.id, y);
      indexById.set(item.id, i);
      y += height + itemGap;
    }
    const totalHeight = Math.max(0, y - itemGap + paddingBottom);
    return { heights, indexById, topById, tops, totalHeight };
  }, [
    canHydrateContext,
    codeViewHeaderHeight,
    collapsedContextThreshold,
    diffLineHeight,
    estimatedHeights,
    expandUnchanged,
    expandedHunksByItem,
    headerHeight,
    itemGap,
    items,
    measuredHeights,
    paddingBottom,
    paddingTop,
    viewportMetrics.width,
    wordWrap,
  ]);

  const cardGeometryRef = useRef(cardGeometry);
  useLayoutEffect(() => {
    cardGeometryRef.current = cardGeometry;
  }, [cardGeometry]);

  // Derived mount range recomputes automatically whenever cards collapse/expand, resize,
  // or items change — while staying frozen across scroll frames inside the hysteresis band.
  const [effectiveMountedStart, effectiveMountedEnd] = useMemo(() => {
    const maxAnchor = Math.max(0, cardGeometry.totalHeight - viewportMetrics.height);
    const clampedAnchor = Math.max(0, Math.min(viewportScrollAnchor, maxAnchor));
    return findVisibleCardRange(
      cardGeometry.tops,
      cardGeometry.heights,
      clampedAnchor - CARD_MOUNT_BUFFER_PX,
      clampedAnchor + viewportMetrics.height + CARD_MOUNT_BUFFER_PX,
    );
  }, [
    cardGeometry.heights,
    cardGeometry.tops,
    cardGeometry.totalHeight,
    viewportMetrics.height,
    viewportScrollAnchor,
  ]);

  useLayoutEffect(() => {
    mountedWindowRef.current = {
      endIndex: effectiveMountedEnd,
      startIndex: effectiveMountedStart,
    };
  }, [effectiveMountedEnd, effectiveMountedStart]);

  // Single shared ResizeObserver tracking only the 1–4 mounted cards + optional header.
  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver((entries) => {
      let headerHeightNext: number | null = null;
      let heightUpdates: Array<{ height: number; id: string; key: string }> | null = null;
      const ctx = measureContextRef.current;
      const geom = cardGeometryRef.current;

      for (const entry of entries) {
        const target = entry.target as HTMLElement;
        const measuredHeight =
          entry.borderBoxSize?.[0]?.blockSize ??
          (target.offsetHeight > 0 ? target.offsetHeight : entry.contentRect.height);
        if (!(measuredHeight > 0)) {
          continue;
        }
        if (target === codeViewHeaderRef.current) {
          headerHeightNext = Math.round(measuredHeight);
          continue;
        }
        const itemId = target.dataset.itemId;
        if (!itemId) {
          continue;
        }
        const index = geom.indexById.get(itemId);
        if (index == null) {
          continue;
        }
        const currentHeight = geom.heights[index]!;
        if (Math.abs(measuredHeight - currentHeight) <= 1) {
          continue;
        }
        const item = itemsRef.current[index];
        if (!item) {
          continue;
        }
        const expandedEntry =
          item.type === 'diff' ? expandedHunksByItemRef.current.get(item.id) : undefined;
        const expandedHunks =
          item.type === 'diff' && expandedEntry?.fileDiff === item.fileDiff
            ? expandedEntry.regions
            : emptyExpansionRegions;
        heightUpdates ??= [];
        heightUpdates.push({
          height: Math.round(measuredHeight),
          id: itemId,
          key: getMeasureKey(
            item,
            ctx.headerHeight,
            ctx.rowHeight,
            ctx.wordWrap,
            ctx.cardWidth,
            ctx.expandUnchanged,
            ctx.collapsedContextThreshold,
            ctx.canHydrateContext,
            expandedHunks,
          ),
        });
      }

      if (headerHeightNext != null) {
        setCodeViewHeaderHeight((prev) =>
          Math.abs(prev - headerHeightNext) <= 1 ? prev : headerHeightNext,
        );
      }
      if (heightUpdates != null) {
        setMeasuredHeights((prev) => {
          let next: Map<string, MeasuredCardHeight> | null = null;
          for (const update of heightUpdates) {
            const existing = prev.get(update.id);
            if (
              existing &&
              existing.key === update.key &&
              Math.abs(existing.height - update.height) <= 1
            ) {
              continue;
            }
            next ??= new Map(prev);
            next.set(update.id, { height: update.height, key: update.key });
          }
          return next ?? prev;
        });
      }
    });

    cardResizeObserverRef.current = observer;
    if (codeViewHeaderRef.current) {
      observer.observe(codeViewHeaderRef.current);
    }
    for (const element of cardElementsRef.current.values()) {
      observer.observe(element);
    }
    return () => {
      observer.disconnect();
      cardResizeObserverRef.current = null;
    };
  }, []);

  // Re-observe optional codeViewHeader if it mounts or unmounts.
  useLayoutEffect(() => {
    const observer = cardResizeObserverRef.current;
    const headerNode = codeViewHeaderRef.current;
    if (!observer || !headerNode) {
      return;
    }
    observer.observe(headerNode);
    return () => observer.unobserve(headerNode);
  }, [renderCodeViewHeader]);

  // Measure scroller width, height, font size, and resolved palette colors.
  useLayoutEffect(() => {
    const scroller = scrollContainerRef.current;
    if (!scroller) {
      return;
    }
    const measure = () => {
      const rect = scroller.getBoundingClientRect();
      scrollerRectRef.current = {
        bottom: rect.bottom,
        height: rect.height,
        top: rect.top,
      };
      const computed = window.getComputedStyle(scroller);
      const paddingLeft = Number.parseFloat(computed.paddingLeft) || 0;
      const paddingRight = Number.parseFloat(computed.paddingRight) || 0;
      const innerWidth = Math.max(0, rect.width - paddingLeft - paddingRight);
      const fontSize = Number.parseFloat(computed.getPropertyValue('--font-diff-size')) || 13;
      setViewportMetrics((previous) => {
        const nextWidth = innerWidth > 0 ? innerWidth : DEFAULT_FALLBACK_VIEWPORT_WIDTH;
        const nextHeight =
          scroller.clientHeight > 0 ? scroller.clientHeight : DEFAULT_FALLBACK_VIEWPORT_HEIGHT;
        if (
          Math.abs(previous.width - nextWidth) < 0.5 &&
          Math.abs(previous.height - nextHeight) < 0.5 &&
          Math.abs(previous.fontSize - fontSize) < 0.1
        ) {
          return previous;
        }
        return { fontSize, height: nextHeight, width: nextWidth };
      });
      setPalette(resolveConnectorPalette(scroller, isDark));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [highlighterOptions, isDark]);

  // O(1) pure-JS offset lookup — ZERO forced reflows during scroll!
  const getTopForItem = useCallback((id: string): number | undefined => {
    return cardGeometryRef.current.topById.get(id);
  }, []);

  // Iterates ONLY the 1–4 mounted cards (O(visible) with ZERO DOM layout reads).
  const getRenderedItems = useCallback(() => {
    const scroller = scrollContainerRef.current;
    const scrollTop = scroller?.scrollTop ?? 0;
    const vpHeight = scroller?.clientHeight ?? 0;
    const cullEnabled = vpHeight > 0;
    const visMin = scrollTop - BLOCK_CULL_MARGIN_PX;
    const visMax = scrollTop + vpHeight + BLOCK_CULL_MARGIN_PX;
    const geom = cardGeometryRef.current;
    const currentItems = itemsRef.current;

    const mountedIndices: Array<number> = [];
    for (const id of cardElementsRef.current.keys()) {
      const idx = geom.indexById.get(id);
      if (idx != null) {
        mountedIndices.push(idx);
      }
    }
    mountedIndices.sort((a, b) => a - b);

    const rendered: Array<{
      element: HTMLElement;
      id: string;
      instance: {
        getNumericScrollAnchor: (
          localViewportTop: number,
        ) => { lineNumber: number; side: SplitSide; top: number } | undefined;
        primeHighlightCache: (fileDiff: FileDiffMetadata) => Promise<void>;
      };
      item: CodeViewItem<ReviewAnnotationMetadata>;
      type: CodeViewItem<ReviewAnnotationMetadata>['type'];
      version: number | undefined;
    }> = [];

    for (let i = 0; i < mountedIndices.length; i += 1) {
      const idx = mountedIndices[i]!;
      const item = currentItems[idx];
      if (!item) {
        continue;
      }
      const element = cardElementsRef.current.get(item.id);
      if (!element) {
        continue;
      }
      if (cullEnabled) {
        const top = geom.tops[idx]!;
        const bottom = top + geom.heights[idx]!;
        if (bottom < visMin || top > visMax) {
          continue;
        }
      }
      const layout = cardLayoutsRef.current.get(item.id);
      rendered.push({
        element,
        id: item.id,
        instance: {
          getNumericScrollAnchor: (localViewportTop: number) => {
            if (!layout) {
              return undefined;
            }
            for (let segIx = 0; segIx < layout.document.segments.length; segIx += 1) {
              const segment = layout.document.segments[segIx]!;
              if (segment.type !== 'block') {
                continue;
              }
              const segTop = layout.segmentOffsets[segIx] ?? headerHeight;
              const rowIx = Math.max(0, Math.floor((localViewportTop - segTop) / diffLineHeight));
              const rightRow = segment.block.rightRows[rowIx];
              if (rightRow?.type === 'line') {
                return {
                  lineNumber: rightRow.lineNumber,
                  side: 'additions',
                  top: segTop + rowIx * diffLineHeight,
                };
              }
              const leftRow = segment.block.leftRows[rowIx];
              if (leftRow?.type === 'line') {
                return {
                  lineNumber: leftRow.lineNumber,
                  side: 'deletions',
                  top: segTop + rowIx * diffLineHeight,
                };
              }
            }
            return undefined;
          },
          primeHighlightCache: async () => {},
        },
        item,
        type: item.type,
        version: item.version,
      });
    }

    return rendered;
  }, [diffLineHeight, headerHeight]);

  const viewerAdapter = useMemo<CodeViewInstance>(
    () =>
      ({
        getContainerElement: () => scrollContainerRef.current,
        getRenderedItems,
        getScrollTop: () => scrollContainerRef.current?.scrollTop ?? 0,
        getTopForItem,
      }) as unknown as CodeViewInstance,
    [getRenderedItems, getTopForItem],
  );

  // Hysteresis card-window sync: only updates viewportScrollAnchor when live scroll
  // approaches the 900px required edge or mounted cards drift past the 3200px unmount edge.
  const syncMountedWindow = useCallback((scrollTop: number, vpHeight: number) => {
    const geom = cardGeometryRef.current;
    const effectiveVp = vpHeight > 0 ? vpHeight : DEFAULT_FALLBACK_VIEWPORT_HEIGHT;
    const [reqStart, reqEnd] = findVisibleCardRange(
      geom.tops,
      geom.heights,
      scrollTop - CARD_REQUIRED_MARGIN_PX,
      scrollTop + effectiveVp + CARD_REQUIRED_MARGIN_PX,
    );
    const [keepStart, keepEnd] = findVisibleCardRange(
      geom.tops,
      geom.heights,
      scrollTop - CARD_UNMOUNT_MARGIN_PX,
      scrollTop + effectiveVp + CARD_UNMOUNT_MARGIN_PX,
    );

    const pinned = pinnedItemIdRef.current;
    if (pinned != null) {
      const pinnedIdx = geom.indexById.get(pinned);
      if (pinnedIdx == null || (pinnedIdx >= reqStart && pinnedIdx < reqEnd)) {
        setPinnedItemId(null);
      }
    }

    const current = mountedWindowRef.current;
    if (
      current.startIndex <= reqStart &&
      current.endIndex >= reqEnd &&
      current.startIndex >= keepStart &&
      current.endIndex <= keepEnd
    ) {
      return;
    }
    const [nextStart, nextEnd] = findVisibleCardRange(
      geom.tops,
      geom.heights,
      scrollTop - CARD_MOUNT_BUFFER_PX,
      scrollTop + effectiveVp + CARD_MOUNT_BUFFER_PX,
    );
    if (current.startIndex === nextStart && current.endIndex === nextEnd) {
      return;
    }
    mountedWindowRef.current = { endIndex: nextEnd, startIndex: nextStart };
    setViewportScrollAnchor(scrollTop);
  }, []);

  const notifyScrollSubscribers = useCallback(() => {
    const scroller = scrollContainerRef.current;
    if (!scroller) {
      return;
    }
    // Phase 1 (PURE READS): measure scroller + mounted blocks + notify ReviewCodeView (sticky headers/path).
    const rect = scroller.getBoundingClientRect();
    scrollerRectRef.current = {
      bottom: rect.bottom,
      height: rect.height,
      top: rect.top,
    };
    const snapshot: ScrollViewportSnapshot = {
      scrollerBottom: rect.bottom,
      scrollerTop: rect.top,
      scrollTop: scroller.scrollTop,
      viewportHeight: rect.height,
    };
    for (const listener of scrollListenersRef.current) {
      listener.read(snapshot);
    }
    onScroll?.(snapshot.scrollTop, viewerAdapter);
    // Phase 2 (PURE WRITES): apply transforms + overscanned canvas updates + card windowing.
    for (const listener of scrollListenersRef.current) {
      listener.write();
    }
    syncMountedWindow(snapshot.scrollTop, snapshot.viewportHeight);
  }, [onScroll, syncMountedWindow, viewerAdapter]);

  const handleContainerScroll = useCallback(() => {
    if (scrollFrameRef.current != null) {
      return;
    }
    scrollFrameRef.current = window.requestAnimationFrame(() => {
      scrollFrameRef.current = null;
      notifyScrollSubscribers();
    });
  }, [notifyScrollSubscribers]);

  useEffect(
    () => () => {
      if (scrollFrameRef.current != null) {
        window.cancelAnimationFrame(scrollFrameRef.current);
      }
    },
    [],
  );

  const scrollToPosition = useCallback(
    (top: number, behavior?: CodeViewScrollBehavior) => {
      const scroller = scrollContainerRef.current;
      if (!scroller) {
        return;
      }
      const clampedTop = Math.max(0, top);
      const scrollBehavior: ScrollBehavior =
        behavior === 'smooth'
          ? 'smooth'
          : behavior === 'smooth-auto'
            ? typeof window !== 'undefined' &&
              window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
              ? 'instant'
              : 'smooth'
            : 'instant';
      if (typeof scroller.scrollTo === 'function') {
        scroller.scrollTo({ behavior: scrollBehavior, top: clampedTop });
      } else {
        scroller.scrollTop = clampedTop;
      }
      notifyScrollSubscribers();
    },
    [notifyScrollSubscribers],
  );

  const scrollToTarget = useCallback(
    (target: CodeViewScrollTarget) => {
      const scroller = scrollContainerRef.current;
      const vpHeight = scroller?.clientHeight || viewportMetrics.height;
      if (target.type === 'position') {
        scrollToPosition(target.position, target.behavior);
        return;
      }

      const card = cardElementsRef.current.get(target.id);
      const itemTop =
        card && card.offsetHeight > 0
          ? card.offsetTop
          : cardGeometryRef.current.topById.get(target.id);
      if (itemTop == null) {
        return;
      }

      setPinnedItemId(target.id);

      if (target.type === 'item') {
        const offset = target.offset ?? 0;
        let nextTop = itemTop - offset;
        if (target.align === 'center') {
          nextTop = itemTop - vpHeight * 0.5 + offset;
        } else if (target.align === 'end') {
          nextTop = itemTop - vpHeight + offset;
        }
        scrollToPosition(nextTop, target.behavior);
        return;
      }

      const lineNumber = target.type === 'line' ? target.lineNumber : target.range.start;
      const side: SplitSide =
        target.type === 'line'
          ? (target.side ?? 'additions')
          : (target.range.side ?? target.range.endSide ?? 'additions');
      const offset = target.offset ?? 0;

      let layout = cardLayoutsRef.current.get(target.id);
      // On-demand layout computation when jumping directly to a line in a virtualized off-screen card.
      if (!layout) {
        const targetItem = itemsRef.current.find((candidate) => candidate.id === target.id);
        if (targetItem?.type === 'diff' && !targetItem.collapsed) {
          const expandedEntry = expandedHunksByItemRef.current.get(targetItem.id);
          const expandedHunks =
            expandedEntry?.fileDiff === targetItem.fileDiff
              ? expandedEntry.regions
              : emptyExpansionRegions;
          const doc = buildConnectedDiffDocument({
            annotations: Array.isArray(targetItem.annotations)
              ? (targetItem.annotations as ReadonlyArray<
                  DiffLineAnnotation<ReviewAnnotationMetadata>
                >)
              : emptyAnnotations,
            canHydrateContext: optionsRef.current.loadDiffFiles != null,
            collapsedContextThreshold:
              optionsRef.current.collapsedContextThreshold ?? diffCollapsedContextThreshold,
            expandedHunks,
            expandUnchanged: optionsRef.current.expandUnchanged ?? false,
            fileDiff: targetItem.fileDiff,
          });
          const sideHeaderH = doc.hasNoRows ? 0 : SIDE_HEADER_HEIGHT;
          const effectiveVp = Math.max(diffLineHeight * 4, vpHeight - headerHeight - sideHeaderH);
          const offsets: Array<number> = [];
          let cursor = headerHeight + sideHeaderH;
          for (const segment of doc.segments) {
            offsets.push(cursor);
            cursor +=
              segment.type === 'block'
                ? segment.block.curve.totalHeight(diffLineHeight, effectiveVp)
                : 120;
          }
          layout = { document: doc, segmentOffsets: offsets, sideHeaderHeight: sideHeaderH };
        }
      }

      let lineTop = itemTop + headerHeight;

      if (layout) {
        const location =
          side === 'deletions'
            ? layout.document.locations.deletions.get(lineNumber)
            : layout.document.locations.additions.get(lineNumber);
        if (location) {
          const segment = layout.document.segments[location.segmentIndex];
          const segOffset = layout.segmentOffsets[location.segmentIndex] ?? headerHeight;
          if (segment?.type === 'block') {
            const blockEl = card?.querySelector<HTMLElement>(
              `[data-block-id="${segment.block.id}"]`,
            );
            const blockTopInScroller =
              blockEl && scroller && scroller.getBoundingClientRect().height > 0
                ? blockEl.getBoundingClientRect().top -
                  scroller.getBoundingClientRect().top +
                  scroller.scrollTop
                : itemTop + segOffset;
            const effectiveVp = Math.max(
              diffLineHeight * 4,
              vpHeight - headerHeight - layout.sideHeaderHeight,
            );
            const localScrollOffset = segment.block.curve.scrollOffsetForLine(
              side,
              location.localRowIx,
              diffLineHeight,
              effectiveVp,
            );
            lineTop = blockTopInScroller + localScrollOffset;
          }
        }
      }

      let nextTop = lineTop - headerHeight - offset;
      if (target.align === 'center') {
        nextTop = lineTop - vpHeight * 0.5;
      } else if (target.align === 'end') {
        nextTop = lineTop - vpHeight + diffLineHeight + offset;
      }
      scrollToPosition(nextTop, target.behavior);
    },
    [diffLineHeight, headerHeight, scrollToPosition, viewportMetrics.height],
  );

  const captureScrollAnchor = useCallback((): ScrollAnchor | undefined => {
    const scroller = scrollContainerRef.current;
    if (!scroller) {
      return undefined;
    }
    const scrollTop = scroller.scrollTop;
    for (const rendered of getRenderedItems()) {
      const top = getTopForItem(rendered.id);
      if (top == null) {
        continue;
      }
      if (top >= scrollTop) {
        return {
          id: rendered.id,
          type: 'item',
          viewportOffset: top - scrollTop,
        };
      }
      const lineAnchor = rendered.instance.getNumericScrollAnchor(scrollTop + headerHeight - top);
      if (lineAnchor) {
        return {
          id: rendered.id,
          lineNumber: lineAnchor.lineNumber,
          side: lineAnchor.side,
          type: 'line',
          viewportOffset: top + lineAnchor.top - scrollTop,
        };
      }
    }
    return { position: scrollTop, type: 'position' };
  }, [getRenderedItems, getTopForItem, headerHeight]);

  // Publish search state snapshots to DiffSearchPanel + ReviewCodeView.
  const publishSearchState = useCallback(
    (next: SearchPanelState, matches: ReadonlyArray<ConnectedSearchMatch>, notifyHost = true) => {
      searchStateRef.current = next;
      searchMatchesRef.current = matches;
      setSearchState(next);
      setSearchMatches(matches);
      for (const listener of searchListenersRef.current) {
        listener(next);
      }
      if (notifyHost) {
        optionsRef.current.onSearchStateChange?.(searchOpenRef.current ? next : undefined);
      }
    },
    [],
  );

  const revealSearchMatch = useCallback(
    (match: ConnectedSearchMatch | undefined) => {
      if (!match) {
        return;
      }
      const item = itemsRef.current.find((candidate) => candidate.id === match.itemId);
      if (item?.collapsed) {
        optionsRef.current.onItemCollapsedChange?.(item, { ...item, collapsed: false });
      }
      window.requestAnimationFrame(() => {
        scrollToTarget({
          align: 'center',
          behavior: 'smooth-auto',
          id: match.itemId,
          lineNumber: match.lineNumber,
          offset: 56,
          side: match.side,
          type: 'line',
        });
      });
    },
    [scrollToTarget],
  );

  const runSearch = useCallback(
    (nextInputs: SearchPanelState, revealCurrent: boolean) => {
      const matches = scanConnectedDiffMatches(
        itemsRef.current,
        nextInputs,
        cardLayoutsRef.current,
        optionsRef.current.collapsedContextThreshold ?? diffCollapsedContextThreshold,
        optionsRef.current.expandUnchanged ?? false,
      );
      const currentMatchIndex =
        matches.length === 0
          ? undefined
          : nextInputs.currentMatchIndex != null && nextInputs.currentMatchIndex < matches.length
            ? nextInputs.currentMatchIndex
            : revealCurrent
              ? 0
              : undefined;
      const resolved: SearchPanelState = {
        ...nextInputs,
        currentMatchIndex,
        matchCount: matches.length,
        searching: false,
      };
      publishSearchState(resolved, matches);
      if (revealCurrent && currentMatchIndex != null) {
        revealSearchMatch(matches[currentMatchIndex]);
      }
    },
    [publishSearchState, revealSearchMatch],
  );

  const navigateSearch = useCallback(
    (direction: 'next' | 'previous') => {
      const matches = searchMatchesRef.current;
      if (matches.length === 0) {
        return;
      }
      const current = searchStateRef.current.currentMatchIndex;
      const nextIndex =
        current == null
          ? direction === 'next'
            ? 0
            : matches.length - 1
          : (current + (direction === 'next' ? 1 : -1) + matches.length) % matches.length;
      const nextState: SearchPanelState = {
        ...searchStateRef.current,
        currentMatchIndex: nextIndex,
      };
      publishSearchState(nextState, matches);
      revealSearchMatch(matches[nextIndex]);
    },
    [publishSearchState, revealSearchMatch],
  );

  const closeSearch = useCallback(() => {
    if (!searchOpenRef.current) {
      return;
    }
    searchOpenRef.current = false;
    setSearchOpen(false);
    publishSearchState(INITIAL_SEARCH_STATE, [], false);
    optionsRef.current.onSearchStateChange?.(undefined);
  }, [publishSearchState]);

  const openSearch = useCallback(
    (openOptions?: CodeViewOpenSearchOptions) => {
      searchOpenRef.current = true;
      setSearchOpen(true);
      const nextInputs: SearchPanelState = {
        ...searchStateRef.current,
        ...(openOptions?.query !== undefined ? { text: openOptions.query } : {}),
        mode: 'find',
      };
      runSearch(nextInputs, Boolean(nextInputs.text));
      window.requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    },
    [runSearch],
  );

  // Re-run active search when items change while search is open.
  useEffect(() => {
    if (!searchOpenRef.current || !searchStateRef.current.text) {
      return;
    }
    runSearch(searchStateRef.current, false);
  }, [items, runSearch]);

  const searchSessionActionsRef = useRef({
    close: () => {},
    getSnapshot: () => INITIAL_SEARCH_STATE,
    navigate: (_direction: 'next' | 'previous') => {},
    panelRef: (_element: HTMLElement | null) => {},
    setState: (_patch: Partial<SearchPanelInputs>) => {},
    subscribe:
      (_arg1: unknown, _arg2?: unknown, _arg3?: (previous: unknown, next: unknown) => boolean) =>
      () => {},
  });

  useLayoutEffect(() => {
    const searchListeners = searchListenersRef.current;
    searchSessionActionsRef.current = {
      close: closeSearch,
      getSnapshot: () => searchStateRef.current,
      navigate: navigateSearch,
      panelRef: (element: HTMLElement | null) => {
        searchPanelElementRef.current = element;
      },
      setState: (patch: Partial<SearchPanelInputs>) => {
        const next: SearchPanelState = {
          ...searchStateRef.current,
          ...patch,
          currentMatchIndex: undefined,
        };
        runSearch(next, true);
      },
      subscribe: (
        arg1: unknown,
        arg2?: unknown,
        arg3?: (previous: unknown, next: unknown) => boolean,
      ) => {
        if (typeof arg2 === 'function') {
          const selector = arg1 as (state: Readonly<SearchPanelState>) => unknown;
          const listener = arg2 as (value: unknown) => void;
          const isEqual = arg3 ?? Object.is;
          let previousValue = selector(searchStateRef.current);
          const wrapped = (nextState: Readonly<SearchPanelState>) => {
            const nextValue = selector(nextState);
            if (!isEqual(previousValue, nextValue)) {
              previousValue = nextValue;
              listener(nextValue);
            }
          };
          searchListeners.add(wrapped);
          return () => {
            searchListeners.delete(wrapped);
          };
        }
        const listener = arg1 as (state: Readonly<SearchPanelState>) => void;
        searchListeners.add(listener);
        return () => {
          searchListeners.delete(listener);
        };
      },
    };
  }, [closeSearch, navigateSearch, runSearch]);

  const [searchSession] = useState<SearchSession>(() => ({
    close: () => searchSessionActionsRef.current.close(),
    getSnapshot: () => searchSessionActionsRef.current.getSnapshot(),
    navigate: (direction) => searchSessionActionsRef.current.navigate(direction),
    panelRef: (element) => searchSessionActionsRef.current.panelRef(element),
    replace: () => {},
    replaceAll: () => {},
    setState: (patch) => searchSessionActionsRef.current.setState(patch),
    subscribe: ((
      arg1: unknown,
      arg2?: unknown,
      arg3?: (previous: unknown, next: unknown) => boolean,
    ) => searchSessionActionsRef.current.subscribe(arg1, arg2, arg3)) as SearchSession['subscribe'],
  }));

  // Bucket search highlights by itemId -> `${side}:${lineNumber}` for O(1) row lookup.
  const searchHighlightsByItem = useMemo(() => {
    const byItem = new Map<string, LineMatchMap>();
    if (!searchOpen || searchMatches.length === 0) {
      return byItem;
    }
    const currentIdx = searchState.currentMatchIndex;
    for (let idx = 0; idx < searchMatches.length; idx += 1) {
      const match = searchMatches[idx]!;
      let itemMap = byItem.get(match.itemId);
      if (!itemMap) {
        itemMap = new Map();
        byItem.set(match.itemId, itemMap);
      }
      const addEntry = (key: string, entry: LineSearchHighlight) => {
        const existing = itemMap.get(key);
        if (existing) {
          existing.push(entry);
        } else {
          itemMap.set(key, [entry]);
        }
      };
      const entry: LineSearchHighlight = {
        current: idx === currentIdx,
        end: match.end,
        start: match.start,
      };
      addEntry(`${match.side}:${match.lineNumber}`, entry);
      if (match.contextDeletionLineNumber != null) {
        addEntry(`deletions:${match.contextDeletionLineNumber}`, entry);
      }
    }
    return byItem;
  }, [searchMatches, searchOpen, searchState.currentMatchIndex]);

  // Complete gutter drag line-range selection on window pointerup.
  useEffect(() => {
    const finishDrag = () => {
      const drag = draggingSelectionRef.current;
      if (!drag) {
        return;
      }
      draggingSelectionRef.current = null;
      const item = itemsRef.current.find((candidate) => candidate.id === drag.itemId);
      if (!item) {
        return;
      }
      const range: SelectedLineRange = {
        end: Math.max(drag.anchorLine, drag.currentEnd),
        endSide: drag.side,
        side: drag.side,
        start: Math.min(drag.anchorLine, drag.currentEnd),
      };
      optionsRef.current.onLineSelectionEnd?.(range, { item } as never);
    };
    window.addEventListener('pointerup', finishDrag);
    window.addEventListener('pointercancel', finishDrag);
    return () => {
      window.removeEventListener('pointerup', finishDrag);
      window.removeEventListener('pointercancel', finishDrag);
    };
  }, []);

  const updateSelectedLines = useCallback(
    (next: CodeViewLineSelection | null) => {
      selectedLinesRef.current = next;
      setSelectedLinesState(next);
      onSelectedLinesChange?.(next);
    },
    [onSelectedLinesChange],
  );

  const handleBeginSelection = useCallback(
    (itemId: string, side: SplitSide, lineNumber: number, shiftKey: boolean) => {
      const item = itemsRef.current.find((candidate) => candidate.id === itemId);
      if (!item) {
        return;
      }
      const existing = selectedLinesRef.current;
      const anchorLine =
        shiftKey && existing && existing.id === itemId && existing.range.side === side
          ? existing.range.start
          : lineNumber;
      const range: SelectedLineRange = {
        end: Math.max(anchorLine, lineNumber),
        endSide: side,
        side,
        start: Math.min(anchorLine, lineNumber),
      };
      draggingSelectionRef.current = {
        anchorLine,
        currentEnd: lineNumber,
        itemId,
        side,
      };
      updateSelectedLines({ id: itemId, range });
      optionsRef.current.onLineSelectionStart?.(range, { item } as never);
    },
    [updateSelectedLines],
  );

  const handleDragSelection = useCallback(
    (itemId: string, side: SplitSide, lineNumber: number) => {
      const drag = draggingSelectionRef.current;
      if (!drag || drag.itemId !== itemId || drag.side !== side || drag.currentEnd === lineNumber) {
        return;
      }
      drag.currentEnd = lineNumber;
      const item = itemsRef.current.find((candidate) => candidate.id === itemId);
      if (!item) {
        return;
      }
      const range: SelectedLineRange = {
        end: Math.max(drag.anchorLine, lineNumber),
        endSide: side,
        side,
        start: Math.min(drag.anchorLine, lineNumber),
      };
      updateSelectedLines({ id: itemId, range });
      optionsRef.current.onLineSelectionChange?.(range, { item } as never);
    },
    [updateSelectedLines],
  );

  const handleGutterUtilityClick = useCallback(
    (item: CodeViewItem<ReviewAnnotationMetadata>, side: SplitSide, lineNumber: number) => {
      const current = selectedLinesRef.current;
      const range: SelectedLineRange =
        current &&
        current.id === item.id &&
        current.range.side === side &&
        lineNumber >= Math.min(current.range.start, current.range.end) &&
        lineNumber <= Math.max(current.range.start, current.range.end)
          ? current.range
          : {
              end: lineNumber,
              endSide: side,
              side,
              start: lineNumber,
            };
      optionsRef.current.onGutterUtilityClick?.(range, { item } as never);
    },
    [],
  );

  const handleLineClick = useCallback(
    (
      item: CodeViewItem<ReviewAnnotationMetadata>,
      side: SplitSide,
      lineNumber: number,
      event: ReactMouseEvent<HTMLDivElement>,
      lineElement: HTMLElement,
    ) => {
      optionsRef.current.onLineClick?.(
        {
          annotationSide: side,
          event: event.nativeEvent as unknown as PointerEvent,
          lineElement,
          lineNumber,
        } as never,
        { item } as never,
      );
    },
    [],
  );

  const handleExpandHunksChange = useCallback(
    (
      itemId: string,
      fileDiff: FileDiffMetadata,
      hunkIndex: number,
      direction: FoldExpansionDirection,
      lineStep: number,
    ) => {
      setExpandedHunksByItem((previous) => {
        const existing = previous.get(itemId);
        const baseRegions =
          existing && existing.fileDiff === fileDiff ? existing.regions : emptyExpansionRegions;
        const nextRegions = new Map(baseRegions);
        nextRegions.set(
          hunkIndex,
          growHunkExpansionRegion(nextRegions.get(hunkIndex), direction, lineStep),
        );
        const next = new Map(previous);
        next.set(itemId, { fileDiff, regions: nextRegions });
        return next;
      });
    },
    [],
  );

  const cardItemsRef = useRef(new Map<string, CodeViewItem<ReviewAnnotationMetadata>>());

  const handleCardElementChange = useCallback((itemId: string, element: HTMLDivElement | null) => {
    const observer = cardResizeObserverRef.current;
    const prev = cardElementsRef.current.get(itemId);
    if (prev && prev !== element) {
      observer?.unobserve(prev);
    }
    if (element) {
      cardElementsRef.current.set(itemId, element);
      observer?.observe(element);
    } else {
      cardElementsRef.current.delete(itemId);
      const prevItem = cardItemsRef.current.get(itemId);
      cardItemsRef.current.delete(itemId);
      if (prev && prevItem) {
        onPostRenderRef.current?.(prev, {} as never, 'unmount', { item: prevItem } as never);
      }
    }
  }, []);

  const handleCardPostRenderUpdate = useCallback(
    (node: HTMLDivElement, item: CodeViewItem<ReviewAnnotationMetadata>) => {
      cardItemsRef.current.set(item.id, item);
      onPostRenderRef.current?.(node, {} as never, 'update', { item } as never);
    },
    [],
  );

  const handleLayoutChange = useCallback((itemId: string, snapshot: CardLayoutSnapshot | null) => {
    if (snapshot) {
      cardLayoutsRef.current.set(itemId, snapshot);
    } else {
      cardLayoutsRef.current.delete(itemId);
    }
  }, []);

  const handleFeedFocusCapture = useCallback((event: ReactFocusEvent<HTMLDivElement>) => {
    const card = getClosestElement<HTMLElement>(event.target, '[data-item-id]');
    setFocusedCardId(card?.dataset.itemId ?? null);
  }, []);

  const handleFeedBlurCapture = useCallback((event: ReactFocusEvent<HTMLDivElement>) => {
    const nextCard = getClosestElement<HTMLElement>(event.relatedTarget, '[data-item-id]');
    setFocusedCardId(nextCard?.dataset.itemId ?? null);
  }, []);

  useImperativeHandle(
    ref,
    () =>
      ({
        captureScrollAnchor,
        clearSelectedLines: () => updateSelectedLines(null),
        closeSearch,
        getInstance: () => viewerAdapter,
        getItem: (id: string) => itemsRef.current.find((candidate) => candidate.id === id),
        isSearchOpen: () => searchOpenRef.current,
        navigateSearch: (direction: 'next' | 'previous') => navigateSearch(direction),
        openSearch,
        scrollTo: scrollToTarget,
        scrollToAnchor: (anchor: ScrollAnchor, behavior?: CodeViewScrollBehavior) => {
          if (anchor.type === 'position') {
            scrollToTarget({ behavior, position: anchor.position, type: 'position' });
          } else if (anchor.type === 'item') {
            scrollToTarget({
              align: 'start',
              behavior,
              id: anchor.id,
              offset: anchor.viewportOffset,
              type: 'item',
            });
          } else {
            scrollToTarget({
              align: 'start',
              behavior,
              id: anchor.id,
              lineNumber: anchor.lineNumber,
              offset: anchor.viewportOffset,
              side: anchor.side,
              type: 'line',
            });
          }
        },
        setSelectedLines: (selection: CodeViewLineSelection | null) =>
          updateSelectedLines(selection),
      }) as unknown as CodeViewHandle<ReviewAnnotationMetadata, undefined>,
    [
      captureScrollAnchor,
      closeSearch,
      navigateSearch,
      openSearch,
      scrollToTarget,
      updateSelectedLines,
      viewerAdapter,
    ],
  );

  const rootCssVars = useMemo(
    () =>
      ({
        '--connected-add-border': palette.added.border,
        '--connected-add-fill': palette.added.fill,
        '--connected-code-pad-left': `${SPLIT_CODE_PAD_LEFT_PX}px`,
        '--connected-del-border': palette.deleted.border,
        '--connected-del-fill': palette.deleted.fill,
        '--connected-fold-border': palette.fold.border,
        '--connected-fold-fill': palette.fold.fill,
        '--connected-mod-border': palette.modified.border,
        '--connected-mod-fill': palette.modified.fill,
        '--connected-row-height': `${diffLineHeight}px`,
      }) as CSSProperties,
    [diffLineHeight, palette],
  );

  const loadDiffFiles = options.loadDiffFiles as
    | ((fileDiff: FileDiffMetadata) => Promise<{
        newFile: { contents: string; name: string };
        oldFile: { contents: string; name: string } | null;
      }>)
    | undefined;

  // Stable wrapper reading latest `parseDiffOptions` from ref so `ConnectedDiffBody`
  // never busts `React.memo` when `ReviewCodeView` recreates `codeViewOptions` on scroll.
  const handleHydrateFileDiff = useCallback(
    async (fileDiff: FileDiffMetadata) => {
      if (!loadDiffFiles) {
        return;
      }
      const loaded = await loadDiffFiles(fileDiff);
      if (fileDiff.isPartial) {
        hydratePartialDiff('merge', fileDiff, loaded, optionsRef.current.parseDiffOptions);
      }
    },
    [loadDiffFiles],
  );
  const hydrateFileDiff = loadDiffFiles ? handleHydrateFileDiff : undefined;

  return (
    <div
      className={`${className ?? 'code-view'} connected-split-diff-view`}
      data-connected-split-diff=""
      onScroll={handleContainerScroll}
      ref={setContainerNode}
      style={{ ...rootCssVars, ...style }}
    >
      {searchOpen && renderSearchPanel ? (
        <div className="connected-diff-search-host" data-search-panel="">
          {renderSearchPanel(searchSession, setSearchInputElement)}
        </div>
      ) : null}

      {renderCodeViewHeader ? (
        <div data-diffs-code-view-header="" ref={codeViewHeaderRef}>
          {renderCodeViewHeader()}
        </div>
      ) : null}

      <div
        className="connected-diff-feed"
        onBlurCapture={handleFeedBlurCapture}
        onFocusCapture={handleFeedFocusCapture}
        style={{
          gap: itemGap,
          paddingBottom,
          paddingTop,
        }}
      >
        {items.map((item, idx) => {
          const isMounted =
            (idx >= effectiveMountedStart && idx < effectiveMountedEnd) ||
            selectedLines?.id === item.id ||
            focusedCardId === item.id ||
            pinnedItemId === item.id;

          if (!isMounted) {
            const isWalkthroughHeader = item.id.endsWith(':walkthrough-header');
            return (
              <div
                className={`connected-diff-card is-virtualized${
                  isWalkthroughHeader ? ' codiff-walkthrough-header-item' : ''
                }`}
                data-item-id={item.id}
                key={item.id}
                style={{ height: cardGeometry.heights[idx] }}
              />
            );
          }

          const meta = itemMetadata.get(item.id);
          const isItemSelected = Boolean(
            (meta != null && (meta.isSelected ?? meta.file.path === selectedPath)) ||
            selectedHeaderItemIds?.has(item.id),
          );
          const expandedEntry = item.type === 'diff' ? expandedHunksByItem.get(item.id) : undefined;
          const expandedHunks =
            item.type === 'diff' && expandedEntry?.fileDiff === item.fileDiff
              ? expandedEntry.regions
              : emptyExpansionRegions;

          return (
            <ConnectedDiffCard
              cardWidth={viewportMetrics.width}
              collapsedContextThreshold={collapsedContextThreshold}
              enableGutterUtility={enableGutterUtility}
              enableLineSelection={enableLineSelection}
              expandedHunks={expandedHunks}
              expandUnchanged={expandUnchanged}
              expansionLineCount={expansionLineCount}
              fontSize={viewportMetrics.fontSize}
              headerHeight={headerHeight}
              highlighterOptions={highlighterOptions}
              isDark={isDark}
              isSelected={isItemSelected}
              item={item}
              key={item.id}
              loadDiffFiles={loadDiffFiles}
              meta={meta}
              onBeginSelection={handleBeginSelection}
              onCardElementChange={handleCardElementChange}
              onCardPostRenderUpdate={handleCardPostRenderUpdate}
              onDragSelection={handleDragSelection}
              onExpandHunksChange={handleExpandHunksChange}
              onGutterUtilityClick={handleGutterUtilityClick}
              onHydrateFileDiff={hydrateFileDiff}
              onLayoutChange={handleLayoutChange}
              onLineClick={handleLineClick}
              palette={palette}
              renderAnnotation={renderAnnotation}
              renderCustomHeader={renderCustomHeader}
              rowHeight={diffLineHeight}
              scrollContainerRef={scrollContainerRef}
              scrollerRectRef={scrollerRectRef}
              searchHighlightsBySideLine={searchHighlightsByItem.get(item.id)}
              selectedRange={selectedLines?.id === item.id ? selectedLines.range : null}
              source={source}
              subscribeScroll={subscribeScroll}
              viewportHeight={viewportMetrics.height}
              wordWrap={wordWrap}
            />
          );
        })}
      </div>
    </div>
  );
});

export type ConnectedSplitDiffItem = CodeViewDiffItem<ReviewAnnotationMetadata>;
