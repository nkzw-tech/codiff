#!/usr/bin/env node

import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { parseArguments } from '../../../../bin/arguments.js';
import { openCodiff } from '../../../../bin/skill-launcher.mjs';

const skillRoot = resolve(import.meta.dirname, '..');
const sessionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const normalizeSessionId = (value) =>
  typeof value === 'string' && sessionIdPattern.test(value.trim()) ? value.trim() : '';

const envConversationId = normalizeSessionId(process.env.ANTIGRAVITY_CONVERSATION_ID);

const isPathInside = (parent, child) => {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

await openCodiff({
  agent: 'agy',
  getSessionId: () => envConversationId,
  inferRepository: false,
  validateTarget: (args) => {
    if (!isPathInside(skillRoot, realpathSync(process.cwd()))) {
      return;
    }
    const { requestedPath } = parseArguments(args);
    if (
      !statSync(requestedPath, { throwIfNoEntry: false })?.isDirectory() ||
      isPathInside(skillRoot, realpathSync(requestedPath))
    ) {
      process.stderr.write(
        'open-codiff: pass the repository directory when running from the skill directory.\n',
      );
      process.exit(1);
    }
  },
});
