// @ts-check

const { open } = require('node:fs/promises');

const MAX_SESSION_READ_BYTES = 16 * 1024 * 1024;

/** @param {string} path */
const readSessionFileTail = async (path) => {
  /** @type {import('node:fs/promises').FileHandle | undefined} */
  let handle;

  try {
    handle = await open(path, 'r');
    const file = await handle.stat();
    if (!file.isFile() || file.size === 0) {
      return '';
    }

    const length = Math.min(file.size, MAX_SESSION_READ_BYTES);
    const offset = file.size - length;
    const buffer = Buffer.allocUnsafe(length);
    let totalBytesRead = 0;

    while (totalBytesRead < length) {
      const { bytesRead } = await handle.read(
        buffer,
        totalBytesRead,
        length - totalBytesRead,
        offset + totalBytesRead,
      );
      if (bytesRead === 0) {
        break;
      }
      totalBytesRead += bytesRead;
    }

    const text = buffer.toString('utf8', 0, totalBytesRead);

    if (offset === 0) {
      return text;
    }

    const precedingByte = Buffer.allocUnsafe(1);
    const { bytesRead: precedingBytesRead } = await handle.read(precedingByte, 0, 1, offset - 1);
    if (precedingBytesRead === 1 && precedingByte[0] === 0x0a) {
      return text;
    }

    const firstCompleteLine = text.indexOf('\n');
    return firstCompleteLine === -1 ? '' : text.slice(firstCompleteLine + 1);
  } catch {
    return '';
  } finally {
    await handle?.close().catch(() => {});
  }
};

/**
 * @typedef {{role: 'assistant' | 'user'; text: string}} SessionMessage
 * @param {string | null} path
 * @param {(record: unknown) => SessionMessage | null} extractMessage
 * @param {string} threadId
 * @param {import('../core/types.ts').WalkthroughContext['source']['type']} type
 * @param {string} agentLabel
 * @returns {Promise<import('../core/types.ts').WalkthroughContext>}
 */
const readSessionExcerpt = async (path, extractMessage, threadId, type, agentLabel) => {
  const lines = path ? (await readSessionFileTail(path)).split('\n') : [];
  /** @type {SessionMessage[]} */
  const messages = [];
  let chars = 0;
  for (let i = lines.length - 1; i >= 0 && messages.length < 18; i--) {
    if (!lines[i].trim()) continue;
    try {
      const message = extractMessage(JSON.parse(lines[i]));
      if (!message) continue;
      chars += message.role.length + message.text.length + 2;
      if (messages.length && chars > 28_000) break;
      messages.push(message);
    } catch {
      // Skip malformed or partial transcript records.
    }
  }

  return {
    messages: messages.reverse(),
    risks: messages.length
      ? undefined
      : [`Codiff could not find recent readable messages for the linked ${agentLabel} session.`],
    source: { generatedAt: new Date().toISOString(), threadId, type },
    version: 1,
  };
};

module.exports = { readSessionFileTail, readSessionExcerpt };
