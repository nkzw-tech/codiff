/** @vitest-environment jsdom */
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vite-plus/test';
import { ReviewCodeView } from '../app/components/ReviewCodeView.tsx';
import { defaultKeymap } from '../config/defaults.ts';
import type { ReviewComment } from '../lib/app-types.ts';
import type { ChangedFile, ReviewSource } from '../types.ts';
import { createChangedFile, createChangedFileWithPatch } from './helpers/fixtures.ts';
import { renderReact, setInputValue, waitFor } from './helpers/react.tsx';

const workingTreeSource: ReviewSource = { type: 'working-tree' };

function createSpyCanvasContext() {
  return {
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
    setTransform: vi.fn(),
    stroke: vi.fn(),
    strokeStyle: '',
  };
}

function renderSplitReview(
  files: ReadonlyArray<ChangedFile>,
  overrides: Partial<React.ComponentProps<typeof ReviewCodeView>> = {},
) {
  return renderReact(
    <ReviewCodeView
      agentId="codex"
      agentLabel="Codex"
      collapsed={new Set()}
      comments={[]}
      commitMetadata={null}
      diffStyle="split"
      disableWorkerPool
      files={files}
      focusCommentId={null}
      focusCommentRequest={0}
      gitIdentity={null}
      hunkNavigation={null}
      itemVersionByKey={{}}
      keymap={defaultKeymap}
      loadingSectionIds={new Set()}
      onAskCodex={() => {}}
      onCreateComment={() => {}}
      onDeleteComment={() => {}}
      onLoadSection={() => {}}
      onOpenFile={() => {}}
      onSaveCommentEdit={() => {}}
      onSelectPathFromScroll={() => {}}
      onSubmitComment={() => {}}
      onToggleCollapsed={() => {}}
      onToggleViewed={() => {}}
      onUpdateComment={() => {}}
      scrollTarget={null}
      selectedPath={null}
      showWhitespace={false}
      source={workingTreeSource}
      supportsReviewCommentActions={false}
      viewed={{}}
      walkthroughNotes={new Map()}
      wordWrap={false}
      {...overrides}
    />,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

test('renders Winc-style connected split diff with center-flanking gutters, side header, compact rows, and Bézier canvas', async () => {
  const ctx = createSpyCanvasContext();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    ctx as unknown as CanvasRenderingContext2D,
  );

  const file = createChangedFileWithPatch(
    'src/demo.ts',
    [
      'diff --git a/src/demo.ts b/src/demo.ts',
      '--- a/src/demo.ts',
      '+++ b/src/demo.ts',
      '@@ -1,3 +1,5 @@',
      ' const a = 1;',
      '-const oldName = compute(a);',
      '+const setup = init();',
      '+const newName = compute(a);',
      '+const extra = true;',
      ' export default a;',
    ].join('\n'),
  );

  await using view = await renderSplitReview([file]);
  const root = view.container.querySelector('[data-connected-split-diff]');
  expect(root).not.toBeNull();

  // Split side header shows HEAD -> Working Tree and stats.
  const sideHeader = view.container.querySelector('.connected-split-side-header');
  expect(sideHeader?.textContent).toContain('HEAD');
  expect(sideHeader?.textContent).toContain('Working Tree');
  expect(sideHeader?.textContent).toContain('+3');
  expect(sideHeader?.textContent).toContain('−1');

  // Compact unpadded columns: 3 rows on left (no blank spacer rows!), 5 rows on right.
  const leftRows = view.container.querySelectorAll('.connected-diff-row-deletions');
  const rightRows = view.container.querySelectorAll('.connected-diff-row-additions');
  expect(leftRows).toHaveLength(3);
  expect(rightRows).toHaveLength(5);

  // Center-flanking gutters: left row has [code, gutter]; right row has [gutter, code].
  expect(leftRows[0]!.children[0]!.classList.contains('connected-diff-code-cell')).toBe(true);
  expect(leftRows[0]!.children[1]!.classList.contains('connected-diff-gutter')).toBe(true);
  expect(rightRows[0]!.children[0]!.classList.contains('connected-diff-gutter')).toBe(true);
  expect(rightRows[0]!.children[1]!.classList.contains('connected-diff-code-cell')).toBe(true);

  // Semantic Modified hunk draws cubic Bézier curves across the center bridge and highlights inline word changes.
  expect(ctx.bezierCurveTo).toHaveBeenCalled();
  expect(view.container.querySelectorAll('[data-diff-span]').length).toBeGreaterThan(0);
});

test('supports gutter + comment button, code line click, and gutter drag range selection', async () => {
  const onCreateComment = vi.fn();
  const file = createChangedFileWithPatch(
    'src/comments.ts',
    [
      'diff --git a/src/comments.ts b/src/comments.ts',
      '--- a/src/comments.ts',
      '+++ b/src/comments.ts',
      '@@ -1,3 +1,3 @@',
      ' line 1',
      '-line 2 old',
      '+line 2 new',
      ' line 3',
    ].join('\n'),
  );

  await using view = await renderSplitReview([file], { onCreateComment });

  // Click `+` button on right gutter line 2.
  const addBtn = view.container.querySelector<HTMLButtonElement>(
    '[aria-label="Add comment on new line 2"]',
  );
  expect(addBtn).not.toBeNull();
  await act(async () => addBtn!.click());
  expect(onCreateComment).toHaveBeenLastCalledWith(
    expect.objectContaining({
      filePath: 'src/comments.ts',
      lineNumber: 2,
      side: 'additions',
    }),
  );

  // Click code line on left line 2.
  const leftCodeLine = view.container.querySelector<HTMLElement>(
    '[data-deletions] [data-line="2"]',
  );
  expect(leftCodeLine).not.toBeNull();
  await act(async () => leftCodeLine!.click());
  expect(onCreateComment).toHaveBeenLastCalledWith(
    expect.objectContaining({
      filePath: 'src/comments.ts',
      lineNumber: 2,
      side: 'deletions',
    }),
  );

  // Drag gutter lines 1 -> 3 on right side to create a multi-line range comment.
  const gutter1 = view.container.querySelector<HTMLElement>(
    '[data-additions] [data-column-number="1"]',
  )!;
  const gutter3 = view.container.querySelector<HTMLElement>(
    '[data-additions] [data-column-number="3"]',
  )!;
  await act(async () => {
    gutter1.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, button: 0, buttons: 1 }),
    );
    gutter3.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, buttons: 1 }));
    window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }));
  });
  expect(onCreateComment).toHaveBeenLastCalledWith(
    expect.objectContaining({
      filePath: 'src/comments.ts',
      lineNumber: 3,
      side: 'additions',
      startLineNumber: 1,
    }),
  );
});

test('renders inline review comments between connected blocks and expands fold ribbons via onLoadSectionContents', async () => {
  const file = createChangedFile('src/folds.ts', {
    patch:
      'diff --git a/src/folds.ts b/src/folds.ts\n--- a/src/folds.ts\n+++ b/src/folds.ts\n@@ -5,3 +5,3 @@\n line 5\n-line 6 old\n+line 6 new\n line 7\n',
  });
  const comment: ReviewComment = {
    body: 'Check this line',
    filePath: file.path,
    id: 'comment-1',
    lineNumber: 6,
    sectionId: file.sections[0]!.id,
    side: 'additions',
  };
  const onLoadSectionContents = vi.fn(async () => ({
    newFile: {
      contents: Array.from({ length: 10 }, (_, i) =>
        i === 5 ? 'line 6 new' : `line ${i + 1}`,
      ).join('\n'),
      name: file.path,
    },
    oldFile: {
      contents: Array.from({ length: 10 }, (_, i) =>
        i === 5 ? 'line 6 old' : `line ${i + 1}`,
      ).join('\n'),
      name: file.path,
    },
  }));

  await using view = await renderSplitReview([file], {
    comments: [comment],
    onLoadSectionContents,
  });

  // Inline comment renders in full-width annotation band (waits for LazyMarkdownEditor).
  expect(view.container.querySelector('.connected-diff-annotation-band')).not.toBeNull();
  await waitFor(() => expect(view.container.textContent).toContain('Check this line'));

  // Expand hidden unchanged context lines by clicking the fold expand button.
  const expandButton = view.container.querySelector<HTMLButtonElement>('[data-expand-button]');
  expect(expandButton).not.toBeNull();
  await act(async () => expandButton!.click());

  await waitFor(() => expect(onLoadSectionContents).toHaveBeenCalledOnce());
  await waitFor(() => expect(view.container.textContent).toContain('line 1'));
});

test('supports soft-wrap mode and in-diff search highlights', async () => {
  const ctx = createSpyCanvasContext();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    ctx as unknown as CanvasRenderingContext2D,
  );
  const file = createChangedFileWithPatch(
    'src/search.ts',
    'diff --git a/src/search.ts b/src/search.ts\n--- a/src/search.ts\n+++ b/src/search.ts\n@@ -1,2 +1,2 @@\n-const needleOld = 1;\n+const needleNew = 2;\n const tail = 3;\n',
  );

  await using view = await renderSplitReview([file], {
    searchRequest: { action: 'open', request: 1 },
    wordWrap: true,
  });

  expect(view.container.querySelector('.connected-diff-block.is-wrapped')).not.toBeNull();
  await waitFor(() => expect(view.container.querySelector('.diff-search-input')).not.toBeNull());
  const input = view.container.querySelector<HTMLInputElement>('.diff-search-input')!;
  await setInputValue(input, 'needle');
  await waitFor(() =>
    expect(view.container.querySelector('.diff-search-count')?.textContent).toBe('1/2'),
  );
  expect(view.container.querySelector('[data-search-match="current"]')).not.toBeNull();
});

test('skips redundant bridge canvas repaints when scrolling within overscanned buffer on tall added files', async () => {
  const ctx = createSpyCanvasContext();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    ctx as unknown as CanvasRenderingContext2D,
  );

  // 450-line pure-added file (9,000px block height, non-dual-scroll).
  const addedLines = Array.from({ length: 450 }, (_, idx) => `+.rule-${idx + 1} { color: red; }`);
  const file = createChangedFileWithPatch(
    'src/ConnectedSplitDiff.css',
    [
      'diff --git a/src/ConnectedSplitDiff.css b/src/ConnectedSplitDiff.css',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/ConnectedSplitDiff.css',
      `@@ -0,0 +1,${addedLines.length} @@`,
      ...addedLines,
    ].join('\n'),
  );

  const rafQueue: Array<FrameRequestCallback> = [];
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
    rafQueue.push(cb);
    return rafQueue.length;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

  const flushRaf = async () => {
    await act(async () => {
      while (rafQueue.length > 0) {
        const cb = rafQueue.shift()!;
        cb(performance.now());
      }
    });
  };

  await using view = await renderSplitReview([file]);
  const scroller = view.container.querySelector<HTMLDivElement>('[data-connected-split-diff]')!;
  const blockHost = view.container.querySelector<HTMLDivElement>('.connected-diff-block')!;
  expect(blockHost).not.toBeNull();

  // Simulate real layout rects where block starts 82px below scroller top and scrolls upward.
  let currentScrollTop = 0;
  vi.spyOn(scroller, 'getBoundingClientRect').mockImplementation(
    () => new DOMRect(0, 0, 1024, 768),
  );
  vi.spyOn(blockHost, 'getBoundingClientRect').mockImplementation(
    () => new DOMRect(0, 82 - currentScrollTop, 1000, 9000),
  );

  // One sync scroll at top to establish real-layout canvasTop = 0.
  await act(async () => {
    scroller.scrollTop = 0;
    scroller.dispatchEvent(new Event('scroll'));
  });
  await flushRaf();

  const paintsAfterInitial = ctx.clearRect.mock.calls.length;
  expect(paintsAfterInitial).toBeGreaterThan(0);

  // Scroll 30 frames (20px each = 600px total) well inside the ~1715px overscanned canvas buffer.
  for (let step = 1; step <= 30; step += 1) {
    currentScrollTop = step * 20;
    await act(async () => {
      scroller.scrollTop = currentScrollTop;
      scroller.dispatchEvent(new Event('scroll'));
    });
    await flushRaf();
  }

  // Zero canvas repaints across all 30 scroll frames inside the overscan buffer!
  expect(ctx.clearRect.mock.calls.length).toBe(paintsAfterInitial);

  // Verify scrolling past the overscan buffer edge (~1200px) DOES reposition and repaint once.
  currentScrollTop = 1400;
  await act(async () => {
    scroller.scrollTop = currentScrollTop;
    scroller.dispatchEvent(new Event('scroll'));
  });
  await flushRaf();
  expect(ctx.clearRect.mock.calls.length).toBe(paintsAfterInitial + 1);
});

test('virtualizes far off-screen cards, preserves search across virtualized files, and keeps lean row DOM', async () => {
  // Build 25 files of 100 added lines each (~52,000px total height).
  const files = Array.from({ length: 25 }, (_, fileIdx) => {
    const lines = Array.from(
      { length: 100 },
      (_, lineIdx) =>
        `+export const item_${fileIdx}_${lineIdx + 1} = "${fileIdx === 24 && lineIdx === 50 ? 'DEEP_NEEDLE_TARGET' : 'value'}";`,
    );
    return createChangedFileWithPatch(
      `src/file-${fileIdx}.ts`,
      [
        `diff --git a/src/file-${fileIdx}.ts b/src/file-${fileIdx}.ts`,
        'new file mode 100644',
        '--- /dev/null',
        `+++ b/src/file-${fileIdx}.ts`,
        '@@ -0,0 +1,100 @@',
        ...lines,
      ].join('\n'),
    );
  });

  await using view = await renderSplitReview(files, {
    searchRequest: { action: 'open', request: 1 },
  });

  const allCards = view.container.querySelectorAll('.connected-diff-card');
  const virtualizedCards = view.container.querySelectorAll('.connected-diff-card.is-virtualized');
  const mountedBlocks = view.container.querySelectorAll('.connected-diff-block');
  expect(allCards).toHaveLength(25);
  // Most far off-screen cards remain lightweight virtualized placeholders.
  expect(virtualizedCards.length).toBeGreaterThanOrEqual(20);
  expect(mountedBlocks.length).toBeLessThanOrEqual(4);

  // Lean row DOM: no wrapper div and no per-row SVG inside add buttons.
  expect(view.container.querySelector('.connected-diff-positioned-row')).toBeNull();
  const addButtons = view.container.querySelectorAll('.connected-diff-add-btn');
  expect(addButtons.length).toBeGreaterThan(0);
  expect(addButtons[0]!.querySelector('svg')).toBeNull();
  // Idle body has no horizontal-scroll transform class.
  expect(view.container.querySelector('.connected-diff-body.is-h-scrolled')).toBeNull();

  // In-diff search finds a match inside virtualized file #24 without mounting it first.
  await waitFor(() => expect(view.container.querySelector('.diff-search-input')).not.toBeNull());
  const input = view.container.querySelector<HTMLInputElement>('.diff-search-input')!;
  await setInputValue(input, 'DEEP_NEEDLE_TARGET');
  await waitFor(() =>
    expect(view.container.querySelector('.diff-search-count')?.textContent).toBe('1/1'),
  );
  // Revealing the match jumps to file #24 and mounts it so the highlighted match renders.
  await waitFor(() =>
    expect(view.container.querySelector('[data-search-match="current"]')).not.toBeNull(),
  );
});

test('collapsing a tall top file after scrolling mounts newly revealed cards immediately and selectedPath changes skip canvas repaints', async () => {
  const ctx = createSpyCanvasContext();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    ctx as unknown as CanvasRenderingContext2D,
  );

  // File 0 is 300 lines (~6,080px tall), so File 1 starts past the initial mount buffer.
  const tallLines = Array.from({ length: 300 }, (_, i) => `+export const top_${i + 1} = ${i};`);
  const file0 = createChangedFileWithPatch(
    'src/tall-top.ts',
    [
      'diff --git a/src/tall-top.ts b/src/tall-top.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/tall-top.ts',
      '@@ -0,0 +1,300 @@',
      ...tallLines,
    ].join('\n'),
  );
  const file1 = createChangedFileWithPatch(
    'src/revealed-below.ts',
    [
      'diff --git a/src/revealed-below.ts b/src/revealed-below.ts',
      '--- a/src/revealed-below.ts',
      '+++ b/src/revealed-below.ts',
      '@@ -1,2 +1,2 @@',
      '-export const below = 1;',
      '+export const below = 2;',
      ' export const tail = true;',
    ].join('\n'),
  );

  await using view = await renderSplitReview([file0, file1], {
    selectedPath: file0.path,
  });

  // File 1 starts virtualized because File 0 is ~6,080px tall.
  expect(
    view.container
      .querySelectorAll('.connected-diff-card')[1]!
      .classList.contains('is-virtualized'),
  ).toBe(true);

  const paintsBeforeSelectionChange = ctx.clearRect.mock.calls.length;
  // Changing selectedPath (as happens on scroll across file boundaries) must NOT repaint canvas.
  await view.rerender(
    <ReviewCodeView
      agentId="codex"
      agentLabel="Codex"
      collapsed={new Set()}
      comments={[]}
      commitMetadata={null}
      diffStyle="split"
      disableWorkerPool
      files={[file0, file1]}
      focusCommentId={null}
      focusCommentRequest={0}
      gitIdentity={null}
      hunkNavigation={null}
      itemVersionByKey={{}}
      keymap={defaultKeymap}
      loadingSectionIds={new Set()}
      onAskCodex={() => {}}
      onCreateComment={() => {}}
      onDeleteComment={() => {}}
      onLoadSection={() => {}}
      onOpenFile={() => {}}
      onSaveCommentEdit={() => {}}
      onSelectPathFromScroll={() => {}}
      onSubmitComment={() => {}}
      onToggleCollapsed={() => {}}
      onToggleViewed={() => {}}
      onUpdateComment={() => {}}
      scrollTarget={null}
      selectedPath={file1.path}
      showWhitespace={false}
      source={workingTreeSource}
      supportsReviewCommentActions={false}
      viewed={{}}
      walkthroughNotes={new Map()}
      wordWrap={false}
    />,
  );
  expect(ctx.clearRect.mock.calls.length).toBe(paintsBeforeSelectionChange);

  // Collapsing File 0 shrinks it to header height and must IMMEDIATELY mount File 1.
  await view.rerender(
    <ReviewCodeView
      agentId="codex"
      agentLabel="Codex"
      collapsed={new Set([file0.path])}
      comments={[]}
      commitMetadata={null}
      diffStyle="split"
      disableWorkerPool
      files={[file0, file1]}
      focusCommentId={null}
      focusCommentRequest={0}
      gitIdentity={null}
      hunkNavigation={null}
      itemVersionByKey={{}}
      keymap={defaultKeymap}
      loadingSectionIds={new Set()}
      onAskCodex={() => {}}
      onCreateComment={() => {}}
      onDeleteComment={() => {}}
      onLoadSection={() => {}}
      onOpenFile={() => {}}
      onSaveCommentEdit={() => {}}
      onSelectPathFromScroll={() => {}}
      onSubmitComment={() => {}}
      onToggleCollapsed={() => {}}
      onToggleViewed={() => {}}
      onUpdateComment={() => {}}
      scrollTarget={null}
      selectedPath={file1.path}
      showWhitespace={false}
      source={workingTreeSource}
      supportsReviewCommentActions={false}
      viewed={{}}
      walkthroughNotes={new Map()}
      wordWrap={false}
    />,
  );

  expect(
    view.container
      .querySelectorAll('.connected-diff-card')[1]!
      .classList.contains('is-virtualized'),
  ).toBe(false);
  expect(view.container.textContent).toContain('export const below = 2;');
});

test('diffView switches split diffs between new connected view and classic CodeView', async () => {
  const file = createChangedFile('src/example.ts');
  const baseProps = {
    agentId: 'codex' as const,
    agentLabel: 'Codex',
    collapsed: new Set<string>(),
    comments: [],
    commitMetadata: null,
    diffStyle: 'split' as const,
    disableWorkerPool: true,
    files: [file],
    focusCommentId: null,
    focusCommentRequest: 0,
    gitIdentity: null,
    hunkNavigation: null,
    itemVersionByKey: {},
    keymap: defaultKeymap,
    loadingSectionIds: new Set<string>(),
    onAskCodex: () => {},
    onCreateComment: () => {},
    onDeleteComment: () => {},
    onLoadSection: () => {},
    onOpenFile: () => {},
    onSaveCommentEdit: () => {},
    onSelectPathFromScroll: () => {},
    onSubmitComment: () => {},
    onToggleCollapsed: () => {},
    onToggleViewed: () => {},
    onUpdateComment: () => {},
    scrollTarget: null,
    selectedPath: file.path,
    showWhitespace: false,
    source: workingTreeSource,
    supportsReviewCommentActions: false,
    viewed: {},
    walkthroughNotes: new Map(),
    wordWrap: false,
  };

  const view = await renderReact(<ReviewCodeView {...baseProps} diffView="new" />);
  expect(view.container.querySelector('.connected-split-diff-view')).not.toBeNull();

  await view.rerender(<ReviewCodeView {...baseProps} diffView="classic" />);
  expect(view.container.querySelector('.connected-split-diff-view')).toBeNull();
  expect(view.container.querySelector('.code-view')).not.toBeNull();

  await view.rerender(<ReviewCodeView {...baseProps} diffView="new" />);
  expect(view.container.querySelector('.connected-split-diff-view')).not.toBeNull();
});
