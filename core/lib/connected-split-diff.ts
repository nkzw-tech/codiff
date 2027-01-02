import type { DiffLineAnnotation, FileDiffMetadata, Hunk } from '@pierre/diffs';
import type { ChangedFile, DiffSection, ReviewSource } from '../types.ts';

export const SPLIT_BRIDGE_WIDTH_PX = 48;
export const SPLIT_CODE_PAD_LEFT_PX = 12;
export const MAX_BEZIER_EXTENT_PX = 24_000;
export const DUAL_SCROLL_FOCUS_FRACTION = 0.5;
export const UNBROKEN_MODIFIED_COMMENT_LIMIT = 12;
export const INLINE_MAX_LINE_LENGTH = 1000;
export const MIN_INLINE_SIMILARITY = 0.25;
export const MIN_LINE_PAIR_SIMILARITY = 0.32;
export const MAX_LINE_PAIR_MATRIX = 400;

export type SplitSide = 'deletions' | 'additions';

export type ChangeKind = 'added' | 'modified' | 'deleted';

export type SplitColumnsLayout = {
  bridgeWidth: number;
  gutterWidth: number;
  leftCodeWidth: number;
  leftPaneWidth: number;
  rightCodeWidth: number;
  rightPaneWidth: number;
};

export type HunkExpansionRegion = {
  fromEnd: number;
  fromStart: number;
};

export type FoldExpansionDirection = 'up' | 'down' | 'both';

export type SplitSideHeaderInfo = {
  additions: number;
  deletions: number;
  leftLabel: string;
  leftLocked: boolean;
  leftSha?: string;
  rightLabel: string;
  rightSha?: string;
  totalHunks: number;
};

export type BlockChangeGroup = {
  hunkIndex: number;
  kind: ChangeKind;
  leftEnd: number;
  leftStart: number;
  rightEnd: number;
  rightStart: number;
};

export type BlockLineRow = {
  changeKind: ChangeKind | null;
  groupEnd: boolean;
  groupStart: boolean;
  inlineChangedRanges: ReadonlyArray<readonly [number, number]>;
  lineIndex: number;
  lineNumber: number;
  noNewlineAtEnd: boolean;
  text: string;
  type: 'line';
};

export type BlockFoldRow = {
  collapsedLines: number | 'unknown';
  hasSourceAbove: boolean;
  hasSourceBelow: boolean;
  hunkIndex: number;
  hunkSpecs?: string;
  isExpandable: boolean;
  isFirstHunk: boolean;
  isLastHunk: boolean;
  isPartial: boolean;
  type: 'fold';
};

export type BlockSideRow = BlockLineRow | BlockFoldRow;

export type ConnectedBlock = {
  curve: AnchorCurve;
  foldConnectors: ReadonlyArray<readonly [leftRowIx: number, rightRowIx: number]>;
  groups: ReadonlyArray<BlockChangeGroup>;
  id: string;
  leftRows: ReadonlyArray<BlockSideRow>;
  rightRows: ReadonlyArray<BlockSideRow>;
};

// One entry per row boundary, including the bottom of the last row.
export type WrappedBlockLayout = Readonly<Record<SplitSide, ReadonlyArray<number>>>;

// Match pre-wrap's preference for breaking at whitespace before splitting a
// long word. The browser supplies the final height for rows inside the window.
function estimateVisualLines(text: string, columns: number): number {
  if (text.length <= columns && !text.includes('\t')) {
    return 1;
  }
  let lines = 1;
  let width = 0;
  let word = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 32 || code === 9) {
      width += code === 9 ? 4 - (width % 4) : 1;
      word = 0;
    } else {
      width++;
      word++;
      if (width > columns) {
        lines++;
        if (word > columns) {
          word = 1;
        }
        width = word;
      }
    }
  }
  return lines;
}

export function estimateWrappedBlockLayout(
  block: ConnectedBlock,
  cols: SplitColumnsLayout,
  charWidth: number,
  rowHeight: number,
): WrappedBlockLayout {
  const estimate = (rows: ReadonlyArray<BlockSideRow>, width: number) => {
    const charsPerLine = Math.max(1, Math.floor((width - SPLIT_CODE_PAD_LEFT_PX - 8) / charWidth));
    const offsets = [0];
    let top = 0;
    for (const row of rows) {
      const lines = row.type === 'line' ? estimateVisualLines(row.text, charsPerLine) : 1;
      top += lines * rowHeight;
      offsets.push(top);
    }
    return offsets;
  };
  return {
    additions: estimate(block.rightRows, cols.rightCodeWidth),
    deletions: estimate(block.leftRows, cols.leftCodeWidth),
  };
}

export const wrappedBlockHeight = (layout: WrappedBlockLayout) =>
  Math.max(layout.deletions.at(-1)!, layout.additions.at(-1)!);

export const wrappedRowAt = (offsets: ReadonlyArray<number>, y: number) =>
  Math.max(0, partitionPoint(offsets, (top) => top <= y) - 1);

// Only copy the offset table when a visible row wrapped differently from its
// estimate. Retain earlier measurements when its neighbors leave the window.
export function updateWrappedOffsets(
  offsets: ReadonlyArray<number>,
  start: number,
  heights: ReadonlyArray<number>,
): ReadonlyArray<number> {
  let next: Array<number> | undefined;
  let delta = 0;
  for (let i = 0; i < heights.length; i++) {
    const index = start + i;
    const height = heights[i]!;
    const estimated = offsets[index + 1]! - offsets[index]!;
    if (height > 0 && height !== estimated) {
      next ??= offsets.slice();
      delta += height - estimated;
    }
    if (next) {
      next[index + 1] = offsets[index + 1]! + delta;
    }
  }
  if (next && delta !== 0) {
    for (let i = start + heights.length + 1; i < next.length; i++) {
      next[i] += delta;
    }
  }
  return next ?? offsets;
}

export type ConnectedDiffSegment<T> =
  | {
      block: ConnectedBlock;
      type: 'block';
    }
  | {
      annotations: ReadonlyArray<DiffLineAnnotation<T>>;
      id: string;
      type: 'annotation';
    };

export type ConnectedLineLocation = {
  localRowIx: number;
  segmentIndex: number;
};

export type ConnectedDiffDocument<T> = {
  additions: number;
  deletions: number;
  fileAnnotations: ReadonlyArray<DiffLineAnnotation<T>>;
  hasNoRows: boolean;
  lineNumberDigits: number;
  maxLineLength: number;
  segments: ReadonlyArray<ConnectedDiffSegment<T>>;
  totalHunks: number;
};

// Line numbers are ordered on each side. Look them up on demand instead of
// allocating two maps and a location object per line while mounting a file.
export function findConnectedLineLocation<T>(
  document: ConnectedDiffDocument<T>,
  side: SplitSide,
  lineNumber: number,
): ConnectedLineLocation | undefined {
  for (let segmentIndex = 0; segmentIndex < document.segments.length; segmentIndex++) {
    const segment = document.segments[segmentIndex]!;
    if (segment.type !== 'block') {
      continue;
    }
    const rows = side === 'additions' ? segment.block.rightRows : segment.block.leftRows;
    let lo = 0;
    let hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      let index = mid;
      // A fold has no line number. Compare the next real line in this interval.
      while (index < hi && rows[index]!.type === 'fold') {
        index++;
      }
      const row = rows[index];
      if (index >= hi || row?.type !== 'line' || row.lineNumber > lineNumber) {
        hi = mid;
      } else if (row.lineNumber === lineNumber) {
        return { localRowIx: index, segmentIndex };
      } else {
        lo = index + 1;
      }
    }
  }
}

export type ConnectedDiffLayoutEstimate = {
  additions: number;
  deletions: number;
  hasNoRows: boolean;
  lineNumberDigits: number;
  metrics: SplitBlockMetrics;
  totalHunks: number;
};

const EMPTY_INLINE_RANGES: ReadonlyArray<readonly [number, number]> = Object.freeze([]);
const EMPTY_ANNOTATIONS: ReadonlyArray<unknown> = Object.freeze([]);
const EMPTY_EXPANDED_HUNKS: ReadonlyMap<number, HunkExpansionRegion> = new Map();
const EMPTY_INLINE_RESULT: {
  newRuns: ReadonlyArray<readonly [number, number]>;
  oldRuns: ReadonlyArray<readonly [number, number]>;
} = Object.freeze({
  newRuns: EMPTY_INLINE_RANGES,
  oldRuns: EMPTY_INLINE_RANGES,
});

const clamp = (value: number, min: number, max: number) =>
  value < min ? min : value > max ? max : value;

export function partitionPoint<T>(
  items: ReadonlyArray<T>,
  predicate: (item: T) => boolean,
  start = 0,
  end = items.length,
): number {
  let lo = start;
  let hi = end;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (predicate(items[mid]!)) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/**
 * Computes exact horizontal column geometry for a connected split diff viewport.
 * Leaves room on the left of each gutter for the hover `+` add-comment button
 * alongside right-aligned line numbers so digits are never obscured.
 */
export function computeSplitColumnsLayout(
  viewportWidth: number,
  fontSize: number,
  digits: number,
): SplitColumnsLayout {
  const vp = viewportWidth > 120 ? viewportWidth : 120;
  const rawBridge = vp * 0.14;
  const clampedBridge =
    rawBridge < 28 ? 28 : rawBridge > SPLIT_BRIDGE_WIDTH_PX ? SPLIT_BRIDGE_WIDTH_PX : rawBridge;
  const bridgeWidth = Math.round(clampedBridge);
  const leftPaneWidth = Math.floor((vp - bridgeWidth) * 0.5);
  const rightPaneWidth = Math.max(0, vp - bridgeWidth - leftPaneWidth);
  const maxGutter = leftPaneWidth * 0.35 > 32 ? leftPaneWidth * 0.35 : 32;
  const idealGutter = fontSize * 0.65 * (digits > 1 ? digits : 1) + 32;
  const clampedIdealGutter = idealGutter > 46 ? idealGutter : 46;
  const gutterWidth = Math.round(maxGutter < clampedIdealGutter ? maxGutter : clampedIdealGutter);
  const leftCodeWidth = leftPaneWidth > gutterWidth ? leftPaneWidth - gutterWidth : 0;
  const rightCodeWidth = rightPaneWidth > gutterWidth ? rightPaneWidth - gutterWidth : 0;

  return {
    bridgeWidth,
    gutterWidth,
    leftCodeWidth,
    leftPaneWidth,
    rightCodeWidth,
    rightPaneWidth,
  };
}

export function growHunkExpansionRegion(
  region: HunkExpansionRegion | undefined,
  direction: FoldExpansionDirection,
  lineCount: number,
): HunkExpansionRegion {
  const next: HunkExpansionRegion = {
    fromEnd: region?.fromEnd ?? 0,
    fromStart: region?.fromStart ?? 0,
  };
  if (direction === 'up' || direction === 'both') {
    next.fromStart += lineCount;
  }
  if (direction === 'down' || direction === 'both') {
    next.fromEnd += lineCount;
  }
  return next;
}

function computeSideBaseY(
  sidePx: number,
  sideY: number,
  lastActiveMaster: number,
  s: number,
  maxS: number,
  totalH: number,
  focusY: number,
  viewportHeight: number,
  rowHeight: number,
): number {
  if (sidePx <= 0) {
    return 0;
  }
  if (sidePx >= viewportHeight) {
    const maxSideScroll = sidePx - viewportHeight;
    const midScroll = sideY - focusY;
    const tailScroll = maxSideScroll - (maxS - s);
    const rawSideScroll = midScroll > tailScroll ? midScroll : tailScroll;
    const sideScroll =
      rawSideScroll < 0 ? 0 : rawSideScroll > maxSideScroll ? maxSideScroll : rawSideScroll;
    return s - sideScroll;
  }
  const lastMPx = lastActiveMaster * rowHeight;
  const maxBaseLimit = totalH > sidePx ? totalH - sidePx : 0;
  const rawMaxBase = lastMPx - sidePx;
  const targetMaxBase = rawMaxBase < 0 ? 0 : rawMaxBase > maxBaseLimit ? maxBaseLimit : rawMaxBase;
  if (targetMaxBase <= 1e-3 || maxS <= 1e-3) {
    return 0;
  }
  const rawT = s / maxS;
  const t = rawT < 0 ? 0 : rawT > 1 ? 1 : rawT;
  const base = t * targetMaxBase;
  return base < 0 ? 0 : base > targetMaxBase ? targetMaxBase : base;
}

// File virtualization only needs these counts. Allocate scroll curves and
// their knot tables when a block actually mounts.
class SplitBlockMetrics {
  readonly leftLines: number;
  readonly masterLines: number;
  readonly rightLines: number;

  constructor(leftLines: number, rightLines: number, masterLines: number) {
    this.leftLines = leftLines;
    this.rightLines = rightLines;
    this.masterLines = masterLines;
  }

  compactHeight(rowHeight: number): number {
    return (this.leftLines > this.rightLines ? this.leftLines : this.rightLines) * rowHeight;
  }

  usesDualScroll(rowHeight: number, viewportHeight: number): boolean {
    return (
      this.leftLines > 0 &&
      this.rightLines > 0 &&
      (this.leftLines !== this.masterLines || this.rightLines !== this.masterLines) &&
      viewportHeight > rowHeight * 2 &&
      this.compactHeight(rowHeight) > viewportHeight
    );
  }

  totalHeight(rowHeight: number, viewportHeight: number): number {
    const compact = this.compactHeight(rowHeight);
    if (this.usesDualScroll(rowHeight, viewportHeight)) {
      const masterH = this.masterLines * rowHeight;
      return masterH > compact ? masterH : compact;
    }
    return compact;
  }
}

/**
 * Piecewise-linear anchor curve mapping master vertical progress `m ∈ [0, M]`
 * to left document progress `ly ∈ [0, L*H]` and right document progress `ry ∈ [0, R*H]`.
 *
 * Invariant: between every pair of consecutive anchors, `0 <= Δly/Δm <= 1` and
 * `0 <= Δry/Δm <= 1`, guaranteeing strict monotonic scrolling with zero backward jumps.
 */
export class AnchorCurve extends SplitBlockMetrics {
  readonly knots: ReadonlyArray<readonly [number, number, number]>;
  readonly lastActiveLeftMaster: number;
  readonly lastActiveRightMaster: number;
  private readonly knotL: Int32Array;
  private readonly knotM: Int32Array;
  private readonly knotR: Int32Array;

  private constructor(
    knots: ReadonlyArray<readonly [number, number, number]>,
    knotM: Int32Array,
    knotL: Int32Array,
    knotR: Int32Array,
    lastActiveLeftMaster: number,
    lastActiveRightMaster: number,
    masterLines: number,
    leftLines: number,
    rightLines: number,
  ) {
    super(leftLines, rightLines, masterLines);
    this.knots = knots;
    this.knotM = knotM;
    this.knotL = knotL;
    this.knotR = knotR;
    this.lastActiveLeftMaster = lastActiveLeftMaster;
    this.lastActiveRightMaster = lastActiveRightMaster;
  }

  static build(
    leftCount: number,
    rightCount: number,
    groups: ReadonlyArray<BlockChangeGroup>,
  ): AnchorCurve {
    const knots: Array<readonly [number, number, number]> = [[0, 0, 0]];
    let m = 0;
    let l = 0;
    let r = 0;
    let lastActiveLeftMaster = 0;
    let lastActiveRightMaster = 0;

    for (let idx = 0; idx < groups.length; idx += 1) {
      const group = groups[idx]!;
      const unchL = group.leftStart > l ? group.leftStart - l : 0;
      const unchR = group.rightStart > r ? group.rightStart - r : 0;
      const unch = unchL > unchR ? unchL : unchR;
      if (unch > 0) {
        m += unch;
        if (group.leftStart > l) {
          lastActiveLeftMaster = m;
        }
        if (group.rightStart > r) {
          lastActiveRightMaster = m;
        }
        l = group.leftStart;
        r = group.rightStart;
        knots.push([m, l, r]);
      }

      const dl = group.leftEnd - group.leftStart;
      const dr = group.rightEnd - group.rightStart;
      const dm = dl > dr ? dl : dr;
      if (dm > 0) {
        m += dm;
        if (group.leftEnd > l) {
          lastActiveLeftMaster = m;
        }
        if (group.rightEnd > r) {
          lastActiveRightMaster = m;
        }
        l = group.leftEnd;
        r = group.rightEnd;
        knots.push([m, l, r]);
      }
    }

    const remL = leftCount > l ? leftCount - l : 0;
    const remR = rightCount > r ? rightCount - r : 0;
    const rem = remL > remR ? remL : remR;
    if (rem > 0) {
      m += rem;
      if (leftCount > l) {
        lastActiveLeftMaster = m;
      }
      if (rightCount > r) {
        lastActiveRightMaster = m;
      }
      l = leftCount;
      r = rightCount;
      knots.push([m, l, r]);
    }

    const knotCount = knots.length;
    const knotM = new Int32Array(knotCount);
    const knotL = new Int32Array(knotCount);
    const knotR = new Int32Array(knotCount);
    for (let idx = 0; idx < knotCount; idx += 1) {
      const knot = knots[idx]!;
      knotM[idx] = knot[0];
      knotL[idx] = knot[1];
      knotR[idx] = knot[2];
    }

    return new AnchorCurve(
      knots,
      knotM,
      knotL,
      knotR,
      lastActiveLeftMaster,
      lastActiveRightMaster,
      m,
      leftCount,
      rightCount,
    );
  }

  private findKnotIndexForMaster(m: number): number {
    const knotM = this.knotM;
    const len = knotM.length;
    if (len <= 2) {
      return 1;
    }
    let lo = 1;
    let hi = len - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (knotM[mid]! < m) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }

  evalPx(mPx: number, rowHeight: number): readonly [number, number] {
    const knotCount = this.knotM.length;
    if (rowHeight <= 0 || knotCount < 2) {
      return [0, 0];
    }
    const rawM = mPx / rowHeight;
    const m = rawM < 0 ? 0 : rawM > this.masterLines ? this.masterLines : rawM;
    const ix = this.findKnotIndexForMaster(m);
    const m0 = this.knotM[ix - 1]!;
    const m1 = this.knotM[ix]!;
    const dm = m1 - m0;
    const rawT = Math.abs(dm) < 1e-6 ? 0 : (m - m0) / dm;
    const t = rawT < 0 ? 0 : rawT > 1 ? 1 : rawT;
    const l0 = this.knotL[ix - 1]!;
    const l1 = this.knotL[ix]!;
    const r0 = this.knotR[ix - 1]!;
    const r1 = this.knotR[ix]!;
    return [(l0 + (l1 - l0) * t) * rowHeight, (r0 + (r1 - r0) * t) * rowHeight];
  }

  /**
   * Computes block-local `(leftBaseY, rightBaseY)` — the y offset of row `0` on each
   * side inside the block's `[0, totalHeight]` coordinate space — for scroll offset `sPx`.
   */
  sideBaseYs(sPx: number, rowHeight: number, viewportHeight: number): readonly [number, number] {
    if (!this.usesDualScroll(rowHeight, viewportHeight)) {
      return [0, 0];
    }
    const totalH = this.totalHeight(rowHeight, viewportHeight);
    const maxS = totalH > viewportHeight ? totalH - viewportHeight : 0;
    const s = sPx < 0 ? 0 : sPx > maxS ? maxS : sPx;
    const focusY = viewportHeight * DUAL_SCROLL_FOCUS_FRACTION;

    let ly = 0;
    let ry = 0;
    if (rowHeight > 0 && this.knotM.length >= 2) {
      const rawM = (s + focusY) / rowHeight;
      const m = rawM < 0 ? 0 : rawM > this.masterLines ? this.masterLines : rawM;
      const ix = this.findKnotIndexForMaster(m);
      const m0 = this.knotM[ix - 1]!;
      const m1 = this.knotM[ix]!;
      const dm = m1 - m0;
      const rawT = Math.abs(dm) < 1e-6 ? 0 : (m - m0) / dm;
      const t = rawT < 0 ? 0 : rawT > 1 ? 1 : rawT;
      const l0 = this.knotL[ix - 1]!;
      const r0 = this.knotR[ix - 1]!;
      ly = (l0 + (this.knotL[ix]! - l0) * t) * rowHeight;
      ry = (r0 + (this.knotR[ix]! - r0) * t) * rowHeight;
    }

    const lPx = this.leftLines * rowHeight;
    const rPx = this.rightLines * rowHeight;
    return [
      computeSideBaseY(
        lPx,
        ly,
        this.lastActiveLeftMaster,
        s,
        maxS,
        totalH,
        focusY,
        viewportHeight,
        rowHeight,
      ),
      computeSideBaseY(
        rPx,
        ry,
        this.lastActiveRightMaster,
        s,
        maxS,
        totalH,
        focusY,
        viewportHeight,
        rowHeight,
      ),
    ];
  }

  sideScrolls(sPx: number, rowHeight: number, viewportHeight: number): readonly [number, number] {
    if (!this.usesDualScroll(rowHeight, viewportHeight)) {
      return [0, 0];
    }
    const totalH = this.totalHeight(rowHeight, viewportHeight);
    const maxS = totalH > viewportHeight ? totalH - viewportHeight : 0;
    const s = sPx < 0 ? 0 : sPx > maxS ? maxS : sPx;
    const focusY = viewportHeight * DUAL_SCROLL_FOCUS_FRACTION;

    let ly = 0;
    let ry = 0;
    if (rowHeight > 0 && this.knotM.length >= 2) {
      const rawM = (s + focusY) / rowHeight;
      const m = rawM < 0 ? 0 : rawM > this.masterLines ? this.masterLines : rawM;
      const ix = this.findKnotIndexForMaster(m);
      const m0 = this.knotM[ix - 1]!;
      const m1 = this.knotM[ix]!;
      const dm = m1 - m0;
      const rawT = Math.abs(dm) < 1e-6 ? 0 : (m - m0) / dm;
      const t = rawT < 0 ? 0 : rawT > 1 ? 1 : rawT;
      const l0 = this.knotL[ix - 1]!;
      const r0 = this.knotR[ix - 1]!;
      ly = (l0 + (this.knotL[ix]! - l0) * t) * rowHeight;
      ry = (r0 + (this.knotR[ix]! - r0) * t) * rowHeight;
    }

    const lb = computeSideBaseY(
      this.leftLines * rowHeight,
      ly,
      this.lastActiveLeftMaster,
      s,
      maxS,
      totalH,
      focusY,
      viewportHeight,
      rowHeight,
    );
    const rb = computeSideBaseY(
      this.rightLines * rowHeight,
      ry,
      this.lastActiveRightMaster,
      s,
      maxS,
      totalH,
      focusY,
      viewportHeight,
      rowHeight,
    );
    return [s > lb ? s - lb : 0, s > rb ? s - rb : 0];
  }

  scrollOffsetForLine(
    side: SplitSide,
    localLineIx: number,
    rowHeight: number,
    viewportHeight: number,
    viewportOffset = 0,
  ): number {
    // Apply alignment in the side's coordinate system, before inverting the
    // curve. Moving the master by the same distance can move this side less.
    const targetY = localLineIx * rowHeight - viewportOffset;
    if (!this.usesDualScroll(rowHeight, viewportHeight)) {
      return targetY;
    }
    const totalH = this.totalHeight(rowHeight, viewportHeight);
    const maxS = totalH > viewportHeight ? totalH - viewportHeight : 0;
    const isLeft = side === 'deletions';
    const sidePx = (isLeft ? this.leftLines : this.rightLines) * rowHeight;
    const sideKnots = isLeft ? this.knotL : this.knotR;

    if (sidePx < viewportHeight) {
      let lo = 1;
      let hi = sideKnots.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (sideKnots[mid]! < localLineIx) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      const ix = lo;
      const v0 = sideKnots[ix - 1]!;
      const v1 = sideKnots[ix]!;
      const dv = v1 - v0;
      const rawT = Math.abs(dv) < 1e-6 ? 0 : (localLineIx - v0) / dv;
      const t = rawT < 0 ? 0 : rawT > 1 ? 1 : rawT;
      const m0 = this.knotM[ix - 1]!;
      const m1 = this.knotM[ix]!;
      const mPx = (m0 + (m1 - m0) * t) * rowHeight;
      return clamp(mPx, 0, maxS) - viewportOffset;
    }

    // Beyond the block's scroll range, both columns move with the feed.
    const maxSideScroll = sidePx - viewportHeight;
    if (targetY <= 0) {
      return targetY;
    }
    if (targetY >= maxSideScroll) {
      return maxS + targetY - maxSideScroll;
    }
    const focusY = viewportHeight * DUAL_SCROLL_FOCUS_FRACTION;
    const lastActive = isLeft ? this.lastActiveLeftMaster : this.lastActiveRightMaster;
    const hasKnots = rowHeight > 0 && this.knotM.length >= 2;

    let lo = 0;
    let hi = maxS;
    for (let iteration = 0; iteration < 24; iteration += 1) {
      const mid = (lo + hi) * 0.5;
      let sideY = 0;
      if (hasKnots) {
        const rawM = (mid + focusY) / rowHeight;
        const m = rawM < 0 ? 0 : rawM > this.masterLines ? this.masterLines : rawM;
        const ix = this.findKnotIndexForMaster(m);
        const m0 = this.knotM[ix - 1]!;
        const m1 = this.knotM[ix]!;
        const dm = m1 - m0;
        const rawT = Math.abs(dm) < 1e-6 ? 0 : (m - m0) / dm;
        const t = rawT < 0 ? 0 : rawT > 1 ? 1 : rawT;
        const s0 = sideKnots[ix - 1]!;
        sideY = (s0 + (sideKnots[ix]! - s0) * t) * rowHeight;
      }
      const base = computeSideBaseY(
        sidePx,
        sideY,
        lastActive,
        mid,
        maxS,
        totalH,
        focusY,
        viewportHeight,
        rowHeight,
      );
      const current = mid > base ? mid - base : 0;
      if (current < targetY) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    return hi;
  }
}

const CHAR_OTHER = 0;
const CHAR_WORD = 1;
const CHAR_WHITESPACE = 2;

const ASCII_CHAR_CLASS = new Uint8Array(128);
for (let c = 48; c <= 57; c += 1) {
  ASCII_CHAR_CLASS[c] = CHAR_WORD;
}
for (let c = 65; c <= 90; c += 1) {
  ASCII_CHAR_CLASS[c] = CHAR_WORD;
}
ASCII_CHAR_CLASS[95] = CHAR_WORD;
for (let c = 97; c <= 122; c += 1) {
  ASCII_CHAR_CLASS[c] = CHAR_WORD;
}
ASCII_CHAR_CLASS[9] = CHAR_WHITESPACE;
ASCII_CHAR_CLASS[10] = CHAR_WHITESPACE;
ASCII_CHAR_CLASS[11] = CHAR_WHITESPACE;
ASCII_CHAR_CLASS[12] = CHAR_WHITESPACE;
ASCII_CHAR_CLASS[13] = CHAR_WHITESPACE;
ASCII_CHAR_CLASS[32] = CHAR_WHITESPACE;

const WORD_CHAR_PATTERN = /[\p{L}\p{N}_]/u;
const WHITESPACE_CHAR_PATTERN = /\s/u;

function charStepAt(text: string, index: number, code: number): number {
  if (code >= 0xd8_00 && code <= 0xdb_ff && index + 1 < text.length) {
    const low = text.charCodeAt(index + 1);
    if (low >= 0xdc_00 && low <= 0xdf_ff) {
      return 2;
    }
  }
  return 1;
}

function classifyNonAsciiChar(text: string, index: number, code: number): number {
  const step = charStepAt(text, index, code);
  const ch = step === 2 ? text.slice(index, index + 2) : text[index]!;
  if (WORD_CHAR_PATTERN.test(ch)) {
    return CHAR_WORD;
  }
  if (WHITESPACE_CHAR_PATTERN.test(ch)) {
    return CHAR_WHITESPACE;
  }
  return CHAR_OTHER;
}

function isAllWhitespace(text: string, start: number, end: number): boolean {
  for (let idx = start; idx < end;) {
    const code = text.charCodeAt(idx);
    if (code < 128) {
      if (ASCII_CHAR_CLASS[code] !== CHAR_WHITESPACE) {
        return false;
      }
      idx += 1;
    } else if (classifyNonAsciiChar(text, idx, code) === CHAR_WHITESPACE) {
      idx += charStepAt(text, idx, code);
    } else {
      return false;
    }
  }
  return true;
}

/**
 * Tokenizes `text` into flat interleaved `[start0, end0, start1, end1, ...]` UTF-16 ranges
 * inside `out`, returning the number of tokens (writing `count * 2` ints).
 * Uses O(1) ASCII charCode classification and falls back to Unicode regex only for `>= 128`.
 */
function tokenizeWordsFlatInto(text: string, out: Int32Array): number {
  const len = text.length;
  let index = 0;
  let outPos = 0;
  while (index < len) {
    const start = index;
    const code = text.charCodeAt(index);
    const cls = code < 128 ? ASCII_CHAR_CLASS[code]! : classifyNonAsciiChar(text, index, code);
    if (cls === CHAR_WORD) {
      index += code < 128 ? 1 : charStepAt(text, index, code);
      while (index < len) {
        const nextCode = text.charCodeAt(index);
        if (nextCode < 128) {
          if (ASCII_CHAR_CLASS[nextCode] !== CHAR_WORD) {
            break;
          }
          index += 1;
        } else if (classifyNonAsciiChar(text, index, nextCode) === CHAR_WORD) {
          index += charStepAt(text, index, nextCode);
        } else {
          break;
        }
      }
      out[outPos] = start;
      out[outPos + 1] = index;
      outPos += 2;
    } else if (cls === CHAR_WHITESPACE) {
      index += code < 128 ? 1 : charStepAt(text, index, code);
      while (index < len) {
        const nextCode = text.charCodeAt(index);
        if (nextCode < 128) {
          if (ASCII_CHAR_CLASS[nextCode] !== CHAR_WHITESPACE) {
            break;
          }
          index += 1;
        } else if (classifyNonAsciiChar(text, index, nextCode) === CHAR_WHITESPACE) {
          index += charStepAt(text, index, nextCode);
        } else {
          break;
        }
      }
      out[outPos] = start;
      out[outPos + 1] = index;
      outPos += 2;
    } else {
      index += code < 128 ? 1 : charStepAt(text, index, code);
      out[outPos] = start;
      out[outPos + 1] = index;
      outPos += 2;
    }
  }
  return outPos >>> 1;
}

function internLineTokensInto(
  text: string,
  tokenToId: Map<string, number>,
  nextIdRef: { value: number },
  buf: Int32Array<ArrayBuffer>,
  startPos: number,
): { buf: Int32Array<ArrayBuffer>; endPos: number } {
  const len = text.length;
  let index = 0;
  let pos = startPos;
  let out = buf;
  while (index < len) {
    const start = index;
    const code = text.charCodeAt(index);
    const cls = code < 128 ? ASCII_CHAR_CLASS[code]! : classifyNonAsciiChar(text, index, code);
    if (cls === CHAR_WHITESPACE) {
      index += code < 128 ? 1 : charStepAt(text, index, code);
      while (index < len) {
        const nextCode = text.charCodeAt(index);
        if (nextCode < 128) {
          if (ASCII_CHAR_CLASS[nextCode] !== CHAR_WHITESPACE) {
            break;
          }
          index += 1;
        } else if (classifyNonAsciiChar(text, index, nextCode) === CHAR_WHITESPACE) {
          index += charStepAt(text, index, nextCode);
        } else {
          break;
        }
      }
      continue;
    }
    if (cls === CHAR_WORD) {
      index += code < 128 ? 1 : charStepAt(text, index, code);
      while (index < len) {
        const nextCode = text.charCodeAt(index);
        if (nextCode < 128) {
          if (ASCII_CHAR_CLASS[nextCode] !== CHAR_WORD) {
            break;
          }
          index += 1;
        } else if (classifyNonAsciiChar(text, index, nextCode) === CHAR_WORD) {
          index += charStepAt(text, index, nextCode);
        } else {
          break;
        }
      }
    } else {
      index += code < 128 ? 1 : charStepAt(text, index, code);
    }

    const slice = text.slice(start, index);
    let id = tokenToId.get(slice);
    if (id === undefined) {
      id = nextIdRef.value;
      nextIdRef.value = id + 1;
      tokenToId.set(slice, id);
    }
    if (pos >= out.length) {
      const grown = new Int32Array(out.length * 2);
      grown.set(out);
      out = grown;
    }
    out[pos] = id;
    pos += 1;
  }
  if (pos - startPos > 1) {
    out.subarray(startPos, pos).sort();
  }
  return { buf: out, endPos: pos };
}

function sortedIdSimilarity(
  leftBuf: Int32Array,
  lStart: number,
  lEnd: number,
  rightBuf: Int32Array,
  rStart: number,
  rEnd: number,
): number {
  const lenA = lEnd - lStart;
  const lenB = rEnd - rStart;
  if (lenA === 0 && lenB === 0) {
    return 1;
  }
  if (lenA === 0 || lenB === 0) {
    return 0;
  }
  let common = 0;
  let ia = lStart;
  let ib = rStart;
  while (ia < lEnd && ib < rEnd) {
    const ta = leftBuf[ia]!;
    const tb = rightBuf[ib]!;
    if (ta === tb) {
      common += 1;
      ia += 1;
      ib += 1;
    } else if (ta < tb) {
      ia += 1;
    } else {
      ib += 1;
    }
  }
  return (2 * common) / (lenA + lenB);
}

const pairByPosition = (m: number, n: number) =>
  (m === 1 && n === 1) || m * n > MAX_LINE_PAIR_MATRIX;

let pairScoresScratch = new Float32Array(MAX_LINE_PAIR_MATRIX);
let pairDpScratch = new Float32Array((MAX_LINE_PAIR_MATRIX + 1) * 2);
let pairLeftIdsScratch = new Int32Array(2048);
let pairRightIdsScratch = new Int32Array(2048);
let pairLeftOffsetsScratch = new Int32Array(MAX_LINE_PAIR_MATRIX + 2);
let pairRightOffsetsScratch = new Int32Array(MAX_LINE_PAIR_MATRIX + 2);

/**
 * Order-preserving line pairing inside a `Modified` hunk using maximum-weight
 * monotonic matching over sorted non-whitespace word tokens.
 */
export function pairModifiedHunkLines(
  leftTexts: ReadonlyArray<string>,
  rightTexts: ReadonlyArray<string>,
): Array<readonly [number, number]> {
  const m = leftTexts.length;
  const n = rightTexts.length;
  if (m === 0 || n === 0) {
    return [];
  }
  if (pairByPosition(m, n)) {
    const count = m < n ? m : n;
    const pairs = new Array<readonly [number, number]>(count);
    for (let index = 0; index < count; index += 1) {
      pairs[index] = [index, index];
    }
    return pairs;
  }

  if (pairLeftOffsetsScratch.length < m + 1) {
    pairLeftOffsetsScratch = new Int32Array(m + 1);
  }
  if (pairRightOffsetsScratch.length < n + 1) {
    pairRightOffsetsScratch = new Int32Array(n + 1);
  }
  const leftOffsets = pairLeftOffsetsScratch;
  const rightOffsets = pairRightOffsetsScratch;

  const tokenToId = new Map<string, number>();
  const nextIdRef = { value: 0 };

  let leftPos = 0;
  leftOffsets[0] = 0;
  for (let i = 0; i < m; i += 1) {
    const res = internLineTokensInto(
      leftTexts[i]!,
      tokenToId,
      nextIdRef,
      pairLeftIdsScratch,
      leftPos,
    );
    pairLeftIdsScratch = res.buf;
    leftPos = res.endPos;
    leftOffsets[i + 1] = leftPos;
  }

  let rightPos = 0;
  rightOffsets[0] = 0;
  for (let j = 0; j < n; j += 1) {
    const res = internLineTokensInto(
      rightTexts[j]!,
      tokenToId,
      nextIdRef,
      pairRightIdsScratch,
      rightPos,
    );
    pairRightIdsScratch = res.buf;
    rightPos = res.endPos;
    rightOffsets[j + 1] = rightPos;
  }

  const leftIds = pairLeftIdsScratch;
  const rightIds = pairRightIdsScratch;

  const scoreCount = m * n;
  if (pairScoresScratch.length < scoreCount) {
    pairScoresScratch = new Float32Array(scoreCount);
  }
  const scores = pairScoresScratch;
  scores.fill(0, 0, scoreCount);

  for (let i = 0; i < m; i += 1) {
    const rowOffset = i * n;
    const lText = leftTexts[i]!;
    const lStart = leftOffsets[i]!;
    const lEnd = leftOffsets[i + 1]!;
    const lenA = lEnd - lStart;
    for (let j = 0; j < n; j += 1) {
      if (lText === rightTexts[j]) {
        scores[rowOffset + j] = 1;
        continue;
      }
      const rStart = rightOffsets[j]!;
      const rEnd = rightOffsets[j + 1]!;
      const lenB = rEnd - rStart;
      const totalLen = lenA + lenB;
      if (totalLen > 0) {
        const minLen = lenA < lenB ? lenA : lenB;
        if ((2 * minLen) / totalLen < MIN_LINE_PAIR_SIMILARITY) {
          continue;
        }
      }
      const sim = sortedIdSimilarity(leftIds, lStart, lEnd, rightIds, rStart, rEnd);
      if (sim >= MIN_LINE_PAIR_SIMILARITY) {
        scores[rowOffset + j] = sim;
      }
    }
  }

  const stride = n + 1;
  const dpSize = (m + 1) * stride;
  if (pairDpScratch.length < dpSize) {
    pairDpScratch = new Float32Array(dpSize);
  }
  const dp = pairDpScratch;
  dp.fill(0, m * stride, dpSize);
  for (let i = 0; i < m; i += 1) {
    dp[i * stride + n] = 0;
  }

  for (let i = m - 1; i >= 0; i -= 1) {
    const scoreRow = i * n;
    const dpRow = i * stride;
    const dpNext = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j -= 1) {
      const down = dp[dpNext + j]!;
      const right = dp[dpRow + j + 1]!;
      let best = down >= right ? down : right;
      const sc = scores[scoreRow + j]!;
      if (sc > 0) {
        const diag = sc + dp[dpNext + j + 1]!;
        if (diag > best) {
          best = diag;
        }
      }
      dp[dpRow + j] = best;
    }
  }

  const pairs: Array<readonly [number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    const sc = scores[i * n + j]!;
    const dpCur = dp[i * stride + j]!;
    const dpDown = dp[(i + 1) * stride + j]!;
    const dpRight = dp[i * stride + j + 1]!;
    const dpDiag = dp[(i + 1) * stride + j + 1]!;
    if (sc > 0 && Math.abs(dpCur - (sc + dpDiag)) < 1e-5) {
      pairs.push([i, j]);
      i += 1;
      j += 1;
    } else if (dpDown >= dpRight) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return pairs;
}

function regionsEqual(
  a: string,
  aStart: number,
  aEnd: number,
  b: string,
  bStart: number,
  bEnd: number,
): boolean {
  const len = aEnd - aStart;
  if (len !== bEnd - bStart) {
    return false;
  }
  for (let offset = 0; offset < len; offset += 1) {
    if (a.charCodeAt(aStart + offset) !== b.charCodeAt(bStart + offset)) {
      return false;
    }
  }
  return true;
}

function pushInlineRun(
  runs: Array<[number, number]>,
  start: number,
  end: number,
  text: string,
): void {
  const last = runs.length > 0 ? runs.at(-1) : undefined;
  if (last && (last[1] === start || isAllWhitespace(text, last[1], start))) {
    last[1] = end;
    return;
  }
  runs.push([start, end]);
}

const inlineOldTokensScratch = new Int32Array(INLINE_MAX_LINE_LENGTH * 2);
const inlineNewTokensScratch = new Int32Array(INLINE_MAX_LINE_LENGTH * 2);
let inlineDpScratch = new Uint16Array(4096);
let inlineOldMatchedScratch = new Uint8Array(1024);
let inlineNewMatchedScratch = new Uint8Array(1024);
let inlineOldIdsScratch = new Int32Array(1024);
let inlineNewIdsScratch = new Int32Array(1024);

/**
 * Computes changed UTF-16 character ranges on `(oldText, newText)` using word-level LCS,
 * stripping common prefix/suffix tokens and merging adjacent changes across whitespace.
 */
export function computeInlineChangedRuns(
  oldText: string,
  newText: string,
): {
  newRuns: ReadonlyArray<readonly [number, number]>;
  oldRuns: ReadonlyArray<readonly [number, number]>;
} {
  const oldLen = oldText.length;
  const newLen = newText.length;
  if (
    oldLen === 0 ||
    newLen === 0 ||
    oldText === newText ||
    oldLen > INLINE_MAX_LINE_LENGTH ||
    newLen > INLINE_MAX_LINE_LENGTH
  ) {
    return EMPTY_INLINE_RESULT;
  }

  const oldTokens = inlineOldTokensScratch;
  const newTokens = inlineNewTokensScratch;
  const oldCount = tokenizeWordsFlatInto(oldText, oldTokens);
  const newCount = tokenizeWordsFlatInto(newText, newTokens);
  if (oldCount === 0 || newCount === 0) {
    return EMPTY_INLINE_RESULT;
  }

  let prefix = 0;
  let commonChars = 0;
  while (prefix < oldCount && prefix < newCount) {
    const oIdx = prefix << 1;
    const os = oldTokens[oIdx]!;
    const oe = oldTokens[oIdx + 1]!;
    const ns = newTokens[oIdx]!;
    const ne = newTokens[oIdx + 1]!;
    if (!regionsEqual(oldText, os, oe, newText, ns, ne)) {
      break;
    }
    commonChars += oe - os;
    prefix += 1;
  }

  let suffix = 0;
  while (suffix + prefix < oldCount && suffix + prefix < newCount) {
    const oIdx = (oldCount - 1 - suffix) << 1;
    const nIdx = (newCount - 1 - suffix) << 1;
    const os = oldTokens[oIdx]!;
    const oe = oldTokens[oIdx + 1]!;
    const ns = newTokens[nIdx]!;
    const ne = newTokens[nIdx + 1]!;
    if (!regionsEqual(oldText, os, oe, newText, ns, ne)) {
      break;
    }
    commonChars += oe - os;
    suffix += 1;
  }

  const m = oldCount - prefix - suffix;
  const n = newCount - prefix - suffix;
  const totalChars = oldLen + newLen;

  // Fast path: pure middle insertion, pure middle deletion, or single-token swap (already known unequal).
  if (m === 0 || n === 0 || (m === 1 && n === 1)) {
    const ratio = totalChars === 0 ? 1 : (2 * commonChars) / totalChars;
    if (ratio < MIN_INLINE_SIMILARITY) {
      return EMPTY_INLINE_RESULT;
    }
    const oldRuns: ReadonlyArray<readonly [number, number]> =
      m > 0
        ? [[oldTokens[prefix << 1]!, oldTokens[((prefix + m) << 1) - 1]!]]
        : EMPTY_INLINE_RANGES;
    const newRuns: ReadonlyArray<readonly [number, number]> =
      n > 0
        ? [[newTokens[prefix << 1]!, newTokens[((prefix + n) << 1) - 1]!]]
        : EMPTY_INLINE_RANGES;
    return { newRuns, oldRuns };
  }

  // Exact upper-bound similarity bailout before allocating or running O(m*n) LCS DP.
  const midOldChars = oldTokens[((prefix + m) << 1) - 1]! - oldTokens[prefix << 1]!;
  const midNewChars = newTokens[((prefix + n) << 1) - 1]! - newTokens[prefix << 1]!;
  const maxPossibleCommon = commonChars + (midOldChars < midNewChars ? midOldChars : midNewChars);
  if (totalChars > 0 && (2 * maxPossibleCommon) / totalChars < MIN_INLINE_SIMILARITY) {
    return EMPTY_INLINE_RESULT;
  }

  if (inlineOldMatchedScratch.length < m) {
    inlineOldMatchedScratch = new Uint8Array(m);
  }
  if (inlineNewMatchedScratch.length < n) {
    inlineNewMatchedScratch = new Uint8Array(n);
  }
  const oldMatched = inlineOldMatchedScratch;
  const newMatched = inlineNewMatchedScratch;
  oldMatched.fill(0, 0, m);
  newMatched.fill(0, 0, n);

  if (m * n <= 200_000 && Math.min(m, n) < 65_535) {
    const stride = n + 1;
    const dpSize = (m + 1) * stride;
    if (inlineDpScratch.length < dpSize) {
      inlineDpScratch = new Uint16Array(dpSize);
    }
    const dp = inlineDpScratch;

    if (m * n > 400) {
      if (inlineOldIdsScratch.length < m) {
        inlineOldIdsScratch = new Int32Array(m);
      }
      if (inlineNewIdsScratch.length < n) {
        inlineNewIdsScratch = new Int32Array(n);
      }
      const oldIds = inlineOldIdsScratch;
      const newIds = inlineNewIdsScratch;
      const tokenToId = new Map<string, number>();
      let nextId = 0;

      for (let i = 0; i < m; i += 1) {
        const oIdx = (prefix + i) << 1;
        const tok = oldText.slice(oldTokens[oIdx]!, oldTokens[oIdx + 1]!);
        let id = tokenToId.get(tok);
        if (id === undefined) {
          id = nextId;
          nextId += 1;
          tokenToId.set(tok, id);
        }
        oldIds[i] = id;
      }

      let hasOverlap = false;
      for (let j = 0; j < n; j += 1) {
        const nIdx = (prefix + j) << 1;
        const tok = newText.slice(newTokens[nIdx]!, newTokens[nIdx + 1]!);
        const id = tokenToId.get(tok);
        if (id !== undefined) {
          newIds[j] = id;
          hasOverlap = true;
        } else {
          newIds[j] = -1;
        }
      }

      if (hasOverlap) {
        dp.fill(0, m * stride, dpSize);
        for (let i = 0; i < m; i += 1) {
          dp[i * stride + n] = 0;
        }
        for (let i = m - 1; i >= 0; i -= 1) {
          const oid = oldIds[i]!;
          const row = i * stride;
          const nextRow = (i + 1) * stride;
          for (let j = n - 1; j >= 0; j -= 1) {
            if (oid === newIds[j]!) {
              dp[row + j] = dp[nextRow + j + 1]! + 1;
            } else {
              const down = dp[nextRow + j]!;
              const right = dp[row + j + 1]!;
              dp[row + j] = down >= right ? down : right;
            }
          }
        }

        let i = 0;
        let j = 0;
        while (i < m && j < n) {
          if (oldIds[i] === newIds[j]) {
            oldMatched[i] = 1;
            newMatched[j] = 1;
            const oIdx = (prefix + i) << 1;
            commonChars += oldTokens[oIdx + 1]! - oldTokens[oIdx]!;
            i += 1;
            j += 1;
          } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
            i += 1;
          } else {
            j += 1;
          }
        }
      }
    } else {
      const midOldStrings = new Array<string>(m);
      for (let i = 0; i < m; i += 1) {
        const oIdx = (prefix + i) << 1;
        midOldStrings[i] = oldText.slice(oldTokens[oIdx]!, oldTokens[oIdx + 1]!);
      }
      const midNewStrings = new Array<string>(n);
      for (let j = 0; j < n; j += 1) {
        const nIdx = (prefix + j) << 1;
        midNewStrings[j] = newText.slice(newTokens[nIdx]!, newTokens[nIdx + 1]!);
      }

      dp.fill(0, m * stride, dpSize);
      for (let i = 0; i < m; i += 1) {
        dp[i * stride + n] = 0;
      }

      for (let i = m - 1; i >= 0; i -= 1) {
        const os = midOldStrings[i]!;
        const row = i * stride;
        const nextRow = (i + 1) * stride;
        for (let j = n - 1; j >= 0; j -= 1) {
          if (os === midNewStrings[j]!) {
            dp[row + j] = dp[nextRow + j + 1]! + 1;
          } else {
            const down = dp[nextRow + j]!;
            const right = dp[row + j + 1]!;
            dp[row + j] = down >= right ? down : right;
          }
        }
      }

      let i = 0;
      let j = 0;
      while (i < m && j < n) {
        if (midOldStrings[i] === midNewStrings[j]) {
          oldMatched[i] = 1;
          newMatched[j] = 1;
          commonChars += midOldStrings[i]!.length;
          i += 1;
          j += 1;
        } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
          i += 1;
        } else {
          j += 1;
        }
      }
    }
  }

  const ratio = totalChars === 0 ? 1 : (2 * commonChars) / totalChars;
  if (ratio < MIN_INLINE_SIMILARITY) {
    return EMPTY_INLINE_RESULT;
  }

  const oldRuns: Array<[number, number]> = [];
  for (let idx = 0; idx < m; idx += 1) {
    if (!oldMatched[idx]) {
      const oIdx = (prefix + idx) << 1;
      pushInlineRun(oldRuns, oldTokens[oIdx]!, oldTokens[oIdx + 1]!, oldText);
    }
  }

  const newRuns: Array<[number, number]> = [];
  for (let idx = 0; idx < n; idx += 1) {
    if (!newMatched[idx]) {
      const nIdx = (prefix + idx) << 1;
      pushInlineRun(newRuns, newTokens[nIdx]!, newTokens[nIdx + 1]!, newText);
    }
  }

  return { newRuns, oldRuns };
}

function stripLineEnding(line: string): string {
  const len = line.length;
  if (len === 0) {
    return line;
  }
  if (line.charCodeAt(len - 1) === 10) {
    return len >= 2 && line.charCodeAt(len - 2) === 13
      ? line.slice(0, len - 2)
      : line.slice(0, len - 1);
  }
  return line;
}

const getHunkSideStartBoundary = (start: number, count: number) => start - (count === 0 ? 0 : 1);

const getHunkSideEndBoundary = (start: number, count: number) =>
  getHunkSideStartBoundary(start, count) + count;

type ResolvedExpandedRegion = {
  collapsedLines: number;
  fromEnd: number;
  fromStart: number;
  rangeSize: number;
  renderAll: boolean;
};

function resolveLeadingRegion(
  fileDiff: FileDiffMetadata,
  hunk: Hunk,
  hunkIndex: number,
  expandedHunks: ReadonlyMap<number, HunkExpansionRegion>,
  expandUnchanged: boolean,
  collapsedContextThreshold: number,
): ResolvedExpandedRegion {
  const rangeSize = hunk.collapsedBefore > 0 ? hunk.collapsedBefore : 0;
  if (rangeSize === 0 || fileDiff.isPartial) {
    return {
      collapsedLines: rangeSize,
      fromEnd: 0,
      fromStart: 0,
      rangeSize,
      renderAll: false,
    };
  }
  if (expandUnchanged || rangeSize <= collapsedContextThreshold) {
    return {
      collapsedLines: 0,
      fromEnd: 0,
      fromStart: rangeSize,
      rangeSize,
      renderAll: true,
    };
  }
  const region = expandedHunks.size > 0 ? expandedHunks.get(hunkIndex) : undefined;
  const fromStart = clamp(region?.fromStart ?? 0, 0, rangeSize);
  const fromEnd = clamp(region?.fromEnd ?? 0, 0, rangeSize);
  const expandedCount = fromStart + fromEnd;
  const renderAll = expandedCount >= rangeSize;
  return {
    collapsedLines: renderAll ? 0 : rangeSize - expandedCount,
    fromEnd: renderAll ? 0 : fromEnd,
    fromStart: renderAll ? rangeSize : fromStart,
    rangeSize,
    renderAll,
  };
}

function resolveTrailingRegion(
  fileDiff: FileDiffMetadata,
  expandedHunks: ReadonlyMap<number, HunkExpansionRegion>,
  expandUnchanged: boolean,
  collapsedContextThreshold: number,
): ResolvedExpandedRegion | null {
  const hunksLen = fileDiff.hunks.length;
  if (
    hunksLen === 0 ||
    fileDiff.isPartial ||
    fileDiff.additionLines.length === 0 ||
    fileDiff.deletionLines.length === 0
  ) {
    return null;
  }
  const lastHunk = fileDiff.hunks[hunksLen - 1]!;
  const additionRemaining =
    fileDiff.additionLines.length -
    getHunkSideEndBoundary(lastHunk.additionStart, lastHunk.additionCount);
  const deletionRemaining =
    fileDiff.deletionLines.length -
    getHunkSideEndBoundary(lastHunk.deletionStart, lastHunk.deletionCount);
  if (additionRemaining <= 0 || deletionRemaining <= 0) {
    return null;
  }
  const rangeSize = additionRemaining < deletionRemaining ? additionRemaining : deletionRemaining;
  if (expandUnchanged || rangeSize <= collapsedContextThreshold) {
    return {
      collapsedLines: 0,
      fromEnd: 0,
      fromStart: rangeSize,
      rangeSize,
      renderAll: true,
    };
  }
  const region = expandedHunks.size > 0 ? expandedHunks.get(hunksLen) : undefined;
  const fromStart = clamp(region?.fromStart ?? 0, 0, rangeSize);
  const renderAll = fromStart >= rangeSize;
  return {
    collapsedLines: renderAll ? 0 : rangeSize - fromStart,
    fromEnd: 0,
    fromStart: renderAll ? rangeSize : fromStart,
    rangeSize,
    renderAll,
  };
}

type LazyModifiedHunkState = {
  leftCache: Array<ReadonlyArray<readonly [number, number]> | undefined>;
  leftPairOfRight: Int32Array | null;
  leftTexts: ReadonlyArray<string>;
  rightCache: Array<ReadonlyArray<readonly [number, number]> | undefined>;
  rightPairOfLeft: Int32Array | null;
  rightTexts: ReadonlyArray<string>;
};

function ensureModifiedHunkPairs(state: LazyModifiedHunkState): void {
  if (state.rightPairOfLeft !== null) {
    return;
  }
  const leftLen = state.leftTexts.length;
  const rightLen = state.rightTexts.length;
  const rightPairOfLeft = new Int32Array(leftLen);
  rightPairOfLeft.fill(-1);
  const leftPairOfRight = new Int32Array(rightLen);
  leftPairOfRight.fill(-1);

  const pairs = pairModifiedHunkLines(state.leftTexts, state.rightTexts);
  for (let idx = 0; idx < pairs.length; idx += 1) {
    const pair = pairs[idx]!;
    rightPairOfLeft[pair[0]] = pair[1];
    leftPairOfRight[pair[1]] = pair[0];
  }
  state.rightPairOfLeft = rightPairOfLeft;
  state.leftPairOfRight = leftPairOfRight;
}

function getLazyInlineRanges(
  state: LazyModifiedHunkState,
  offset: number,
  isLeft: boolean,
): ReadonlyArray<readonly [number, number]> {
  const cache = isLeft ? state.leftCache : state.rightCache;
  const cached = cache[offset];
  if (cached !== undefined) {
    return cached;
  }

  // Large hunks use positional pairing. Resolve just this pair without building
  // a tuple for every off-screen line and then copying it into two index arrays.
  let li = offset;
  let ri = offset;
  if (!pairByPosition(state.leftTexts.length, state.rightTexts.length)) {
    ensureModifiedHunkPairs(state);
    if (isLeft) {
      ri = state.rightPairOfLeft![li]!;
    } else {
      li = state.leftPairOfRight![ri]!;
    }
  }
  if (li < 0 || ri < 0 || li >= state.leftTexts.length || ri >= state.rightTexts.length) {
    cache[offset] = EMPTY_INLINE_RANGES;
    return EMPTY_INLINE_RANGES;
  }
  const { newRuns, oldRuns } = computeInlineChangedRuns(
    state.leftTexts[li]!,
    state.rightTexts[ri]!,
  );
  state.leftCache[li] = oldRuns.length > 0 ? oldRuns : EMPTY_INLINE_RANGES;
  state.rightCache[ri] = newRuns.length > 0 ? newRuns : EMPTY_INLINE_RANGES;
  return cache[offset]!;
}

// Share a single getter across all modified rows, including unrelated hunks.
// Keep it enumerable on the row so spreading a row still includes its changes.
class ModifiedLine implements BlockLineRow {
  readonly changeKind = 'modified';
  groupEnd = false;
  groupStart = false;
  declare readonly inlineChangedRanges: BlockLineRow['inlineChangedRanges'];
  readonly lineIndex: number;
  readonly lineNumber: number;
  readonly noNewlineAtEnd: boolean;
  readonly text: string;
  readonly type = 'line';

  readonly #getRanges: (index: number) => BlockLineRow['inlineChangedRanges'];
  static readonly #ranges = {
    configurable: true,
    enumerable: true,
    get(this: ModifiedLine) {
      return this.#getRanges(this.lineIndex);
    },
  };

  constructor(
    lineIndex: number,
    lineNumber: number,
    noNewlineAtEnd: boolean,
    text: string,
    getRanges: (index: number) => BlockLineRow['inlineChangedRanges'],
  ) {
    this.lineIndex = lineIndex;
    this.lineNumber = lineNumber;
    this.noNewlineAtEnd = noNewlineAtEnd;
    this.text = text;
    this.#getRanges = getRanges;
    Object.defineProperty(this, 'inlineChangedRanges', ModifiedLine.#ranges);
  }
}

function createChangeRows(
  kind: ChangeKind,
  texts: ReadonlyArray<string>,
  lineIndexStart: number,
  lineNumberStart: number,
  noNewlineLast: boolean,
  state: LazyModifiedHunkState | null,
  isLeft: boolean,
): Array<BlockLineRow> {
  const ranges =
    state && ((index: number) => getLazyInlineRanges(state, index - lineIndexStart, isLeft));
  const rows = new Array<BlockLineRow>(texts.length);
  for (let offset = 0; offset < texts.length; offset++) {
    const lineIndex = lineIndexStart + offset;
    const lineNumber = lineNumberStart + offset;
    const noNewlineAtEnd = noNewlineLast && offset === texts.length - 1;
    const text = texts[offset]!;
    rows[offset] = ranges
      ? new ModifiedLine(lineIndex, lineNumber, noNewlineAtEnd, text, ranges)
      : {
          changeKind: kind,
          groupEnd: false,
          groupStart: false,
          inlineChangedRanges: EMPTY_INLINE_RANGES,
          lineIndex,
          lineNumber,
          noNewlineAtEnd,
          text,
          type: 'line',
        };
  }
  return rows;
}

class ConnectedBlockBuilder {
  foldConnectors: Array<readonly [number, number]> = [];
  groups: Array<BlockChangeGroup> = [];
  leftRows: Array<BlockSideRow> = [];
  maxLineLength = 0;
  rightRows: Array<BlockSideRow> = [];

  get isEmpty(): boolean {
    return this.leftRows.length === 0 && this.rightRows.length === 0;
  }

  pushContextPair(
    deletionLineIndex: number,
    deletionLineNumber: number,
    deletionText: string,
    deletionNoEOFCR: boolean,
    additionLineIndex: number,
    additionLineNumber: number,
    additionText: string,
    additionNoEOFCR: boolean,
  ): void {
    this.maxLineLength = Math.max(this.maxLineLength, deletionText.length, additionText.length);
    this.leftRows.push({
      changeKind: null,
      groupEnd: false,
      groupStart: false,
      inlineChangedRanges: EMPTY_INLINE_RANGES,
      lineIndex: deletionLineIndex,
      lineNumber: deletionLineNumber,
      noNewlineAtEnd: deletionNoEOFCR,
      text: deletionText,
      type: 'line',
    });
    this.rightRows.push({
      changeKind: null,
      groupEnd: false,
      groupStart: false,
      inlineChangedRanges: EMPTY_INLINE_RANGES,
      lineIndex: additionLineIndex,
      lineNumber: additionLineNumber,
      noNewlineAtEnd: additionNoEOFCR,
      text: additionText,
      type: 'line',
    });
  }

  pushFold(row: BlockFoldRow): void {
    const leftRowIx = this.leftRows.length;
    const rightRowIx = this.rightRows.length;
    this.leftRows.push(row);
    this.rightRows.push(row);
    this.foldConnectors.push([leftRowIx, rightRowIx]);
  }

  pushDirectSingleSideGroup(
    kind: 'added' | 'deleted',
    hunkIndex: number,
    sourceLines: ReadonlyArray<string>,
    lineIndexStart: number,
    lineNumberStart: number,
    count: number,
    noEOFCRLast: boolean,
  ): void {
    if (count === 0) {
      return;
    }
    const leftStart = this.leftRows.length;
    const rightStart = this.rightRows.length;
    const target = kind === 'added' ? this.rightRows : this.leftRows;
    const lastOffset = count - 1;

    for (let offset = 0; offset < count; offset += 1) {
      const text = stripLineEnding(sourceLines[lineIndexStart + offset] ?? '');
      this.maxLineLength = Math.max(this.maxLineLength, text.length);
      target.push({
        changeKind: kind,
        groupEnd: offset === lastOffset,
        groupStart: offset === 0,
        inlineChangedRanges: EMPTY_INLINE_RANGES,
        lineIndex: lineIndexStart + offset,
        lineNumber: lineNumberStart + offset,
        noNewlineAtEnd: noEOFCRLast && offset === lastOffset,
        text,
        type: 'line',
      });
    }

    this.groups.push({
      hunkIndex,
      kind,
      leftEnd: this.leftRows.length,
      leftStart,
      rightEnd: this.rightRows.length,
      rightStart,
    });
  }

  pushChangeGroup(
    kind: ChangeKind,
    hunkIndex: number,
    leftLines: ReadonlyArray<BlockLineRow>,
    rightLines: ReadonlyArray<BlockLineRow>,
  ): void {
    const leftLen = leftLines.length;
    const rightLen = rightLines.length;
    if (leftLen === 0 && rightLen === 0) {
      return;
    }
    const leftStart = this.leftRows.length;
    const leftLast = leftLen - 1;
    for (let idx = 0; idx < leftLen; idx += 1) {
      const line = leftLines[idx]!;
      this.maxLineLength = Math.max(this.maxLineLength, line.text.length);
      line.groupStart = idx === 0;
      line.groupEnd = idx === leftLast;
      this.leftRows.push(line);
    }
    const leftEnd = this.leftRows.length;

    const rightStart = this.rightRows.length;
    const rightLast = rightLen - 1;
    for (let idx = 0; idx < rightLen; idx += 1) {
      const line = rightLines[idx]!;
      this.maxLineLength = Math.max(this.maxLineLength, line.text.length);
      line.groupStart = idx === 0;
      line.groupEnd = idx === rightLast;
      this.rightRows.push(line);
    }
    const rightEnd = this.rightRows.length;

    this.groups.push({
      hunkIndex,
      kind,
      leftEnd,
      leftStart,
      rightEnd,
      rightStart,
    });
  }

  finish(id: string): ConnectedBlock | null {
    if (this.isEmpty) {
      return null;
    }
    const block: ConnectedBlock = {
      curve: AnchorCurve.build(this.leftRows.length, this.rightRows.length, this.groups),
      foldConnectors: this.foldConnectors,
      groups: this.groups,
      id,
      leftRows: this.leftRows,
      rightRows: this.rightRows,
    };
    this.leftRows = [];
    this.rightRows = [];
    this.groups = [];
    this.foldConnectors = [];
    return block;
  }
}

type CachedDocumentEntry = {
  additionLines: ReadonlyArray<string>;
  additionLinesLength: number;
  annotations: ReadonlyArray<unknown>;
  cacheKey: string | undefined;
  canHydrateContext: boolean;
  collapsedContextThreshold: number;
  deletionLines: ReadonlyArray<string>;
  deletionLinesLength: number;
  document: ConnectedDiffDocument<unknown>;
  expandedHunksKey: string;
  expandUnchanged: boolean;
  hunks: ReadonlyArray<Hunk>;
  hunksLength: number;
  isPartial: boolean;
};

const MAX_DOCUMENT_CACHE_ENTRIES_PER_FILE = 8;
const connectedDiffDocumentCache = new WeakMap<FileDiffMetadata, Array<CachedDocumentEntry>>();
const contextDeletionMapCache = new WeakMap<ConnectedBlock, ReadonlyMap<number, number>>();

function serializeExpandedHunks(expandedHunks: ReadonlyMap<number, HunkExpansionRegion>): string {
  if (expandedHunks.size === 0) {
    return '';
  }
  if (expandedHunks.size === 1) {
    for (const [hunkIndex, region] of expandedHunks) {
      return `${hunkIndex}:${region.fromStart}:${region.fromEnd}`;
    }
  }
  const parts: Array<string> = [];
  for (const [hunkIndex, region] of expandedHunks) {
    parts.push(`${hunkIndex}:${region.fromStart}:${region.fromEnd}`);
  }
  parts.sort();
  return parts.join(',');
}

function annotationsMatch(
  cached: ReadonlyArray<unknown>,
  incoming: ReadonlyArray<unknown>,
): boolean {
  const len = incoming.length;
  if (cached.length !== len) {
    return false;
  }
  if (len === 0 || cached === incoming) {
    return true;
  }
  for (let idx = 0; idx < len; idx += 1) {
    if (cached[idx] !== incoming[idx]) {
      return false;
    }
  }
  return true;
}

function lookupCachedDocument<T>(
  fileDiff: FileDiffMetadata,
  annotations: ReadonlyArray<DiffLineAnnotation<T>>,
  effectiveCanHydrate: boolean,
  collapsedContextThreshold: number,
  expandedHunksKey: string,
  expandUnchanged: boolean,
): ConnectedDiffDocument<T> | null {
  const entries = connectedDiffDocumentCache.get(fileDiff);
  if (!entries) {
    return null;
  }
  for (let idx = 0; idx < entries.length; idx += 1) {
    const entry = entries[idx]!;
    if (
      entry.isPartial === fileDiff.isPartial &&
      entry.hunks === fileDiff.hunks &&
      entry.hunksLength === fileDiff.hunks.length &&
      entry.additionLines === fileDiff.additionLines &&
      entry.additionLinesLength === fileDiff.additionLines.length &&
      entry.deletionLines === fileDiff.deletionLines &&
      entry.deletionLinesLength === fileDiff.deletionLines.length &&
      entry.cacheKey === fileDiff.cacheKey &&
      entry.canHydrateContext === effectiveCanHydrate &&
      entry.collapsedContextThreshold === collapsedContextThreshold &&
      entry.expandUnchanged === expandUnchanged &&
      entry.expandedHunksKey === expandedHunksKey &&
      annotationsMatch(entry.annotations, annotations)
    ) {
      if (idx > 0) {
        entries.splice(idx, 1);
        entries.unshift(entry);
      }
      return entry.document as ConnectedDiffDocument<T>;
    }
  }
  return null;
}

function storeCachedDocument<T>(
  fileDiff: FileDiffMetadata,
  annotations: ReadonlyArray<DiffLineAnnotation<T>>,
  effectiveCanHydrate: boolean,
  collapsedContextThreshold: number,
  expandedHunksKey: string,
  expandUnchanged: boolean,
  document: ConnectedDiffDocument<T>,
): void {
  const entry: CachedDocumentEntry = {
    additionLines: fileDiff.additionLines,
    additionLinesLength: fileDiff.additionLines.length,
    annotations: annotations.length === 0 ? EMPTY_ANNOTATIONS : [...annotations],
    cacheKey: fileDiff.cacheKey,
    canHydrateContext: effectiveCanHydrate,
    collapsedContextThreshold,
    deletionLines: fileDiff.deletionLines,
    deletionLinesLength: fileDiff.deletionLines.length,
    document: document as ConnectedDiffDocument<unknown>,
    expandedHunksKey,
    expandUnchanged,
    hunks: fileDiff.hunks,
    hunksLength: fileDiff.hunks.length,
    isPartial: fileDiff.isPartial,
  };
  let entries = connectedDiffDocumentCache.get(fileDiff);
  if (!entries) {
    entries = [entry];
    connectedDiffDocumentCache.set(fileDiff, entries);
    return;
  }
  entries.unshift(entry);
  if (entries.length > MAX_DOCUMENT_CACHE_ENTRIES_PER_FILE) {
    entries.length = MAX_DOCUMENT_CACHE_ENTRIES_PER_FILE;
  }
}

export function buildConnectedDiffDocument<T>({
  annotations = EMPTY_ANNOTATIONS as ReadonlyArray<DiffLineAnnotation<T>>,
  canHydrateContext = false,
  collapsedContextThreshold = 12,
  expandedHunks = EMPTY_EXPANDED_HUNKS,
  expandUnchanged = false,
  fileDiff,
}: {
  annotations?: ReadonlyArray<DiffLineAnnotation<T>>;
  canHydrateContext?: boolean;
  collapsedContextThreshold?: number;
  expandedHunks?: ReadonlyMap<number, HunkExpansionRegion>;
  expandUnchanged?: boolean;
  fileDiff: FileDiffMetadata;
}): ConnectedDiffDocument<T> {
  // When `!fileDiff.isPartial`, `canHydrateContext` does not affect the built document.
  // Normalizing lets search scans (`canHydrateContext: false`) share cache hits with card renders.
  const effectiveCanHydrate = fileDiff.isPartial ? canHydrateContext : false;
  const expandedHunksKey = serializeExpandedHunks(expandedHunks);
  const cached = lookupCachedDocument(
    fileDiff,
    annotations,
    effectiveCanHydrate,
    collapsedContextThreshold,
    expandedHunksKey,
    expandUnchanged,
  );
  if (cached) {
    return cached;
  }

  const fileAnnotations: Array<DiffLineAnnotation<T>> = [];
  const deletionAnnotations = new Map<number, Array<DiffLineAnnotation<T>>>();
  const additionAnnotations = new Map<number, Array<DiffLineAnnotation<T>>>();

  for (let idx = 0; idx < annotations.length; idx += 1) {
    const annotation = annotations[idx]!;
    if (annotation.lineNumber <= 0) {
      fileAnnotations.push(annotation);
      continue;
    }
    const bucket = annotation.side === 'deletions' ? deletionAnnotations : additionAnnotations;
    const existing = bucket.get(annotation.lineNumber);
    if (existing) {
      existing.push(annotation);
    } else {
      bucket.set(annotation.lineNumber, [annotation]);
    }
  }
  const hasLineAnnotations = deletionAnnotations.size > 0 || additionAnnotations.size > 0;

  const segments: Array<ConnectedDiffSegment<T>> = [];
  const builder = new ConnectedBlockBuilder();
  let blockCounter = 0;
  let annotationCounter = 0;
  let maxLineNumber = 1;
  let totalAdditions = 0;
  let totalDeletions = 0;

  const trackLineNumber = (lineNumber: number) => {
    if (lineNumber > maxLineNumber) {
      maxLineNumber = lineNumber;
    }
  };

  const flushBlock = () => {
    const block = builder.finish(`block-${blockCounter}`);
    if (!block) {
      return;
    }
    blockCounter += 1;
    segments.push({ block, type: 'block' });
  };

  const emitAnnotations = (items: ReadonlyArray<DiffLineAnnotation<T>>) => {
    if (items.length === 0) {
      return;
    }
    flushBlock();
    segments.push({
      annotations: items,
      id: `ann-${annotationCounter++}`,
      type: 'annotation',
    });
  };

  const emitContextLine = (
    deletionLineIndex: number,
    deletionLineNumber: number,
    additionLineIndex: number,
    additionLineNumber: number,
    deletionNoEOFCR = false,
    additionNoEOFCR = false,
  ) => {
    const deletionText = stripLineEnding(fileDiff.deletionLines[deletionLineIndex] ?? '');
    const additionText = stripLineEnding(fileDiff.additionLines[additionLineIndex] ?? '');
    trackLineNumber(deletionLineNumber);
    trackLineNumber(additionLineNumber);
    builder.pushContextPair(
      deletionLineIndex,
      deletionLineNumber,
      deletionText,
      deletionNoEOFCR,
      additionLineIndex,
      additionLineNumber,
      additionText,
      additionNoEOFCR,
    );

    if (!hasLineAnnotations) {
      return;
    }
    const leftAnns = deletionAnnotations.get(deletionLineNumber);
    const rightAnns = additionAnnotations.get(additionLineNumber);
    if (leftAnns && rightAnns) {
      emitAnnotations([...leftAnns, ...rightAnns]);
    } else if (leftAnns) {
      emitAnnotations(leftAnns);
    } else if (rightAnns) {
      emitAnnotations(rightAnns);
    }
  };

  const hasAnnotationInContextGap = (
    delStartNumber: number,
    addStartNumber: number,
    count: number,
  ): boolean => {
    if (!hasLineAnnotations) {
      return false;
    }
    for (let offset = 0; offset < count; offset += 1) {
      if (
        deletionAnnotations.has(delStartNumber + offset) ||
        additionAnnotations.has(addStartNumber + offset)
      ) {
        return true;
      }
    }
    return false;
  };

  const isExpandableDiff = !fileDiff.isPartial || canHydrateContext;

  if (fileDiff.hunks.length === 0 && !fileDiff.isPartial) {
    const count = Math.min(fileDiff.deletionLines.length, fileDiff.additionLines.length);
    for (let index = 0; index < count; index += 1) {
      emitContextLine(index, index + 1, index, index + 1);
    }
  }

  for (let hunkIndex = 0; hunkIndex < fileDiff.hunks.length; hunkIndex += 1) {
    const hunk = fileDiff.hunks[hunkIndex]!;
    totalAdditions += hunk.additionLines;
    totalDeletions += hunk.deletionLines;

    const deletionBoundary = getHunkSideStartBoundary(hunk.deletionStart, hunk.deletionCount);
    const additionBoundary = getHunkSideStartBoundary(hunk.additionStart, hunk.additionCount);
    let deletionIndexAt =
      !fileDiff.isPartial && hunk.deletionCount === 0 ? deletionBoundary : hunk.deletionLineIndex;
    let additionIndexAt =
      !fileDiff.isPartial && hunk.additionCount === 0 ? additionBoundary : hunk.additionLineIndex;
    let deletionNumberAt = deletionBoundary + 1;
    let additionNumberAt = additionBoundary + 1;

    const leading = resolveLeadingRegion(
      fileDiff,
      hunk,
      hunkIndex,
      expandedHunks,
      expandUnchanged,
      collapsedContextThreshold,
    );

    if (leading.rangeSize > 0) {
      if (fileDiff.isPartial) {
        builder.pushFold({
          collapsedLines: leading.collapsedLines,
          hasSourceAbove: hunkIndex > 0,
          hasSourceBelow: true,
          hunkIndex,
          hunkSpecs: hunk.hunkSpecs,
          isExpandable: isExpandableDiff,
          isFirstHunk: hunkIndex === 0,
          isLastHunk: false,
          isPartial: true,
          type: 'fold',
        });
      } else {
        const gapDelIndexStart = deletionIndexAt - leading.rangeSize;
        const gapAddIndexStart = additionIndexAt - leading.rangeSize;
        const gapDelNumberStart = deletionNumberAt - leading.rangeSize;
        const gapAddNumberStart = additionNumberAt - leading.rangeSize;
        const hiddenStartOffset = leading.fromStart;
        const hiddenCount = leading.collapsedLines;
        const pinnedOpen =
          hiddenCount > 0 &&
          hasAnnotationInContextGap(
            gapDelNumberStart + hiddenStartOffset,
            gapAddNumberStart + hiddenStartOffset,
            hiddenCount,
          );

        if (leading.renderAll || pinnedOpen) {
          for (let offset = 0; offset < leading.rangeSize; offset += 1) {
            emitContextLine(
              gapDelIndexStart + offset,
              gapDelNumberStart + offset,
              gapAddIndexStart + offset,
              gapAddNumberStart + offset,
            );
          }
        } else {
          for (let offset = 0; offset < leading.fromStart; offset += 1) {
            emitContextLine(
              gapDelIndexStart + offset,
              gapDelNumberStart + offset,
              gapAddIndexStart + offset,
              gapAddNumberStart + offset,
            );
          }
          if (leading.collapsedLines > 0) {
            builder.pushFold({
              collapsedLines: leading.collapsedLines,
              hasSourceAbove: hunkIndex > 0 || leading.fromStart > 0,
              hasSourceBelow: true,
              hunkIndex,
              hunkSpecs: hunk.hunkSpecs,
              isExpandable: isExpandableDiff,
              isFirstHunk: hunkIndex === 0 && leading.fromStart === 0,
              isLastHunk: false,
              isPartial: false,
              type: 'fold',
            });
          }
          for (
            let offset = leading.rangeSize - leading.fromEnd;
            offset < leading.rangeSize;
            offset += 1
          ) {
            emitContextLine(
              gapDelIndexStart + offset,
              gapDelNumberStart + offset,
              gapAddIndexStart + offset,
              gapAddNumberStart + offset,
            );
          }
        }
      }
    }

    for (let contentIndex = 0; contentIndex < hunk.hunkContent.length; contentIndex += 1) {
      const content = hunk.hunkContent[contentIndex]!;
      const isLastContent = contentIndex === hunk.hunkContent.length - 1;

      if (content.type === 'context') {
        for (let offset = 0; offset < content.lines; offset += 1) {
          const isFinalLine = isLastContent && offset === content.lines - 1;
          emitContextLine(
            deletionIndexAt + offset,
            deletionNumberAt + offset,
            additionIndexAt + offset,
            additionNumberAt + offset,
            isFinalLine && hunk.noEOFCRDeletions,
            isFinalLine && hunk.noEOFCRAdditions,
          );
        }
        deletionIndexAt += content.lines;
        additionIndexAt += content.lines;
        deletionNumberAt += content.lines;
        additionNumberAt += content.lines;
        continue;
      }

      const kind: ChangeKind =
        content.deletions === 0 ? 'added' : content.additions === 0 ? 'deleted' : 'modified';

      // Fast path for unannotated pure-added or pure-deleted chunks (e.g. 5,000-line added file):
      // push rows directly into the block without intermediate text/row arrays or object cloning.
      if (!hasLineAnnotations && kind !== 'modified') {
        if (kind === 'added') {
          if (content.additions > 0) {
            trackLineNumber(additionNumberAt + content.additions - 1);
          }
          builder.pushDirectSingleSideGroup(
            'added',
            hunkIndex,
            fileDiff.additionLines,
            additionIndexAt,
            additionNumberAt,
            content.additions,
            isLastContent && hunk.noEOFCRAdditions,
          );
        } else {
          if (content.deletions > 0) {
            trackLineNumber(deletionNumberAt + content.deletions - 1);
          }
          builder.pushDirectSingleSideGroup(
            'deleted',
            hunkIndex,
            fileDiff.deletionLines,
            deletionIndexAt,
            deletionNumberAt,
            content.deletions,
            isLastContent && hunk.noEOFCRDeletions,
          );
        }
        deletionIndexAt += content.deletions;
        additionIndexAt += content.additions;
        deletionNumberAt += content.deletions;
        additionNumberAt += content.additions;
        continue;
      }

      const leftCount = content.deletions;
      const rightCount = content.additions;
      const leftTexts = new Array<string>(leftCount);
      for (let offset = 0; offset < leftCount; offset += 1) {
        leftTexts[offset] = stripLineEnding(fileDiff.deletionLines[deletionIndexAt + offset] ?? '');
      }
      const rightTexts = new Array<string>(rightCount);
      for (let offset = 0; offset < rightCount; offset += 1) {
        rightTexts[offset] = stripLineEnding(
          fileDiff.additionLines[additionIndexAt + offset] ?? '',
        );
      }

      const lazyState: LazyModifiedHunkState | null =
        kind === 'modified'
          ? {
              leftCache: new Array(leftCount),
              leftPairOfRight: null,
              leftTexts,
              rightCache: new Array(rightCount),
              rightPairOfLeft: null,
              rightTexts,
            }
          : null;

      const leftLines = createChangeRows(
        kind,
        leftTexts,
        deletionIndexAt,
        deletionNumberAt,
        isLastContent && hunk.noEOFCRDeletions,
        lazyState,
        true,
      );
      const rightLines = createChangeRows(
        kind,
        rightTexts,
        additionIndexAt,
        additionNumberAt,
        isLastContent && hunk.noEOFCRAdditions,
        lazyState,
        false,
      );
      if (leftCount > 0) {
        trackLineNumber(deletionNumberAt + leftCount - 1);
      }
      if (rightCount > 0) {
        trackLineNumber(additionNumberAt + rightCount - 1);
      }

      let hasChangeAnns = false;
      if (hasLineAnnotations) {
        for (let idx = 0; idx < leftCount; idx += 1) {
          if (deletionAnnotations.has(deletionNumberAt + idx)) {
            hasChangeAnns = true;
            break;
          }
        }
        if (!hasChangeAnns) {
          for (let idx = 0; idx < rightCount; idx += 1) {
            if (additionAnnotations.has(additionNumberAt + idx)) {
              hasChangeAnns = true;
              break;
            }
          }
        }
      }

      if (!hasChangeAnns) {
        builder.pushChangeGroup(kind, hunkIndex, leftLines, rightLines);
      } else if (kind === 'added') {
        let segStart = 0;
        for (let idx = 0; idx < rightCount; idx += 1) {
          const anns = additionAnnotations.get(rightLines[idx]!.lineNumber);
          const isLast = idx + 1 === rightCount;
          if (anns || isLast) {
            builder.pushChangeGroup('added', hunkIndex, [], rightLines.slice(segStart, idx + 1));
            segStart = idx + 1;
            if (anns) {
              emitAnnotations(anns);
            }
          }
        }
      } else if (kind === 'deleted') {
        let segStart = 0;
        for (let idx = 0; idx < leftCount; idx += 1) {
          const anns = deletionAnnotations.get(leftLines[idx]!.lineNumber);
          const isLast = idx + 1 === leftCount;
          if (anns || isLast) {
            builder.pushChangeGroup('deleted', hunkIndex, leftLines.slice(segStart, idx + 1), []);
            segStart = idx + 1;
            if (anns) {
              emitAnnotations(anns);
            }
          }
        }
      } else if (
        leftCount <= UNBROKEN_MODIFIED_COMMENT_LIMIT &&
        rightCount <= UNBROKEN_MODIFIED_COMMENT_LIMIT
      ) {
        // Keep normal modified Bézier ribbons unbroken and emit inline comments directly below.
        builder.pushChangeGroup('modified', hunkIndex, leftLines, rightLines);
        const trailingAnns: Array<DiffLineAnnotation<T>> = [];
        for (let idx = 0; idx < leftCount; idx += 1) {
          const anns = deletionAnnotations.get(leftLines[idx]!.lineNumber);
          if (anns) {
            trailingAnns.push(...anns);
          }
        }
        for (let idx = 0; idx < rightCount; idx += 1) {
          const anns = additionAnnotations.get(rightLines[idx]!.lineNumber);
          if (anns) {
            trailingAnns.push(...anns);
          }
        }
        emitAnnotations(trailingAnns);
      } else {
        // Large replacement hunk: split proportionally at annotated lines.
        const maxLen = leftCount > rightCount ? leftCount : rightCount;
        let lStart = 0;
        let rStart = 0;
        for (let step = 0; step < maxLen; step += 1) {
          const lEnd = step + 1 < leftCount ? step + 1 : leftCount;
          const rEnd = step + 1 < rightCount ? step + 1 : rightCount;
          const stepAnns: Array<DiffLineAnnotation<T>> = [];
          if (step < leftCount) {
            const anns = deletionAnnotations.get(leftLines[step]!.lineNumber);
            if (anns) {
              stepAnns.push(...anns);
            }
          }
          if (step < rightCount) {
            const anns = additionAnnotations.get(rightLines[step]!.lineNumber);
            if (anns) {
              stepAnns.push(...anns);
            }
          }
          const isLast = step + 1 === maxLen;
          if (stepAnns.length > 0 || isLast) {
            const lSlice = leftLines.slice(lStart, lEnd);
            const rSlice = rightLines.slice(rStart, rEnd);
            const segKind: ChangeKind =
              lSlice.length === 0 ? 'added' : rSlice.length === 0 ? 'deleted' : 'modified';
            builder.pushChangeGroup(segKind, hunkIndex, lSlice, rSlice);
            lStart = lEnd;
            rStart = rEnd;
            if (stepAnns.length > 0) {
              emitAnnotations(stepAnns);
            }
          }
        }
      }

      deletionIndexAt += leftCount;
      additionIndexAt += rightCount;
      deletionNumberAt += leftCount;
      additionNumberAt += rightCount;
    }

    if (hunkIndex === fileDiff.hunks.length - 1) {
      if (fileDiff.isPartial) {
        if (canHydrateContext && fileDiff.type !== 'new' && fileDiff.type !== 'deleted') {
          builder.pushFold({
            collapsedLines: 'unknown',
            hasSourceAbove: true,
            hasSourceBelow: false,
            hunkIndex: fileDiff.hunks.length,
            isExpandable: true,
            isFirstHunk: false,
            isLastHunk: true,
            isPartial: true,
            type: 'fold',
          });
        }
      } else {
        const trailing = resolveTrailingRegion(
          fileDiff,
          expandedHunks,
          expandUnchanged,
          collapsedContextThreshold,
        );
        if (trailing && trailing.rangeSize > 0) {
          const pinnedOpen =
            trailing.collapsedLines > 0 &&
            hasAnnotationInContextGap(
              deletionNumberAt + trailing.fromStart,
              additionNumberAt + trailing.fromStart,
              trailing.collapsedLines,
            );
          const emitCount =
            trailing.renderAll || pinnedOpen ? trailing.rangeSize : trailing.fromStart;
          for (let offset = 0; offset < emitCount; offset += 1) {
            emitContextLine(
              deletionIndexAt + offset,
              deletionNumberAt + offset,
              additionIndexAt + offset,
              additionNumberAt + offset,
            );
          }
          if (!trailing.renderAll && !pinnedOpen && trailing.collapsedLines > 0) {
            builder.pushFold({
              collapsedLines: trailing.collapsedLines,
              hasSourceAbove: true,
              hasSourceBelow: false,
              hunkIndex: fileDiff.hunks.length,
              isExpandable: isExpandableDiff,
              isFirstHunk: false,
              isLastHunk: true,
              isPartial: false,
              type: 'fold',
            });
          }
        }
      }
    }
  }

  flushBlock();

  const document: ConnectedDiffDocument<T> = {
    additions: totalAdditions,
    deletions: totalDeletions,
    fileAnnotations,
    hasNoRows: segments.length === 0,
    lineNumberDigits: Math.max(1, String(maxLineNumber).length),
    maxLineLength: builder.maxLineLength,
    segments,
    totalHunks: fileDiff.hunks.length,
  };

  storeCachedDocument(
    fileDiff,
    annotations,
    effectiveCanHydrate,
    collapsedContextThreshold,
    expandedHunksKey,
    expandUnchanged,
    document,
  );

  return document;
}

/**
 * Compute unannotated card dimensions from hunk counts without allocating rows,
 * change groups or scroll curves, or scanning the line text.
 */
export function estimateConnectedDiffLayout({
  canHydrateContext = false,
  collapsedContextThreshold = 12,
  expandedHunks = EMPTY_EXPANDED_HUNKS,
  expandUnchanged = false,
  fileDiff,
}: {
  canHydrateContext?: boolean;
  collapsedContextThreshold?: number;
  expandedHunks?: ReadonlyMap<number, HunkExpansionRegion>;
  expandUnchanged?: boolean;
  fileDiff: FileDiffMetadata;
}): ConnectedDiffLayoutEstimate {
  let extraRightRows = 0;
  let leftRowCount = 0;
  let rightRowCount = 0;
  let maxLineNumber = 1;
  let totalAdditions = 0;
  let totalDeletions = 0;

  if (fileDiff.hunks.length === 0 && !fileDiff.isPartial) {
    const count = Math.min(fileDiff.deletionLines.length, fileDiff.additionLines.length);
    leftRowCount = count;
    rightRowCount = count;
    if (count > maxLineNumber) {
      maxLineNumber = count;
    }
  }

  for (let hunkIndex = 0; hunkIndex < fileDiff.hunks.length; hunkIndex += 1) {
    const hunk = fileDiff.hunks[hunkIndex]!;
    totalAdditions += hunk.additionLines;
    totalDeletions += hunk.deletionLines;

    const deletionBoundary = getHunkSideStartBoundary(hunk.deletionStart, hunk.deletionCount);
    const additionBoundary = getHunkSideStartBoundary(hunk.additionStart, hunk.additionCount);
    let deletionNumberAt = deletionBoundary + 1;
    let additionNumberAt = additionBoundary + 1;

    const leading = resolveLeadingRegion(
      fileDiff,
      hunk,
      hunkIndex,
      expandedHunks,
      expandUnchanged,
      collapsedContextThreshold,
    );
    if (leading.rangeSize > 0) {
      if (fileDiff.isPartial) {
        leftRowCount += 1;
        rightRowCount += 1;
      } else if (leading.renderAll) {
        leftRowCount += leading.rangeSize;
        rightRowCount += leading.rangeSize;
        const maxDel = deletionNumberAt - 1;
        const maxAdd = additionNumberAt - 1;
        if (maxDel > maxLineNumber) {
          maxLineNumber = maxDel;
        }
        if (maxAdd > maxLineNumber) {
          maxLineNumber = maxAdd;
        }
      } else {
        const emitted = leading.fromStart + leading.fromEnd + (leading.collapsedLines > 0 ? 1 : 0);
        leftRowCount += emitted;
        rightRowCount += emitted;
        if (leading.fromEnd > 0) {
          const maxDel = deletionNumberAt - 1;
          const maxAdd = additionNumberAt - 1;
          if (maxDel > maxLineNumber) {
            maxLineNumber = maxDel;
          }
          if (maxAdd > maxLineNumber) {
            maxLineNumber = maxAdd;
          }
        } else if (leading.fromStart > 0) {
          const maxDel = deletionNumberAt - leading.rangeSize + leading.fromStart - 1;
          const maxAdd = additionNumberAt - leading.rangeSize + leading.fromStart - 1;
          if (maxDel > maxLineNumber) {
            maxLineNumber = maxDel;
          }
          if (maxAdd > maxLineNumber) {
            maxLineNumber = maxAdd;
          }
        }
      }
    }

    for (let contentIndex = 0; contentIndex < hunk.hunkContent.length; contentIndex += 1) {
      const content = hunk.hunkContent[contentIndex]!;
      if (content.type === 'context') {
        leftRowCount += content.lines;
        rightRowCount += content.lines;
        if (content.lines > 0) {
          const maxDel = deletionNumberAt + content.lines - 1;
          const maxAdd = additionNumberAt + content.lines - 1;
          if (maxDel > maxLineNumber) {
            maxLineNumber = maxDel;
          }
          if (maxAdd > maxLineNumber) {
            maxLineNumber = maxAdd;
          }
        }
        deletionNumberAt += content.lines;
        additionNumberAt += content.lines;
      } else {
        // The curve advances by the longer side of each change. Context
        // and fold rows advance both sides equally, so add just the excess.
        extraRightRows += Math.max(0, content.additions - content.deletions);
        leftRowCount += content.deletions;
        rightRowCount += content.additions;
        if (content.deletions > 0) {
          const maxDel = deletionNumberAt + content.deletions - 1;
          if (maxDel > maxLineNumber) {
            maxLineNumber = maxDel;
          }
        }
        if (content.additions > 0) {
          const maxAdd = additionNumberAt + content.additions - 1;
          if (maxAdd > maxLineNumber) {
            maxLineNumber = maxAdd;
          }
        }
        deletionNumberAt += content.deletions;
        additionNumberAt += content.additions;
      }
    }

    if (hunkIndex === fileDiff.hunks.length - 1) {
      if (fileDiff.isPartial) {
        if (canHydrateContext && fileDiff.type !== 'new' && fileDiff.type !== 'deleted') {
          leftRowCount += 1;
          rightRowCount += 1;
        }
      } else {
        const trailing = resolveTrailingRegion(
          fileDiff,
          expandedHunks,
          expandUnchanged,
          collapsedContextThreshold,
        );
        if (trailing && trailing.rangeSize > 0) {
          const emitCount = trailing.renderAll ? trailing.rangeSize : trailing.fromStart;
          leftRowCount += emitCount;
          rightRowCount += emitCount;
          if (emitCount > 0) {
            const maxDel = deletionNumberAt + emitCount - 1;
            const maxAdd = additionNumberAt + emitCount - 1;
            if (maxDel > maxLineNumber) {
              maxLineNumber = maxDel;
            }
            if (maxAdd > maxLineNumber) {
              maxLineNumber = maxAdd;
            }
          }
          if (!trailing.renderAll && trailing.collapsedLines > 0) {
            leftRowCount += 1;
            rightRowCount += 1;
          }
        }
      }
    }
  }

  return {
    additions: totalAdditions,
    deletions: totalDeletions,
    hasNoRows: leftRowCount === 0 && rightRowCount === 0,
    lineNumberDigits: Math.max(1, String(maxLineNumber).length),
    metrics: new SplitBlockMetrics(leftRowCount, rightRowCount, leftRowCount + extraRightRows),
    totalHunks: fileDiff.hunks.length,
  };
}

/**
 * Cached mapping from right-side context row index to its paired left-side deletion line number.
 * Avoids rebuilding per-block pairing maps on every search keystroke.
 */
export function getContextDeletionLineMap(block: ConnectedBlock): ReadonlyMap<number, number> {
  const cached = contextDeletionMapCache.get(block);
  if (cached) {
    return cached;
  }
  const map = new Map<number, number>();
  const leftRows = block.leftRows;
  const rightRows = block.rightRows;
  let leftCursor = 0;
  let rightCursor = 0;
  while (leftCursor < leftRows.length && rightCursor < rightRows.length) {
    const leftRow = leftRows[leftCursor]!;
    const rightRow = rightRows[rightCursor]!;
    if (
      leftRow.type === 'line' &&
      rightRow.type === 'line' &&
      leftRow.changeKind === null &&
      rightRow.changeKind === null
    ) {
      map.set(rightCursor, leftRow.lineNumber);
      leftCursor += 1;
      rightCursor += 1;
    } else if (leftRow.type === 'fold' && rightRow.type === 'fold') {
      leftCursor += 1;
      rightCursor += 1;
    } else if (leftRow.type === 'line' && leftRow.changeKind !== null) {
      leftCursor += 1;
    } else if (rightRow.type === 'line' && rightRow.changeKind !== null) {
      rightCursor += 1;
    } else {
      leftCursor += 1;
      rightCursor += 1;
    }
  }
  contextDeletionMapCache.set(block, map);
  return map;
}

const shortRef = (ref: string) => (/^[0-9a-f]{10,}$/i.test(ref) ? ref.slice(0, 7) : ref);

export function buildSplitSideHeaderInfo({
  additions,
  deletions,
  file,
  section,
  source,
  totalHunks,
}: {
  additions: number;
  deletions: number;
  file: ChangedFile;
  section: DiffSection;
  source: ReviewSource;
  totalHunks: number;
}): SplitSideHeaderInfo {
  let leftLabel = 'Original';
  let leftSha: string | undefined;
  let rightLabel = 'Modified';
  let rightSha: string | undefined;

  if (source.type === 'working-tree') {
    if (section.kind === 'staged') {
      leftLabel = 'HEAD';
      rightLabel = 'Staged';
    } else {
      leftLabel = file.sections.some((candidate) => candidate.kind === 'staged')
        ? 'Staged'
        : 'HEAD';
      rightLabel = 'Working Tree';
    }
  } else if (source.type === 'branch-working-tree') {
    if (section.kind === 'commit') {
      leftLabel = source.ref;
      leftSha = source.baseRef ? shortRef(source.baseRef) : undefined;
      rightLabel = 'Committed';
      rightSha = source.headRef ? shortRef(source.headRef) : undefined;
    } else if (section.kind === 'staged') {
      leftLabel = 'HEAD';
      rightLabel = 'Staged';
    } else {
      leftLabel = file.sections.some((candidate) => candidate.kind === 'staged')
        ? 'Staged'
        : 'HEAD';
      rightLabel = 'Working Tree';
    }
  } else if (source.type === 'commit') {
    leftLabel = 'Parent';
    rightLabel = shortRef(source.ref);
  } else if (source.type === 'branch-diff') {
    leftLabel = source.ref;
    leftSha = shortRef(source.baseRef);
    rightLabel = 'HEAD';
    rightSha = shortRef(source.headRef);
  } else if (source.type === 'range') {
    leftLabel = source.base;
    leftSha = source.resolved ? shortRef(source.resolved.oldRef) : undefined;
    rightLabel = source.head;
    rightSha = source.resolved ? shortRef(source.resolved.newRef) : undefined;
  } else if (source.type === 'pull-request') {
    leftLabel = 'Base';
    rightLabel = `PR #${source.number}`;
  } else if (source.type === 'branch') {
    leftLabel = source.ref;
    rightLabel = 'HEAD';
  }

  if (file.status === 'added' || file.status === 'untracked') {
    leftLabel = 'Empty';
    leftSha = undefined;
  } else if (file.status === 'deleted') {
    rightLabel = 'Deleted';
    rightSha = undefined;
  }

  return {
    additions,
    deletions,
    leftLabel,
    leftLocked: true,
    leftSha: leftSha && leftSha !== leftLabel ? leftSha : undefined,
    rightLabel,
    rightSha: rightSha && rightSha !== rightLabel ? rightSha : undefined,
    totalHunks,
  };
}
