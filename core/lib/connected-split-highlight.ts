import {
  getFiletypeFromFileName,
  getHighlighterIfLoaded,
  getHighlighterOptions,
  getSharedHighlighter,
  type DiffsHighlighter,
  type DiffsStreamTokenizer,
  type FileDiffMetadata,
  type ThemedToken,
} from '@pierre/diffs';
import { workerHighlighterOptions, type CodeHighlighterOptions } from './code-view-options.ts';

export type SyntaxTokenRun = {
  color?: string;
  end: number;
  fontStyle?: number;
  start: number;
};

export type HighlightedDiffLines = {
  additionLines: ReadonlyArray<ReadonlyArray<SyntaxTokenRun>>;
  deletionLines: ReadonlyArray<ReadonlyArray<SyntaxTokenRun>>;
};

export type MergedCodeSpan = {
  color?: string;
  fontStyle?: number;
  inlineChanged: boolean;
  searchMatch: 'none' | 'match' | 'current';
  text: string;
};

export type LineSearchHighlight = {
  current: boolean;
  end: number;
  start: number;
};

export type HighlightConnectedDiffOptions = {
  /** Optional progressive callback fired periodically as chunks complete for large files. */
  onProgress?: (partial: HighlightedDiffLines) => void;
  /** Optional priority hint; `'high'` jobs run ahead of `'normal'` jobs. */
  priority?: 'high' | 'normal';
  /** Abort signal to cancel pending/in-flight highlighting when a file leaves the viewport. */
  signal?: AbortSignal;
};

const MAX_HIGHLIGHT_CACHE_ENTRIES = 160;
const MAX_HIGHLIGHT_LINES = 8000;
const MAX_HIGHLIGHT_CHARS = 350_000;
const TOKENIZE_MAX_LINE_LENGTH = 2000;

// Keep each synchronous main-thread slice within ~3.5ms so 60Hz/120Hz scrolling,
// wheel input, and bridge canvas repaints stay responsive even across multi-file bursts.
const SLICE_BUDGET_MS = 3.5;
const HIGHLIGHTS_FRESH_SLICE_CHAR_THRESHOLD = 32_000;
const HIGHLIGHTS_FRESH_SLICE_ELAPSED_MS = 1.2;
const RUN_CONVERSION_BATCH_LINES = 256;
const SHIKI_SYNC_MAX_LINES = 16;
const SHIKI_SYNC_MAX_CHARS = 2000;
const SHIKI_STREAM_BATCH_LINES = 8;
const PROGRESS_EMIT_MIN_INTERVAL_MS = 40;

const EMPTY_TOKEN_RUNS: ReadonlyArray<SyntaxTokenRun> = [];
const EMPTY_HIGHLIGHTED_LINES: ReadonlyArray<ReadonlyArray<SyntaxTokenRun>> = [];
const EMPTY_MERGED_SPANS: ReadonlyArray<MergedCodeSpan> = [];
const EMPTY_SEARCH_HIGHLIGHTS: ReadonlyArray<LineSearchHighlight> = [];

type PreparedLines = {
  lines: Array<string>;
  totalChars: number;
};

type RunConversionState = {
  lineIndex: number;
  output: Array<ReadonlyArray<SyntaxTokenRun>>;
  rawTokens: ReadonlyArray<ReadonlyArray<ThemedToken>>;
};

type StreamSideState = {
  batchLines: number;
  currentRuns: Array<SyntaxTokenRun>;
  cursor: number;
  lineIndex: number;
  lines: Array<string>;
  nextInputIndex: number;
  output: Array<ReadonlyArray<SyntaxTokenRun>>;
  tokenizer: DiffsStreamTokenizer;
};

type HighlightWaiter = {
  onAbort?: () => void;
  onProgress?: (partial: HighlightedDiffLines) => void;
  resolve: (value: HighlightedDiffLines | null) => void;
  signal?: AbortSignal;
};

type HighlightJob = {
  aborted: boolean;
  additionConversion: RunConversionState | null;
  additionOutput: ReadonlyArray<ReadonlyArray<SyntaxTokenRun>> | null;
  additionPrepared: PreparedLines | null;
  additionStream: StreamSideState | null;
  deletionConversion: RunConversionState | null;
  deletionOutput: ReadonlyArray<ReadonlyArray<SyntaxTokenRun>> | null;
  deletionPrepared: PreparedLines | null;
  deletionStream: StreamSideState | null;
  highlighter: DiffsHighlighter | null;
  key: string;
  lang: string;
  lastProgressEmitAt: number;
  prepared: boolean;
  priority: 'high' | 'normal';
  rawAdditionLines: ReadonlyArray<string>;
  rawDeletionLines: ReadonlyArray<string>;
  sameSides: boolean;
  sequence: number;
  themeName: string;
  waiters: Set<HighlightWaiter>;
};

const highlightCache = new Map<string, HighlightedDiffLines>();
const inflightJobs = new Map<string, HighlightJob>();
const pendingJobs: Array<HighlightJob> = [];

const fileDiffObjectIds = new WeakMap<FileDiffMetadata, number>();
let nextFileDiffObjectId = 1;
let nextJobSequence = 1;
let drainScheduled = false;

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function isInputPending(): boolean {
  const scheduling = (
    globalThis as { navigator?: { scheduling?: { isInputPending?: () => boolean } } }
  ).navigator?.scheduling;
  return typeof scheduling?.isInputPending === 'function' && scheduling.isInputPending();
}

function shouldYieldSlice(sliceStart: number): boolean {
  return nowMs() - sliceStart >= SLICE_BUDGET_MS || isInputPending();
}

function isThenable<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof value === 'object' && value !== null && 'then' in value;
}

function stripLineEnding(line: string): string {
  const len = line.length;
  if (len === 0) {
    return '';
  }
  const last = line.charCodeAt(len - 1);
  if (last === 10) {
    return len > 1 && line.charCodeAt(len - 2) === 13
      ? line.slice(0, len - 2)
      : line.slice(0, len - 1);
  }
  if (last === 13) {
    return line.slice(0, len - 1);
  }
  return line;
}

function prepareLines(lines: ReadonlyArray<string>): PreparedLines | null {
  const count = lines.length;
  if (count === 0 || count > MAX_HIGHLIGHT_LINES) {
    return null;
  }
  let totalChars = 0;
  const normalized = new Array<string>(count);
  for (let idx = 0; idx < count; idx += 1) {
    const line = stripLineEnding(lines[idx] ?? '');
    totalChars += line.length + 1;
    if (totalChars > MAX_HIGHLIGHT_CHARS) {
      return null;
    }
    normalized[idx] = line;
  }
  return { lines: normalized, totalChars };
}

function areStringArraysEqual(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let idx = 0; idx < a.length; idx += 1) {
    if (a[idx] !== b[idx]) {
      return false;
    }
  }
  return true;
}

function resolveThemeName(highlighterOptions: CodeHighlighterOptions, isDark: boolean): string {
  const configured = highlighterOptions.theme;
  if (typeof configured === 'string') {
    return configured;
  }
  return isDark ? configured.dark : configured.light;
}

function getFileDiffIdentity(fileDiff: FileDiffMetadata): string {
  if (fileDiff.cacheKey) {
    return fileDiff.cacheKey;
  }
  let id = fileDiffObjectIds.get(fileDiff);
  if (id === undefined) {
    id = nextFileDiffObjectId;
    nextFileDiffObjectId += 1;
    fileDiffObjectIds.set(fileDiff, id);
  }
  return `obj:${id}:${fileDiff.name}`;
}

function getCacheKey(
  fileDiff: FileDiffMetadata,
  themeName: string,
  lang: string,
  highlighterOptions: CodeHighlighterOptions,
): string {
  const backend = highlighterOptions.preferredHighlighter ?? 'default';
  return `${getFileDiffIdentity(fileDiff)}:${fileDiff.isPartial ? 'p' : 'f'}:${fileDiff.deletionLines.length}:${fileDiff.additionLines.length}:${fileDiff.deletionCharacterCount ?? -1}:${fileDiff.additionCharacterCount ?? -1}:${themeName}:${lang}:${backend}`;
}

function putCachedHighlight(key: string, value: HighlightedDiffLines): void {
  if (highlightCache.has(key)) {
    highlightCache.delete(key);
  }
  highlightCache.set(key, value);
  if (highlightCache.size > MAX_HIGHLIGHT_CACHE_ENTRIES) {
    const oldest = highlightCache.keys().next().value;
    if (oldest != null) {
      highlightCache.delete(oldest);
    }
  }
}

function pushCoalescedToken(
  runs: Array<SyntaxTokenRun>,
  start: number,
  end: number,
  color: string | undefined,
  fontStyle: number | undefined,
): void {
  const normalizedFontStyle = fontStyle || undefined;
  if (!color && !normalizedFontStyle) {
    return;
  }
  const count = runs.length;
  if (count > 0) {
    const prev = runs[count - 1]!;
    if (prev.end === start && prev.color === color && prev.fontStyle === normalizedFontStyle) {
      prev.end = end;
      return;
    }
  }
  runs.push({
    color,
    end,
    fontStyle: normalizedFontStyle,
    start,
  });
}

function toTokenRuns(lineTokens: ReadonlyArray<ThemedToken>): ReadonlyArray<SyntaxTokenRun> {
  const count = lineTokens.length;
  if (count === 0) {
    return EMPTY_TOKEN_RUNS;
  }
  const runs: Array<SyntaxTokenRun> = [];
  let cursor = 0;
  for (let idx = 0; idx < count; idx += 1) {
    const token = lineTokens[idx]!;
    const length = token.content.length;
    if (length === 0) {
      continue;
    }
    const start = cursor;
    const end = start + length;
    cursor = end;
    pushCoalescedToken(runs, start, end, token.color, token.fontStyle);
  }
  return runs.length === 0 ? EMPTY_TOKEN_RUNS : runs;
}

function createEmptyRunLines(lineCount: number): Array<ReadonlyArray<SyntaxTokenRun>> {
  const output = new Array<ReadonlyArray<SyntaxTokenRun>>(lineCount);
  for (let idx = 0; idx < lineCount; idx += 1) {
    output[idx] = EMPTY_TOKEN_RUNS;
  }
  return output;
}

function startRunConversion(
  prepared: PreparedLines,
  lang: string,
  themeName: string,
  highlighter: DiffsHighlighter,
): RunConversionState {
  const code = prepared.lines.join('\n');
  const result = highlighter.codeToTokens(code, {
    lang,
    theme: themeName,
    tokenizeMaxLineLength: TOKENIZE_MAX_LINE_LENGTH,
  });
  const rawTokens = result.tokens;
  return {
    lineIndex: 0,
    output: createEmptyRunLines(rawTokens.length),
    rawTokens,
  };
}

function stepRunConversion(state: RunConversionState, sliceStart: number): boolean {
  const total = state.rawTokens.length;
  while (state.lineIndex < total) {
    const batchEnd = Math.min(total, state.lineIndex + RUN_CONVERSION_BATCH_LINES);
    for (let idx = state.lineIndex; idx < batchEnd; idx += 1) {
      state.output[idx] = toTokenRuns(state.rawTokens[idx]!);
    }
    state.lineIndex = batchEnd;
    if (state.lineIndex < total && shouldYieldSlice(sliceStart)) {
      return false;
    }
  }
  return true;
}

function shouldUseDirectTokenize(highlighter: DiffsHighlighter, prepared: PreparedLines): boolean {
  // @pierre/highlights runs a single shared WASM lexer that processes even 8,000 lines
  // in ~2-3.5ms without LiveTokenizer WASM instantiation or line-trim overhead; we still
  // slice token-run conversion and yield between sides/files inside the global scheduler.
  if (highlighter.name === 'highlights') {
    return true;
  }
  // Shiki backends can take hundreds of milliseconds on large files, so only tiny
  // snippets use direct codeToTokens while everything else streams incrementally.
  return (
    prepared.lines.length <= SHIKI_SYNC_MAX_LINES && prepared.totalChars <= SHIKI_SYNC_MAX_CHARS
  );
}

function createStreamSideState(
  highlighter: DiffsHighlighter,
  prepared: PreparedLines,
  lang: string,
  themeName: string,
): StreamSideState {
  const tokenizer = highlighter.createStreamTokenizer({
    lang,
    theme: themeName,
    tokenizeMaxLineLength: TOKENIZE_MAX_LINE_LENGTH,
  });
  return {
    batchLines: SHIKI_STREAM_BATCH_LINES,
    currentRuns: [],
    cursor: 0,
    lineIndex: 0,
    lines: prepared.lines,
    nextInputIndex: 0,
    output: createEmptyRunLines(prepared.lines.length),
    tokenizer,
  };
}

function consumeStreamTokens(tokens: ReadonlyArray<ThemedToken>, state: StreamSideState): void {
  const count = tokens.length;
  const maxLines = state.output.length;
  for (let idx = 0; idx < count; idx += 1) {
    const token = tokens[idx]!;
    const content = token.content;
    if (content === '\n') {
      if (state.lineIndex < maxLines) {
        state.output[state.lineIndex] =
          state.currentRuns.length === 0 ? EMPTY_TOKEN_RUNS : state.currentRuns;
        state.lineIndex += 1;
      }
      state.currentRuns = [];
      state.cursor = 0;
      continue;
    }
    if (content === '\r') {
      continue;
    }
    const length = content.length;
    if (length === 0) {
      continue;
    }
    const start = state.cursor;
    const end = start + length;
    state.cursor = end;
    pushCoalescedToken(state.currentRuns, start, end, token.color, token.fontStyle);
  }
}

function stepStreamSide(state: StreamSideState, sliceStart: number): boolean {
  const totalLines = state.lines.length;
  while (state.nextInputIndex < totalLines) {
    const start = state.nextInputIndex;
    const end = Math.min(totalLines, start + state.batchLines);
    const isLast = end === totalLines;
    let chunk = state.lines.slice(start, end).join('\n');
    if (!isLast) {
      chunk += '\n';
    }

    const enqueueResult = state.tokenizer.enqueue(chunk);
    if (isThenable(enqueueResult)) {
      throw new Error('Async stream tokenizer enqueue is not supported in synchronous slice');
    }
    consumeStreamTokens(enqueueResult.stable, state);
    state.nextInputIndex = end;

    if (isLast) {
      const closed = state.tokenizer.close();
      consumeStreamTokens(closed.stable, state);
      if (state.lineIndex < totalLines) {
        state.output[state.lineIndex] =
          state.currentRuns.length === 0 ? EMPTY_TOKEN_RUNS : state.currentRuns;
        state.lineIndex += 1;
      }
      state.currentRuns = [];
      state.cursor = 0;
      state.tokenizer.dispose();
      return true;
    }

    if (shouldYieldSlice(sliceStart)) {
      return false;
    }
  }

  state.tokenizer.dispose();
  return true;
}

function disposeJobStreams(job: HighlightJob): void {
  job.deletionConversion = null;
  job.additionConversion = null;
  if (job.deletionStream) {
    try {
      job.deletionStream.tokenizer.dispose();
    } catch {
      // Ignore disposal errors on already-closed tokenizers.
    }
    job.deletionStream = null;
  }
  if (job.additionStream) {
    try {
      job.additionStream.tokenizer.dispose();
    } catch {
      // Ignore disposal errors on already-closed tokenizers.
    }
    job.additionStream = null;
  }
}

function removeJobFromQueue(job: HighlightJob): void {
  const index = pendingJobs.indexOf(job);
  if (index !== -1) {
    pendingJobs.splice(index, 1);
  }
}

function detachWaiter(job: HighlightJob, waiter: HighlightWaiter): void {
  if (waiter.signal && waiter.onAbort) {
    waiter.signal.removeEventListener('abort', waiter.onAbort);
  }
  job.waiters.delete(waiter);
}

function settleJob(job: HighlightJob, result: HighlightedDiffLines | null): void {
  disposeJobStreams(job);
  removeJobFromQueue(job);
  if (inflightJobs.get(job.key) === job) {
    inflightJobs.delete(job.key);
  }
  if (result) {
    putCachedHighlight(job.key, result);
  }
  const waiters = [...job.waiters];
  job.waiters.clear();
  for (let idx = 0; idx < waiters.length; idx += 1) {
    const waiter = waiters[idx]!;
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
    waiter.resolve(result);
  }
}

function abortJob(job: HighlightJob): void {
  if (job.aborted) {
    return;
  }
  job.aborted = true;
  disposeJobStreams(job);
  removeJobFromQueue(job);
  if (inflightJobs.get(job.key) === job) {
    inflightJobs.delete(job.key);
  }
}

function getPartialSideLines(
  output: ReadonlyArray<ReadonlyArray<SyntaxTokenRun>> | null,
  conversion: RunConversionState | null,
  stream: StreamSideState | null,
): ReadonlyArray<ReadonlyArray<SyntaxTokenRun>> {
  if (output !== null) {
    return output;
  }
  if (conversion !== null) {
    return conversion.output.slice();
  }
  if (stream !== null) {
    return stream.output.slice();
  }
  return EMPTY_HIGHLIGHTED_LINES;
}

function emitJobProgress(job: HighlightJob): void {
  let hasProgressWaiter = false;
  for (const waiter of job.waiters) {
    if (waiter.onProgress) {
      hasProgressWaiter = true;
      break;
    }
  }
  if (!hasProgressWaiter) {
    return;
  }
  const currentTime = nowMs();
  if (currentTime - job.lastProgressEmitAt < PROGRESS_EMIT_MIN_INTERVAL_MS) {
    return;
  }
  job.lastProgressEmitAt = currentTime;

  const deletionLines = getPartialSideLines(
    job.deletionOutput,
    job.deletionConversion,
    job.deletionStream,
  );
  const additionLines = job.sameSides
    ? deletionLines
    : getPartialSideLines(job.additionOutput, job.additionConversion, job.additionStream);

  const snapshot: HighlightedDiffLines = {
    additionLines,
    deletionLines,
  };
  for (const waiter of job.waiters) {
    waiter.onProgress?.(snapshot);
  }
}

function isJobInProgress(job: HighlightJob): boolean {
  return (
    job.deletionStream !== null ||
    job.additionStream !== null ||
    job.deletionConversion !== null ||
    job.additionConversion !== null
  );
}

function pickNextJob(): HighlightJob | null {
  for (let idx = pendingJobs.length - 1; idx >= 0; idx -= 1) {
    if (pendingJobs[idx]!.aborted) {
      disposeJobStreams(pendingJobs[idx]!);
      pendingJobs.splice(idx, 1);
    }
  }
  if (pendingJobs.length === 0) {
    return null;
  }

  let best = pendingJobs[0]!;
  for (let idx = 1; idx < pendingJobs.length; idx += 1) {
    const candidate = pendingJobs[idx]!;
    if (candidate.priority !== best.priority) {
      if (candidate.priority === 'high') {
        best = candidate;
      }
      continue;
    }
    const candidateActive = isJobInProgress(candidate);
    const bestActive = isJobInProgress(best);
    if (candidateActive !== bestActive) {
      if (candidateActive) {
        best = candidate;
      }
      continue;
    }
    if (candidate.sequence > best.sequence) {
      best = candidate;
    }
  }
  return best;
}

function stepSide(
  highlighter: DiffsHighlighter,
  prepared: PreparedLines | null,
  conversion: RunConversionState | null,
  stream: StreamSideState | null,
  lang: string,
  themeName: string,
  sliceStart: number,
  sliceHasWork: boolean,
): {
  conversion: RunConversionState | null;
  done: boolean;
  output: ReadonlyArray<ReadonlyArray<SyntaxTokenRun>> | null;
  stream: StreamSideState | null;
} {
  if (prepared === null) {
    return { conversion: null, done: true, output: EMPTY_HIGHLIGHTED_LINES, stream: null };
  }

  if (conversion !== null) {
    const finished = stepRunConversion(conversion, sliceStart);
    return finished
      ? { conversion: null, done: true, output: conversion.output, stream: null }
      : { conversion, done: false, output: null, stream: null };
  }

  if (stream !== null) {
    const finished = stepStreamSide(stream, sliceStart);
    return finished
      ? { conversion: null, done: true, output: stream.output, stream: null }
      : { conversion: null, done: false, output: null, stream };
  }

  if (shouldUseDirectTokenize(highlighter, prepared)) {
    // Give large highlights WASM lexes a fresh slice when this slice already did
    // work so we never stack two heavy passes inside a single frame turn, while
    // always guaranteeing forward progress on an empty slice.
    if (
      sliceHasWork &&
      prepared.totalChars > HIGHLIGHTS_FRESH_SLICE_CHAR_THRESHOLD &&
      nowMs() - sliceStart >= HIGHLIGHTS_FRESH_SLICE_ELAPSED_MS
    ) {
      return { conversion: null, done: false, output: null, stream: null };
    }
    const nextConversion = startRunConversion(prepared, lang, themeName, highlighter);
    if (shouldYieldSlice(sliceStart)) {
      return { conversion: nextConversion, done: false, output: null, stream: null };
    }
    const finished = stepRunConversion(nextConversion, sliceStart);
    return finished
      ? { conversion: null, done: true, output: nextConversion.output, stream: null }
      : { conversion: nextConversion, done: false, output: null, stream: null };
  }

  const nextStream = createStreamSideState(highlighter, prepared, lang, themeName);
  const finished = stepStreamSide(nextStream, sliceStart);
  return finished
    ? { conversion: null, done: true, output: nextStream.output, stream: null }
    : { conversion: null, done: false, output: null, stream: nextStream };
}

function stepJob(job: HighlightJob, sliceStart: number, sliceHasWork: boolean): boolean {
  const highlighter = job.highlighter;
  if (!highlighter || job.aborted) {
    return true;
  }
  if (highlighter.isDisposed) {
    throw new Error('Highlighter was disposed before highlighting completed');
  }

  let didWork = sliceHasWork;

  // Defer line normalization/validation to the cooperative slice so queuing many
  // large files during fast scrolling never stalls the caller's turn.
  if (!job.prepared) {
    job.prepared = true;
    didWork = true;
    const sameRawRef = job.rawDeletionLines === job.rawAdditionLines;
    const deletionPrepared = prepareLines(job.rawDeletionLines);
    const additionPrepared = sameRawRef ? deletionPrepared : prepareLines(job.rawAdditionLines);
    job.deletionPrepared = deletionPrepared;
    job.additionPrepared = additionPrepared;
    if (deletionPrepared === null) {
      job.deletionOutput = EMPTY_HIGHLIGHTED_LINES;
    }
    if (additionPrepared === null) {
      job.additionOutput = EMPTY_HIGHLIGHTED_LINES;
    }
    job.sameSides =
      deletionPrepared !== null &&
      additionPrepared !== null &&
      (sameRawRef ||
        (deletionPrepared.totalChars === additionPrepared.totalChars &&
          areStringArraysEqual(deletionPrepared.lines, additionPrepared.lines)));
    if (job.deletionOutput !== null && job.additionOutput !== null) {
      return true;
    }
    if (shouldYieldSlice(sliceStart)) {
      return false;
    }
  }

  // Phase 1: Deletion side.
  if (job.deletionOutput === null) {
    const result = stepSide(
      highlighter,
      job.deletionPrepared,
      job.deletionConversion,
      job.deletionStream,
      job.lang,
      job.themeName,
      sliceStart,
      didWork,
    );
    didWork = true;
    job.deletionConversion = result.conversion;
    job.deletionStream = result.stream;
    if (!result.done) {
      emitJobProgress(job);
      return false;
    }
    job.deletionOutput = result.output ?? EMPTY_HIGHLIGHTED_LINES;
    if (job.sameSides) {
      job.additionOutput = job.deletionOutput;
    }
  }

  if (job.additionOutput === null && shouldYieldSlice(sliceStart)) {
    emitJobProgress(job);
    return false;
  }

  // Phase 2: Addition side.
  if (job.additionOutput === null) {
    const result = stepSide(
      highlighter,
      job.additionPrepared,
      job.additionConversion,
      job.additionStream,
      job.lang,
      job.themeName,
      sliceStart,
      didWork,
    );
    job.additionConversion = result.conversion;
    job.additionStream = result.stream;
    if (!result.done) {
      emitJobProgress(job);
      return false;
    }
    job.additionOutput = result.output ?? EMPTY_HIGHLIGHTED_LINES;
  }

  return job.deletionOutput !== null && job.additionOutput !== null;
}

function drainQueueSlice(): void {
  drainScheduled = false;
  const sliceStart = nowMs();
  let sliceHasWork = false;

  while (pendingJobs.length > 0) {
    const job = pickNextJob();
    if (!job) {
      break;
    }
    let completed = false;
    try {
      completed = stepJob(job, sliceStart, sliceHasWork);
      sliceHasWork = true;
      if (completed && !job.aborted) {
        settleJob(job, {
          additionLines: job.additionOutput ?? EMPTY_HIGHLIGHTED_LINES,
          deletionLines: job.deletionOutput ?? EMPTY_HIGHLIGHTED_LINES,
        });
      }
    } catch {
      sliceHasWork = true;
      if (!job.aborted) {
        settleJob(job, null);
      }
    }
    // If stepJob yielded mid-file (e.g. deferred a heavy WASM lex to a fresh slice),
    // exit the drain loop immediately rather than spinning in the same turn.
    if (!completed || shouldYieldSlice(sliceStart)) {
      break;
    }
  }

  if (pendingJobs.length > 0) {
    scheduleDrain();
  }
}

function scheduleDrain(): void {
  if (drainScheduled) {
    return;
  }
  drainScheduled = true;
  setTimeout(drainQueueSlice, 0);
}

function attachWaiter(
  job: HighlightJob,
  options: HighlightConnectedDiffOptions | undefined,
): Promise<HighlightedDiffLines | null> {
  return new Promise<HighlightedDiffLines | null>((resolve) => {
    const signal = options?.signal;
    if (signal?.aborted) {
      resolve(null);
      return;
    }
    const waiter: HighlightWaiter = {
      onProgress: options?.onProgress,
      resolve,
      signal,
    };
    if (signal) {
      const onAbort = () => {
        detachWaiter(job, waiter);
        resolve(null);
        if (job.waiters.size === 0) {
          abortJob(job);
        }
      };
      waiter.onAbort = onAbort;
      signal.addEventListener('abort', onAbort, { once: true });
    }
    job.waiters.add(waiter);
  });
}

export function clearConnectedHighlightCache(): void {
  highlightCache.clear();
}

export function getCachedHighlightedDiffLines(
  fileDiff: FileDiffMetadata,
  highlighterOptions: CodeHighlighterOptions,
  isDark: boolean,
): HighlightedDiffLines | null {
  const lang = fileDiff.lang ?? getFiletypeFromFileName(fileDiff.name);
  const themeName = resolveThemeName(highlighterOptions, isDark);
  const key = getCacheKey(fileDiff, themeName, lang, highlighterOptions);
  const hit = highlightCache.get(key);
  if (hit) {
    // Refresh LRU order.
    highlightCache.delete(key);
    highlightCache.set(key, hit);
    return hit;
  }
  return null;
}

export function highlightConnectedDiffLines(
  fileDiff: FileDiffMetadata,
  highlighterOptions: CodeHighlighterOptions = workerHighlighterOptions,
  isDark: boolean,
  options?: HighlightConnectedDiffOptions,
): Promise<HighlightedDiffLines | null> {
  if (options?.signal?.aborted) {
    return Promise.resolve(null);
  }

  const lang = fileDiff.lang ?? getFiletypeFromFileName(fileDiff.name);
  const themeName = resolveThemeName(highlighterOptions, isDark);
  const key = getCacheKey(fileDiff, themeName, lang, highlighterOptions);

  const cached = highlightCache.get(key);
  if (cached) {
    // Refresh LRU order.
    highlightCache.delete(key);
    highlightCache.set(key, cached);
    return Promise.resolve(cached);
  }

  const priority = options?.priority ?? 'normal';
  const existing = inflightJobs.get(key);
  if (existing && !existing.aborted) {
    if (priority === 'high') {
      existing.priority = 'high';
    }
    existing.sequence = nextJobSequence;
    nextJobSequence += 1;
    return attachWaiter(existing, options);
  }

  const rawDeletionLines = fileDiff.deletionLines;
  const rawAdditionLines = fileDiff.additionLines;
  const deletionSkip =
    rawDeletionLines.length === 0 || rawDeletionLines.length > MAX_HIGHLIGHT_LINES;
  const additionSkip =
    rawAdditionLines.length === 0 || rawAdditionLines.length > MAX_HIGHLIGHT_LINES;

  // Fast exit when both sides are empty or exceed highlight line limits.
  if (deletionSkip && additionSkip) {
    const emptyResult: HighlightedDiffLines = {
      additionLines: EMPTY_HIGHLIGHTED_LINES,
      deletionLines: EMPTY_HIGHLIGHTED_LINES,
    };
    putCachedHighlight(key, emptyResult);
    return Promise.resolve(emptyResult);
  }

  const job: HighlightJob = {
    aborted: false,
    additionConversion: null,
    additionOutput: additionSkip ? EMPTY_HIGHLIGHTED_LINES : null,
    additionPrepared: null,
    additionStream: null,
    deletionConversion: null,
    deletionOutput: deletionSkip ? EMPTY_HIGHLIGHTED_LINES : null,
    deletionPrepared: null,
    deletionStream: null,
    highlighter: null,
    key,
    lang,
    lastProgressEmitAt: 0,
    prepared: false,
    priority,
    rawAdditionLines,
    rawDeletionLines,
    sameSides: false,
    sequence: nextJobSequence,
    themeName,
    waiters: new Set(),
  };
  nextJobSequence += 1;

  inflightJobs.set(key, job);
  const promise = attachWaiter(job, options);

  const loaded = getHighlighterIfLoaded({ lang, theme: themeName });
  const expectedBackend = highlighterOptions.preferredHighlighter;
  if (loaded && (!expectedBackend || loaded.name === expectedBackend)) {
    job.highlighter = loaded;
    pendingJobs.push(job);
    scheduleDrain();
    return promise;
  }

  const resolvedOptions = getHighlighterOptions(lang, highlighterOptions);
  void getSharedHighlighter(resolvedOptions).then(
    (highlighter) => {
      if (job.aborted) {
        return;
      }
      job.highlighter = highlighter;
      pendingJobs.push(job);
      scheduleDrain();
    },
    () => {
      if (!job.aborted) {
        settleJob(job, null);
      }
    },
  );

  return promise;
}

/**
 * Single-sweep highlight layer merger combining syntax tokens, inline word-diff changed runs,
 * and in-diff search match spans into minimal non-overlapping render spans.
 */
export function mergeCodeHighlightLayers(
  text: string,
  syntaxTokens: ReadonlyArray<SyntaxTokenRun>,
  inlineChangedRanges: ReadonlyArray<readonly [number, number]>,
  searchHighlights: ReadonlyArray<LineSearchHighlight> = EMPTY_SEARCH_HIGHLIGHTS,
): ReadonlyArray<MergedCodeSpan> {
  const textLen = text.length;
  if (textLen === 0) {
    return EMPTY_MERGED_SPANS;
  }

  const tokenLen = syntaxTokens.length;
  const inlineLen = inlineChangedRanges.length;
  const searchLen = searchHighlights.length;

  // Fast path: no inline diff or search overlays (the 95%+ common case for
  // unchanged, pure-added, and pure-deleted rows).
  if (inlineLen === 0 && searchLen === 0) {
    if (tokenLen === 0) {
      return [{ inlineChanged: false, searchMatch: 'none', text }];
    }
    if (tokenLen === 1) {
      const only = syntaxTokens[0]!;
      if (only.start <= 0 && only.end >= textLen) {
        return [
          {
            color: only.color,
            fontStyle: only.fontStyle,
            inlineChanged: false,
            searchMatch: 'none',
            text,
          },
        ];
      }
    }

    const spans: Array<MergedCodeSpan> = [];
    let cursor = 0;
    for (let idx = 0; idx < tokenLen; idx += 1) {
      const token = syntaxTokens[idx]!;
      const start = token.start > cursor ? token.start : cursor;
      const end = token.end < textLen ? token.end : textLen;
      if (end <= start) {
        continue;
      }
      if (start > cursor) {
        spans.push({
          inlineChanged: false,
          searchMatch: 'none',
          text: text.slice(cursor, start),
        });
      }
      spans.push({
        color: token.color,
        fontStyle: token.fontStyle,
        inlineChanged: false,
        searchMatch: 'none',
        text: start === 0 && end === textLen ? text : text.slice(start, end),
      });
      cursor = end;
      if (cursor >= textLen) {
        break;
      }
    }
    if (cursor < textLen) {
      spans.push({
        inlineChanged: false,
        searchMatch: 'none',
        text: cursor === 0 ? text : text.slice(cursor),
      });
    }
    return spans;
  }

  // Allocation-free O(T + I + S) 3-way event sweep across sorted layers, coalescing
  // adjacent segments with identical style so no temporary boundary array or sort is needed.
  const spans: Array<MergedCodeSpan> = [];
  let tokenIdx = 0;
  let inlineIdx = 0;
  let searchIdx = 0;
  let cursor = 0;

  let pendingStart = 0;
  let pendingEnd = 0;
  let pendingColor: string | undefined;
  let pendingFontStyle: number | undefined;
  let pendingInline = false;
  let pendingSearch: MergedCodeSpan['searchMatch'] = 'none';
  let hasPending = false;

  while (cursor < textLen) {
    while (tokenIdx < tokenLen) {
      const token = syntaxTokens[tokenIdx]!;
      if (token.end > cursor && token.end > token.start) {
        break;
      }
      tokenIdx += 1;
    }
    while (inlineIdx < inlineLen) {
      const range = inlineChangedRanges[inlineIdx]!;
      if (range[1] > cursor && range[1] > range[0]) {
        break;
      }
      inlineIdx += 1;
    }
    while (searchIdx < searchLen) {
      const match = searchHighlights[searchIdx]!;
      if (match.end > cursor && match.end > match.start) {
        break;
      }
      searchIdx += 1;
    }

    let nextEnd = textLen;
    let color: string | undefined;
    let fontStyle: number | undefined;
    let inlineChanged = false;
    let searchMatch: MergedCodeSpan['searchMatch'] = 'none';

    if (tokenIdx < tokenLen) {
      const token = syntaxTokens[tokenIdx]!;
      if (token.start <= cursor) {
        color = token.color;
        fontStyle = token.fontStyle;
        if (token.end < nextEnd) {
          nextEnd = token.end;
        }
      } else if (token.start < nextEnd) {
        nextEnd = token.start;
      }
    }

    if (inlineIdx < inlineLen) {
      const range = inlineChangedRanges[inlineIdx]!;
      if (range[0] <= cursor) {
        inlineChanged = true;
        if (range[1] < nextEnd) {
          nextEnd = range[1];
        }
      } else if (range[0] < nextEnd) {
        nextEnd = range[0];
      }
    }

    if (searchIdx < searchLen) {
      const match = searchHighlights[searchIdx]!;
      if (match.start <= cursor) {
        searchMatch = match.current ? 'current' : 'match';
        if (match.end < nextEnd) {
          nextEnd = match.end;
        }
      } else if (match.start < nextEnd) {
        nextEnd = match.start;
      }
    }

    if (nextEnd <= cursor) {
      break;
    }

    if (
      hasPending &&
      pendingColor === color &&
      pendingFontStyle === fontStyle &&
      pendingInline === inlineChanged &&
      pendingSearch === searchMatch
    ) {
      pendingEnd = nextEnd;
    } else {
      if (hasPending) {
        spans.push({
          color: pendingColor,
          fontStyle: pendingFontStyle,
          inlineChanged: pendingInline,
          searchMatch: pendingSearch,
          text:
            pendingStart === 0 && pendingEnd === textLen
              ? text
              : text.slice(pendingStart, pendingEnd),
        });
      }
      pendingStart = cursor;
      pendingEnd = nextEnd;
      pendingColor = color;
      pendingFontStyle = fontStyle;
      pendingInline = inlineChanged;
      pendingSearch = searchMatch;
      hasPending = true;
    }

    cursor = nextEnd;
  }

  if (hasPending) {
    spans.push({
      color: pendingColor,
      fontStyle: pendingFontStyle,
      inlineChanged: pendingInline,
      searchMatch: pendingSearch,
      text:
        pendingStart === 0 && pendingEnd === textLen ? text : text.slice(pendingStart, pendingEnd),
    });
  }

  return spans;
}
