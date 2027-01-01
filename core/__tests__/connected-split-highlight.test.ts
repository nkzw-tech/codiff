import {
  disposeHighlighter,
  getHighlighterOptions,
  getSharedHighlighter,
  hydratePartialDiff,
  parseDiffFromFile,
  parsePatchFiles,
  type ThemedToken,
} from '@pierre/diffs';
import { afterEach, describe, expect, test, vi } from 'vite-plus/test';
import { workerHighlighterOptions, type CodeHighlighterOptions } from '../lib/code-view-options.ts';
import {
  clearConnectedHighlightCache,
  getCachedHighlightedDiffLines,
  highlightConnectedDiffLines,
  mergeCodeHighlightLayers,
  type LineSearchHighlight,
  type SyntaxTokenRun,
} from '../lib/connected-split-highlight.ts';

type CharStyle = {
  color?: string;
  fontStyle?: number;
};

function expandRunsToCharStyles(
  lineText: string,
  runs: ReadonlyArray<SyntaxTokenRun>,
): Array<CharStyle> {
  const styles: Array<CharStyle> = Array.from({ length: lineText.length }, () => ({}));
  for (const run of runs) {
    const start = Math.max(0, run.start);
    const end = Math.min(lineText.length, run.end);
    for (let idx = start; idx < end; idx += 1) {
      styles[idx] = {
        color: run.color,
        fontStyle: run.fontStyle || undefined,
      };
    }
  }
  return styles;
}

function expandThemedTokensToCharStyles(
  lineText: string,
  tokens: ReadonlyArray<ThemedToken>,
): Array<CharStyle> {
  const styles: Array<CharStyle> = Array.from({ length: lineText.length }, () => ({}));
  let cursor = 0;
  for (const token of tokens) {
    const len = token.content.length;
    if (len === 0) {
      continue;
    }
    const start = cursor;
    const end = Math.min(lineText.length, start + len);
    cursor = start + len;
    if (token.color || token.fontStyle) {
      for (let idx = start; idx < end; idx += 1) {
        styles[idx] = {
          color: token.color,
          fontStyle: token.fontStyle || undefined,
        };
      }
    }
  }
  return styles;
}

function assertRunsCoalesced(lines: ReadonlyArray<ReadonlyArray<SyntaxTokenRun>>): void {
  for (const runs of lines) {
    for (let idx = 1; idx < runs.length; idx += 1) {
      const prev = runs[idx - 1]!;
      const curr = runs[idx]!;
      const identicalContiguous =
        prev.end === curr.start && prev.color === curr.color && prev.fontStyle === curr.fontStyle;
      expect(identicalContiguous).toBe(false);
    }
  }
}

function makeFullSampleLines(fifth: string): string {
  return Array.from({ length: 10 }, (_, idx) =>
    idx === 4 ? fifth : `const line${idx + 1} = ${idx + 1};`,
  ).join('\n');
}

function makeLargeSampleDiff(name: string) {
  const body = `${Array.from({ length: 1200 }, (_, i) => `export const v${i} = ${i};`).join('\n')}\n`;
  return parseDiffFromFile({ contents: body, name }, { contents: `${body}// end\n`, name });
}

afterEach(async () => {
  vi.restoreAllMocks();
  clearConnectedHighlightCache();
  await disposeHighlighter();
});

describe('highlightConnectedDiffLines — highlights backend parity & coalescing', () => {
  test('matches full codeToTokens per character for dark (Dunkel) and light (Licht) themes and coalesces adjacent runs', async () => {
    const oldCode = [
      '/* leading block comment',
      ' * across multiple lines',
      ' */',
      'export function compute(alpha: number, beta: string): string {',
      '  const msg = `hello ${alpha} and ${beta}`;',
      '  return msg.trim();',
      '}',
      '',
    ].join('\n');
    const newCode = [
      '/* leading block comment',
      ' * across multiple lines',
      ' */',
      'export function compute(alpha: number, beta: string): string {',
      '  const longLiteral = "' + 'x'.repeat(2100) + '";',
      '  const msg = `hi ${alpha} and ${beta} ${longLiteral}`;',
      '  return msg.trim();',
      '}',
      '',
    ].join('\n');

    const fileDiff = parseDiffFromFile(
      { contents: oldCode, name: 'src/sample.ts' },
      { contents: newCode, name: 'src/sample.ts' },
    );

    for (const isDark of [true, false]) {
      const themeName = isDark
        ? workerHighlighterOptions.theme.dark
        : workerHighlighterOptions.theme.light;
      const highlighted = await highlightConnectedDiffLines(
        fileDiff,
        workerHighlighterOptions,
        isDark,
      );
      expect(highlighted).not.toBeNull();
      assertRunsCoalesced(highlighted!.deletionLines);
      assertRunsCoalesced(highlighted!.additionLines);

      const hl = await getSharedHighlighter(getHighlighterOptions('ts', workerHighlighterOptions));
      const refDel = hl.codeToTokens(oldCode.replace(/\n$/, ''), {
        lang: 'ts',
        theme: themeName,
        tokenizeMaxLineLength: 2000,
      }).tokens;
      const refAdd = hl.codeToTokens(newCode.replace(/\n$/, ''), {
        lang: 'ts',
        theme: themeName,
        tokenizeMaxLineLength: 2000,
      }).tokens;

      expect(highlighted!.deletionLines).toHaveLength(refDel.length);
      expect(highlighted!.additionLines).toHaveLength(refAdd.length);

      const oldLines = oldCode.replace(/\n$/, '').split('\n');
      for (let i = 0; i < oldLines.length; i += 1) {
        expect(expandRunsToCharStyles(oldLines[i]!, highlighted!.deletionLines[i]!)).toEqual(
          expandThemedTokensToCharStyles(oldLines[i]!, refDel[i]!),
        );
      }

      const newLines = newCode.replace(/\n$/, '').split('\n');
      for (let i = 0; i < newLines.length; i += 1) {
        expect(expandRunsToCharStyles(newLines[i]!, highlighted!.additionLines[i]!)).toEqual(
          expandThemedTokensToCharStyles(newLines[i]!, refAdd[i]!),
        );
      }
    }

    // Dark and light themes produce distinct syntax colors.
    const dark = getCachedHighlightedDiffLines(fileDiff, workerHighlighterOptions, true)!;
    const light = getCachedHighlightedDiffLines(fileDiff, workerHighlighterOptions, false)!;
    expect(dark.deletionLines[3]).not.toEqual(light.deletionLines[3]);
  });

  test('supports custom extensions (.cts/.mts), CSS coalescing, and CRLF line endings', async () => {
    const css = [
      '.connected-diff-row {',
      '  background-color: var(--code-bg);',
      '  display: flex;',
      '  margin: 0 4px 8px 12px;',
      '}',
    ].join('\r\n');
    const cssDiff = parseDiffFromFile(
      { contents: `${css}\r\n`, name: 'styles/panel.css' },
      { contents: `${css}\r\n`, name: 'styles/panel.css' },
    );

    const cssHighlighted = await highlightConnectedDiffLines(
      cssDiff,
      workerHighlighterOptions,
      true,
    );
    expect(cssHighlighted).not.toBeNull();
    // Identical sides reuse the exact same array reference.
    expect(cssHighlighted!.additionLines).toBe(cssHighlighted!.deletionLines);
    assertRunsCoalesced(cssHighlighted!.additionLines);

    // Coalescing produces strictly fewer runs than raw tokens on CSS declarations.
    const hl = await getSharedHighlighter(getHighlighterOptions('css', workerHighlighterOptions));
    const rawCssTokens = hl.codeToTokens(css.replaceAll('\r\n', '\n'), {
      lang: 'css',
      theme: 'Dunkel',
      tokenizeMaxLineLength: 2000,
    }).tokens;
    const rawCount = rawCssTokens.reduce((sum, line) => sum + line.length, 0);
    const coalescedCount = cssHighlighted!.additionLines.reduce(
      (sum, line) => sum + line.length,
      0,
    );
    expect(coalescedCount).toBeLessThan(rawCount);

    // Custom extension .mts resolves to TypeScript and highlights keywords.
    const mtsDiff = parseDiffFromFile(
      { contents: 'export type Value = number;\n', name: 'mod.mts' },
      { contents: 'export type Value = string;\n', name: 'mod.mts' },
    );
    const mtsHighlighted = await highlightConnectedDiffLines(
      mtsDiff,
      workerHighlighterOptions,
      true,
    );
    expect(mtsHighlighted?.additionLines[0]?.length).toBeGreaterThan(1);
  });
});

describe('highlightConnectedDiffLines — Shiki incremental stream tokenization', () => {
  test('matches full codeToTokens across chunk boundaries for multiline block comments and template literals', async () => {
    const shikiOptions = {
      ...workerHighlighterOptions,
      preferredHighlighter: 'shiki-js',
      theme: { dark: 'github-dark', light: 'github-light' },
    } as unknown as CodeHighlighterOptions;

    // Exceeds SHIKI_STREAM_BATCH_LINES (8) across multiple multiline constructs
    // so chunk boundaries split block comments, template literals, and interpolations.
    const lines = [
      '/*',
      ...Array.from(
        { length: 22 },
        (_, idx) => ` * multiline block comment line ${idx}: const fakeKeyword = ${idx};`,
      ),
      ' */',
      'export const template = `header',
      ...Array.from({ length: 20 }, (_, idx) => `  row ${idx}: \${computeValue(${idx}, "tag")}`),
      'footer`;',
      '',
      'export function run(input: ReadonlyArray<number>): number {',
      ...Array.from({ length: 16 }, (_, idx) => `  const v${idx} = input[${idx}] ?? ${idx};`),
      '  return v0 + v1;',
      '}',
    ];
    const oldCode = `${lines.join('\n')}\n`;
    const newCode = `${lines.map((line, idx) => (idx === 30 ? `${line} // modified` : line)).join('\n')}\n`;
    const fileDiff = parseDiffFromFile(
      { contents: oldCode, name: 'src/multiline.ts' },
      { contents: newCode, name: 'src/multiline.ts' },
    );

    const highlighted = await highlightConnectedDiffLines(fileDiff, shikiOptions, true);
    expect(highlighted).not.toBeNull();
    assertRunsCoalesced(highlighted!.deletionLines);
    assertRunsCoalesced(highlighted!.additionLines);

    const hl = await getSharedHighlighter(getHighlighterOptions('ts', shikiOptions));
    const refOld = hl.codeToTokens(oldCode.replace(/\n$/, ''), {
      lang: 'ts',
      theme: 'github-dark',
      tokenizeMaxLineLength: 2000,
    }).tokens;
    const refNew = hl.codeToTokens(newCode.replace(/\n$/, ''), {
      lang: 'ts',
      theme: 'github-dark',
      tokenizeMaxLineLength: 2000,
    }).tokens;

    expect(highlighted!.deletionLines).toHaveLength(refOld.length);
    expect(highlighted!.additionLines).toHaveLength(refNew.length);

    for (let idx = 0; idx < lines.length; idx += 1) {
      expect(expandRunsToCharStyles(lines[idx]!, highlighted!.deletionLines[idx]!)).toEqual(
        expandThemedTokensToCharStyles(lines[idx]!, refOld[idx]!),
      );
    }

    const newLines = newCode.replace(/\n$/, '').split('\n');
    for (let idx = 0; idx < newLines.length; idx += 1) {
      expect(expandRunsToCharStyles(newLines[idx]!, highlighted!.additionLines[idx]!)).toEqual(
        expandThemedTokensToCharStyles(newLines[idx]!, refNew[idx]!),
      );
    }
  });
});

describe('highlightConnectedDiffLines — caching, deduplication, hydration & cancellation', () => {
  test('coalesces concurrent identical requests into a single tokenization pass', async () => {
    const fileDiff = parseDiffFromFile(
      { contents: 'const a = 1;\n', name: 'dedupe.ts' },
      { contents: 'const a = 2;\n', name: 'dedupe.ts' },
    );
    // Warm highlighter so we can spy directly on codeToTokens.
    const hl = await getSharedHighlighter(getHighlighterOptions('ts', workerHighlighterOptions));
    const spy = vi.spyOn(hl, 'codeToTokens');

    const [first, second, third] = await Promise.all([
      highlightConnectedDiffLines(fileDiff, workerHighlighterOptions, true),
      highlightConnectedDiffLines(fileDiff, workerHighlighterOptions, true),
      highlightConnectedDiffLines(fileDiff, workerHighlighterOptions, true),
    ]);

    expect(first).not.toBeNull();
    expect(second).toBe(first);
    expect(third).toBe(first);
    // Exactly 2 calls: one for deletionLines and one for additionLines (not 6).
    expect(spy).toHaveBeenCalledTimes(2);
    expect(getCachedHighlightedDiffLines(fileDiff, workerHighlighterOptions, true)).toBe(first);
  });

  test('invalidates cache when partial fileDiff is mutated in place via hydratePartialDiff', async () => {
    const patch = [
      'diff --git a/src/partial.ts b/src/partial.ts',
      '--- a/src/partial.ts',
      '+++ b/src/partial.ts',
      '@@ -4,3 +4,3 @@',
      ' const line4 = 4;',
      '-const line5 = "old";',
      '+const line5 = "new";',
      ' const line6 = 6;',
    ].join('\n');
    const fileDiff = parsePatchFiles(patch)[0]!.files[0]!;

    const partialResult = await highlightConnectedDiffLines(
      fileDiff,
      workerHighlighterOptions,
      true,
    );
    expect(partialResult?.additionLines).toHaveLength(3);
    expect(getCachedHighlightedDiffLines(fileDiff, workerHighlighterOptions, true)).toBe(
      partialResult,
    );

    hydratePartialDiff('merge', fileDiff, {
      newFile: {
        contents: `${makeFullSampleLines('const line5 = "new";')}\n`,
        name: 'src/partial.ts',
      },
      oldFile: {
        contents: `${makeFullSampleLines('const line5 = "old";')}\n`,
        name: 'src/partial.ts',
      },
    });

    // Must miss stale partial cache entry after in-place hydration.
    expect(getCachedHighlightedDiffLines(fileDiff, workerHighlighterOptions, true)).toBeNull();
    const hydratedResult = await highlightConnectedDiffLines(
      fileDiff,
      workerHighlighterOptions,
      true,
    );
    expect(hydratedResult?.additionLines).toHaveLength(10);
  });

  test('does not collide unkeyed diffs sharing the same file name and line count', async () => {
    const diffA = parseDiffFromFile(
      { contents: '/* comment */\n', name: 'same.ts' },
      { contents: '/* comment */\n', name: 'same.ts' },
    );
    const diffB = parseDiffFromFile(
      { contents: 'const x = 12;\n', name: 'same.ts' },
      { contents: 'const x = 12;\n', name: 'same.ts' },
    );

    const resA = await highlightConnectedDiffLines(diffA, workerHighlighterOptions, true);
    const resB = await highlightConnectedDiffLines(diffB, workerHighlighterOptions, true);
    expect(resA).not.toBeNull();
    expect(resB).not.toBeNull();
    expect(resA).not.toBe(resB);
    expect(resA!.additionLines[0]).not.toEqual(resB!.additionLines[0]);
  });

  test('supports AbortSignal cancellation with shared-job ref-counting', async () => {
    const diff = parseDiffFromFile(
      { contents: 'const first = 1;\n', name: 'abort.ts' },
      { contents: 'const second = 2;\n', name: 'abort.ts' },
    );

    // 1. Pre-aborted signal returns null immediately without populating cache.
    const preAborted = new AbortController();
    preAborted.abort();
    expect(
      await highlightConnectedDiffLines(diff, workerHighlighterOptions, true, {
        signal: preAborted.signal,
      }),
    ).toBeNull();
    expect(getCachedHighlightedDiffLines(diff, workerHighlighterOptions, true)).toBeNull();

    // 2. Aborting only one of two waiters cancels that waiter without breaking the sibling.
    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = highlightConnectedDiffLines(diff, workerHighlighterOptions, true, {
      priority: 'normal',
      signal: c1.signal,
    });
    const p2 = highlightConnectedDiffLines(diff, workerHighlighterOptions, true, {
      priority: 'high',
      signal: c2.signal,
    });
    c1.abort();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBeNull();
    expect(r2).not.toBeNull();
    expect(r2!.additionLines).toHaveLength(1);

    // 3. Aborting all waiters cancels the job and leaves cache clean for a later retry.
    const diff2 = parseDiffFromFile(
      { contents: 'const cancelMe = 1;\n', name: 'abort-all.ts' },
      { contents: 'const cancelMe = 2;\n', name: 'abort-all.ts' },
    );
    const allCancel = new AbortController();
    const pending = highlightConnectedDiffLines(diff2, workerHighlighterOptions, true, {
      signal: allCancel.signal,
    });
    allCancel.abort();
    expect(await pending).toBeNull();
    expect(getCachedHighlightedDiffLines(diff2, workerHighlighterOptions, true)).toBeNull();

    const retry = await highlightConnectedDiffLines(diff2, workerHighlighterOptions, true);
    expect(retry).not.toBeNull();
    expect(retry!.additionLines).toHaveLength(1);
  });

  test('prioritizes high-priority jobs ahead of queued normal-priority jobs', async () => {
    // Warm highlighter so jobs enqueue synchronously into pendingJobs.
    await highlightConnectedDiffLines(
      parseDiffFromFile(
        { contents: 'const warm = 1;\n', name: 'warm.ts' },
        { contents: 'const warm = 2;\n', name: 'warm.ts' },
      ),
      workerHighlighterOptions,
      true,
    );
    clearConnectedHighlightCache();

    const completionOrder: Array<string> = [];
    const normalA = highlightConnectedDiffLines(
      makeLargeSampleDiff('normal-a.ts'),
      workerHighlighterOptions,
      true,
      { priority: 'normal' },
    ).then(() => completionOrder.push('normal-a'));
    const normalB = highlightConnectedDiffLines(
      makeLargeSampleDiff('normal-b.ts'),
      workerHighlighterOptions,
      true,
      { priority: 'normal' },
    ).then(() => completionOrder.push('normal-b'));
    const high = highlightConnectedDiffLines(
      makeLargeSampleDiff('high.ts'),
      workerHighlighterOptions,
      true,
      { priority: 'high' },
    ).then(() => completionOrder.push('high'));

    await Promise.all([normalA, normalB, high]);
    expect(completionOrder[0]).toBe('high');
  });

  test('returns empty token arrays cleanly for empty and over-limit diffs', async () => {
    const emptyDiff = parseDiffFromFile(
      { contents: '', name: 'empty.ts' },
      { contents: '', name: 'empty.ts' },
    );
    const emptyResult = await highlightConnectedDiffLines(
      emptyDiff,
      workerHighlighterOptions,
      true,
    );
    expect(emptyResult).toEqual({ additionLines: [], deletionLines: [] });

    const huge = `${Array.from({ length: 8005 }, (_, i) => `const x${i} = ${i};`).join('\n')}\n`;
    const hugeDiff = parseDiffFromFile(
      { contents: huge, name: 'huge.ts' },
      { contents: huge, name: 'huge.ts' },
    );
    const hugeResult = await highlightConnectedDiffLines(hugeDiff, workerHighlighterOptions, true);
    expect(hugeResult).toEqual({ additionLines: [], deletionLines: [] });
  });
});

describe('mergeCodeHighlightLayers', () => {
  test('uses zero-allocation empty sentinel and fast paths when no overlays exist', () => {
    const empty1 = mergeCodeHighlightLayers('', [], []);
    const empty2 = mergeCodeHighlightLayers('', [{ color: '#fff', end: 3, start: 0 }], []);
    expect(empty1).toEqual([]);
    expect(empty1).toBe(empty2);

    // No syntax tokens -> single plain span.
    expect(mergeCodeHighlightLayers('plain line', [], [])).toEqual([
      { inlineChanged: false, searchMatch: 'none', text: 'plain line' },
    ]);

    // Single full-line token -> exact single span.
    expect(
      mergeCodeHighlightLayers('// full comment', [{ color: '#6a9955', end: 15, start: 0 }], []),
    ).toEqual([
      {
        color: '#6a9955',
        fontStyle: undefined,
        inlineChanged: false,
        searchMatch: 'none',
        text: '// full comment',
      },
    ]);

    // Leading, middle, and trailing gaps around syntax tokens.
    expect(
      mergeCodeHighlightLayers(
        '  const x = 1;  ',
        [
          { color: '#569cd6', end: 7, start: 2 },
          { color: '#b5cea8', end: 13, start: 12 },
        ],
        [],
      ),
    ).toEqual([
      { inlineChanged: false, searchMatch: 'none', text: '  ' },
      {
        color: '#569cd6',
        fontStyle: undefined,
        inlineChanged: false,
        searchMatch: 'none',
        text: 'const',
      },
      { inlineChanged: false, searchMatch: 'none', text: ' x = ' },
      {
        color: '#b5cea8',
        fontStyle: undefined,
        inlineChanged: false,
        searchMatch: 'none',
        text: '1',
      },
      { inlineChanged: false, searchMatch: 'none', text: ';  ' },
    ]);

    // Empty, inverted, before-start, and past-end tokens in the fast path must not duplicate text.
    const edgeSpans = mergeCodeHighlightLayers(
      'hello',
      [
        { color: '#111', end: -1, start: -4 },
        { color: '#222', end: 2, start: 2 },
        { color: '#333', end: 1, start: 3 },
        { color: '#444', end: 4, start: 2 },
        { color: '#555', end: 10, start: 8 },
      ],
      [],
    );
    expect(edgeSpans.map((span) => span.text).join('')).toBe('hello');
    expect(edgeSpans).toEqual([
      { inlineChanged: false, searchMatch: 'none', text: 'he' },
      {
        color: '#444',
        fontStyle: undefined,
        inlineChanged: false,
        searchMatch: 'none',
        text: 'll',
      },
      { inlineChanged: false, searchMatch: 'none', text: 'o' },
    ]);

    // Past-end-only token in the fast path must emit the full text once.
    expect(mergeCodeHighlightLayers('hello', [{ color: '#999', end: 12, start: 8 }], [])).toEqual([
      { inlineChanged: false, searchMatch: 'none', text: 'hello' },
    ]);
  });

  test('3-way sweep matches brute-force character oracle across overlapping syntax, inline, and search layers', () => {
    const text = 'const alphaBeta = computeGamma(delta, epsilon);';
    const syntaxTokens: ReadonlyArray<SyntaxTokenRun> = [
      { color: '#c586c0', end: 5, fontStyle: 1, start: 0 },
      { color: '#9cdcfe', end: 15, start: 6 },
      { color: '#dcdcaa', end: 30, start: 18 },
      { color: '#9cdcfe', end: 36, start: 31 },
      { color: '#9cdcfe', end: 45, start: 38 },
    ];
    const inlineChangedRanges: ReadonlyArray<readonly [number, number]> = [
      [8, 22],
      [33, 41],
    ];
    const searchHighlights: ReadonlyArray<LineSearchHighlight> = [
      { current: false, end: 12, start: 6 },
      { current: true, end: 35, start: 25 },
      // Empty/out-of-bounds entries must be ignored gracefully.
      { current: false, end: 35, start: 35 },
      { current: false, end: 100, start: 90 },
    ];

    const spans = mergeCodeHighlightLayers(
      text,
      syntaxTokens,
      inlineChangedRanges,
      searchHighlights,
    );

    // Exact text reconstruction.
    expect(spans.map((span) => span.text).join('')).toBe(text);

    // Adjacent spans must never carry identical styling (coalesced output).
    for (let idx = 1; idx < spans.length; idx += 1) {
      const prev = spans[idx - 1]!;
      const curr = spans[idx]!;
      const identical =
        prev.color === curr.color &&
        prev.fontStyle === curr.fontStyle &&
        prev.inlineChanged === curr.inlineChanged &&
        prev.searchMatch === curr.searchMatch;
      expect(identical).toBe(false);
    }

    // Per-character equivalence against brute-force reference oracle.
    let offset = 0;
    for (const span of spans) {
      for (let i = 0; i < span.text.length; i += 1) {
        const pos = offset + i;
        const expectedToken = syntaxTokens.find((t) => t.start <= pos && pos < t.end);
        const expectedInline = inlineChangedRanges.some(([s, e]) => s <= pos && pos < e);
        const expectedSearch = searchHighlights.find(
          (m) => m.end > m.start && m.start <= pos && pos < m.end,
        );
        expect(span.color).toBe(expectedToken?.color);
        expect(span.fontStyle).toBe(expectedToken?.fontStyle);
        expect(span.inlineChanged).toBe(expectedInline);
        expect(span.searchMatch).toBe(
          expectedSearch ? (expectedSearch.current ? 'current' : 'match') : 'none',
        );
      }
      offset += span.text.length;
    }
    expect(offset).toBe(text.length);
  });

  test('clamps negative starts and past-end bounds cleanly', () => {
    const spans = mergeCodeHighlightLayers(
      'hello',
      [{ color: '#abc', end: 50, start: -3 }],
      [[-2, 10]],
      [{ current: true, end: 20, start: 2 }],
    );
    expect(spans).toEqual([
      { color: '#abc', fontStyle: undefined, inlineChanged: true, searchMatch: 'none', text: 'he' },
      {
        color: '#abc',
        fontStyle: undefined,
        inlineChanged: true,
        searchMatch: 'current',
        text: 'llo',
      },
    ]);
  });
});
