import type {
  ChangedFile,
  DiffSection,
  PullRequestExistingReviewComment,
  PullRequestReviewComment,
  RepositoryState,
} from '../types.ts';
import type { CodeViewInstance, ReviewComment } from './app-types.ts';
import { parseSectionDiffWithOptions } from './diff.ts';

export const isDraftFromEarlierRevision = (
  draft: Pick<ReviewComment, 'reviewedHead' | 'reviewedBase'>,
  head?: string,
  base?: string,
) =>
  Boolean(
    (draft.reviewedHead && draft.reviewedHead !== head) ||
    (draft.reviewedBase && draft.reviewedBase !== base),
  );

export const isInteractiveReviewEvent = (event: PointerEvent) =>
  event.composedPath().some(
    (target) =>
      // oxlint-disable-next-line @nkzw/no-instanceof
      target instanceof HTMLElement &&
      (target.closest('button, textarea, input, select, a') ||
        target.closest('.review-comment-thread')),
  );

const rangeIntersectsTarget = (range: AbstractRange, target: Node) => {
  const targetRoot = target.getRootNode();
  if (
    range.startContainer.getRootNode() !== targetRoot ||
    range.endContainer.getRootNode() !== targetRoot
  ) {
    return false;
  }

  const selectionRange = (target.ownerDocument ?? document).createRange();
  selectionRange.setStart(range.startContainer, range.startOffset);
  selectionRange.setEnd(range.endContainer, range.endOffset);
  return selectionRange.intersectsNode(target);
};

const isExpandedSelection = (selection: Selection | null | undefined, target?: Node | null) => {
  if (selection == null || selection.rangeCount === 0) {
    return false;
  }

  const range = selection.getRangeAt(0);
  return (
    (!selection.isCollapsed || selection.toString().length > 0 || !range.collapsed) &&
    (!target || rangeIntersectsTarget(range, target))
  );
};

const isExpandedRange = (range: AbstractRange | null | undefined, target?: Node | null) =>
  range != null && !range.collapsed && (!target || rangeIntersectsTarget(range, target));

export const hasActiveTextSelection = (target?: Node | null) => {
  const selection = window.getSelection();
  const root = target?.getRootNode();
  const shadowRoot = root && 'host' in root ? (root as ShadowRoot) : null;

  // Pierre renders code inside a shadow root. The document selection can look
  // collapsed at that boundary even though its composed range contains text.
  if (shadowRoot) {
    const composedRange = selection?.getComposedRanges?.({ shadowRoots: [shadowRoot] })[0];
    if (isExpandedRange(composedRange, target)) {
      return true;
    }

    const shadowSelection = (
      shadowRoot as ShadowRoot & { getSelection?: () => Selection | null }
    ).getSelection?.();
    if (isExpandedSelection(shadowSelection, target)) {
      return true;
    }
  }

  return isExpandedSelection(selection, target);
};

export const isFileReviewComment = (
  comment: Pick<ReviewComment, 'anchor' | 'lineNumber' | 'side'>,
) => comment.anchor === 'file' || comment.lineNumber == null || comment.side == null;

export const isLineReviewComment = (
  comment: ReviewComment,
): comment is ReviewComment & { lineNumber: number; side: 'additions' | 'deletions' } =>
  !isFileReviewComment(comment);

type ReviewPatchRow = {
  additionLineNumber?: number;
  deletionLineNumber?: number;
  patchLineIndex: number;
  patchLines: ReadonlyArray<string>;
  prefix: '+' | '-' | ' ';
  side?: ReviewComment['side'];
};

const matchesReviewPatchLine = (
  row: ReviewPatchRow,
  lineNumber: number,
  side: ReviewComment['side'],
) =>
  row.side
    ? row.side === side &&
      (side === 'additions'
        ? row.additionLineNumber === lineNumber
        : row.deletionLineNumber === lineNumber)
    : side === 'additions'
      ? row.additionLineNumber === lineNumber
      : row.deletionLineNumber === lineNumber;

export type ActiveCommentLineHighlight = {
  endLine: number;
  itemId: string;
  side: 'additions' | 'deletions';
  startLine: number;
};

const activeCommentLineAttribute = 'data-codiff-comment-line';
const highlightedCommentRoots = new WeakSet<ParentNode>();
const cachedStickyHeaders = new WeakMap<HTMLElement, HTMLElement>();

const clearCommentLineAttributes = (root: ParentNode) => {
  if (!highlightedCommentRoots.has(root)) {
    return;
  }
  for (const element of Array.from(
    root.querySelectorAll<HTMLElement>(`[${activeCommentLineAttribute}]`),
  )) {
    element.removeAttribute(activeCommentLineAttribute);
  }
  highlightedCommentRoots.delete(root);
};

export const applyActiveCommentLineHighlight = (
  renderedItems: ReadonlyArray<{ element: HTMLElement; id: string }>,
  highlight: ActiveCommentLineHighlight | null,
) => {
  for (const { element, id } of renderedItems) {
    const root: ParentNode = element.shadowRoot ?? element;

    clearCommentLineAttributes(root);

    if (!highlight || highlight.itemId !== id) {
      continue;
    }

    const start = Math.min(highlight.startLine, highlight.endLine);
    const end = Math.max(highlight.startLine, highlight.endLine);
    const splitColumns = Array.from(
      root.querySelectorAll<HTMLElement>(`[data-code][data-${highlight.side}]`),
    );
    const codeContainers =
      splitColumns.length > 0
        ? splitColumns
        : Array.from(root.querySelectorAll<HTMLElement>('[data-code][data-unified]'));
    if (codeContainers.length === 0) {
      continue;
    }
    const isUnified = splitColumns.length === 0;
    let applied = false;

    for (const codeContainer of codeContainers) {
      for (const row of Array.from(
        codeContainer.querySelectorAll<HTMLElement>('[data-line], [data-column-number]'),
      )) {
        const rawLine = row.getAttribute('data-line') ?? row.getAttribute('data-column-number');
        const lineNumber = rawLine != null ? Number(rawLine) : Number.NaN;
        if (!Number.isInteger(lineNumber) || lineNumber < start || lineNumber > end) {
          continue;
        }
        if (isUnified) {
          const lineType = row.getAttribute('data-line-type');
          const matchesSide =
            highlight.side === 'deletions'
              ? lineType === 'change-deletion'
              : lineType !== 'change-deletion';
          if (!matchesSide) {
            continue;
          }
        }
        row.setAttribute(activeCommentLineAttribute, '');
        applied = true;
      }
    }
    if (applied) {
      highlightedCommentRoots.add(root);
    }
  }
};

const getCachedFileHeader = (element: HTMLElement): HTMLElement | null => {
  const cached = cachedStickyHeaders.get(element);
  if (cached && cached.isConnected && element.contains(cached)) {
    return cached;
  }
  const header = element.querySelector<HTMLElement>('.codiff-file-header');
  if (header) {
    cachedStickyHeaders.set(element, header);
  } else {
    cachedStickyHeaders.delete(element);
  }
  return header;
};

export function updateStickyHeaderState(viewer: CodeViewInstance) {
  const updates: Array<{ header: HTMLElement; stuck: boolean }> = [];
  for (const item of viewer.getRenderedItems()) {
    const header = getCachedFileHeader(item.element);
    if (!header) {
      continue;
    }

    const headerTop = header.getBoundingClientRect().top;
    const itemTop = item.element.getBoundingClientRect().top;
    const stuck = headerTop > itemTop + 0.5;
    if (header.classList.contains('stuck') !== stuck) {
      updates.push({ header, stuck });
    }
  }
  for (const { header, stuck } of updates) {
    header.classList.toggle('stuck', stuck);
  }
}

const getReviewSideLabel = (side: ReviewComment['side']) => (side === 'additions' ? 'New' : 'Old');

const getReviewCommentStartSide = (comment: Pick<ReviewComment, 'side' | 'startSide'>) =>
  comment.startSide ?? comment.side;

export const getReviewCommentLineLabel = (
  comment: Pick<ReviewComment, 'anchor' | 'lineNumber' | 'side' | 'startLineNumber' | 'startSide'>,
) => {
  if (isFileReviewComment(comment)) {
    return 'File';
  }
  const startLineNumber = comment.startLineNumber;
  const startSide = getReviewCommentStartSide(comment);
  if (
    startLineNumber == null ||
    (startLineNumber === comment.lineNumber && startSide === comment.side)
  ) {
    return `${getReviewSideLabel(comment.side)} line ${comment.lineNumber}`;
  }

  if (startSide === comment.side) {
    return `${getReviewSideLabel(comment.side)} lines ${startLineNumber}-${comment.lineNumber}`;
  }

  return `${getReviewSideLabel(startSide)} line ${startLineNumber} to ${getReviewSideLabel(
    comment.side,
  )} line ${comment.lineNumber}`;
};

export const getReviewCommentRangeProps = (
  comment: Pick<ReviewComment, 'anchor' | 'lineNumber' | 'side' | 'startLineNumber' | 'startSide'>,
) => {
  if (isFileReviewComment(comment)) {
    return { anchor: 'file' as const };
  }
  const startLineNumber = comment.startLineNumber;
  if (startLineNumber == null) {
    return {};
  }

  const startSide = getReviewCommentStartSide(comment);
  return startLineNumber !== comment.lineNumber || startSide !== comment.side
    ? {
        startLineNumber,
        ...(startSide !== comment.side ? { startSide } : {}),
      }
    : {};
};

export const toPullRequestReviewComment = (
  comment: ReviewComment,
  { includeSectionId = false }: { includeSectionId?: boolean } = {},
): PullRequestReviewComment => ({
  body: comment.body,
  filePath: comment.filePath,
  ...(comment.lineNumber != null ? { lineNumber: comment.lineNumber } : {}),
  ...(includeSectionId ? { sectionId: comment.sectionId } : {}),
  ...(comment.side ? { side: comment.side } : {}),
  ...getReviewCommentRangeProps(comment),
  ...(comment.threadId ? { threadId: comment.threadId } : {}),
});

export const toSubmittedReviewComment = (
  comment: PullRequestExistingReviewComment,
  draft: ReviewComment,
): ReviewComment => ({
  ...(comment.anchor ? { anchor: comment.anchor } : {}),
  author: comment.author,
  body: comment.body,
  ...(comment.canDelete ? { canDelete: true } : {}),
  ...(comment.canEdit ? { canEdit: true } : {}),
  ...(comment.canReplyThread === false ? { canReplyThread: false } : {}),
  ...(comment.canResolveThread ? { canResolveThread: true } : {}),
  filePath: comment.filePath,
  id: comment.id,
  ...(comment.isOutdated ? { isOutdated: true } : {}),
  isReadOnly: true,
  ...(comment.isThreadResolved ? { isThreadResolved: true } : {}),
  ...(comment.lineNumber != null ? { lineNumber: comment.lineNumber } : {}),
  sectionId: comment.sectionId ?? draft.sectionId,
  ...(comment.side ? { side: comment.side } : {}),
  ...(comment.startLineNumber != null ? { startLineNumber: comment.startLineNumber } : {}),
  ...(comment.startSide ? { startSide: comment.startSide } : {}),
  ...(comment.submittedAt ? { submittedAt: comment.submittedAt } : {}),
  ...(comment.threadId ? { threadId: comment.threadId } : {}),
  ...(comment.url ? { url: comment.url } : {}),
});

export const mergeReviewComments = (
  snapshotComments: ReadonlyArray<ReviewComment>,
  localComments: ReadonlyArray<ReviewComment>,
): ReadonlyArray<ReviewComment> => {
  const snapshotIds = new Set(snapshotComments.map((comment) => comment.id));
  return [...snapshotComments, ...localComments.filter((comment) => !snapshotIds.has(comment.id))];
};

const isPendingPullRequestReviewComment = (comment: ReviewComment) =>
  !comment.isReadOnly &&
  !comment.threadId &&
  comment.remoteSubmit?.status !== 'submitting' &&
  comment.body.trim().length > 0;

export const getPendingPullRequestReviewComments = (
  comments: ReadonlyArray<ReviewComment>,
  activeDraft: Pick<ReviewComment, 'body' | 'id'> | null = null,
) => {
  return comments.flatMap((comment) => {
    const candidate =
      activeDraft?.id === comment.id ? { ...comment, body: activeDraft.body } : comment;
    return isPendingPullRequestReviewComment(candidate) ? [candidate] : [];
  });
};

export const findReusableReviewCommentDraft = (
  comments: ReadonlyArray<ReviewComment>,
  activeDraft: Pick<ReviewComment, 'body' | 'id'> | null = null,
) =>
  comments.find(
    (comment) =>
      !comment.isReadOnly &&
      comment.body.length === 0 &&
      !(activeDraft?.id === comment.id && activeDraft.body.trim().length > 0),
  );

export const getCommentKey = (
  comment: Pick<
    ReviewComment,
    'anchor' | 'lineNumber' | 'sectionId' | 'side' | 'startLineNumber' | 'startSide'
  >,
) =>
  isFileReviewComment(comment)
    ? `${comment.sectionId}:file`
    : `${comment.sectionId}:${comment.side}:${comment.lineNumber}:${
        comment.startLineNumber ?? comment.lineNumber
      }:${comment.startSide ?? comment.side}`;

const getCommentTextDigest = (value: string | null | undefined) =>
  value ? `${value.length},${value.split('\n').length}` : '0,0';

export const getReviewCommentsDigest = (comments: ReadonlyArray<ReviewComment>) =>
  comments
    .map(
      (comment) =>
        `${comment.id}:${comment.sectionId}:${comment.side}:${comment.lineNumber}:${
          comment.startLineNumber ?? ''
        }:${comment.startSide ?? ''}:${comment.anchor ?? ''}:${getCommentTextDigest(
          comment.body,
        )}:${comment.codexReply?.agentId ?? ''}:${comment.codexReply?.status ?? ''}:${getCommentTextDigest(
          comment.codexReply?.body,
        )}:${getCommentTextDigest(comment.codexReply?.error)}:${
          comment.remoteSubmit?.status ?? ''
        }:${comment.feedback?.status ?? ''}:${comment.feedback?.body === comment.body}:${comment.remoteSubmit?.error ?? ''}:${comment.threadId ?? ''}:${
          comment.canResolveThread === true ? '1' : '0'
        }:${comment.isThreadResolved === true ? '1' : '0'}`,
    )
    .join('\0');

const getMarkdownFence = (content: string) => {
  let fence = '```';
  while (content.includes(fence)) {
    fence += '`';
  }
  return fence;
};

const indentMarkdown = (value: string) =>
  value
    .split('\n')
    .map((line) => `   ${line}`)
    .join('\n');

const formatReviewLineNumber = (lineNumber: number | string) => String(lineNumber).padStart(4);
// @pierre/diffs keeps source line terminators; copied Markdown rows add their own separators.
const trimReviewPatchLineTerminator = (line: string) =>
  line.endsWith('\r\n') ? line.slice(0, -2) : line.endsWith('\n') ? line.slice(0, -1) : line;

const getReviewPatchText = (lines: ReadonlyArray<string>, index: number) =>
  trimReviewPatchLineTerminator(lines[index] ?? '');

const findReviewPatchRows = (
  file: ChangedFile,
  section: DiffSection,
  comment: ReviewComment,
  showWhitespace: boolean,
) => {
  const fileDiff = parseSectionDiffWithOptions(file, section, showWhitespace);

  for (const hunk of fileDiff.hunks) {
    const rows: Array<ReviewPatchRow> = [];
    let deletionLineNumber = hunk.deletionStart;
    let additionLineNumber = hunk.additionStart;

    for (const content of hunk.hunkContent) {
      if (content.type === 'context') {
        for (let index = 0; index < content.lines; index += 1) {
          rows.push({
            additionLineNumber: additionLineNumber + index,
            deletionLineNumber: deletionLineNumber + index,
            patchLineIndex: content.additionLineIndex + index,
            patchLines: fileDiff.additionLines,
            prefix: ' ',
          });
        }
        deletionLineNumber += content.lines;
        additionLineNumber += content.lines;
        continue;
      }

      for (let index = 0; index < content.deletions; index += 1) {
        rows.push({
          deletionLineNumber: deletionLineNumber + index,
          patchLineIndex: content.deletionLineIndex + index,
          patchLines: fileDiff.deletionLines,
          prefix: '-',
          side: 'deletions',
        });
      }

      for (let index = 0; index < content.additions; index += 1) {
        rows.push({
          additionLineNumber: additionLineNumber + index,
          patchLineIndex: content.additionLineIndex + index,
          patchLines: fileDiff.additionLines,
          prefix: '+',
          side: 'additions',
        });
      }

      deletionLineNumber += content.deletions;
      additionLineNumber += content.additions;
    }

    const side = comment.side ?? 'additions';
    const startLine = comment.startLineNumber ?? comment.lineNumber ?? 1;
    const startSide = getReviewCommentStartSide(comment) ?? side;
    const endLine = comment.lineNumber ?? 1;
    const targetIndex = rows.findIndex((row) => matchesReviewPatchLine(row, endLine, side));
    const rangeStartIndex = rows.findIndex((row) =>
      matchesReviewPatchLine(row, startLine, startSide),
    );

    if (targetIndex === -1) {
      continue;
    }

    return { hunk, rangeStartIndex, rows, targetIndex };
  }
};

export function getReviewDraftLineText(
  state: RepositoryState,
  draft: Omit<ReviewComment, 'body' | 'id'>,
) {
  const file = state.files.find((file) => file.path === draft.filePath);
  const section = file?.sections.find((section) => section.id === draft.sectionId);
  if (!file || !section || !draft.lineNumber) {
    return;
  }
  const match = findReviewPatchRows(file, section, { ...draft, body: '', id: '' }, true);
  const row = match?.rows[match.targetIndex];
  return row && getReviewPatchText(row.patchLines, row.patchLineIndex);
}

export const isDraftHiddenFromDiff = (state: RepositoryState, draft: ReviewComment) => {
  const file = state.files.find((file) => file.path === draft.filePath);
  const section = file?.sections.find((section) => section.id === draft.sectionId);
  if (!file || !section) {
    return true;
  }
  return (
    (section.loadState ?? 'ready') === 'ready' &&
    isLineReviewComment(draft) &&
    !findReviewPatchRows(file, section, draft, true)
  );
};

const getReviewCommentPatchContext = (
  file: ChangedFile,
  section: DiffSection,
  comment: ReviewComment,
  showWhitespace: boolean,
) => {
  const matched =
    !isFileReviewComment(comment) && findReviewPatchRows(file, section, comment, showWhitespace);
  if (matched) {
    const { hunk, rangeStartIndex, rows, targetIndex } = matched;
    const anchorStart = rangeStartIndex === -1 ? targetIndex : rangeStartIndex;
    const start = Math.max(0, Math.min(anchorStart, targetIndex) - 3);
    const end = Math.min(rows.length, Math.max(anchorStart, targetIndex) + 4);
    const context = rows.slice(start, end).map((row) => {
      const lineNumber =
        row.prefix === '+'
          ? row.additionLineNumber
          : row.prefix === '-'
            ? row.deletionLineNumber
            : `${row.deletionLineNumber ?? ''}/${row.additionLineNumber ?? ''}`;
      return `${row.prefix}${formatReviewLineNumber(lineNumber ?? '')} | ${getReviewPatchText(
        row.patchLines,
        row.patchLineIndex,
      )}`;
    });

    return [hunk.hunkSpecs?.trim(), ...context].filter(Boolean).join('\n');
  }

  return section.summary?.reason || section.patch.trim() || 'No patch context available.';
};

export const buildReviewCommentsMarkdown = (
  files: ReadonlyArray<ChangedFile>,
  comments: ReadonlyArray<ReviewComment>,
  showWhitespace: boolean,
  prefix?: string,
) => {
  const pendingComments = comments.filter((comment) => !comment.isReadOnly && comment.body.trim());
  const filesByPath = new Map(files.map((file) => [file.path, file]));
  const orderedComments = pendingComments.sort((left, right) => {
    const leftFileIndex = files.findIndex((file) => file.path === left.filePath);
    const rightFileIndex = files.findIndex((file) => file.path === right.filePath);
    return (
      leftFileIndex - rightFileIndex ||
      (left.lineNumber ?? 0) - (right.lineNumber ?? 0) ||
      left.id.localeCompare(right.id)
    );
  });

  const markdown = orderedComments
    .map((comment, index) => {
      const file = filesByPath.get(comment.filePath);
      const section = file?.sections.find((candidate) => candidate.id === comment.sectionId);
      const context =
        file && section
          ? getReviewCommentPatchContext(file, section, comment, showWhitespace)
          : 'No patch context available.';
      const fence = getMarkdownFence(context);

      return [
        `${index + 1}. **${comment.filePath}** (${getReviewCommentLineLabel(comment)})`,
        '',
        indentMarkdown(`${fence}diff\n${context}\n${fence}`),
        '',
        indentMarkdown(comment.body.trim()),
      ].join('\n');
    })
    .join('\n\n');

  const resolvedPrefix =
    prefix == null ? '# Address these Review Comments\n\n' : prefix ? `${prefix}\n\n` : '';
  return markdown ? `${resolvedPrefix}${markdown}` : '';
};

export const getReviewCommentsFromState = (
  state: RepositoryState,
): ReadonlyArray<ReviewComment> => [
  ...(state.savedDrafts ?? []),
  ...(state.reviewComments ?? []).flatMap((comment) => {
    const file = state.files.find((candidate) => candidate.path === comment.filePath);
    const section =
      file?.sections.find((candidate) => candidate.id === comment.sectionId) ?? file?.sections[0];
    return section
      ? [
          {
            author: comment.author,
            body: comment.body,
            ...(comment.canDelete ? { canDelete: true } : {}),
            ...(comment.canEdit ? { canEdit: true } : {}),
            ...(comment.canReplyThread === false ? { canReplyThread: false } : {}),
            ...(comment.canResolveThread ? { canResolveThread: true } : {}),
            filePath: comment.filePath,
            id: comment.id,
            ...(comment.isOutdated ? { isOutdated: true } : {}),
            isReadOnly: true,
            ...(comment.isThreadResolved ? { isThreadResolved: true } : {}),
            ...(comment.anchor === 'file' ? { anchor: 'file' as const } : {}),
            ...(comment.lineNumber != null ? { lineNumber: comment.lineNumber } : {}),
            sectionId: section.id,
            ...(comment.side ? { side: comment.side } : {}),
            ...getReviewCommentRangeProps(comment),
            submittedAt: comment.submittedAt,
            ...(comment.threadId ? { threadId: comment.threadId } : {}),
            url: comment.url,
          },
        ]
      : [];
  }),
];

// Retain empty editors, thread replies, and in-flight UI state when reloading durable drafts.
export const mergeSavedReviewDrafts = (
  saved: ReadonlyArray<ReviewComment>,
  current: ReadonlyArray<ReviewComment>,
) => {
  const previous = new Map(current.map((comment) => [comment.id, comment]));
  const drafts = saved.map((draft) => {
    const local = previous.get(draft.id);
    previous.delete(draft.id);
    return local?.body === draft.body &&
      local.feedback?.body === draft.feedback?.body &&
      local.feedback?.status === draft.feedback?.status &&
      local.reviewedHead === draft.reviewedHead &&
      local.reviewedBase === draft.reviewedBase
      ? local
      : draft;
  });
  return [...previous.values()]
    .filter((comment) => comment.isReadOnly || comment.threadId || !comment.body.trim())
    .concat(drafts);
};

export const getRefreshedReviewComments = (
  state: RepositoryState,
  currentComments: ReadonlyArray<ReviewComment>,
): ReadonlyArray<ReviewComment> =>
  state.savedDrafts
    ? mergeSavedReviewDrafts(state.savedDrafts, [
        ...getReviewCommentsFromState({ ...state, savedDrafts: undefined }),
        ...currentComments.filter((comment) => !comment.isReadOnly),
      ])
    : mergeReviewComments(
        getReviewCommentsFromState(state),
        currentComments.filter((comment) => !comment.isReadOnly),
      );

export const getVisibleReviewComments = (
  comments: ReadonlyArray<ReviewComment>,
  showOutdated: boolean,
): ReadonlyArray<ReviewComment> =>
  showOutdated ? comments : comments.filter((comment) => !comment.isOutdated);

export const shouldDiscardReviewCommentOnEscape = (
  body: string,
  confirmDiscard: (message: string) => boolean = window.confirm,
) => body.trim().length === 0 || confirmDiscard('Discard this review comment?');
