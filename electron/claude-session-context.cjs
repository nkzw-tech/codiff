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
const normalizeClaudeSessionId = (value) =>
  typeof value === 'string' && SESSION_ID_PATTERN.test(value) ? value : '';

const getClaudeHome = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');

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
  path.toLowerCase().endsWith(`${sessionId.toLowerCase()}.jsonl`);

/**
 * Claude Code stores transcripts at ~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl,
 * so we scan the projects tree for a file named after the session id.
 * @param {string} root
 * @param {string} sessionId
 */
const findClaudeSessionFile = async (root, sessionId) => {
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
      if (entry.isFile() && pathMatchesSessionId(path, sessionId)) {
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

  if (!('type' in input) || (input.type !== 'user' && input.type !== 'assistant')) {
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
 * @param {string | undefined} claudeSessionId
 * @returns {Promise<WalkthroughContext | null>}
 */
const readClaudeSessionContext = async (claudeSessionId) => {
  const threadId = normalizeClaudeSessionId(claudeSessionId);
  if (!threadId) {
    return null;
  }

  const path = await findClaudeSessionFile(join(getClaudeHome(), 'projects'), threadId);
  return readSessionExcerpt(
    path,
    extractMessage,
    threadId,
    'claude-session-excerpt',
    'Claude Code',
  );
};

module.exports = { readClaudeSessionContext };
