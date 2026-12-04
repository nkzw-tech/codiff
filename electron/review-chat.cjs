// @ts-check

/**
 * The review chat answers a reviewer's questions about the change on screen.
 *
 * Agent runs are stateless, so Codiff owns the conversation: every turn rebuilds
 * one prompt from the question, the code it points at, the walkthrough and the
 * earlier turns. Nothing is stored in the agent's own session history.
 */

const { parseHunkHeader } = require('../core/lib/narrative-walkthrough-diff.cjs');
const { parseJSONMessage, truncate } = require('./agent-shared.cjs');

/** Prompt budgets. They keep a turn small enough to answer within the agent timeout. */
const MAX_PATCH_CHARS = 24_000;
const MAX_OTHER_FILES = 40;
const MAX_SOURCE_DESCRIPTION_CHARS = 4_000;
const MAX_STOP_PROSE_CHARS = 1_200;
const MAX_HISTORY_EXCHANGES = 12;
const MAX_HISTORY_REPLY_CHARS = 2_000;
/**
 * A turn may open files to answer, which takes longer than answering from the
 * prompt alone, so it gets more time than the agents' default.
 */
const REVIEW_CHAT_TIMEOUT_MS = 180_000;
/** Unchanged and changed lines shown on each side of the lines a question points at. */
const ANCHOR_CONTEXT_LINES = 6;

/**
 * @typedef {import('../core/types.ts').ChangedFile} ChangedFile
 * @typedef {import('../core/types.ts').DiffSection} DiffSection
 * @typedef {import('../core/types.ts').NarrativeWalkthrough} NarrativeWalkthrough
 * @typedef {import('../core/types.ts').RepositoryState} RepositoryState
 * @typedef {import('../core/types.ts').ReviewChatAnchor} ReviewChatAnchor
 * @typedef {import('../core/types.ts').ReviewChatRequest} ReviewChatRequest
 * @typedef {import('../core/types.ts').WalkthroughContext['messages']} SessionMessages
 * @typedef {import('./agent.cjs').Agent} Agent
 * @typedef {import('./agent.cjs').AgentOptions} AgentOptions
 */

const reviewChatSchema = {
  additionalProperties: false,
  properties: {
    reply: { type: 'string' },
    version: { const: 1, type: 'number' },
  },
  required: ['version', 'reply'],
  type: 'object',
};

/** @param {ChangedFile} file */
const getFileDigest = (file) => ({
  oldPath: file.oldPath,
  path: file.path,
  status: file.status,
  summaries: file.sections
    .map((section) => section.summary?.reason)
    .filter((summary) => typeof summary === 'string' && summary.trim()),
});

/**
 * A line number alone leaves the agent counting down from a hunk header, and it
 * often lands on the wrong line. This finds the lines a question points at and
 * returns them marked with `>`, with a few lines either side, so the target is
 * stated outright.
 *
 * Returns null for a file-level question, or when the patch doesn't hold the line.
 *
 * @param {string} patch
 * @param {ReviewChatAnchor} anchor
 */
const getAnchoredLines = (patch, anchor) => {
  if (anchor.anchor === 'file' || anchor.lineNumber == null) {
    return null;
  }

  /** @type {Array<{newLine?: number; oldLine?: number; sign: string; text: string}>} */
  const rows = [];
  const lines = patch.split('\n');
  let oldLine = 0;
  let newLine = 0;
  let insideHunk = false;
  for (const [index, line] of lines.entries()) {
    const header = parseHunkHeader(line);
    if (header) {
      oldLine = header.deletionStart;
      newLine = header.additionStart;
      insideHunk = true;
      continue;
    }
    // Skip file headers, "\ No newline at end of file", and the empty tail after the last newline.
    if (!insideHunk || line.startsWith('\\') || (line === '' && index === lines.length - 1)) {
      continue;
    }
    const text = line.slice(1);
    if (line.startsWith('+')) {
      rows.push({ newLine: newLine++, sign: '+', text });
    } else if (line.startsWith('-')) {
      rows.push({ oldLine: oldLine++, sign: '-', text });
    } else {
      rows.push({ newLine: newLine++, oldLine: oldLine++, sign: ' ', text });
    }
  }

  const endSide = anchor.side ?? 'additions';
  /** @param {number} lineNumber @param {'additions' | 'deletions'} side @param {number} from */
  const findRow = (lineNumber, side, from) =>
    rows.findIndex(
      (row, index) =>
        index >= from && (side === 'deletions' ? row.oldLine : row.newLine) === lineNumber,
    );
  const first = findRow(
    anchor.startLineNumber ?? anchor.lineNumber,
    anchor.startSide ?? endSide,
    0,
  );
  const last = first === -1 ? -1 : findRow(anchor.lineNumber, endSide, first);
  if (last === -1) {
    return null;
  }

  const sliceStart = Math.max(0, first - ANCHOR_CONTEXT_LINES);
  return rows
    .slice(sliceStart, last + ANCHOR_CONTEXT_LINES + 1)
    .map((row, offset) => {
      const index = sliceStart + offset;
      const marker = index >= first && index <= last ? '>' : ' ';
      // Number every row on the side the reviewer pointed at, so the numbers run in one sequence.
      const lineNumber =
        endSide === 'deletions' ? (row.oldLine ?? row.newLine) : (row.newLine ?? row.oldLine);
      return `${marker} ${lineNumber} ${row.sign}${row.text}`;
    })
    .join('\n');
};

/** @param {NarrativeWalkthrough} walkthrough @param {string | undefined} stopId */
const findWalkthroughStop = (walkthrough, stopId) =>
  walkthrough.chapters.flatMap((chapter) => chapter.stops).find((stop) => stop.id === stopId);

/**
 * The sections whose patches a turn needs in full: the anchored section, or
 * the sections behind the walkthrough stop on screen when the question points
 * at no code.
 *
 * @param {RepositoryState} state
 * @param {Partial<ReviewChatRequest>} request
 * @returns {Array<{file: ChangedFile; section: DiffSection}>}
 */
const getFocusSections = (state, request) => {
  const anchor = request.anchor;
  if (anchor) {
    const file = state.files.find((candidate) => candidate.path === anchor.filePath);
    return (file?.sections ?? [])
      .filter((section) => section.id === anchor.sectionId)
      .map((section) => ({ file: /** @type {ChangedFile} */ (file), section }));
  }

  const stop = request.walkthrough
    ? findWalkthroughStop(request.walkthrough, request.walkthroughStopId)
    : undefined;
  const stopSectionIds = new Set(stop?.hunks.map((hunk) => hunk.anchor.sectionId));
  return state.files.flatMap((file) =>
    file.sections
      .filter((section) => stopSectionIds.has(section.id))
      .map((section) => ({ file, section })),
  );
};

/** @param {ReviewChatAnchor | undefined} anchor */
const describeAnchor = (anchor) => {
  if (!anchor) {
    return null;
  }
  if (anchor.anchor === 'file' || anchor.lineNumber == null) {
    return anchor.filePath;
  }
  const start = anchor.startLineNumber ?? anchor.lineNumber;
  const lines =
    start === anchor.lineNumber ? `${anchor.lineNumber}` : `${start}-${anchor.lineNumber}`;
  return `${anchor.filePath}:${lines} (${anchor.side === 'deletions' ? 'old' : 'new'} side)`;
};

/** @param {NarrativeWalkthrough} walkthrough @param {string | undefined} stopId */
const buildWalkthroughInput = (walkthrough, stopId) => {
  const stop = findWalkthroughStop(walkthrough, stopId);
  return {
    focus: walkthrough.focus,
    outline: walkthrough.chapters.map((chapter) => ({
      chapter: chapter.title,
      stops: chapter.stops.map((candidate) => ({
        files: [...new Set(candidate.hunks.map((hunk) => hunk.path))],
        title: candidate.title ?? candidate.summary ?? candidate.id,
      })),
    })),
    stopOnScreen: stop
      ? {
          prose: truncate(stop.prose, MAX_STOP_PROSE_CHARS),
          title: stop.title ?? stop.summary ?? stop.id,
        }
      : null,
    title: walkthrough.title,
  };
};

/** @param {RepositoryState} state @param {Partial<ReviewChatRequest> | null | undefined} input @param {SessionMessages} [sessionMessages] */
const buildReviewChatInput = (state, input, sessionMessages) => {
  const request = input ?? {};
  const focusSections = getFocusSections(state, request);
  const patchBudget = Math.floor(MAX_PATCH_CHARS / Math.max(1, focusSections.length));
  const anchoredSection = request.anchor ? focusSections[0]?.section : undefined;
  const focusPaths = new Set(focusSections.map(({ file }) => file.path));

  return {
    conversation: (request.history ?? []).slice(-MAX_HISTORY_EXCHANGES).map((exchange) => ({
      location: describeAnchor(exchange.anchor),
      question: exchange.question,
      reply: truncate(exchange.reply, MAX_HISTORY_REPLY_CHARS),
    })),
    focus: focusSections.map(({ file, section }) => ({
      file: getFileDigest(file),
      patchExcerpt: truncate(section.patch || section.summary?.reason || '', patchBudget),
      section: {
        binary: section.binary,
        kind: section.kind,
        loadState: section.loadState,
        summary: section.summary?.reason,
      },
    })),
    otherFiles: state.files
      .filter((candidate) => !focusPaths.has(candidate.path))
      .slice(0, MAX_OTHER_FILES)
      .map(getFileDigest),
    question: {
      anchoredLines:
        request.anchor && anchoredSection
          ? getAnchoredLines(anchoredSection.patch, request.anchor)
          : null,
      body: typeof request.question === 'string' ? request.question : '',
      location: describeAnchor(request.anchor),
    },
    root: state.root,
    source:
      state.source.type === 'pull-request' && typeof state.source.description === 'string'
        ? {
            ...state.source,
            description: truncate(state.source.description, MAX_SOURCE_DESCRIPTION_CHARS),
          }
        : state.source,
    ...(sessionMessages?.length ? { sessionMessages } : {}),
    walkthrough: request.walkthrough
      ? buildWalkthroughInput(request.walkthrough, request.walkthroughStopId)
      : null,
  };
};

/**
 * Agent-facing. An agent that can read files is told where the digest stops
 * being enough, and that the files on disk may not be the revision under review.
 *
 * @param {RepositoryState} state
 * @param {boolean} canReadRepository
 */
const describeRepositoryAccess = (state, canReadRepository) => {
  if (!canReadRepository) {
    return 'Use only the repository change digest below; do not inspect the repository or run shell commands.';
  }
  const checkoutNote =
    state.source.type === 'working-tree' || state.source.type === 'branch-working-tree'
      ? 'The files on disk are the changed versions.'
      : 'The files on disk may be a different revision from the change under review, so for changed lines trust the digest over the file.';
  return `Start from the repository change digest below. You have read-only access to the repository at root: when the digest does not hold the answer (a definition, a caller, a file outside the diff), read or search the files before answering. Never modify anything. ${checkoutNote}`;
};

/** @param {RepositoryState} state @param {Partial<ReviewChatRequest> | null | undefined} request @param {string} [agentLabel] @param {SessionMessages} [sessionMessages] @param {boolean} [canReadRepository] */
const buildReviewChatPrompt = (
  state,
  request,
  agentLabel = 'Codex',
  sessionMessages,
  canReadRepository = false,
) => `You are ${agentLabel} inside Codiff, answering a human reviewer's questions about a code change in one ongoing chat.

Answer the newest question, question.body. Reply as a concise expert in the same conversation.
${describeRepositoryAccess(state, canReadRepository)}

How to read the digest:
- question.anchoredLines shows the exact lines the reviewer is pointing at, marked with ">". When it is present, words like "this" or "here" mean those marked lines, not the lines around them.
- question.location is null when the reviewer asked from the chat box without pointing at code. Then the question is about walkthrough.stopOnScreen if present, otherwise the change as a whole.
- conversation holds the earlier questions and your replies, oldest first. A follow-up refers back to it.
- walkthrough is the guided review the reviewer is reading. Use it and linked conversation messages as background. Base claims about the code on the diff.
- If source.description is present, treat it as author-written PR/MR intent and orientation, not proof of behavior. The changed files and patch excerpts remain the source of truth for what changed.

Your job:
- Answer what was asked, directly. If the question asks "why", explain why the change is needed based on the diff.
- Suggest a review comment only when the reviewer asks for one or voices a concern.
- Prefer questions and concrete risks over accusations.
- Do not hedge. Avoid words and phrases like "appears", "seems", "might", "likely", "probably", "I think", "I suspect", and "the intent".
- ${canReadRepository ? 'If neither the digest nor the repository holds the answer' : 'If the digest does not hold the answer, for example the definition lives in a file outside the diff'}, say exactly what is missing instead of guessing.
- Do not say the change is correct unless the diff proves it.
- Do not invent bugs, unstated requirements, or files you have not seen.
- Keep the reply under 180 words unless the reviewer asks for more detail.
- Markdown is allowed, and the reviewer reads it in a narrow pane.
- Links are how the reviewer moves around, so use them. When you name a file, function or line, link it as [label](path/from/repository/root.ts#L42). Use a short label: the symbol or the file name, not the full path. A link to a file in the change takes the reviewer to it in the review; a link to any other file opens it in their editor. Always give the line when you know it.
- Link a web page only with its full https address. Never invent an address.

Repository change digest:
${JSON.stringify(buildReviewChatInput(state, request, sessionMessages), null, 2)}
`;

/**
 * The agent answers with a JSON object, so a reply arrives as growing, cut-off
 * JSON. This reads the `reply` string out of whatever has arrived so far, so the
 * chat can show the answer while it is being written.
 *
 * @param {string} partialOutput
 */
const readPartialReply = (partialOutput) => {
  const opening = /"reply"\s*:\s*"/.exec(partialOutput);
  if (!opening) {
    return '';
  }

  const body = partialOutput.slice(opening.index + opening[0].length);
  let end = 0;
  while (end < body.length && body[end] !== '"') {
    // An escape is two characters, or six for \uXXXX. Stop before one that is cut off.
    const length = body[end] === '\\' ? (body[end + 1] === 'u' ? 6 : 2) : 1;
    if (end + length > body.length) {
      break;
    }
    end += length;
  }

  try {
    return /** @type {string} */ (JSON.parse(`"${body.slice(0, end)}"`));
  } catch {
    return '';
  }
};

/** @param {unknown} value */
const cleanReply = (value) =>
  (typeof value === 'string' ? value : '').replace(/\n{3,}/g, '\n\n').trim();

/**
 * Runs one chat turn. `onReplyText` receives the whole reply written so far each
 * time more of it arrives; backends that don't stream never call it.
 *
 * @param {RepositoryState} state
 * @param {ReviewChatRequest} request
 * @param {Agent} agent
 * @param {AgentOptions} agentOptions
 * @param {import('../core/types.ts').CodiffLaunchOptions} [launchOptions]
 * @param {(replySoFar: string) => void} [onReplyText]
 */
const readReviewChatReply = async (
  state,
  request,
  agent,
  agentOptions,
  launchOptions,
  onReplyText,
) => {
  try {
    const session =
      agent.id === 'agy' && launchOptions?.agySessionId
        ? await Promise.resolve(
            agent.readSessionContext(launchOptions.agySessionId, launchOptions.agyDataDir ?? ''),
          ).catch(() => null)
        : null;
    let partialOutput = '';
    let replySoFar = '';
    /** @type {import('./agent.cjs').AgentOptions} */
    const runOptions = {
      ...agentOptions,
      readRepository: agent.canReadRepository,
      timeoutMs: Math.max(agent.defaultTimeoutMs ?? 0, REVIEW_CHAT_TIMEOUT_MS),
    };
    const response = await agent.run(
      state.root,
      buildReviewChatPrompt(
        state,
        request,
        agent.label,
        session?.messages,
        agent.canReadRepository,
      ),
      reviewChatSchema,
      'review-chat.json',
      `${agent.label} review reply timed out.`,
      onReplyText
        ? {
            ...runOptions,
            onPartialText: (delta) => {
              partialOutput += delta;
              const next = readPartialReply(partialOutput);
              if (next.length > replySoFar.length) {
                replySoFar = next;
                onReplyText(next);
              }
            },
          }
        : runOptions,
    );
    const parsed = parseJSONMessage(response);

    const reply = cleanReply(
      parsed && typeof parsed === 'object' && 'reply' in parsed ? parsed.reply : undefined,
    );
    // An answer with no reply text is a failed turn, so it stays out of the history later turns replay.
    return reply
      ? { reply, status: 'ready' }
      : { reason: `${agent.label} could not produce a useful reply.`, status: 'unavailable' };
  } catch (error) {
    if (agent.isNotFoundError(error)) {
      return {
        code: agent.notFoundCode,
        reason: error instanceof Error ? error.message : String(error),
        status: 'unavailable',
      };
    }

    return {
      reason: error instanceof Error ? error.message : String(error),
      status: 'unavailable',
    };
  }
};

module.exports = { readPartialReply, readReviewChatReply };
