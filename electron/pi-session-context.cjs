// @ts-check

const { readdir } = require('node:fs/promises');
const { homedir } = require('node:os');
const { join } = require('node:path');
const { cleanText, truncate } = require('./agent-shared.cjs');
const { readSessionExcerpt } = require('./session-context-shared.cjs');

const MAX_SESSION_SCAN_FILES = 20_000;
const MAX_SESSION_MESSAGE_CHARS = 2_400;
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * @typedef {import('../core/types.ts').WalkthroughContext} WalkthroughContext
 */

/** @param {unknown} value */
const normalizePiSessionId = (value) =>
  typeof value === 'string' && SESSION_ID_PATTERN.test(value) ? value : '';

const getPiHome = () => process.env.PI_HOME || join(homedir(), '.pi');

/** @param {unknown} value */
const extractContentText = (value) => {
  if (typeof value === 'string') {
    return cleanText(value);
  }

  if (!Array.isArray(value)) {
    return '';
  }

  return cleanText(
    value
      .map((item) => {
        if (!item || typeof item !== 'object') {
          return '';
        }

        if (
          'type' in item &&
          item.type === 'text' &&
          'text' in item &&
          typeof item.text === 'string'
        ) {
          return item.text;
        }

        return '';
      })
      .filter(Boolean)
      .join('\n'),
  );
};

/** @param {string} text */
const isNoiseMessage = (text) => {
  const normalized = cleanText(text).toLowerCase();
  return (
    normalized === '/codiff' ||
    normalized === 'codiff' ||
    normalized === 'show me codiff' ||
    normalized === 'open codiff'
  );
};

/** @param {string} path @param {string} sessionId */
const pathMatchesSessionId = (path, sessionId) =>
  path.toLowerCase().includes(sessionId.toLowerCase());

/**
 * @param {string} root
 * @param {string} sessionId
 */
const findPiSessionFile = async (root, sessionId) => {
  if (!sessionId) {
    return null;
  }

  /** @type {Array<string>} */
  const stack = [root];
  let scanned = 0;

  while (stack.length > 0 && scanned < MAX_SESSION_SCAN_FILES) {
    const directory = stack.pop();
    if (!directory) {
      continue;
    }

    /** @type {Array<import('node:fs').Dirent>} */
    let entries;
    try {
      entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
        b.name.localeCompare(a.name),
      );
    } catch {
      continue;
    }

    const directories = [];
    for (const entry of entries) {
      scanned += 1;
      const path = join(directory, entry.name);
      if (entry.isFile() && path.endsWith('.jsonl') && pathMatchesSessionId(path, sessionId)) {
        return path;
      }

      if (entry.isDirectory()) {
        directories.push(path);
      }

      if (scanned >= MAX_SESSION_SCAN_FILES) {
        break;
      }
    }

    stack.push(...directories.reverse());
  }

  return null;
};

/** @param {unknown} input @returns {import('./session-context-shared.cjs').SessionMessage | null} */
const extractMessage = (input) => {
  if (!input || typeof input !== 'object') {
    return null;
  }

  if (
    !('type' in input) ||
    (input.type !== 'message' && input.type !== 'user' && input.type !== 'assistant')
  ) {
    return null;
  }

  const message = 'message' in input ? input.message : null;
  if (!message || typeof message !== 'object') {
    return null;
  }

  const role = 'role' in message ? message.role : undefined;
  if (role !== 'assistant' && role !== 'user') {
    return null;
  }

  const text = truncate(
    extractContentText('content' in message ? message.content : null),
    MAX_SESSION_MESSAGE_CHARS,
  );
  if (!text || isNoiseMessage(text)) {
    return null;
  }

  return { role, text };
};

/**
 * @param {string | undefined} piSessionId
 * @returns {Promise<WalkthroughContext | null>}
 */
const readPiSessionContext = async (piSessionId) => {
  const threadId = normalizePiSessionId(piSessionId);
  if (!threadId) {
    return null;
  }

  const path = await findPiSessionFile(join(getPiHome(), 'agent', 'sessions'), threadId);
  return readSessionExcerpt(path, extractMessage, threadId, 'pi-session-excerpt', 'Pi');
};

module.exports = { readPiSessionContext };
