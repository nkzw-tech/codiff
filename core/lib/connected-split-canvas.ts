import {
  MAX_BEZIER_EXTENT_PX,
  type BlockChangeGroup,
  type ChangeKind,
  type SplitColumnsLayout,
} from './connected-split-diff.ts';

export type ChangeColors = {
  border: string;
  fill: string;
  inlineBg: string;
};

export type ConnectorPalette = {
  added: ChangeColors;
  deleted: ChangeColors;
  fold: ChangeColors;
  modified: ChangeColors;
};

export type PaintedConnector = {
  colors: ChangeColors;
  kind: ChangeKind;
  ly0: number;
  ly1: number;
  ry0: number;
  ry1: number;
};

type Rgb = readonly [r: number, g: number, b: number];

const BEZIER_CLIP_PAD_PX = 4;

const clamp = (value: number, min: number, max: number) =>
  value < min ? min : value > max ? max : value;

const rgba = ([r, g, b]: Rgb, alpha: number) => `rgba(${r}, ${g}, ${b}, ${alpha})`;

function parseCssColorToRgb(raw: string | null | undefined, fallback: Rgb): Rgb {
  if (!raw) {
    return fallback;
  }
  const value = raw.trim();
  if (value.startsWith('#')) {
    const hex = value.slice(1);
    if (hex.length === 3) {
      return [
        Number.parseInt(hex[0]! + hex[0]!, 16),
        Number.parseInt(hex[1]! + hex[1]!, 16),
        Number.parseInt(hex[2]! + hex[2]!, 16),
      ];
    }
    if (hex.length >= 6) {
      return [
        Number.parseInt(hex.slice(0, 2), 16),
        Number.parseInt(hex.slice(2, 4), 16),
        Number.parseInt(hex.slice(4, 6), 16),
      ];
    }
  }
  const rgbMatch = value.match(
    /rgba?\(\s*(\d+(?:\.\d+)?)[,\s]+(\d+(?:\.\d+)?)[,\s]+(\d+(?:\.\d+)?)/i,
  );
  if (rgbMatch) {
    return [
      Math.round(Number(rgbMatch[1])),
      Math.round(Number(rgbMatch[2])),
      Math.round(Number(rgbMatch[3])),
    ];
  }
  return fallback;
}

/**
 * Builds the calibrated Winc connector palette matching `review`'s `ChangeKind::colors`
 * and `fold_ribbon_colors` (including stronger blue inline-diff & border contrast for Modified).
 */
export function resolveConnectorPalette(
  element: HTMLElement | null,
  isDark: boolean,
): ConnectorPalette {
  const styles = element && typeof window !== 'undefined' ? window.getComputedStyle(element) : null;
  const addedRgb = parseCssColorToRgb(
    styles?.getPropertyValue('--diff-addition'),
    isDark ? [111, 208, 148] : [31, 122, 68],
  );
  const deletedRgb = parseCssColorToRgb(
    styles?.getPropertyValue('--diff-deletion'),
    isDark ? [238, 126, 126] : [184, 49, 47],
  );
  const modifiedRgb = parseCssColorToRgb(
    styles?.getPropertyValue('--tree-selection-focus'),
    isDark ? [61, 135, 245] : [37, 99, 235],
  );

  return {
    added: {
      border: rgba(addedRgb, isDark ? 0.38 : 0.34),
      fill: rgba(addedRgb, isDark ? 0.16 : 0.13),
      inlineBg: rgba(addedRgb, 0.18),
    },
    deleted: {
      border: rgba(deletedRgb, isDark ? 0.38 : 0.34),
      fill: rgba(deletedRgb, isDark ? 0.16 : 0.13),
      inlineBg: rgba(deletedRgb, 0.18),
    },
    fold: isDark
      ? {
          border: 'rgba(230, 230, 230, 0.12)',
          fill: 'rgba(255, 255, 255, 0.045)',
          inlineBg: 'rgba(255, 255, 255, 0.045)',
        }
      : {
          border: 'rgba(17, 17, 17, 0.11)',
          fill: 'rgba(17, 17, 17, 0.04)',
          inlineBg: 'rgba(17, 17, 17, 0.04)',
        },
    modified: isDark
      ? {
          border: rgba(modifiedRgb, 0.55),
          fill: rgba(modifiedRgb, 0.16),
          inlineBg: 'rgba(47, 124, 246, 0.50)',
        }
      : {
          border: rgba(modifiedRgb, 0.46),
          fill: rgba(modifiedRgb, 0.13),
          inlineBg: 'rgba(37, 99, 235, 0.34)',
        },
  };
}

/**
 * Fast equality check for painted connector lists to skip redundant Canvas 2D repaints
 * during scroll when connector geometry has not changed perceptibly.
 */
export function connectorsMatch(
  previous: ReadonlyArray<PaintedConnector> | null,
  next: ReadonlyArray<PaintedConnector>,
): boolean {
  if (!previous || previous.length !== next.length) {
    return false;
  }
  for (let idx = 0; idx < next.length; idx += 1) {
    const a = previous[idx]!;
    const b = next[idx]!;
    if (
      a.kind !== b.kind ||
      a.colors !== b.colors ||
      Math.abs(a.ly0 - b.ly0) > 0.05 ||
      Math.abs(a.ly1 - b.ly1) > 0.05 ||
      Math.abs(a.ry0 - b.ry0) > 0.05 ||
      Math.abs(a.ry1 - b.ry1) > 0.05
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Collects visible connectors for fixed-height (non-wrapped) blocks using zero-allocation
 * O(log N) binary-search culling over monotonically sorted fold connectors and change groups.
 */
export function collectFixedHeightConnectors({
  blockBotInCanvas,
  blockTopInCanvas,
  canvasHeight,
  foldConnectors,
  groups,
  leftOriginY,
  palette,
  rightOriginY,
  rowHeight,
}: {
  blockBotInCanvas: number;
  blockTopInCanvas: number;
  canvasHeight: number;
  foldConnectors: ReadonlyArray<readonly [number, number]>;
  groups: ReadonlyArray<BlockChangeGroup>;
  leftOriginY: number;
  palette: ConnectorPalette;
  rightOriginY: number;
  rowHeight: number;
}): Array<PaintedConnector> {
  if (canvasHeight <= 0 || rowHeight <= 0) {
    return [];
  }

  const minRuleY = blockTopInCanvas + 0.5;
  const maxRuleY = blockBotInCanvas - 0.5 > minRuleY ? blockBotInCanvas - 0.5 : minRuleY;
  const minExtent = -MAX_BEZIER_EXTENT_PX;
  const maxExtent = canvasHeight + MAX_BEZIER_EXTENT_PX;
  const visMin = -rowHeight * 2;
  const visMax = canvasHeight + rowHeight * 2;

  const connectors: Array<PaintedConnector> = [];

  // Paint subtle neutral fold ribbons first so semantic change bands stay crisp on top.
  const foldLen = foldConnectors.length;
  if (foldLen > 0) {
    let foldStart = 0;
    let hi = foldLen;
    while (foldStart < hi) {
      const mid = (foldStart + hi) >>> 1;
      const pair = foldConnectors[mid]!;
      const ly1 = leftOriginY + (pair[0] + 1) * rowHeight;
      const ry1 = rightOriginY + (pair[1] + 1) * rowHeight;
      if ((ly1 > ry1 ? ly1 : ry1) < visMin) {
        foldStart = mid + 1;
      } else {
        hi = mid;
      }
    }

    let foldEnd = foldStart;
    hi = foldLen;
    while (foldEnd < hi) {
      const mid = (foldEnd + hi) >>> 1;
      const pair = foldConnectors[mid]!;
      const ly0 = leftOriginY + pair[0] * rowHeight;
      const ry0 = rightOriginY + pair[1] * rowHeight;
      if ((ly0 < ry0 ? ly0 : ry0) <= visMax) {
        foldEnd = mid + 1;
      } else {
        hi = mid;
      }
    }

    for (let idx = foldStart; idx < foldEnd; idx += 1) {
      const pair = foldConnectors[idx]!;
      const ly0 = leftOriginY + pair[0] * rowHeight;
      const ly1 = ly0 + rowHeight;
      const ry0 = rightOriginY + pair[1] * rowHeight;
      const ry1 = ry0 + rowHeight;
      if ((ly1 > ry1 ? ly1 : ry1) < visMin || (ly0 < ry0 ? ly0 : ry0) > visMax) {
        continue;
      }
      connectors.push({
        colors: palette.fold,
        kind: 'modified',
        ly0: clamp(ly0, minExtent, maxExtent),
        ly1: clamp(ly1, minExtent, maxExtent),
        ry0: clamp(ry0, minExtent, maxExtent),
        ry1: clamp(ry1, minExtent, maxExtent),
      });
    }
  }

  const grpLen = groups.length;
  if (grpLen > 0) {
    const grpVisMin = visMin - 2;
    const grpVisMax = visMax + 2;

    let grpStart = 0;
    let hi = grpLen;
    while (grpStart < hi) {
      const mid = (grpStart + hi) >>> 1;
      const group = groups[mid]!;
      const ly1 = leftOriginY + group.leftEnd * rowHeight;
      const ry1 = rightOriginY + group.rightEnd * rowHeight;
      if ((ly1 > ry1 ? ly1 : ry1) < grpVisMin) {
        grpStart = mid + 1;
      } else {
        hi = mid;
      }
    }

    let grpEnd = grpStart;
    hi = grpLen;
    while (grpEnd < hi) {
      const mid = (grpEnd + hi) >>> 1;
      const group = groups[mid]!;
      const ly0 = leftOriginY + group.leftStart * rowHeight;
      const ry0 = rightOriginY + group.rightStart * rowHeight;
      if ((ly0 < ry0 ? ly0 : ry0) <= grpVisMax) {
        grpEnd = mid + 1;
      } else {
        hi = mid;
      }
    }

    for (let idx = grpStart; idx < grpEnd; idx += 1) {
      const group = groups[idx]!;
      let ly0 = leftOriginY + group.leftStart * rowHeight;
      let ly1 = leftOriginY + group.leftEnd * rowHeight;
      let ry0 = rightOriginY + group.rightStart * rowHeight;
      let ry1 = rightOriginY + group.rightEnd * rowHeight;

      // Keep 1px insertion/deletion rules pixel-snapped and inside block bounds so edge hunks stay crisp.
      if (group.leftStart === group.leftEnd) {
        const y = clamp(Math.round(ly0) + 0.5, minRuleY, maxRuleY);
        ly0 = y;
        ly1 = y;
      }
      if (group.rightStart === group.rightEnd) {
        const y = clamp(Math.round(ry0) + 0.5, minRuleY, maxRuleY);
        ry0 = y;
        ry1 = y;
      }

      if ((ly1 > ry1 ? ly1 : ry1) < visMin || (ly0 < ry0 ? ly0 : ry0) > visMax) {
        continue;
      }

      const colors =
        group.kind === 'added'
          ? palette.added
          : group.kind === 'deleted'
            ? palette.deleted
            : palette.modified;

      connectors.push({
        colors,
        kind: group.kind,
        ly0: clamp(ly0, minExtent, maxExtent),
        ly1: clamp(ly1, minExtent, maxExtent),
        ry0: clamp(ry0, minExtent, maxExtent),
        ry1: clamp(ry1, minExtent, maxExtent),
      });
    }
  }

  return connectors;
}

export function wrappedSpanY(
  bounds: ReadonlyArray<readonly [number, number] | undefined>,
  start: number,
  end: number,
  count: number,
  blockHeight: number,
): readonly [number, number] {
  const minRule = 0.5;
  const maxRule = blockHeight - 0.5 > minRule ? blockHeight - 0.5 : minRule;
  if (start === end) {
    let y: number;
    if (start === 0) {
      y = minRule;
    } else if (bounds[start - 1]) {
      y = bounds[start - 1]![1];
    } else if (bounds[start]) {
      y = bounds[start]![0];
    } else if (count === 0) {
      y = minRule;
    } else {
      y = maxRule;
    }
    const clamped = clamp(Math.round(y) + 0.5, minRule, maxRule);
    return [clamped, clamped];
  }

  const y0 = bounds[start]?.[0] ?? 0;
  const y1 = bounds[end - 1]?.[1] ?? y0;
  return [y0, y1];
}

function wrappedSpanYInto(
  bounds: ReadonlyArray<readonly [number, number] | undefined>,
  start: number,
  end: number,
  count: number,
  maxRule: number,
  out: Float64Array,
  offset: number,
): void {
  if (start === end) {
    let y: number;
    if (start === 0) {
      y = 0.5;
    } else if (bounds[start - 1]) {
      y = bounds[start - 1]![1];
    } else if (bounds[start]) {
      y = bounds[start]![0];
    } else if (count === 0) {
      y = 0.5;
    } else {
      y = maxRule;
    }
    const clamped = clamp(Math.round(y) + 0.5, 0.5, maxRule);
    out[offset] = clamped;
    out[offset + 1] = clamped;
    return;
  }
  const y0 = bounds[start]?.[0] ?? 0;
  out[offset] = y0;
  out[offset + 1] = bounds[end - 1]?.[1] ?? y0;
}

const wrappedBoundsScratch = new Float64Array(4);

export function collectWrappedConnectors({
  blockHeight,
  foldConnectors,
  groups,
  leftBounds,
  leftCount,
  palette,
  rightBounds,
  rightCount,
}: {
  blockHeight: number;
  foldConnectors: ReadonlyArray<readonly [number, number]>;
  groups: ReadonlyArray<BlockChangeGroup>;
  leftBounds: ReadonlyArray<readonly [number, number] | undefined>;
  leftCount: number;
  palette: ConnectorPalette;
  rightBounds: ReadonlyArray<readonly [number, number] | undefined>;
  rightCount: number;
}): Array<PaintedConnector> {
  const maxRule = blockHeight - 0.5 > 0.5 ? blockHeight - 0.5 : 0.5;
  const connectors: Array<PaintedConnector> = [];
  for (let idx = 0; idx < foldConnectors.length; idx += 1) {
    const pair = foldConnectors[idx]!;
    wrappedSpanYInto(leftBounds, pair[0], pair[0] + 1, leftCount, maxRule, wrappedBoundsScratch, 0);
    wrappedSpanYInto(
      rightBounds,
      pair[1],
      pair[1] + 1,
      rightCount,
      maxRule,
      wrappedBoundsScratch,
      2,
    );
    connectors.push({
      colors: palette.fold,
      kind: 'modified',
      ly0: wrappedBoundsScratch[0]!,
      ly1: wrappedBoundsScratch[1]!,
      ry0: wrappedBoundsScratch[2]!,
      ry1: wrappedBoundsScratch[3]!,
    });
  }
  for (let idx = 0; idx < groups.length; idx += 1) {
    const group = groups[idx]!;
    const colors =
      group.kind === 'added'
        ? palette.added
        : group.kind === 'deleted'
          ? palette.deleted
          : palette.modified;
    wrappedSpanYInto(
      leftBounds,
      group.leftStart,
      group.leftEnd,
      leftCount,
      maxRule,
      wrappedBoundsScratch,
      0,
    );
    wrappedSpanYInto(
      rightBounds,
      group.rightStart,
      group.rightEnd,
      rightCount,
      maxRule,
      wrappedBoundsScratch,
      2,
    );
    connectors.push({
      colors,
      kind: group.kind,
      ly0: wrappedBoundsScratch[0]!,
      ly1: wrappedBoundsScratch[1]!,
      ry0: wrappedBoundsScratch[2]!,
      ry1: wrappedBoundsScratch[3]!,
    });
  }
  return connectors;
}

/**
 * Analytic inverse of cubic smoothstep `S(t) = 3t^2 - 2t^3` on `s ∈ [0, 1]`.
 * Exact to IEEE-754 float64 precision via `0.5 - sin(asin(1 - 2s) / 3)`.
 */
function invertSmoothstep(s: number): number {
  if (s <= 0) {
    return 0;
  }
  if (s >= 1) {
    return 1;
  }
  const arg = 1 - 2 * s;
  return 0.5 - Math.sin(Math.asin(arg < -1 ? -1 : arg > 1 ? 1 : arg) / 3);
}

/**
 * Computes the exact De Casteljau / Hermite cubic Bézier sub-curve of the horizontal-tangent
 * bridge curve `(x0, y0) -> (midX, y0) -> (midX, y1) -> (x1, y1)` clipped to `y ∈ [yMin, yMax]`.
 *
 * Writes `[q0x, q0y, q1x, q1y, q2x, q2y, q3x, q3y, ta, tb]` into `out` (length >= 10) and returns
 * `true` if the curve intersects `(yMin, yMax)`. All four control points are mathematically
 * guaranteed to lie within `[x0, x1] × [yMin, yMax]`, avoiding giant off-screen Skia tessellation
 * while producing pixel-identical geometry inside `[0, height]`.
 */
export function computeClippedBridgeBezier(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  yMin: number,
  yMax: number,
  out: Float64Array,
): boolean {
  const maxY = y0 > y1 ? y0 : y1;
  const minY = y0 < y1 ? y0 : y1;
  if (maxY <= yMin || minY >= yMax) {
    return false;
  }

  if (y0 >= yMin && y0 <= yMax && y1 >= yMin && y1 <= yMax) {
    const midX = (x0 + x1) * 0.5;
    out[0] = x0;
    out[1] = y0;
    out[2] = midX;
    out[3] = y0;
    out[4] = midX;
    out[5] = y1;
    out[6] = x1;
    out[7] = y1;
    out[8] = 0;
    out[9] = 1;
    return true;
  }

  const dy = y1 - y0;
  const dx = x1 - x0;
  let ta: number;
  let tb: number;
  if (dy > 0) {
    ta = y0 < yMin ? invertSmoothstep((yMin - y0) / dy) : 0;
    tb = y1 > yMax ? invertSmoothstep((yMax - y0) / dy) : 1;
  } else {
    ta = y0 > yMax ? invertSmoothstep((yMax - y0) / dy) : 0;
    tb = y1 < yMin ? invertSmoothstep((yMin - y0) / dy) : 1;
  }
  if (tb <= ta) {
    return false;
  }

  const dt = tb - ta;
  const ta2 = ta * ta;
  const tb2 = tb * tb;

  const q0x = x0 + dx * (ta2 * ta - 1.5 * ta2 + 1.5 * ta);
  const q0y = ta === 0 ? y0 : y0 + dy * (3 * ta2 - 2 * ta2 * ta);
  const q3x = x0 + dx * (tb2 * tb - 1.5 * tb2 + 1.5 * tb);
  const q3y = tb === 1 ? y1 : y0 + dy * (3 * tb2 - 2 * tb2 * tb);

  out[0] = q0x;
  out[1] = q0y;
  out[2] = q0x + dt * dx * (ta2 - ta + 0.5);
  out[3] = q0y + dt * dy * (2 * ta * (1 - ta));
  out[4] = q3x - dt * dx * (tb2 - tb + 0.5);
  out[5] = q3y - dt * dy * (2 * tb * (1 - tb));
  out[6] = q3x;
  out[7] = q3y;
  out[8] = ta;
  out[9] = tb;
  return true;
}

const subCurveScratch = new Float64Array(10);

function traceForwardBridgeEdge(
  ctx: CanvasRenderingContext2D,
  x0: number,
  x1: number,
  midX: number,
  y0: number,
  y1: number,
  yMin: number,
  yMax: number,
): void {
  const y1Clamped = clamp(y1, yMin, yMax);
  if (Math.abs(y0 - y1) < 0.01 || (y0 <= yMin && y1 <= yMin) || (y0 >= yMax && y1 >= yMax)) {
    ctx.lineTo(x1, y1Clamped);
    return;
  }
  if (y0 >= yMin && y0 <= yMax && y1 >= yMin && y1 <= yMax) {
    ctx.bezierCurveTo(midX, y0, midX, y1, x1, y1);
    return;
  }
  if (computeClippedBridgeBezier(x0, y0, x1, y1, yMin, yMax, subCurveScratch)) {
    if (subCurveScratch[8]! > 0) {
      ctx.lineTo(subCurveScratch[0]!, subCurveScratch[1]!);
    }
    ctx.bezierCurveTo(
      subCurveScratch[2]!,
      subCurveScratch[3]!,
      subCurveScratch[4]!,
      subCurveScratch[5]!,
      subCurveScratch[6]!,
      subCurveScratch[7]!,
    );
    if (subCurveScratch[9]! < 1) {
      ctx.lineTo(x1, y1Clamped);
    }
    return;
  }
  ctx.lineTo(x1, y1Clamped);
}

function traceReverseBridgeEdge(
  ctx: CanvasRenderingContext2D,
  x0: number,
  x1: number,
  midX: number,
  y0: number,
  y1: number,
  yMin: number,
  yMax: number,
): void {
  const y0Clamped = clamp(y0, yMin, yMax);
  if (Math.abs(y0 - y1) < 0.01 || (y0 <= yMin && y1 <= yMin) || (y0 >= yMax && y1 >= yMax)) {
    ctx.lineTo(x0, y0Clamped);
    return;
  }
  if (y0 >= yMin && y0 <= yMax && y1 >= yMin && y1 <= yMax) {
    ctx.bezierCurveTo(midX, y1, midX, y0, x0, y0);
    return;
  }
  if (computeClippedBridgeBezier(x0, y0, x1, y1, yMin, yMax, subCurveScratch)) {
    if (subCurveScratch[9]! < 1) {
      ctx.lineTo(subCurveScratch[6]!, subCurveScratch[7]!);
    }
    ctx.bezierCurveTo(
      subCurveScratch[4]!,
      subCurveScratch[5]!,
      subCurveScratch[2]!,
      subCurveScratch[3]!,
      subCurveScratch[0]!,
      subCurveScratch[1]!,
    );
    if (subCurveScratch[8]! > 0) {
      ctx.lineTo(x0, y0Clamped);
    }
    return;
  }
  ctx.lineTo(x0, y0Clamped);
}

function appendClippedBridgeStroke(
  ctx: CanvasRenderingContext2D,
  x0: number,
  x1: number,
  midX: number,
  y0: number,
  y1: number,
  clipTop: number,
  clipBot: number,
  yMin: number,
  yMax: number,
  started: boolean,
): boolean {
  const maxY = y0 > y1 ? y0 : y1;
  const minY = y0 < y1 ? y0 : y1;
  if (maxY < clipTop || minY > clipBot) {
    return started;
  }
  if (!started) {
    ctx.beginPath();
  }
  if (Math.abs(y0 - y1) < 0.01) {
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    return true;
  }
  if (y0 >= yMin && y0 <= yMax && y1 >= yMin && y1 <= yMax) {
    ctx.moveTo(x0, y0);
    ctx.bezierCurveTo(midX, y0, midX, y1, x1, y1);
    return true;
  }
  if (computeClippedBridgeBezier(x0, y0, x1, y1, yMin, yMax, subCurveScratch)) {
    ctx.moveTo(subCurveScratch[0]!, subCurveScratch[1]!);
    ctx.bezierCurveTo(
      subCurveScratch[2]!,
      subCurveScratch[3]!,
      subCurveScratch[4]!,
      subCurveScratch[5]!,
      subCurveScratch[6]!,
      subCurveScratch[7]!,
    );
    return true;
  }
  return started;
}

function appendFullWidthBorderStroke(
  ctx: CanvasRenderingContext2D,
  xL0: number,
  xB0: number,
  xB1: number,
  xR1: number,
  midX: number,
  includeLeft: boolean,
  includeRight: boolean,
  y0: number,
  y1: number,
  clipTop: number,
  clipBot: number,
  yMin: number,
  yMax: number,
  started: boolean,
): boolean {
  const maxY = y0 > y1 ? y0 : y1;
  const minY = y0 < y1 ? y0 : y1;
  if (maxY < clipTop || minY > clipBot) {
    return started;
  }
  if (!started) {
    ctx.beginPath();
  }
  if (y0 >= yMin && y0 <= yMax && y1 >= yMin && y1 <= yMax) {
    if (includeLeft) {
      ctx.moveTo(xL0, y0);
      ctx.lineTo(xB0, y0);
    } else {
      ctx.moveTo(xB0, y0);
    }
    ctx.bezierCurveTo(midX, y0, midX, y1, xB1, y1);
    if (includeRight) {
      ctx.lineTo(xR1, y1);
    }
    return true;
  }
  if (computeClippedBridgeBezier(xB0, y0, xB1, y1, yMin, yMax, subCurveScratch)) {
    if (includeLeft && subCurveScratch[8]! === 0) {
      ctx.moveTo(xL0, y0);
      ctx.lineTo(xB0, y0);
    } else {
      ctx.moveTo(subCurveScratch[0]!, subCurveScratch[1]!);
    }
    ctx.bezierCurveTo(
      subCurveScratch[2]!,
      subCurveScratch[3]!,
      subCurveScratch[4]!,
      subCurveScratch[5]!,
      subCurveScratch[6]!,
      subCurveScratch[7]!,
    );
    if (includeRight && subCurveScratch[9]! === 1) {
      ctx.lineTo(xR1, y1);
    }
    return true;
  }
  return started;
}

/**
 * Paints all hunk fills, top/bottom 1px hairline borders, 1px opposite-side insertion/deletion
 * rules, fold ribbons, and smooth cubic Bézier bridges in a single clipped Canvas 2D pass.
 */
export function paintConnectedDiffCanvas(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  cols: SplitColumnsLayout,
  connectors: ReadonlyArray<PaintedConnector>,
): void {
  ctx.clearRect(0, 0, width, height);
  if (connectors.length === 0 || width <= 0 || height <= 0) {
    return;
  }

  const clipTop = -2;
  const clipBot = height + 2;
  const yMin = -BEZIER_CLIP_PAD_PX;
  const yMax = height + BEZIER_CLIP_PAD_PX;
  const xL0 = 0;
  const xB0 = cols.leftPaneWidth;
  const xB1 = xB0 + cols.bridgeWidth;
  const xR1 = width;
  const midX = (xB0 + xB1) * 0.5;

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, width, height);
  ctx.clip();
  ctx.lineWidth = 1;

  let currentFillStyle = '';
  let currentStrokeStyle = '';

  const setFill = (style: string) => {
    if (currentFillStyle !== style) {
      currentFillStyle = style;
      ctx.fillStyle = style;
    }
  };
  const setStroke = (style: string) => {
    if (currentStrokeStyle !== style) {
      currentStrokeStyle = style;
      ctx.strokeStyle = style;
    }
  };

  for (let idx = 0; idx < connectors.length; idx += 1) {
    const connector = connectors[idx]!;
    const { colors, kind, ly0, ly1, ry0, ry1 } = connector;
    if ((ly1 > ry1 ? ly1 : ry1) < clipTop || (ly0 < ry0 ? ly0 : ry0) > clipBot) {
      continue;
    }

    if (kind === 'modified') {
      const topFlat = Math.abs(ly0 - ry0) < 0.01;
      const botFlat = Math.abs(ly1 - ry1) < 0.01;
      const coversFullSlice = (ly0 > ry0 ? ly0 : ry0) <= yMin && (ly1 < ry1 ? ly1 : ry1) >= yMax;

      setFill(colors.fill);
      if (coversFullSlice) {
        ctx.fillRect(xL0, 0, xR1 - xL0, height);
      } else if (topFlat && botFlat) {
        const fy0 = ly0 > 0 ? ly0 : 0;
        const fy1 = ly1 < height ? ly1 : height;
        if (fy1 > fy0) {
          ctx.fillRect(xL0, fy0, xR1 - xL0, fy1 - fy0);
        }
      } else {
        const topLY = clamp(ly0, yMin, yMax);
        const topRY = clamp(ry0, yMin, yMax);
        const botLY = clamp(ly1, yMin, yMax);
        const botRY = clamp(ry1, yMin, yMax);
        ctx.beginPath();
        ctx.moveTo(xL0, topLY);
        ctx.lineTo(xB0, topLY);
        traceForwardBridgeEdge(ctx, xB0, xB1, midX, ly0, ry0, yMin, yMax);
        ctx.lineTo(xR1, topRY);
        ctx.lineTo(xR1, botRY);
        ctx.lineTo(xB1, botRY);
        traceReverseBridgeEdge(ctx, xB0, xB1, midX, ly1, ry1, yMin, yMax);
        ctx.lineTo(xL0, botLY);
        ctx.closePath();
        ctx.fill();
      }

      if (topFlat && ly0 >= clipTop && ly0 <= clipBot) {
        setFill(colors.border);
        ctx.fillRect(xL0, ly0, xR1 - xL0, 1);
      }
      if (botFlat && ly1 - 1 >= clipTop && ly1 - 1 <= clipBot) {
        setFill(colors.border);
        ctx.fillRect(xL0, ly1 - 1, xR1 - xL0, 1);
      }

      let hasStroke = false;
      if (!topFlat) {
        hasStroke = appendFullWidthBorderStroke(
          ctx,
          xL0,
          xB0,
          xB1,
          xR1,
          midX,
          true,
          true,
          ly0 + 0.5,
          ry0 + 0.5,
          clipTop,
          clipBot,
          yMin,
          yMax,
          hasStroke,
        );
      }
      if (!botFlat) {
        hasStroke = appendFullWidthBorderStroke(
          ctx,
          xL0,
          xB0,
          xB1,
          xR1,
          midX,
          true,
          true,
          ly1 - 0.5,
          ry1 - 0.5,
          clipTop,
          clipBot,
          yMin,
          yMax,
          hasStroke,
        );
      }
      if (hasStroke) {
        setStroke(colors.border);
        ctx.stroke();
      }
    } else if (kind === 'added') {
      const yIns = ly0;
      const yInsClamped = clamp(yIns, yMin, yMax);
      const topRY = clamp(ry0, yMin, yMax);
      const botRY = clamp(ry1, yMin, yMax);

      setFill(colors.fill);
      ctx.beginPath();
      ctx.moveTo(xB0, yInsClamped);
      traceForwardBridgeEdge(ctx, xB0, xB1, midX, yIns, ry0, yMin, yMax);
      ctx.lineTo(xR1, topRY);
      ctx.lineTo(xR1, botRY);
      ctx.lineTo(xB1, botRY);
      traceReverseBridgeEdge(ctx, xB0, xB1, midX, yIns, ry1, yMin, yMax);
      ctx.closePath();
      ctx.fill();

      // 1px horizontal insertion rule across the entire left pane.
      if (yIns >= clipTop && yIns <= clipBot) {
        setFill(colors.border);
        ctx.fillRect(xL0, yIns - 0.5, xB0 - xL0, 1);
      }

      // Top & bottom flaring hairline curves batched into one stroke.
      let hasStroke = appendFullWidthBorderStroke(
        ctx,
        xL0,
        xB0,
        xB1,
        xR1,
        midX,
        false,
        true,
        yIns,
        ry0 + 0.5,
        clipTop,
        clipBot,
        yMin,
        yMax,
        false,
      );
      hasStroke = appendFullWidthBorderStroke(
        ctx,
        xL0,
        xB0,
        xB1,
        xR1,
        midX,
        false,
        true,
        yIns,
        ry1 - 0.5,
        clipTop,
        clipBot,
        yMin,
        yMax,
        hasStroke,
      );
      if (hasStroke) {
        setStroke(colors.border);
        ctx.stroke();
      }
    } else {
      const yDel = ry0;
      const topLY = clamp(ly0, yMin, yMax);
      const botLY = clamp(ly1, yMin, yMax);

      setFill(colors.fill);
      ctx.beginPath();
      ctx.moveTo(xL0, topLY);
      ctx.lineTo(xB0, topLY);
      traceForwardBridgeEdge(ctx, xB0, xB1, midX, ly0, yDel, yMin, yMax);
      traceReverseBridgeEdge(ctx, xB0, xB1, midX, ly1, yDel, yMin, yMax);
      ctx.lineTo(xL0, botLY);
      ctx.closePath();
      ctx.fill();

      // 1px horizontal deletion rule across the entire right pane.
      if (yDel >= clipTop && yDel <= clipBot) {
        setFill(colors.border);
        ctx.fillRect(xB1, yDel - 0.5, xR1 - xB1, 1);
      }

      // Top & bottom tapering hairline curves batched into one stroke.
      let hasStroke = appendFullWidthBorderStroke(
        ctx,
        xL0,
        xB0,
        xB1,
        xR1,
        midX,
        true,
        false,
        ly0 + 0.5,
        yDel,
        clipTop,
        clipBot,
        yMin,
        yMax,
        false,
      );
      hasStroke = appendFullWidthBorderStroke(
        ctx,
        xL0,
        xB0,
        xB1,
        xR1,
        midX,
        true,
        false,
        ly1 - 0.5,
        yDel,
        clipTop,
        clipBot,
        yMin,
        yMax,
        hasStroke,
      );
      if (hasStroke) {
        setStroke(colors.border);
        ctx.stroke();
      }
    }
  }

  ctx.restore();
}

const MAX_COLOR_BUCKETS = 8;
const distinctColorsScratch: Array<ChangeColors> = [];
const colorBucketScratch: Array<Array<PaintedConnector>> = Array.from(
  { length: MAX_COLOR_BUCKETS },
  () => [],
);
const bridgeStyleState = { fill: '', stroke: '' };

function paintBridgeColorGroup(
  ctx: CanvasRenderingContext2D,
  bridgeWidth: number,
  height: number,
  midX: number,
  clipTop: number,
  clipBot: number,
  yMin: number,
  yMax: number,
  connectors: ReadonlyArray<PaintedConnector>,
  startIndex: number,
  endIndex: number,
  colors: ChangeColors,
): void {
  const xB0 = 0;
  const xB1 = bridgeWidth;

  // Pass 1: Fills for all connectors in [startIndex, endIndex).
  let fillStyleApplied = false;
  let hasCurvedFill = false;
  for (let idx = startIndex; idx < endIndex; idx += 1) {
    const { kind, ly0, ly1, ry0, ry1 } = connectors[idx]!;
    const topL = ly0;
    const topR = ry0;
    const botL = kind === 'added' ? ly0 : ly1;
    const botR = kind === 'deleted' ? ry0 : ry1;
    if ((botL > botR ? botL : botR) < clipTop || (topL < topR ? topL : topR) > clipBot) {
      continue;
    }
    if (topL === botL && topR === botR) {
      continue;
    }

    if (!fillStyleApplied) {
      fillStyleApplied = true;
      if (bridgeStyleState.fill !== colors.fill) {
        bridgeStyleState.fill = colors.fill;
        ctx.fillStyle = colors.fill;
      }
    }

    if ((topL > topR ? topL : topR) <= yMin && (botL < botR ? botL : botR) >= yMax) {
      ctx.fillRect(xB0, 0, bridgeWidth, height);
      continue;
    }

    if (kind === 'modified' && Math.abs(ly0 - ry0) < 0.01 && Math.abs(ly1 - ry1) < 0.01) {
      const fy0 = ly0 > 0 ? ly0 : 0;
      const fy1 = ly1 < height ? ly1 : height;
      if (fy1 > fy0) {
        ctx.fillRect(xB0, fy0, bridgeWidth, fy1 - fy0);
      }
      continue;
    }

    if (!hasCurvedFill) {
      ctx.beginPath();
      hasCurvedFill = true;
    }

    const topLY = topL < yMin ? yMin : topL > yMax ? yMax : topL;
    const topRY = topR < yMin ? yMin : topR > yMax ? yMax : topR;
    const botRY = botR < yMin ? yMin : botR > yMax ? yMax : botR;

    ctx.moveTo(xB0, topLY);
    if (topL >= yMin && topL <= yMax && topR >= yMin && topR <= yMax) {
      if (Math.abs(topL - topR) < 0.01) {
        ctx.lineTo(xB1, topR);
      } else {
        ctx.bezierCurveTo(midX, topL, midX, topR, xB1, topR);
      }
    } else if ((topL <= yMin && topR <= yMin) || (topL >= yMax && topR >= yMax)) {
      ctx.lineTo(xB1, topRY);
    } else {
      traceForwardBridgeEdge(ctx, xB0, xB1, midX, topL, topR, yMin, yMax);
    }

    if (botRY !== topRY) {
      ctx.lineTo(xB1, botRY);
    }

    if (botL >= yMin && botL <= yMax && botR >= yMin && botR <= yMax) {
      if (Math.abs(botL - botR) < 0.01) {
        ctx.lineTo(xB0, botL);
      } else {
        ctx.bezierCurveTo(midX, botR, midX, botL, xB0, botL);
      }
    } else if ((botL <= yMin && botR <= yMin) || (botL >= yMax && botR >= yMax)) {
      const botLY = botL < yMin ? yMin : botL > yMax ? yMax : botL;
      ctx.lineTo(xB0, botLY);
    } else {
      traceReverseBridgeEdge(ctx, xB0, xB1, midX, botL, botR, yMin, yMax);
    }

    ctx.closePath();
  }
  if (hasCurvedFill) {
    ctx.fill();
  }

  // Pass 2: Hairline borders for all connectors in [startIndex, endIndex).
  let borderFillApplied = false;
  let hasCurvedStroke = false;
  for (let idx = startIndex; idx < endIndex; idx += 1) {
    const { kind, ly0, ly1, ry0, ry1 } = connectors[idx]!;
    if ((ly1 > ry1 ? ly1 : ry1) < clipTop || (ly0 < ry0 ? ly0 : ry0) > clipBot) {
      continue;
    }

    if (kind === 'modified') {
      const topFlat = Math.abs(ly0 - ry0) < 0.01;
      const botFlat = Math.abs(ly1 - ry1) < 0.01;

      if (topFlat) {
        if (ly0 >= clipTop && ly0 <= clipBot) {
          if (!borderFillApplied) {
            borderFillApplied = true;
            if (bridgeStyleState.fill !== colors.border) {
              bridgeStyleState.fill = colors.border;
              ctx.fillStyle = colors.border;
            }
          }
          ctx.fillRect(xB0, ly0, bridgeWidth, 1);
        }
      } else {
        const sy0 = ly0 + 0.5;
        const sy1 = ry0 + 0.5;
        if ((sy0 > sy1 ? sy0 : sy1) >= clipTop && (sy0 < sy1 ? sy0 : sy1) <= clipBot) {
          if (sy0 >= yMin && sy0 <= yMax && sy1 >= yMin && sy1 <= yMax) {
            if (!hasCurvedStroke) {
              ctx.beginPath();
              hasCurvedStroke = true;
            }
            ctx.moveTo(xB0, sy0);
            ctx.bezierCurveTo(midX, sy0, midX, sy1, xB1, sy1);
          } else {
            hasCurvedStroke = appendClippedBridgeStroke(
              ctx,
              xB0,
              xB1,
              midX,
              sy0,
              sy1,
              clipTop,
              clipBot,
              yMin,
              yMax,
              hasCurvedStroke,
            );
          }
        }
      }

      if (botFlat) {
        if (ly1 - 1 >= clipTop && ly1 - 1 <= clipBot) {
          if (!borderFillApplied) {
            borderFillApplied = true;
            if (bridgeStyleState.fill !== colors.border) {
              bridgeStyleState.fill = colors.border;
              ctx.fillStyle = colors.border;
            }
          }
          ctx.fillRect(xB0, ly1 - 1, bridgeWidth, 1);
        }
      } else {
        const sy0 = ly1 - 0.5;
        const sy1 = ry1 - 0.5;
        if ((sy0 > sy1 ? sy0 : sy1) >= clipTop && (sy0 < sy1 ? sy0 : sy1) <= clipBot) {
          if (sy0 >= yMin && sy0 <= yMax && sy1 >= yMin && sy1 <= yMax) {
            if (!hasCurvedStroke) {
              ctx.beginPath();
              hasCurvedStroke = true;
            }
            ctx.moveTo(xB0, sy0);
            ctx.bezierCurveTo(midX, sy0, midX, sy1, xB1, sy1);
          } else {
            hasCurvedStroke = appendClippedBridgeStroke(
              ctx,
              xB0,
              xB1,
              midX,
              sy0,
              sy1,
              clipTop,
              clipBot,
              yMin,
              yMax,
              hasCurvedStroke,
            );
          }
        }
      }
    } else if (kind === 'added') {
      const yIns = ly0;
      const topR = ry0 + 0.5;
      if ((yIns > topR ? yIns : topR) >= clipTop && (yIns < topR ? yIns : topR) <= clipBot) {
        if (yIns >= yMin && yIns <= yMax && topR >= yMin && topR <= yMax) {
          if (!hasCurvedStroke) {
            ctx.beginPath();
            hasCurvedStroke = true;
          }
          ctx.moveTo(xB0, yIns);
          if (Math.abs(yIns - topR) < 0.01) {
            ctx.lineTo(xB1, topR);
          } else {
            ctx.bezierCurveTo(midX, yIns, midX, topR, xB1, topR);
          }
        } else {
          hasCurvedStroke = appendClippedBridgeStroke(
            ctx,
            xB0,
            xB1,
            midX,
            yIns,
            topR,
            clipTop,
            clipBot,
            yMin,
            yMax,
            hasCurvedStroke,
          );
        }
      }
      const botR = ry1 - 0.5;
      if ((yIns > botR ? yIns : botR) >= clipTop && (yIns < botR ? yIns : botR) <= clipBot) {
        if (yIns >= yMin && yIns <= yMax && botR >= yMin && botR <= yMax) {
          if (!hasCurvedStroke) {
            ctx.beginPath();
            hasCurvedStroke = true;
          }
          ctx.moveTo(xB0, yIns);
          if (Math.abs(yIns - botR) < 0.01) {
            ctx.lineTo(xB1, botR);
          } else {
            ctx.bezierCurveTo(midX, yIns, midX, botR, xB1, botR);
          }
        } else {
          hasCurvedStroke = appendClippedBridgeStroke(
            ctx,
            xB0,
            xB1,
            midX,
            yIns,
            botR,
            clipTop,
            clipBot,
            yMin,
            yMax,
            hasCurvedStroke,
          );
        }
      }
    } else {
      const yDel = ry0;
      const topL = ly0 + 0.5;
      if ((topL > yDel ? topL : yDel) >= clipTop && (topL < yDel ? topL : yDel) <= clipBot) {
        if (topL >= yMin && topL <= yMax && yDel >= yMin && yDel <= yMax) {
          if (!hasCurvedStroke) {
            ctx.beginPath();
            hasCurvedStroke = true;
          }
          ctx.moveTo(xB0, topL);
          if (Math.abs(topL - yDel) < 0.01) {
            ctx.lineTo(xB1, yDel);
          } else {
            ctx.bezierCurveTo(midX, topL, midX, yDel, xB1, yDel);
          }
        } else {
          hasCurvedStroke = appendClippedBridgeStroke(
            ctx,
            xB0,
            xB1,
            midX,
            topL,
            yDel,
            clipTop,
            clipBot,
            yMin,
            yMax,
            hasCurvedStroke,
          );
        }
      }
      const botL = ly1 - 0.5;
      if ((botL > yDel ? botL : yDel) >= clipTop && (botL < yDel ? botL : yDel) <= clipBot) {
        if (botL >= yMin && botL <= yMax && yDel >= yMin && yDel <= yMax) {
          if (!hasCurvedStroke) {
            ctx.beginPath();
            hasCurvedStroke = true;
          }
          ctx.moveTo(xB0, botL);
          if (Math.abs(botL - yDel) < 0.01) {
            ctx.lineTo(xB1, yDel);
          } else {
            ctx.bezierCurveTo(midX, botL, midX, yDel, xB1, yDel);
          }
        } else {
          hasCurvedStroke = appendClippedBridgeStroke(
            ctx,
            xB0,
            xB1,
            midX,
            botL,
            yDel,
            clipTop,
            clipBot,
            yMin,
            yMax,
            hasCurvedStroke,
          );
        }
      }
    }
  }
  if (hasCurvedStroke) {
    if (bridgeStyleState.stroke !== colors.border) {
      bridgeStyleState.stroke = colors.border;
      ctx.strokeStyle = colors.border;
    }
    ctx.stroke();
  }
}

/**
 * Bridge-only fast painter: paints ONLY the ~48px center Bézier bridge strip (`0..bridgeWidth`),
 * while left/right row fills & hairline borders are GPU-composited directly via CSS.
 *
 * Uses per-color path batching (at most 4 color buckets in first-seen order so fold ribbons stay
 * underneath semantic change bands), off-screen border culling, full-slice `fillRect` fast paths,
 * and exact De Casteljau sub-curve clipping so giant off-screen hunks never push huge Bézier
 * control hulls into Skia while remaining pixel-identical inside `[0, height]`.
 */
export function paintConnectedBridgeCanvas(
  ctx: CanvasRenderingContext2D,
  bridgeWidth: number,
  height: number,
  connectors: ReadonlyArray<PaintedConnector>,
): void {
  ctx.clearRect(0, 0, bridgeWidth, height);
  const count = connectors.length;
  if (count === 0 || bridgeWidth <= 0 || height <= 0) {
    return;
  }

  const clipTop = -2;
  const clipBot = height + 2;
  const yMin = -BEZIER_CLIP_PAD_PX;
  const yMax = height + BEZIER_CLIP_PAD_PX;
  const midX = bridgeWidth * 0.5;

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, bridgeWidth, height);
  ctx.clip();
  ctx.lineWidth = 1;

  bridgeStyleState.fill = '';
  bridgeStyleState.stroke = '';

  if (count === 1) {
    paintBridgeColorGroup(
      ctx,
      bridgeWidth,
      height,
      midX,
      clipTop,
      clipBot,
      yMin,
      yMax,
      connectors,
      0,
      1,
      connectors[0]!.colors,
    );
    ctx.restore();
    return;
  }

  // Bucket connectors in a single O(N) pass into up to 8 distinct color buckets in first-seen
  // order (at most 4 in practice: fold, added, deleted, modified). Since monotonic bridge ribbons
  // never cross, batching by color cuts Canvas2D fill/stroke/state calls by 5-10x on multi-hunk files.
  distinctColorsScratch.length = 0;
  let tooManyColors = false;
  for (let idx = 0; idx < count; idx += 1) {
    const connector = connectors[idx]!;
    const c = connector.colors;
    let bucketIdx = -1;
    for (let k = 0; k < distinctColorsScratch.length; k += 1) {
      if (distinctColorsScratch[k] === c) {
        bucketIdx = k;
        break;
      }
    }
    if (bucketIdx === -1) {
      if (distinctColorsScratch.length >= MAX_COLOR_BUCKETS) {
        tooManyColors = true;
        break;
      }
      bucketIdx = distinctColorsScratch.length;
      distinctColorsScratch.push(c);
      colorBucketScratch[bucketIdx]!.length = 0;
    }
    colorBucketScratch[bucketIdx]!.push(connector);
  }

  const bucketCount = distinctColorsScratch.length;
  if (!tooManyColors) {
    if (bucketCount === 1) {
      paintBridgeColorGroup(
        ctx,
        bridgeWidth,
        height,
        midX,
        clipTop,
        clipBot,
        yMin,
        yMax,
        connectors,
        0,
        count,
        distinctColorsScratch[0]!,
      );
    } else {
      for (let b = 0; b < bucketCount; b += 1) {
        const bucket = colorBucketScratch[b]!;
        paintBridgeColorGroup(
          ctx,
          bridgeWidth,
          height,
          midX,
          clipTop,
          clipBot,
          yMin,
          yMax,
          bucket,
          0,
          bucket.length,
          distinctColorsScratch[b]!,
        );
      }
    }
    for (let b = 0; b < bucketCount; b += 1) {
      colorBucketScratch[b]!.length = 0;
    }
    distinctColorsScratch.length = 0;
    ctx.restore();
    return;
  }

  for (let b = 0; b < bucketCount; b += 1) {
    colorBucketScratch[b]!.length = 0;
  }
  distinctColorsScratch.length = 0;

  let runStart = 0;
  while (runStart < count) {
    const colors = connectors[runStart]!.colors;
    let runEnd = runStart + 1;
    while (runEnd < count && connectors[runEnd]!.colors === colors) {
      runEnd += 1;
    }
    paintBridgeColorGroup(
      ctx,
      bridgeWidth,
      height,
      midX,
      clipTop,
      clipBot,
      yMin,
      yMax,
      connectors,
      runStart,
      runEnd,
      colors,
    );
    runStart = runEnd;
  }

  ctx.restore();
}
