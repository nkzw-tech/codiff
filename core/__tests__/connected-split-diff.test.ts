import {
  hydratePartialDiff,
  parseDiffFromFile,
  parsePatchFiles,
  type DiffLineAnnotation,
} from '@pierre/diffs';
import { describe, expect, test, vi } from 'vite-plus/test';
import {
  collectVisibleConnectors,
  computeClippedBridgeBezier,
  connectorsMatch,
  paintConnectedBridgeCanvas,
  paintConnectedDiffCanvas,
  resolveConnectorPalette,
  type PaintedConnector,
} from '../lib/connected-split-canvas.ts';
import {
  AnchorCurve,
  buildConnectedDiffDocument,
  buildSplitSideHeaderInfo,
  computeInlineChangedRuns,
  computeSplitColumnsLayout,
  estimateConnectedDiffLayout,
  estimateWrappedBlockLayout,
  findConnectedLineLocation,
  getContextDeletionLineMap,
  growHunkExpansionRegion,
  pairModifiedHunkLines,
  updateWrappedOffsets,
  wrappedBlockHeight,
  wrappedRowAt,
  type BlockChangeGroup,
} from '../lib/connected-split-diff.ts';
import { mergeCodeHighlightLayers } from '../lib/connected-split-highlight.ts';
import { createChangedFile } from './helpers/fixtures.ts';

const makeCanvasCtx = () => ({
  beginPath: vi.fn(),
  bezierCurveTo: vi.fn(),
  clearRect: vi.fn(),
  clip: vi.fn(),
  closePath: vi.fn(),
  fill: vi.fn(),
  fillRect: vi.fn(),
  fillStyle: '',
  lineTo: vi.fn(),
  lineWidth: 1,
  moveTo: vi.fn(),
  rect: vi.fn(),
  restore: vi.fn(),
  save: vi.fn(),
  stroke: vi.fn(),
  strokeStyle: '',
});

describe('computeSplitColumnsLayout', () => {
  test('splits viewport symmetrically around the center bridge with room for gutter + button', () => {
    const layout = computeSplitColumnsLayout(1000, 13, 4);
    expect(layout.bridgeWidth).toBe(48);
    expect(layout.leftPaneWidth + layout.bridgeWidth + layout.rightPaneWidth).toBe(1000);
    expect(Math.abs(layout.leftPaneWidth - layout.rightPaneWidth)).toBeLessThanOrEqual(1);
    expect(layout.gutterWidth).toBeGreaterThanOrEqual(46);
    expect(layout.leftCodeWidth).toBe(layout.leftPaneWidth - layout.gutterWidth);
    expect(layout.rightCodeWidth).toBe(layout.rightPaneWidth - layout.gutterWidth);
  });

  test('clamps bridge width on narrow viewports', () => {
    const layout = computeSplitColumnsLayout(220, 13, 2);
    expect(layout.bridgeWidth).toBe(31);
    expect(layout.leftPaneWidth + layout.bridgeWidth + layout.rightPaneWidth).toBe(220);
  });
});

describe('AnchorCurve dual-scroll math', () => {
  test('scrolls monotonically and aligns 1:1 at top and bottom on asymmetric diffs', () => {
    const groups: Array<BlockChangeGroup> = [
      { hunkIndex: 0, kind: 'added', leftEnd: 10, leftStart: 10, rightEnd: 110, rightStart: 10 },
      {
        hunkIndex: 1,
        kind: 'modified',
        leftEnd: 40,
        leftStart: 30,
        rightEnd: 135,
        rightStart: 130,
      },
    ];
    const curve = AnchorCurve.build(80, 175, groups);
    const rowH = 20;
    const vpH = 400;
    expect(curve.usesDualScroll(rowH, vpH)).toBe(true);
    const totalH = curve.totalHeight(rowH, vpH);
    const maxS = totalH - vpH;

    // Top alignment at s = 0.
    expect(curve.sideScrolls(0, rowH, vpH)).toEqual([0, 0]);
    // Bottom alignment at s = maxS.
    expect(curve.sideScrolls(maxS, rowH, vpH)).toEqual([80 * rowH - vpH, 175 * rowH - vpH]);

    // Strictly non-decreasing on both sides across the entire scroll range.
    let prevL = -1;
    let prevR = -1;
    for (let step = 0; step <= 100; step += 1) {
      const s = (maxS * step) / 100;
      const [ls, rs] = curve.sideScrolls(s, rowH, vpH);
      expect(ls).toBeGreaterThanOrEqual(prevL - 1e-4);
      expect(rs).toBeGreaterThanOrEqual(prevR - 1e-4);
      prevL = ls;
      prevR = rs;
    }
  });

  test('short side glides smoothly toward its trailing partner instead of sticking at y=0', () => {
    const groups: Array<BlockChangeGroup> = [
      { hunkIndex: 0, kind: 'added', leftEnd: 5, leftStart: 5, rightEnd: 105, rightStart: 5 },
    ];
    const curve = AnchorCurve.build(10, 110, groups);
    const rowH = 20;
    const vpH = 400;
    const totalH = curve.totalHeight(rowH, vpH);
    const maxS = totalH - vpH;
    const [lbTop] = curve.sideBaseYs(0, rowH, vpH);
    const [lbMid] = curve.sideBaseYs(maxS * 0.5, rowH, vpH);
    const [lbBot] = curve.sideBaseYs(maxS, rowH, vpH);

    expect(lbTop).toBe(0);
    expect(lbMid).toBeGreaterThan(0);
    expect(lbBot).toBeGreaterThan(lbMid);
  });

  test('scrollOffsetForLine inverts sideScrolls accurately', () => {
    const groups: Array<BlockChangeGroup> = [
      { hunkIndex: 0, kind: 'added', leftEnd: 20, leftStart: 20, rightEnd: 120, rightStart: 20 },
    ];
    const curve = AnchorCurve.build(60, 160, groups);
    const rowH = 20;
    const vpH = 400;
    const targetRow = 90;
    const offset = curve.scrollOffsetForLine('additions', targetRow, rowH, vpH);
    const [, rightScroll] = curve.sideScrolls(offset, rowH, vpH);
    expect(Math.abs(rightScroll - targetRow * rowH)).toBeLessThan(1);
  });
});

describe('pairModifiedHunkLines and computeInlineChangedRuns', () => {
  test('matches most similar lines in order for uneven replacement hunks', () => {
    const pairs = pairModifiedHunkLines(
      ['App::new().run();'],
      ['let config = Config::load()?;', 'App::new(config).run();'],
    );
    expect(pairs).toEqual([[0, 1]]);
  });

  test('computes word-level inline changed ranges and merges whitespace gaps', () => {
    const { newRuns, oldRuns } = computeInlineChangedRuns(
      'const value = computeOld(alpha, beta);',
      'const value = computeNew(alpha, gamma);',
    );
    expect(oldRuns.map(([s, e]) => 'const value = computeOld(alpha, beta);'.slice(s, e))).toEqual([
      'computeOld',
      'beta',
    ]);
    expect(newRuns.map(([s, e]) => 'const value = computeNew(alpha, gamma);'.slice(s, e))).toEqual([
      'computeNew',
      'gamma',
    ]);
  });

  test('suppresses noisy inline highlights when lines are too dissimilar', () => {
    const { newRuns, oldRuns } = computeInlineChangedRuns(
      'completely different statement one',
      '9876543210 xyz !@#$%^&*()',
    );
    expect(oldRuns).toEqual([]);
    expect(newRuns).toEqual([]);
  });
});

describe('buildConnectedDiffDocument', () => {
  test('locates visible lines on each side across folds, insertions and annotations', () => {
    const oldLines = Array.from({ length: 120 }, (_, index) => `line ${index + 1}`);
    const newLines = [...oldLines];
    newLines.splice(86, 2, 'modified');
    newLines.splice(17, 0, 'a much wider inserted line', 'inserted');
    const fileDiff = parseDiffFromFile(
      { contents: oldLines.join('\n'), name: 'changes.ts' },
      { contents: newLines.join('\n'), name: 'changes.ts' },
    );
    const doc = buildConnectedDiffDocument({
      annotations: [{ lineNumber: 19, metadata: 'comment', side: 'additions' }],
      fileDiff,
    });
    expect(doc.maxLineLength).toBe('a much wider inserted line'.length);
    expect(doc.segments.some((segment) => segment.type === 'annotation')).toBe(true);
    for (const side of ['deletions', 'additions'] as const) {
      expect(findConnectedLineLocation(doc, side, 50)).toBeUndefined();
      expect(findConnectedLineLocation(doc, side, 121)).toBeUndefined();
      for (const [segmentIndex, segment] of doc.segments.entries()) {
        if (segment.type === 'block') {
          const rows = side === 'additions' ? segment.block.rightRows : segment.block.leftRows;
          for (const [localRowIx, row] of rows.entries()) {
            if (row.type === 'line') {
              expect(findConnectedLineLocation(doc, side, row.lineNumber)).toEqual({
                localRowIx,
                segmentIndex,
              });
            }
          }
        }
      }
    }
  });

  test('uses the original positional pair across annotation splits in a large replacement', () => {
    const oldLines = Array.from({ length: 25 }, (_, i) => `const oldName = ${i};`);
    const newLines = Array.from({ length: 30 }, (_, i) => `const newName = ${i};`);
    const fileDiff = parseDiffFromFile(
      { contents: oldLines.join('\n'), name: 'many.ts' },
      { contents: newLines.join('\n'), name: 'many.ts' },
    );
    const doc = buildConnectedDiffDocument({
      annotations: [{ lineNumber: 12, metadata: 'comment', side: 'additions' }],
      fileDiff,
    });
    const tail = doc.segments.at(-1)!;
    expect(tail.type).toBe('block');
    if (tail.type === 'block') {
      const [first, last] = [tail.block.rightRows[0]!, tail.block.rightRows.at(-1)!];
      expect(first.type === 'line' && first.lineNumber).toBe(13);
      expect(first.type === 'line' && first.inlineChangedRanges).toEqual([[6, 13]]);
      expect(last.type === 'line' && last.inlineChangedRanges).toEqual([]);
    }
  });

  test('builds compact unpadded columns with semantic change kinds and fold ribbons', () => {
    const oldLines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
    const newLines = [...oldLines];
    // Pure insertion at line 3 (+3 lines)
    newLines.splice(2, 0, 'inserted 1', 'inserted 2', 'inserted 3');
    // Modification near line 35
    newLines[37] = 'line 35 updated';

    const fileDiff = parseDiffFromFile(
      { contents: `${oldLines.join('\n')}\n`, name: 'sample.ts' },
      { contents: `${newLines.join('\n')}\n`, name: 'sample.ts' },
    );
    const doc = buildConnectedDiffDocument({ fileDiff });

    expect(doc.hasNoRows).toBe(false);
    expect(doc.segments).toHaveLength(1);
    const block = doc.segments[0]!;
    expect(block.type).toBe('block');
    if (block.type !== 'block') {
      return;
    }

    // Left has fewer rows than right because pure insertion adds 0 rows on left (compact unpadded).
    expect(block.block.rightRows.length - block.block.leftRows.length).toBe(3);
    expect(block.block.groups.map((group) => group.kind)).toEqual(['added', 'modified']);
    // Fold separator between the two hunks is paired into foldConnectors for neutral Bézier ribbons.
    expect(block.block.foldConnectors.length).toBeGreaterThanOrEqual(1);
    // Modified line has inline changed ranges populated.
    const modifiedRight = block.block.rightRows.find(
      (row) => row.type === 'line' && row.changeKind === 'modified',
    );
    expect(
      modifiedRight?.type === 'line' && modifiedRight.inlineChangedRanges.length,
    ).toBeGreaterThan(0);
  });

  test('keeps normal modified Bézier ribbons unbroken when commented and emits comments below', () => {
    const fileDiff = parseDiffFromFile(
      { contents: 'a\nold1\nold2\nb\n', name: 'mod.ts' },
      { contents: 'a\nnew1\nnew2\nnew3\nb\n', name: 'mod.ts' },
    );
    const annotations: Array<DiffLineAnnotation<string>> = [
      { lineNumber: 2, metadata: 'comment-on-mod', side: 'additions' },
    ];
    const doc = buildConnectedDiffDocument({ annotations, fileDiff });

    // Segment 0: block containing 'a' + unbroken modified group; Segment 1: annotation; Segment 2: 'b'
    expect(doc.segments.map((segment) => segment.type)).toEqual(['block', 'annotation', 'block']);
    const firstBlock = doc.segments[0]!;
    expect(firstBlock.type === 'block' && firstBlock.block.groups).toEqual([
      { hunkIndex: 0, kind: 'modified', leftEnd: 3, leftStart: 1, rightEnd: 4, rightStart: 1 },
    ]);
  });

  test('expands hidden unchanged lines via expandedHunks and expandUnchanged', () => {
    const oldLines = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`);
    const newLines = [...oldLines];
    newLines[25] = 'line 26 changed';
    const fileDiff = parseDiffFromFile(
      { contents: `${oldLines.join('\n')}\n`, name: 'expand.ts' },
      { contents: `${newLines.join('\n')}\n`, name: 'expand.ts' },
    );

    const collapsedDoc = buildConnectedDiffDocument({ fileDiff });
    const firstCollapsedBlock = collapsedDoc.segments[0]!;
    expect(
      firstCollapsedBlock.type === 'block' && firstCollapsedBlock.block.foldConnectors.length,
    ).toBe(2);

    const expandedMap = new Map([[0, growHunkExpansionRegion(undefined, 'both', 100)]]);
    const partiallyExpanded = buildConnectedDiffDocument({ expandedHunks: expandedMap, fileDiff });
    const partBlock = partiallyExpanded.segments[0]!;
    expect(partBlock.type === 'block' && partBlock.block.foldConnectors.length).toBe(1);

    const fullDoc = buildConnectedDiffDocument({ expandUnchanged: true, fileDiff });
    const fullBlock = fullDoc.segments[0]!;
    expect(fullBlock.type === 'block' && fullBlock.block.foldConnectors.length).toBe(0);
    expect(fullBlock.type === 'block' && fullBlock.block.leftRows.length).toBe(50);
  });

  test('handles patch-only partial diffs with expandable folds when canHydrateContext is true', () => {
    const patch =
      'diff --git a/ctx.ts b/ctx.ts\n--- a/ctx.ts\n+++ b/ctx.ts\n@@ -10,3 +10,3 @@\n b\n-c\n+C\n d\n';
    const fileDiff = parsePatchFiles(patch)[0]!.files[0]!;
    const doc = buildConnectedDiffDocument({ canHydrateContext: true, fileDiff });
    const block = doc.segments[0]!;
    expect(block.type).toBe('block');
    if (block.type === 'block') {
      const folds = block.block.leftRows.filter((row) => row.type === 'fold');
      expect(folds.length).toBe(2); // leading + unknown trailing
      expect(folds[0]!.isExpandable).toBe(true);
    }
  });
});

describe('wrapped row layout', () => {
  test('accounts for word boundaries, long words and tabs independently on each side', () => {
    const fileDiff = parseDiffFromFile(
      { contents: 'one\ntwo\n', name: 'wrap.ts' },
      { contents: 'a bbbbbbb\n\tabcd\n', name: 'wrap.ts' },
    );
    const segment = buildConnectedDiffDocument({ fileDiff }).segments[0]!;
    expect(segment.type).toBe('block');
    if (segment.type === 'block') {
      // 20px of padding and five monospace columns in each pane.
      const cols = {
        ...computeSplitColumnsLayout(320, 10, 1),
        leftCodeWidth: 52,
        rightCodeWidth: 52,
      };
      const layout = estimateWrappedBlockLayout(segment.block, cols, 6.2, 20);
      expect(layout.deletions).toEqual([0, 20, 40]);
      expect(layout.additions).toEqual([0, 60, 100]);
      expect(wrappedBlockHeight(layout)).toBe(100);
      expect(wrappedRowAt(layout.additions, 59)).toBe(0);
      expect(wrappedRowAt(layout.additions, 60)).toBe(1);
      expect(wrappedRowAt(layout.deletions, 60)).toBe(2);
    }
  });

  test('only changes offsets for new measurements and carries the correction past the window', () => {
    const original = [0, 20, 40, 80, 100, 120];
    expect(updateWrappedOffsets(original, 1, [20, 40])).toBe(original);
    expect(updateWrappedOffsets(original, 1, [0, 0])).toBe(original);
    const corrected = updateWrappedOffsets(original, 1, [60, 20]);
    expect(corrected).toEqual([0, 20, 80, 100, 120, 140]);
    expect(updateWrappedOffsets(corrected, 3, [40])).toEqual([0, 20, 80, 100, 140, 160]);
    expect(original).toEqual([0, 20, 40, 80, 100, 120]);
  });
});

describe('connector collection and Canvas Bézier painter', () => {
  const palette = resolveConnectorPalette(null, true);

  test('binary-search connector culling drops off-screen hunks and paints folds first', () => {
    const groups: Array<BlockChangeGroup> = [
      { hunkIndex: 0, kind: 'added', leftEnd: 2, leftStart: 2, rightEnd: 5, rightStart: 2 },
      { hunkIndex: 1, kind: 'modified', leftEnd: 52, leftStart: 50, rightEnd: 56, rightStart: 53 },
      {
        hunkIndex: 2,
        kind: 'deleted',
        leftEnd: 205,
        leftStart: 200,
        rightEnd: 203,
        rightStart: 203,
      },
    ];
    const connectors = collectVisibleConnectors({
      blockBotInCanvas: 3000,
      blockTopInCanvas: -900,
      canvasHeight: 400,
      foldConnectors: [
        [1, 1],
        [49, 52],
        [199, 202],
      ],
      groups,
      leftOriginY: -900,
      palette,
      rightOriginY: -900,
      rowHeight: 20,
    });

    // Only hunk 1 (around y = 100..220 in canvas coords) and its adjacent fold should survive culling.
    expect(connectors).toHaveLength(2);
    expect(connectors[0]!.colors).toEqual(palette.fold);
    expect(connectors[1]!.kind).toBe('modified');
  });

  test('paintConnectedDiffCanvas uses flat rects for aligned modified bands and Bézier curves for shifted bands', () => {
    const cols = computeSplitColumnsLayout(1000, 13, 3);

    // Axis-aligned flat modified band -> fast path fillRect, zero bezierCurveTo calls.
    const flatCtx = makeCanvasCtx();
    const flatConnector: PaintedConnector = {
      colors: palette.modified,
      kind: 'modified',
      ly0: 20,
      ly1: 60,
      ry0: 20,
      ry1: 60,
    };
    paintConnectedDiffCanvas(flatCtx as unknown as CanvasRenderingContext2D, 1000, 200, cols, [
      flatConnector,
    ]);
    expect(flatCtx.fillRect).toHaveBeenCalled();
    expect(flatCtx.bezierCurveTo).not.toHaveBeenCalled();

    // Added flare, Deleted taper, and shifted Modified band -> smooth cubic Bézier curves.
    const curvedCtx = makeCanvasCtx();
    const curvedConnectors: Array<PaintedConnector> = [
      { colors: palette.added, kind: 'added', ly0: 20.5, ly1: 20.5, ry0: 20, ry1: 80 },
      { colors: palette.deleted, kind: 'deleted', ly0: 40, ly1: 100, ry0: 90.5, ry1: 90.5 },
      { colors: palette.modified, kind: 'modified', ly0: 110, ly1: 150, ry0: 130, ry1: 190 },
    ];
    paintConnectedDiffCanvas(
      curvedCtx as unknown as CanvasRenderingContext2D,
      1000,
      300,
      cols,
      curvedConnectors,
    );
    expect(curvedCtx.bezierCurveTo).toHaveBeenCalled();
    expect(curvedCtx.stroke).toHaveBeenCalled();
    expect(curvedCtx.fill).toHaveBeenCalled();
  });

  test('collectVisibleConnectors maps measured variable row heights accurately', () => {
    const connectors = collectVisibleConnectors({
      blockBotInCanvas: 160,
      blockTopInCanvas: 0,
      canvasHeight: 160,
      foldConnectors: [],
      groups: [
        { hunkIndex: 0, kind: 'added', leftEnd: 1, leftStart: 1, rightEnd: 3, rightStart: 1 },
      ],
      leftOriginY: 0,
      palette,
      rightOriginY: 0,
      rowHeight: 20,
      wrapped: { additions: [0, 20, 80, 140], deletions: [0, 40] },
    });
    expect(connectors).toHaveLength(1);
    expect(connectors[0]!.ly0).toBe(40.5);
    expect(connectors[0]!.ry0).toBe(20);
    expect(connectors[0]!.ry1).toBe(140);
  });

  test('keeps wrapped ribbons crossing the canvas even when both ends are outside it', () => {
    const connectors = collectVisibleConnectors({
      blockBotInCanvas: 420,
      blockTopInCanvas: -400,
      canvasHeight: 120,
      foldConnectors: [
        [0, 0],
        [2, 2],
        [5, 5],
      ],
      groups: [
        { hunkIndex: 0, kind: 'modified', leftEnd: 4, leftStart: 3, rightEnd: 4, rightStart: 3 },
      ],
      leftOriginY: -400,
      palette,
      rightOriginY: -400,
      rowHeight: 20,
      wrapped: {
        additions: [0, 20, 600, 620, 640, 800, 820],
        deletions: [0, 20, 200, 220, 240, 800, 820],
      },
    });
    expect(connectors).toMatchObject([
      { colors: palette.fold, ly0: -200, ly1: -180, ry0: 200, ry1: 220 },
      { colors: palette.modified, ly0: -180, ly1: -160, ry0: 220, ry1: 240 },
    ]);
  });

  test('resolveConnectorPalette calibrates dark and light modified inline contrast', () => {
    const darkPalette = resolveConnectorPalette(null, true);
    const lightPalette = resolveConnectorPalette(null, false);
    expect(darkPalette.modified.inlineBg).toBe('rgba(47, 124, 246, 0.50)');
    expect(lightPalette.modified.inlineBg).toBe('rgba(37, 99, 235, 0.34)');
  });
});

describe('mergeCodeHighlightLayers and buildSplitSideHeaderInfo', () => {
  test('merges syntax tokens, inline changes, and search highlights in a single sweep', () => {
    const spans = mergeCodeHighlightLayers(
      'const alpha = beta;',
      [
        { color: '#569cd6', end: 5, start: 0 },
        { color: '#9cdcfe', end: 11, start: 6 },
      ],
      [[6, 11]],
      [{ current: true, end: 18, start: 14 }],
    );
    expect(spans.map((span) => span.text).join('')).toBe('const alpha = beta;');
    expect(spans.find((span) => span.text === 'alpha')).toMatchObject({
      color: '#9cdcfe',
      inlineChanged: true,
      searchMatch: 'none',
    });
    expect(spans.find((span) => span.text === 'beta')).toMatchObject({
      inlineChanged: false,
      searchMatch: 'current',
    });
  });

  test('derives clear side header labels across working-tree, branch-diff, and PR sources', () => {
    const file = createChangedFile('src/app.ts');
    const wt = buildSplitSideHeaderInfo({
      additions: 3,
      deletions: 1,
      file,
      section: file.sections[0]!,
      source: { type: 'working-tree' },
      totalHunks: 2,
    });
    expect(wt).toMatchObject({
      additions: 3,
      deletions: 1,
      leftLabel: 'HEAD',
      leftLocked: true,
      rightLabel: 'Working Tree',
      totalHunks: 2,
    });

    const pr = buildSplitSideHeaderInfo({
      additions: 5,
      deletions: 0,
      file: { ...file, status: 'added' },
      section: file.sections[0]!,
      source: {
        number: 42,
        provider: 'github',
        title: 'PR',
        type: 'pull-request',
        url: 'https://github.com/a/b/pull/42',
      },
      totalHunks: 1,
    });
    expect(pr).toMatchObject({
      leftLabel: 'Empty',
      rightLabel: 'PR #42',
    });
  });
});

describe('document caching, lazy inline diffs, and layout estimation', () => {
  test('WeakMap cache reuses documents across identical options and search scans, and invalidates on in-place hydration or mutations', () => {
    const fileDiff = parseDiffFromFile(
      { contents: 'a\noldLine\nb\n', name: 'cache.ts' },
      { contents: 'a\nnewLine\nb\n', name: 'cache.ts' },
    );

    const doc1 = buildConnectedDiffDocument({
      annotations: [],
      canHydrateContext: true,
      expandedHunks: new Map(),
      fileDiff,
    });
    // Non-partial diff normalizes `canHydrateContext` so search scans hit the same cached doc.
    const doc2 = buildConnectedDiffDocument({
      annotations: [],
      canHydrateContext: false,
      expandedHunks: new Map(),
      fileDiff,
    });
    expect(doc2).toBe(doc1);

    // Mutating caller-provided expandedHunks Map in place must bust cache.
    const mutableExpanded = new Map<number, { fromEnd: number; fromStart: number }>();
    const docBeforeMut = buildConnectedDiffDocument({ expandedHunks: mutableExpanded, fileDiff });
    expect(docBeforeMut).toBe(doc1);
    mutableExpanded.set(0, { fromEnd: 0, fromStart: 10 });
    const docAfterMut = buildConnectedDiffDocument({ expandedHunks: mutableExpanded, fileDiff });
    expect(docAfterMut).not.toBe(doc1);

    // Mutating caller-provided annotations array in place must bust cache.
    const mutableAnns: Array<DiffLineAnnotation<string>> = [
      { lineNumber: 2, metadata: 'first', side: 'additions' },
    ];
    const docAnn1 = buildConnectedDiffDocument({ annotations: mutableAnns, fileDiff });
    expect(buildConnectedDiffDocument({ annotations: [...mutableAnns], fileDiff })).toBe(docAnn1);
    mutableAnns.push({ lineNumber: 3, metadata: 'second', side: 'additions' });
    const docAnn2 = buildConnectedDiffDocument({ annotations: mutableAnns, fileDiff });
    expect(docAnn2).not.toBe(docAnn1);

    // Partial diff keeps canHydrateContext distinct and invalidates after in-place hydratePartialDiff.
    const oldFull = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
    const newFull =
      Array.from({ length: 30 }, (_, i) => (i === 14 ? 'line 15 changed' : `line ${i + 1}`)).join(
        '\n',
      ) + '\n';
    const patch =
      'diff --git a/part.ts b/part.ts\n--- a/part.ts\n+++ b/part.ts\n@@ -14,3 +14,3 @@\n line 14\n-line 15\n+line 15 changed\n line 16\n';
    const partialDiff = parsePatchFiles(patch)[0]!.files[0]!;

    const partialSearchDoc = buildConnectedDiffDocument({
      canHydrateContext: false,
      fileDiff: partialDiff,
    });
    const partialCardDoc = buildConnectedDiffDocument({
      canHydrateContext: true,
      fileDiff: partialDiff,
    });
    expect(partialCardDoc).not.toBe(partialSearchDoc);
    expect(partialCardDoc.segments[0]!.type === 'block').toBe(true);

    hydratePartialDiff('merge', partialDiff, {
      newFile: { contents: newFull, name: 'part.ts' },
      oldFile: { contents: oldFull, name: 'part.ts' },
    });

    const hydratedDoc = buildConnectedDiffDocument({
      canHydrateContext: true,
      expandUnchanged: true,
      fileDiff: partialDiff,
    });
    expect(hydratedDoc).not.toBe(partialCardDoc);
    expect(hydratedDoc.segments[0]!.type === 'block').toBe(true);
    if (hydratedDoc.segments[0]!.type === 'block') {
      expect(hydratedDoc.segments[0]!.block.leftRows.length).toBe(30);
    }
  });

  test('lazy inlineChangedRanges on modified rows are referentially stable, enumerable, and match eager word diffs', () => {
    const fileDiff = parseDiffFromFile(
      {
        contents: 'const alpha = computeOld(x, y);\nconst keep = 1;\n',
        name: 'lazy.ts',
      },
      {
        contents: 'const alpha = computeNew(x, z);\nconst keep = 1;\n',
        name: 'lazy.ts',
      },
    );
    const doc = buildConnectedDiffDocument({ fileDiff });
    const seg = doc.segments[0]!;
    expect(seg.type).toBe('block');
    if (seg.type !== 'block') {
      return;
    }

    const leftRow = seg.block.leftRows[0]!;
    const rightRow = seg.block.rightRows[0]!;
    expect(leftRow.type).toBe('line');
    expect(rightRow.type).toBe('line');
    if (leftRow.type !== 'line' || rightRow.type !== 'line') {
      return;
    }

    const expected = computeInlineChangedRuns(leftRow.text, rightRow.text);
    expect(leftRow.inlineChangedRanges).toEqual(expected.oldRuns);
    expect(rightRow.inlineChangedRanges).toEqual(expected.newRuns);
    // Referential stability across repeated reads (required for React.memo / useMemo).
    expect(leftRow.inlineChangedRanges).toBe(leftRow.inlineChangedRanges);
    expect(rightRow.inlineChangedRanges).toBe(rightRow.inlineChangedRanges);
    // Enumerable own property compatibility.
    expect(Object.keys(leftRow)).toContain('inlineChangedRanges');
    expect({ ...leftRow }.inlineChangedRanges).toEqual(expected.oldRuns);
  });

  test('estimateConnectedDiffLayout matches buildConnectedDiffDocument across file shapes', () => {
    const cases = [
      // Multi-hunk collapsed & expanded
      (() => {
        const oldLines = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`);
        const newLines = [...oldLines];
        newLines.splice(3, 0, 'add A', 'add B');
        newLines[45] = 'line 44 modified';
        return parseDiffFromFile(
          { contents: `${oldLines.join('\n')}\n`, name: 'multi.ts' },
          { contents: `${newLines.join('\n')}\n`, name: 'multi.ts' },
        );
      })(),
      // Alternating insertions and deletions make the master taller than either side.
      parsePatchFiles(
        'diff --git a/m.ts b/m.ts\n--- a/m.ts\n+++ b/m.ts\n@@ -1,4 +1,4 @@\n-old1\n-old2\n shared\n+new1\n+new2\n tail\n',
      )[0]!.files[0]!,
      // Pure added file
      parseDiffFromFile(
        { contents: '', name: 'added.css' },
        {
          contents: Array.from({ length: 80 }, (_, i) => `.a${i} {}`).join('\n') + '\n',
          name: 'added.css',
        },
      ),
      // Pure deleted file
      parseDiffFromFile(
        {
          contents: Array.from({ length: 40 }, (_, i) => `del ${i}`).join('\n') + '\n',
          name: 'del.txt',
        },
        { contents: '', name: 'del.txt' },
      ),
      // Partial patch-only diff
      parsePatchFiles(
        'diff --git a/p.ts b/p.ts\n--- a/p.ts\n+++ b/p.ts\n@@ -12,3 +12,4 @@\n ctx\n-old\n+new1\n+new2\n ctx2\n',
      )[0]!.files[0]!,
    ];

    for (const fileDiff of cases) {
      for (const expandUnchanged of [false, true]) {
        const doc = buildConnectedDiffDocument({
          canHydrateContext: true,
          expandUnchanged,
          fileDiff,
        });
        const est = estimateConnectedDiffLayout({
          canHydrateContext: true,
          expandUnchanged,
          fileDiff,
        });
        const block = doc.segments[0]?.type === 'block' ? doc.segments[0].block : null;
        expect(est.hasNoRows).toBe(doc.hasNoRows);
        expect(est.additions).toBe(doc.additions);
        expect(est.deletions).toBe(doc.deletions);
        expect(est.totalHunks).toBe(doc.totalHunks);
        expect(est.lineNumberDigits).toBe(doc.lineNumberDigits);
        expect(est.metrics.leftLines).toBe(block?.leftRows.length ?? 0);
        expect(est.metrics.rightLines).toBe(block?.rightRows.length ?? 0);
        expect(est.metrics.masterLines).toBe(block?.curve.masterLines ?? 0);
        for (const viewport of [60, 400]) {
          expect(est.metrics.totalHeight(20, viewport)).toBe(
            block?.curve.totalHeight(20, viewport) ?? 0,
          );
        }
      }
    }
  });

  test('getContextDeletionLineMap caches and maps right context rows to paired deletion line numbers', () => {
    const oldLines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    const newLines = [...oldLines];
    newLines.splice(2, 0, 'ins 1', 'ins 2', 'ins 3');
    const fileDiff = parseDiffFromFile(
      { contents: `${oldLines.join('\n')}\n`, name: 'ctx-map.ts' },
      { contents: `${newLines.join('\n')}\n`, name: 'ctx-map.ts' },
    );
    const doc = buildConnectedDiffDocument({ fileDiff });
    const seg = doc.segments[0]!;
    expect(seg.type).toBe('block');
    if (seg.type !== 'block') {
      return;
    }

    const map1 = getContextDeletionLineMap(seg.block);
    const map2 = getContextDeletionLineMap(seg.block);
    expect(map2).toBe(map1);
    // Context line after 3 inserted lines: right line 6 corresponds to old line 3.
    const rowIxForNewLine6 = seg.block.rightRows.findIndex(
      (r) => r.type === 'line' && r.lineNumber === 6,
    );
    expect(rowIxForNewLine6).toBeGreaterThan(0);
    expect(map1.get(rowIxForNewLine6)).toBe(3);
  });
});

describe('ASCII and Unicode tokenization edge cases', () => {
  test('handles accented Latin, CJK, non-ASCII whitespace, and surrogate pairs without splitting UTF-16 pairs', () => {
    const oldStr = 'const résumé = format日本語("café\u00A0old", 🚀, 𝐀𝐁);';
    const newStr = 'const résumé = format日本語("café\u00A0new", 🔥, 𝐀𝐂);';
    const { newRuns, oldRuns } = computeInlineChangedRuns(oldStr, newStr);

    expect(oldRuns.map(([s, e]) => oldStr.slice(s, e))).toEqual(['old', '🚀', '𝐀𝐁']);
    expect(newRuns.map(([s, e]) => newStr.slice(s, e))).toEqual(['new', '🔥', '𝐀𝐂']);

    // Ensure no run boundary splits a surrogate pair.
    for (const [s, e] of oldRuns) {
      expect(oldStr.charCodeAt(s) < 0xdc_00 || oldStr.charCodeAt(s) > 0xdf_ff).toBe(true);
      expect(oldStr.charCodeAt(e - 1) < 0xd8_00 || oldStr.charCodeAt(e - 1) > 0xdb_ff).toBe(true);
    }
  });

  test('handles pure middle insertions, pure deletions, and large multi-token LCS lines', () => {
    // Pure middle insertion
    const ins = computeInlineChangedRuns(
      'call(alpha, omega);',
      'call(alpha, middle1, middle2, omega);',
    );
    expect(ins.oldRuns).toEqual([]);
    expect(
      ins.newRuns.map(([s, e]) => 'call(alpha, middle1, middle2, omega);'.slice(s, e)),
    ).toEqual(['middle1, middle2, ']);

    // Pure middle deletion
    const del = computeInlineChangedRuns('call(alpha, middle1, omega);', 'call(alpha, omega);');
    expect(del.newRuns).toEqual([]);
    expect(del.oldRuns.map(([s, e]) => 'call(alpha, middle1, omega);'.slice(s, e))).toEqual([
      'middle1, ',
    ]);

    // Large middle (m * n > 400 -> integer-ID interned LCS path)
    const sharedTail = Array.from({ length: 24 }, (_, i) => `arg${i}`).join(', ');
    const largeOld = `fn(firstOld, ${sharedTail}, lastOld);`;
    const largeNew = `fn(firstNew, ${sharedTail}, lastNew);`;
    const large = computeInlineChangedRuns(largeOld, largeNew);
    expect(large.oldRuns.map(([s, e]) => largeOld.slice(s, e))).toEqual(['firstOld', 'lastOld']);
    expect(large.newRuns.map(([s, e]) => largeNew.slice(s, e))).toEqual(['firstNew', 'lastNew']);
  });

  test('pairModifiedHunkLines pairs Unicode lines accurately via integer-ID token sorting', () => {
    const pairs = pairModifiedHunkLines(
      ['const 日本語 = computeOld(α, β);', 'return résumé;'],
      ['// 註解', 'const 日本語 = computeNew(α, β);', 'return résumé + 1;'],
    );
    expect(pairs).toEqual([
      [0, 1],
      [1, 2],
    ]);
  });
});

const evalCubic = (p0: number, p1: number, p2: number, p3: number, t: number) => {
  const mt = 1 - t;
  return mt * mt * mt * p0 + 3 * mt * mt * t * p1 + 3 * mt * t * t * p2 + t * t * t * p3;
};

describe('canvas Bézier clipping, fast paths, and connectorsMatch invariants', () => {
  const palette = resolveConnectorPalette(null, true);

  test('computeClippedBridgeBezier matches exact full cubic Bézier geometry and bounds all control points', () => {
    const out = new Float64Array(10);
    const x0 = 0;
    const x1 = 48;
    const midX = 24;
    const yMin = -4;
    const yMax = 884;

    const testCurves: Array<readonly [number, number]> = [
      [-24_000, 24_880], // giant increasing (5k-line added scrolled to middle)
      [24_880, -24_000], // giant decreasing (5k-line deleted scrolled to middle)
      [0.5, 24_880], // starts inside, extends far below
      [-24_000, 420], // starts far above, ends inside
      [100, 260], // fully inside
    ];

    for (const [y0, y1] of testCurves) {
      const hit = computeClippedBridgeBezier(x0, y0, x1, y1, yMin, yMax, out);
      expect(hit).toBe(true);

      const [q0x, q0y, q1x, q1y, q2x, q2y, q3x, q3y, ta, tb] = [
        out[0]!,
        out[1]!,
        out[2]!,
        out[3]!,
        out[4]!,
        out[5]!,
        out[6]!,
        out[7]!,
        out[8]!,
        out[9]!,
      ];

      // Every single control point must lie strictly inside [x0, x1] x [yMin, yMax].
      for (const qx of [q0x, q1x, q2x, q3x]) {
        expect(qx).toBeGreaterThanOrEqual(x0 - 1e-9);
        expect(qx).toBeLessThanOrEqual(x1 + 1e-9);
      }
      for (const qy of [q0y, q1y, q2y, q3y]) {
        expect(qy).toBeGreaterThanOrEqual(yMin - 1e-6);
        expect(qy).toBeLessThanOrEqual(yMax + 1e-6);
      }

      // Every sampled point on the clipped cubic matches the original full cubic to < 1e-5 px.
      for (let step = 0; step <= 20; step += 1) {
        const u = step / 20;
        const t = ta + u * (tb - ta);
        const expectedX = evalCubic(x0, midX, midX, x1, t);
        const expectedY = evalCubic(y0, y0, y1, y1, t);
        const actualX = evalCubic(q0x, q1x, q2x, q3x, u);
        const actualY = evalCubic(q0y, q1y, q2y, q3y, u);
        expect(Math.abs(actualX - expectedX)).toBeLessThan(1e-5);
        expect(Math.abs(actualY - expectedY)).toBeLessThan(1e-5);
      }
    }

    // Completely off-screen curves return false.
    expect(computeClippedBridgeBezier(0, -5000, 48, -10, yMin, yMax, out)).toBe(false);
    expect(computeClippedBridgeBezier(0, 900, 48, 5000, yMin, yMax, out)).toBe(false);
  });

  test('paintConnectedBridgeCanvas bounds all coordinates for giant 5k-line pure-Added and pure-Deleted bands', () => {
    const height = 880;
    const maxYBound = height + 4.01;
    const minYBound = -4.01;

    const assertBoundedPaint = (connector: PaintedConnector) => {
      const ctx = makeCanvasCtx();
      paintConnectedBridgeCanvas(ctx as unknown as CanvasRenderingContext2D, 48, height, [
        connector,
      ]);

      for (const call of ctx.bezierCurveTo.mock.calls) {
        const [, cp1y, , cp2y, , y] = call as Array<number>;
        for (const coord of [cp1y!, cp2y!, y!]) {
          expect(coord).toBeGreaterThanOrEqual(minYBound);
          expect(coord).toBeLessThanOrEqual(maxYBound);
        }
      }
      for (const call of ctx.moveTo.mock.calls) {
        const [, y] = call as Array<number>;
        expect(y!).toBeGreaterThanOrEqual(minYBound);
        expect(y!).toBeLessThanOrEqual(maxYBound);
      }
      for (const call of ctx.lineTo.mock.calls) {
        const [, y] = call as Array<number>;
        expect(y!).toBeGreaterThanOrEqual(minYBound);
        expect(y!).toBeLessThanOrEqual(maxYBound);
      }
      // Off-screen top border should be culled; only 1 batched stroke for visible bottom curve.
      expect(ctx.stroke).toHaveBeenCalledTimes(1);
      expect(ctx.fill).toHaveBeenCalledTimes(1);
    };

    assertBoundedPaint({
      colors: palette.added,
      kind: 'added',
      ly0: -24_000,
      ly1: -24_000,
      ry0: -24_000,
      ry1: 24_880,
    });
    assertBoundedPaint({
      colors: palette.deleted,
      kind: 'deleted',
      ly0: -24_000,
      ly1: 24_880,
      ry0: -24_000,
      ry1: -24_000,
    });
  });

  test('paintConnectedBridgeCanvas uses full-slice fillRect fast path for giant modified bands covering the viewport', () => {
    const ctx = makeCanvasCtx();
    paintConnectedBridgeCanvas(ctx as unknown as CanvasRenderingContext2D, 48, 600, [
      {
        colors: palette.modified,
        kind: 'modified',
        ly0: -5000,
        ly1: 5000,
        ry0: -4800,
        ry1: 5200,
      },
    ]);
    expect(ctx.fillRect).toHaveBeenCalledWith(0, 0, 48, 600);
    expect(ctx.bezierCurveTo).not.toHaveBeenCalled();
    expect(ctx.stroke).not.toHaveBeenCalled();
  });

  test('paintConnectedBridgeCanvas batches alternating multi-hunk connectors by color bucket with folds first', () => {
    const ctx = makeCanvasCtx();
    const connectors: Array<PaintedConnector> = [
      { colors: palette.fold, kind: 'modified', ly0: 0, ly1: 20, ry0: 10, ry1: 30 },
      { colors: palette.added, kind: 'added', ly0: 40.5, ly1: 40.5, ry0: 40, ry1: 80 },
      { colors: palette.deleted, kind: 'deleted', ly0: 90, ly1: 130, ry0: 100.5, ry1: 100.5 },
      { colors: palette.added, kind: 'added', ly0: 140.5, ly1: 140.5, ry0: 140, ry1: 180 },
      { colors: palette.deleted, kind: 'deleted', ly0: 190, ly1: 230, ry0: 200.5, ry1: 200.5 },
    ];
    paintConnectedBridgeCanvas(ctx as unknown as CanvasRenderingContext2D, 48, 400, connectors);

    // 3 distinct colors (fold, added, deleted) -> 3 batched fill() and 3 batched stroke() calls instead of 5 fills + 10 strokes.
    expect(ctx.fill).toHaveBeenCalledTimes(3);
    expect(ctx.stroke).toHaveBeenCalledTimes(3);
  });

  test('connectorsMatch checks tolerances, colors, kinds, and lengths accurately', () => {
    const base: Array<PaintedConnector> = [
      { colors: palette.added, kind: 'added', ly0: 10.5, ly1: 10.5, ry0: 10, ry1: 50 },
    ];
    expect(connectorsMatch(null, base)).toBe(false);
    expect(connectorsMatch([], base)).toBe(false);
    expect(
      connectorsMatch(base, [
        { colors: palette.added, kind: 'added', ly0: 10.54, ly1: 10.5, ry0: 10, ry1: 50 },
      ]),
    ).toBe(true);
    expect(
      connectorsMatch(base, [
        { colors: palette.added, kind: 'added', ly0: 10.6, ly1: 10.5, ry0: 10, ry1: 50 },
      ]),
    ).toBe(false);
    expect(
      connectorsMatch(base, [
        { colors: palette.deleted, kind: 'added', ly0: 10.5, ly1: 10.5, ry0: 10, ry1: 50 },
      ]),
    ).toBe(false);
  });
});
