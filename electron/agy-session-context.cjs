// @ts-check

const { access } = require('node:fs/promises');
const { constants } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');
const { cleanText, truncate } = require('./agent-shared.cjs');
const { readSessionExcerpt } = require('./session-context-shared.cjs');

const MAX_SESSION_MESSAGE_CHARS = 2_400;
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * @typedef {import('../core/types.ts').WalkthroughContext} WalkthroughContext
 */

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
 * @param {string | undefined} override
 * @returns {Promise<string | null>}
 */
const findAgySessionFile = async (sessionId, override) => {
  const gemini = join(homedir(), '.gemini');
  const dataDirs = [override?.trim(), join(gemini, 'antigravity-cli'), join(gemini, 'antigravity')];
  const idVariants = [...new Set([sessionId, sessionId.toLowerCase()])];
  for (const dataDir of new Set(dataDirs)) {
    if (!dataDir) continue;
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

/** @param {unknown} input @returns {import('./session-context-shared.cjs').SessionMessage | null} */
const extractMessage = (input) => {
  if (!input || typeof input !== 'object') {
    return null;
  }

  const type = 'type' in input ? input.type : undefined;
  const content = 'content' in input ? input.content : undefined;
  if (typeof content !== 'string') {
    return null;
  }

  if (type !== 'USER_INPUT' && type !== 'PLANNER_RESPONSE') return null;
  const text = truncate(
    type === 'USER_INPUT' ? extractUserInputText(content) : cleanText(content),
    MAX_SESSION_MESSAGE_CHARS,
  );
  if (!text || /^(?:[/$]?codiff|show me codiff|open codiff)$/i.test(text)) return null;
  return { role: type === 'USER_INPUT' ? 'user' : 'assistant', text };
};

/**
 * @param {string | undefined} threadId
 * @param {string} [dataDir]
 * @returns {Promise<WalkthroughContext | null>}
 */
const readAgySessionContext = async (threadId, dataDir = process.env.ANTIGRAVITY_APP_DATA_DIR) => {
  if (typeof threadId !== 'string' || !SESSION_ID_PATTERN.test(threadId)) {
    return null;
  }

  const path = await findAgySessionFile(threadId, dataDir);
  return readSessionExcerpt(path, extractMessage, threadId, 'agy-session-excerpt', 'Antigravity');
};

module.exports = {
  readAgySessionContext,
};
