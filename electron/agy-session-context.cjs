// @ts-check

const { access } = require('node:fs/promises');
const { constants } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');
const { cleanText, truncate } = require('./agent-shared.cjs');
const { readSessionFileTail } = require('./session-context-shared.cjs');

const MAX_SESSION_MESSAGE_CHARS = 2_400;
const MAX_SESSION_MESSAGES = 18;
const MAX_SESSION_CONTEXT_CHARS = 28_000;
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * @typedef {import('../core/types.ts').WalkthroughContext} WalkthroughContext
 */

/** @param {unknown} value */
const normalizeAgySessionId = (value) =>
  typeof value === 'string' && SESSION_ID_PATTERN.test(value) ? value : '';

/**
 * Resolve candidate Antigravity data roots in lookup priority order.
 * @param {string} [home]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {ReadonlyArray<string>}
 */
const getAgyDataDirs = (home = homedir(), env = process.env) => {
  const candidates = [
    env.ANTIGRAVITY_APP_DATA_DIR?.trim() || '',
    join(home, '.gemini', 'antigravity-cli'),
    join(home, '.gemini', 'antigravity'),
  ].filter(Boolean);
  return [...new Set(candidates)];
};

/** @param {string} text */
const isNoiseMessage = (text) => {
  const normalized = cleanText(text).toLowerCase();
  return (
    normalized === '/codiff' ||
    normalized === '$codiff' ||
    normalized === 'codiff' ||
    normalized === 'show me codiff' ||
    normalized === 'open codiff'
  );
};

/**
 * Extract the user's request from an Antigravity `USER_INPUT` content string
 * before cleaning whitespace or truncating, stripping system/metadata wrappers.
 * @param {string} raw
 */
const extractUserInputText = (raw) => {
  const requestMatch = raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  if (requestMatch) {
    return cleanText(requestMatch[1]);
  }

  const stripped = raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?(?:<\/ADDITIONAL_METADATA>|$)/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?(?:<\/USER_SETTINGS_CHANGE>|$)/g, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?(?:<\/SYSTEM_MESSAGE>|$)/g, '')
    .replace(/<\/?USER_REQUEST>/g, '');
  return cleanText(stripped);
};

/**
 * Antigravity stores conversation transcripts directly at:
 * `<dataDir>/brain/<conversation-id>/.system_generated/logs/transcript.jsonl`.
 * @param {string} sessionId
 * @param {ReadonlyArray<string>} dataDirs
 * @returns {Promise<string | null>}
 */
const findAgySessionFile = async (sessionId, dataDirs) => {
  if (!sessionId) {
    return null;
  }

  const idVariants = [...new Set([sessionId, sessionId.toLowerCase()])];
  for (const dataDir of dataDirs) {
    for (const candidateId of idVariants) {
      const candidatePath = join(
        dataDir,
        'brain',
        candidateId,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      try {
        await access(candidatePath, constants.R_OK);
        return candidatePath;
      } catch {
        // Try the next candidate location.
      }
    }
  }

  return null;
};

/** @param {unknown} input */
const extractMessage = (input) => {
  if (!input || typeof input !== 'object') {
    return null;
  }

  const type = 'type' in input ? input.type : undefined;
  const content = 'content' in input ? input.content : undefined;
  if (typeof content !== 'string') {
    return null;
  }

  if (type === 'USER_INPUT') {
    const text = truncate(extractUserInputText(content), MAX_SESSION_MESSAGE_CHARS);
    return text && !isNoiseMessage(text) ? { role: /** @type {const} */ ('user'), text } : null;
  }

  if (type === 'PLANNER_RESPONSE') {
    const text = truncate(cleanText(content), MAX_SESSION_MESSAGE_CHARS);
    return text && !isNoiseMessage(text)
      ? { role: /** @type {const} */ ('assistant'), text }
      : null;
  }

  return null;
};

/** @param {string} sessionPath */
const readSessionMessages = async (sessionPath) => {
  /** @type {Array<{role: 'assistant' | 'user'; text: string}>} */
  const messages = [];
  let totalChars = 0;

  for (const line of (await readSessionFileTail(sessionPath)).split('\n')) {
    if (!line.trim()) {
      continue;
    }

    try {
      const message = extractMessage(JSON.parse(line));
      if (message) {
        messages.push(message);
      }
    } catch {
      // Ignore malformed or future-format records in Antigravity transcript logs.
    }
  }

  /** @type {Array<{role: 'assistant' | 'user'; text: string}>} */
  const selected = [];
  for (const message of messages.slice().reverse()) {
    if (selected.length >= MAX_SESSION_MESSAGES) {
      break;
    }

    const cost = message.role.length + message.text.length + 2;
    if (selected.length > 0 && totalChars + cost > MAX_SESSION_CONTEXT_CHARS) {
      break;
    }

    selected.push(message);
    totalChars += cost;
  }

  return selected.reverse();
};

/**
 * @param {string | undefined} agySessionId
 * @param {string} [dataDir]
 * @returns {Promise<WalkthroughContext | null>}
 */
const readAgySessionContext = async (
  agySessionId,
  dataDir = process.env.ANTIGRAVITY_APP_DATA_DIR,
) => {
  const threadId = normalizeAgySessionId(agySessionId);
  if (!threadId) {
    return null;
  }

  const path = await findAgySessionFile(
    threadId,
    getAgyDataDirs(homedir(), { ANTIGRAVITY_APP_DATA_DIR: dataDir }),
  );
  const messages = path ? await readSessionMessages(path) : [];

  return {
    messages,
    risks:
      messages.length === 0
        ? ['Codiff could not find recent readable messages for the linked Antigravity session.']
        : undefined,
    source: {
      generatedAt: new Date().toISOString(),
      threadId,
      type: 'agy-session-excerpt',
    },
    version: 1,
  };
};

module.exports = {
  getAgyDataDirs,
  readAgySessionContext,
};
