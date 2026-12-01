#!/usr/bin/env node

import { Buffer } from 'node:buffer';
import { closeSync, existsSync, fstatSync, openSync, readSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { openCodiff } from '../../../../bin/skill-launcher.mjs';

const threadId = process.env.CODEX_THREAD_ID || '';
const sessionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const maxSessionScanFiles = 20_000;
const maxSessionReadBytes = 16 * 1024 * 1024;

const getCodexHome = () => process.env.CODEX_HOME || join(homedir(), '.codex');

const findCodexSessionFile = (sessionId) => {
  if (!sessionIdPattern.test(sessionId)) {
    return null;
  }

  const root = join(getCodexHome(), 'sessions');
  if (!existsSync(root)) {
    return null;
  }

  const stack = [root];
  let scanned = 0;
  while (stack.length > 0 && scanned < maxSessionScanFiles) {
    const directory = stack.pop();
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
        b.name.localeCompare(a.name),
      );
    } catch {
      continue;
    }

    const directories = [];
    for (const entry of entries) {
      scanned += 1;
      const path = join(directory, entry.name);
      if (
        entry.isFile() &&
        path.endsWith('.jsonl') &&
        path.toLowerCase().includes(sessionId.toLowerCase())
      ) {
        return path;
      }
      if (entry.isDirectory()) {
        directories.push(path);
      }
      if (scanned >= maxSessionScanFiles) {
        break;
      }
    }
    stack.push(...directories.reverse());
  }

  return null;
};

const readSessionTail = (path) => {
  let file;
  try {
    file = openSync(path, 'r');
    const size = fstatSync(file).size;
    const length = Math.min(size, maxSessionReadBytes);
    const offset = size - length;
    const buffer = Buffer.allocUnsafe(length);
    let bytesRead = 0;
    while (bytesRead < length) {
      const count = readSync(file, buffer, bytesRead, length - bytesRead, offset + bytesRead);
      if (count === 0) {
        break;
      }
      bytesRead += count;
    }

    const text = buffer.toString('utf8', 0, bytesRead);
    if (offset === 0) {
      return text;
    }

    const precedingByte = Buffer.allocUnsafe(1);
    if (readSync(file, precedingByte, 0, 1, offset - 1) === 1 && precedingByte[0] === 0x0a) {
      return text;
    }

    const firstCompleteLine = text.indexOf('\n');
    return firstCompleteLine === -1 ? '' : text.slice(firstCompleteLine + 1);
  } catch {
    return '';
  } finally {
    if (file != null) {
      try {
        closeSync(file);
      } catch {
        // Best-effort cleanup in the short-lived launcher process.
      }
    }
  }
};

const readSessionCwd = (sessionId) => {
  const sessionPath = findCodexSessionFile(sessionId);
  if (!sessionPath) {
    return null;
  }

  let cwd = null;
  for (const line of readSessionTail(sessionPath).split('\n')) {
    if (!line.trim()) {
      continue;
    }
    try {
      const item = JSON.parse(line);
      const value = item?.payload?.cwd || item?.cwd;
      if (item?.type === 'turn_context' && typeof value === 'string' && value) {
        cwd = value;
      }
    } catch {
      // Ignore future-format or malformed session records.
    }
  }

  return cwd;
};

await openCodiff({
  agent: 'codex',
  getSessionCwd: () => process.env.CODEX_SESSION_CWD || readSessionCwd(threadId),
  getSessionId: () => threadId,
});
