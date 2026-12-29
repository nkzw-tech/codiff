import {
  hydratePartialDiff,
  parseDiffFromFile,
  parsePatchFiles,
  type FileDiffLoadedFiles,
  type FileDiffMetadata,
} from '@pierre/diffs';
import type { ChangedFile, DiffSection } from '../types.ts';
import type { DiffLineCount } from './app-types.ts';

export const getItemId = (section: DiffSection) => `diff:${section.id}`;

export const getDiffParseOptions = (showWhitespace: boolean) => ({
  context: 3,
  ignoreWhitespace: !showWhitespace,
});

export const isMarkdownFilePath = (path: string) => /\.md$/i.test(path);

const isImageFilePath = (path: string) => /\.(?:apng|avif|bmp|gif|ico|jpe?g|png|webp)$/i.test(path);

export const canRenderImagePreview = (path: string, section: DiffSection) =>
  isImageFilePath(path) &&
  (section.binary || section.loadState === 'deferred' || section.loadState === 'too-large');

export const isPatchOnlyDiffSection = (section: DiffSection) =>
  section.loadState === 'ready' &&
  !section.binary &&
  section.patch.trim().length > 0 &&
  section.oldFile == null &&
  section.newFile == null;

export const shouldLoadDiffSectionContents = (section: DiffSection) =>
  section.summary?.canLoad !== false && section.loadState === 'deferred';

// Diff search needs full context lines in app state, so it also preloads
// patch-only sections through the eager (state-replacing) flow.
export const shouldPreloadSectionContentsForSearch = (section: DiffSection) =>
  shouldLoadDiffSectionContents(section) ||
  (section.summary?.canLoad !== false && isPatchOnlyDiffSection(section));

export const getFailedSectionLoadState = (section: DiffSection): DiffSection =>
  isPatchOnlyDiffSection(section)
    ? {
        ...section,
        summary: {
          canLoad: false,
          reason: 'Codiff could not load full file context.',
        },
      }
    : {
        ...section,
        loadState: 'error',
        summary: {
          canLoad: false,
          reason: 'Codiff could not load this file.',
        },
      };

export const updateDiffSection = (
  files: ReadonlyArray<ChangedFile>,
  path: string,
  sectionId: string,
  update: (section: DiffSection) => DiffSection,
): ReadonlyArray<ChangedFile> =>
  files.map((file) =>
    file.path === path
      ? {
          ...file,
          sections: file.sections.map((section) =>
            section.id === sectionId ? update(section) : section,
          ),
        }
      : file,
  );

// Full file contents fetched lazily for patch-only sections via the CodeView
// `loadDiffFiles` option. Kept outside React state so the library's in-place
// hydration of the rendered diff is not reset by re-renders. Keyed without the
// whitespace flag so re-parses after a whitespace toggle reuse the contents.
const getLoadedContentsKey = (file: ChangedFile, section: DiffSection) =>
  `${file.fingerprint}:${section.id}:${getSectionCacheIdentity(section)}`;

const loadedSectionContents = new Map<string, FileDiffLoadedFiles>();
const pendingSectionLoads = new Map<string, Promise<FileDiffLoadedFiles>>();

type DiffContextBoundary = {
  addition: number;
  deletion: number;
};

type DiffContextBounds = {
  end?: DiffContextBoundary;
  start?: DiffContextBoundary;
};

const focusedSectionContext = new WeakMap<
  DiffSection,
  { bounds: DiffContextBounds; files: FileDiffLoadedFiles }
>();

export const setFocusedSectionContext = (
  section: DiffSection,
  files: FileDiffLoadedFiles,
  bounds: DiffContextBounds,
) => {
  focusedSectionContext.set(section, { bounds, files });
};

// Keep source line numbers and file indices while restricting the collapsed
// rows to the unchanged context between this run and its neighboring hunks.
const hydrateFocusedDiff = (
  partial: FileDiffMetadata,
  { bounds, files }: { bounds: DiffContextBounds; files: FileDiffLoadedFiles },
): FileDiffMetadata => {
  const diff = hydratePartialDiff('merge', partial, files);
  const first = diff.hunks[0];
  const last = diff.hunks.at(-1);
  if (!first || !last) {
    return diff;
  }

  const availableBefore = bounds.start
    ? Math.max(
        0,
        Math.min(
          first.collapsedBefore - bounds.start.addition,
          first.deletionStart - Number(first.deletionCount > 0) - bounds.start.deletion,
        ),
      )
    : first.collapsedBefore;
  const hiddenBefore = first.collapsedBefore - availableBefore;
  first.collapsedBefore = availableBefore;
  for (const hunk of diff.hunks) {
    hunk.splitLineStart -= hiddenBefore;
    hunk.unifiedLineStart -= hiddenBefore;
  }

  const additionEnd = last.additionStart + Math.max(last.additionCount - 1, 0);
  const deletionEnd = last.deletionStart + Math.max(last.deletionCount - 1, 0);
  const availableAfter = Math.max(
    0,
    Math.min(
      Math.min(diff.additionLines.length, bounds.end?.addition ?? Infinity) - additionEnd,
      Math.min(diff.deletionLines.length, bounds.end?.deletion ?? Infinity) - deletionEnd,
    ),
  );
  const hiddenAfter = Math.max(0, diff.additionLines.length - additionEnd) - availableAfter;
  diff.additionLines.length = Math.min(diff.additionLines.length, additionEnd + availableAfter);
  diff.deletionLines.length = Math.min(diff.deletionLines.length, deletionEnd + availableAfter);
  diff.splitLineCount -= hiddenBefore + hiddenAfter;
  diff.unifiedLineCount -= hiddenBefore + hiddenAfter;
  return diff;
};

const fileDiffSectionLookup = new WeakMap<
  FileDiffMetadata,
  { file: ChangedFile; section: DiffSection }
>();

export const getSectionForFileDiff = (fileDiff: FileDiffMetadata) =>
  fileDiffSectionLookup.get(fileDiff);

const getLoadedSectionContents = (file: ChangedFile, section: DiffSection) =>
  loadedSectionContents.get(getLoadedContentsKey(file, section));

export const loadSectionContents = (
  file: ChangedFile,
  section: DiffSection,
  load: (file: ChangedFile, section: DiffSection) => Promise<FileDiffLoadedFiles>,
): Promise<FileDiffLoadedFiles> => {
  const key = getLoadedContentsKey(file, section);
  const loaded = loadedSectionContents.get(key);
  if (loaded) {
    return Promise.resolve(loaded);
  }

  const pending = pendingSectionLoads.get(key);
  if (pending) {
    return pending;
  }

  const promise = load(file, section)
    .then((files) => {
      // CodeView hydrates the cached partial object in place once these
      // contents reach it, so cache hits keep returning the hydrated diff.
      // The hydrated re-parse branch in `parseSectionDiffWithOptions` covers
      // re-parses under a different cache key (e.g. a whitespace toggle).
      loadedSectionContents.set(key, files);
      return files;
    })
    .finally(() => {
      pendingSectionLoads.delete(key);
    });
  pendingSectionLoads.set(key, promise);
  return promise;
};

const joinDiffLines = (lines: ReadonlyArray<string>) =>
  lines.some((line) => line.includes('\n')) ? lines.join('') : lines.join('\n');

export type MarkdownPreviewContents = {
  contents: string;
  oldContents?: string;
};

// Rendering a whole document blocks the renderer for seconds at this size and
// for minutes a few times above it. Larger added files keep the text diff.
export const MAX_MARKDOWN_DOCUMENT_PREVIEW_LENGTH = 64 * 1024;

const getDocumentPreview = (contents: string): MarkdownPreviewContents | null =>
  contents.length > MAX_MARKDOWN_DOCUMENT_PREVIEW_LENGTH ? null : { contents };

export const getMarkdownPreviewContents = (
  file: ChangedFile,
  section: DiffSection,
  fileDiff: FileDiffMetadata,
): MarkdownPreviewContents | null => {
  if (!isMarkdownFilePath(file.path) || section.binary || section.loadState !== 'ready') {
    return null;
  }

  const loaded = getLoadedSectionContents(file, section);
  const newFile = section.newFile ?? loaded?.newFile;
  const oldFile = section.oldFile ?? loaded?.oldFile;
  const isNew = (file.status === 'added' || file.status === 'untracked') && !oldFile?.contents;
  if (newFile && (oldFile || isNew)) {
    return isNew
      ? getDocumentPreview(newFile.contents)
      : { contents: newFile.contents, oldContents: oldFile?.contents };
  }

  if (file.status === 'deleted' && oldFile) {
    return { contents: '', oldContents: oldFile.contents };
  }

  return isNew ? getDocumentPreview(joinDiffLines(fileDiff.additionLines)) : null;
};

const emptyDiffLineCount: DiffLineCount = {
  additions: 0,
  countable: false,
  deletions: 0,
};

export const getDiffLineCountFromVisibleSections = (
  sections: ReadonlyArray<{
    fileDiff: FileDiffMetadata;
    section: DiffSection;
  }>,
): DiffLineCount => {
  let additions = 0;
  let countable = false;
  let deletions = 0;

  for (const { fileDiff, section } of sections) {
    if (section.binary || (section.loadState != null && section.loadState !== 'ready')) {
      continue;
    }

    countable = true;
    for (const hunk of fileDiff.hunks) {
      additions += hunk.additionLines;
      deletions += hunk.deletionLines;
    }
  }

  return countable
    ? {
        additions,
        countable,
        deletions,
      }
    : emptyDiffLineCount;
};

export const getDiffLineCount = (file: ChangedFile, showWhitespace: boolean): DiffLineCount =>
  getDiffLineCountFromVisibleSections(getVisibleDiffSections(file, showWhitespace));

export const getTotalDiffLineCount = (lineCounts: Iterable<DiffLineCount>): DiffLineCount => {
  let additions = 0;
  let countable = false;
  let deletions = 0;

  for (const lineCount of lineCounts) {
    if (!lineCount.countable) {
      continue;
    }

    additions += lineCount.additions;
    countable = true;
    deletions += lineCount.deletions;
  }

  return countable
    ? {
        additions,
        countable,
        deletions,
      }
    : emptyDiffLineCount;
};

export const formatLineCountNumber = (value: number) => value.toLocaleString('en-US');

const formatCompactLineCountNumber = (value: number) => {
  if (value < 1000) {
    return String(value);
  }

  if (value < 10_000) {
    return `${Number((value / 1000).toFixed(1))}k`;
  }

  if (value < 1_000_000) {
    return `${Math.round(value / 1000)}k`;
  }

  return `${Number((value / 1_000_000).toFixed(1))}m`;
};

export const formatTreeLineCount = ({ additions, deletions }: DiffLineCount) =>
  formatCompactLineCountNumber(additions + deletions);

const pluralizeLine = (count: number) => (count === 1 ? 'line' : 'lines');

export const getDiffLineCountTitle = ({ additions, deletions }: DiffLineCount) =>
  `${formatLineCountNumber(additions)} added ${pluralizeLine(
    additions,
  )}, ${formatLineCountNumber(deletions)} removed ${pluralizeLine(deletions)}`;

const createBinaryFileDiff = (file: ChangedFile, section: DiffSection): FileDiffMetadata => ({
  additionCharacterCount: `${section.summary?.reason ?? 'Binary file changed.'}\n`.length,
  additionLines: [`${section.summary?.reason ?? 'Binary file changed.'}\n`],
  cacheKey: `summary:${file.fingerprint}:${section.id}:${section.loadState ?? 'binary'}:${
    section.summary?.reason ?? ''
  }`,
  deletionCharacterCount: 0,
  deletionLines: [],
  hunks: [
    {
      additionCount: 1,
      additionLineIndex: 0,
      additionLines: 1,
      additionStart: 1,
      collapsedBefore: 0,
      deletionCount: 0,
      deletionLineIndex: 0,
      deletionLines: 0,
      deletionStart: 0,
      hunkContent: [
        {
          additionLineIndex: 0,
          additions: 1,
          deletionLineIndex: 0,
          deletions: 0,
          type: 'change',
        },
      ],
      hunkSpecs: '@@ -0,0 +1 @@\n',
      noEOFCRAdditions: false,
      noEOFCRDeletions: false,
      splitLineCount: 1,
      splitLineStart: 0,
      unifiedLineCount: 1,
      unifiedLineStart: 0,
    },
  ],
  isPartial: true,
  name: file.path,
  prevName: file.oldPath,
  splitLineCount: 1,
  type: file.status === 'deleted' ? 'deleted' : file.status === 'added' ? 'new' : 'change',
  unifiedLineCount: 1,
});

const createEmptyFileDiff = (file: ChangedFile, section: DiffSection): FileDiffMetadata => ({
  additionCharacterCount: section.newFile?.contents.replaceAll('\n', '').length ?? 0,
  additionLines: section.newFile?.contents.split('\n') ?? [],
  cacheKey: `empty:${file.fingerprint}:${section.id}`,
  deletionCharacterCount: section.oldFile?.contents.replaceAll('\n', '').length ?? 0,
  deletionLines: section.oldFile?.contents.split('\n') ?? [],
  hunks: [],
  isPartial: false,
  name: section.newFile?.name ?? file.path,
  prevName: section.oldFile?.name ?? file.oldPath,
  splitLineCount: 0,
  type: file.status === 'deleted' ? 'deleted' : file.status === 'added' ? 'new' : 'change',
  unifiedLineCount: 0,
});

const parsedDiffCache = new Map<string, FileDiffMetadata>();

const getSectionCacheIdentity = (section: DiffSection) =>
  [
    section.loadState ?? 'ready',
    section.summary?.reason ?? '',
    section.summary?.fingerprint ?? '',
    section.oldFile?.cacheKey ?? '',
    section.newFile?.cacheKey ?? '',
    section.patch.length,
  ].join(':');

export const parseSectionDiffWithOptions = (
  file: ChangedFile,
  section: DiffSection,
  showWhitespace: boolean,
): FileDiffMetadata => {
  const cacheKey = `${file.fingerprint}:${section.id}:${getSectionCacheIdentity(section)}:${
    showWhitespace ? 'ws' : 'ignore-ws'
  }`;
  const cached = parsedDiffCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  let fileDiff: FileDiffMetadata;
  if (section.binary || (section.loadState != null && section.loadState !== 'ready')) {
    fileDiff = createBinaryFileDiff(file, section);
  } else if (section.oldFile && section.newFile) {
    try {
      fileDiff = {
        ...parseDiffFromFile(section.oldFile, section.newFile, getDiffParseOptions(showWhitespace)),
        cacheKey,
      };
    } catch {
      fileDiff = createEmptyFileDiff(file, section);
    }
  } else if (section.patch.trim().length === 0) {
    fileDiff = createEmptyFileDiff(file, section);
  } else {
    const parsedFileDiff = parsePatchFiles(section.patch, { cacheKeyPrefix: cacheKey })[0]
      ?.files[0];
    if (parsedFileDiff) {
      const context = focusedSectionContext.get(section);
      const loaded = parsedFileDiff.isPartial ? getLoadedSectionContents(file, section) : undefined;
      let hydrated: FileDiffMetadata | null = null;
      if (
        context &&
        (parsedFileDiff.type === 'change' || parsedFileDiff.type === 'rename-changed')
      ) {
        hydrated = hydrateFocusedDiff({ ...parsedFileDiff, cacheKey }, context);
      } else if (loaded) {
        try {
          // A fresh parse under a new cache key (e.g. a whitespace toggle)
          // starts partial again even though contents were already fetched.
          // Hydrate it with the library's own routine so the hunk geometry
          // matches what CodeView produced when it hydrated the previous
          // object in place after a `loadDiffFiles` expansion.
          hydrated = hydratePartialDiff('merge', parsedFileDiff, loaded);
        } catch {
          hydrated = null;
        }
      }

      if (hydrated) {
        fileDiff = hydrated;
      } else {
        fileDiff = {
          ...parsedFileDiff,
          cacheKey,
        };
        // CodeView hydrates this object in place when the user expands
        // unchanged context, so the cache key must derive from section
        // identity and keep returning the same object. Binary/summary
        // placeholders are intentionally never registered; they must not be
        // hydrated.
        if (section.summary?.canLoad !== false) {
          fileDiffSectionLookup.set(fileDiff, { file, section });
        }
      }
    } else {
      fileDiff = createBinaryFileDiff(file, section);
    }
  }

  parsedDiffCache.set(cacheKey, fileDiff);
  return fileDiff;
};

const modeMetadataPattern = /^(?:old mode|new mode|new file mode|deleted file mode) /m;

const fileHasMetadataDiff = (file: ChangedFile, section: DiffSection) =>
  modeMetadataPattern.test(section.patch) ||
  (file.status === 'renamed' && file.oldPath != null && file.oldPath !== file.path);

export const isPureRename = (file: ChangedFile, section: DiffSection) =>
  file.status === 'renamed' &&
  !section.binary &&
  (section.loadState ?? 'ready') === 'ready' &&
  /^similarity index 100%$/m.test(section.patch) &&
  !modeMetadataPattern.test(section.patch);

const sectionHasVisibleDiff = (
  file: ChangedFile,
  section: DiffSection,
  fileDiff: FileDiffMetadata,
) =>
  section.binary ||
  (section.loadState != null && section.loadState !== 'ready') ||
  fileHasMetadataDiff(file, section) ||
  fileDiff.hunks.length > 0;

// Filtering, the tree, the footer and CodeView read the same immutable file
// snapshot. Keep the live metadata references so in-place hydration still works.
type VisibleSections = Array<{ fileDiff: FileDiffMetadata; section: DiffSection }>;
const visibleSections = new WeakMap<
  ChangedFile,
  { plain?: VisibleSections; whitespace?: VisibleSections }
>();
export const getVisibleDiffSections = (file: ChangedFile, showWhitespace: boolean) => {
  const key = showWhitespace ? 'whitespace' : 'plain';
  let cached = visibleSections.get(file);
  if (!cached) {
    cached = {};
    visibleSections.set(file, cached);
  }
  return (cached[key] ??= file.sections
    .map((section) => ({
      fileDiff: parseSectionDiffWithOptions(file, section, showWhitespace),
      section,
    }))
    .filter(({ fileDiff, section }) => sectionHasVisibleDiff(file, section, fileDiff)));
};

export const fileHasVisibleDiff = (file: ChangedFile, showWhitespace: boolean) =>
  getVisibleDiffSections(file, showWhitespace).length > 0;

export const getFirstVisibleSection = (file: ChangedFile, showWhitespace: boolean) =>
  getVisibleDiffSections(file, showWhitespace)[0]?.section;
