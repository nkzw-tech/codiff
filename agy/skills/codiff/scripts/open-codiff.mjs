#!/usr/bin/env node

// Launcher for the Codiff `codiff` skill (Antigravity). The agent has already
// authored a narrative walkthrough JSON file; this opens Codiff pointed at it,
// passing the Antigravity conversation id so follow-up questions reuse the
// conversation.
//
// Usage:
//   node scripts/open-codiff.mjs --file <path> [target]
//   node scripts/open-codiff.mjs --plan <path> [repository]
//
// `--file <path>` is forwarded to Codiff as `--walkthrough-file`. Any non-flag target
// (commit, HEAD, PR number, or repository path) is forwarded verbatim; when no repository
// path is given the session's working directory is used.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import process from 'node:process';

const skillRoot = resolve(import.meta.dirname, '..');
const codiffRoot = resolve(skillRoot, '../../..');
const sessionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const normalizeSessionId = (value) =>
  typeof value === 'string' && sessionIdPattern.test(value.trim()) ? value.trim() : '';

const envConversationId = normalizeSessionId(process.env.ANTIGRAVITY_CONVERSATION_ID);

const getCodiffCommand = () => {
  if (process.env.CODIFF_COMMAND) {
    return { args: [], command: process.env.CODIFF_COMMAND };
  }

  const appCli = join(codiffRoot, 'bin/codiff-app');
  if (
    process.platform === 'darwin' &&
    codiffRoot.includes('.app/Contents/Resources/app') &&
    existsSync(appCli)
  ) {
    return { args: [], command: appCli };
  }

  const devCli = join(codiffRoot, 'bin/codiff.js');
  if (existsSync(devCli)) {
    return { args: [devCli], command: process.execPath };
  }

  if (process.platform === 'darwin' && existsSync(appCli)) {
    return { args: [], command: appCli };
  }

  return { args: [], command: 'codiff' };
};

const getShareCommand = () =>
  process.env.CODIFF_SHARE_COMMAND
    ? { args: [], command: process.env.CODIFF_SHARE_COMMAND }
    : { args: [join(codiffRoot, 'bin/share-codiff.mjs')], command: process.execPath };

const getAgyDataDirs = () => {
  const home = homedir();
  const candidates = [
    process.env.ANTIGRAVITY_APP_DATA_DIR?.trim() || '',
    join(home, '.gemini', 'antigravity-cli'),
    join(home, '.gemini', 'antigravity'),
  ].filter(Boolean);
  return [...new Set(candidates)];
};

const normalizePathKey = (value) => {
  const normalized = resolve(value);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
};

const getAncestorPaths = (cwd) => {
  const starts = [resolve(cwd)];
  try {
    const real = realpathSync(cwd);
    if (!starts.includes(real)) {
      starts.push(real);
    }
  } catch {
    // Ignore non-existent or unresolvable paths.
  }

  const ancestors = [];
  const seen = new Set();
  for (const start of starts) {
    let current = start;
    while (true) {
      const key = normalizePathKey(current);
      if (!seen.has(key)) {
        seen.add(key);
        ancestors.push(key);
      }
      const parent = dirname(current);
      if (parent === current) {
        break;
      }
      current = parent;
    }
  }
  return ancestors;
};

/**
 * Fallback for shells where `ANTIGRAVITY_CONVERSATION_ID` is not set:
 * look up the working directory (or an ancestor workspace root) in
 * `<dataDir>/cache/last_conversations.json`.
 *
 * Note: when multiple Antigravity sessions share one directory, this returns
 * the most recently active conversation recorded for that directory.
 *
 * @param {string} cwd
 * @returns {string}
 */
const findAgySessionIdForCwd = (cwd) => {
  const ancestors = getAncestorPaths(cwd);
  for (const dataDir of getAgyDataDirs()) {
    const cachePath = join(dataDir, 'cache', 'last_conversations.json');
    if (!existsSync(cachePath)) {
      continue;
    }

    let mapping;
    try {
      mapping = JSON.parse(readFileSync(cachePath, 'utf8'));
    } catch {
      continue;
    }
    if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) {
      continue;
    }

    const normalizedMap = new Map();
    for (const [key, value] of Object.entries(mapping)) {
      const id = normalizeSessionId(value);
      if (id && typeof key === 'string' && key.trim()) {
        normalizedMap.set(normalizePathKey(key), id);
        try {
          normalizedMap.set(normalizePathKey(realpathSync(key)), id);
        } catch {
          // Ignore stale paths that no longer exist on disk.
        }
      }
    }

    for (const candidatePath of ancestors) {
      const matched = normalizedMap.get(candidatePath);
      if (matched) {
        return matched;
      }
    }
  }

  return '';
};

const isPathInside = (parent, child) => {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

const getFallbackSessionCwd = () => {
  const cwd = process.cwd();
  const isRunningFromSourceSkill = isPathInside(skillRoot, cwd);
  if (isRunningFromSourceSkill && existsSync(join(codiffRoot, 'bin/codiff.js'))) {
    return codiffRoot;
  }

  return cwd;
};

const rawArgs = process.argv.slice(2);

if (rawArgs[0] === '--resolve-plan-comments') {
  const reviewPath = rawArgs[1] ? resolve(rawArgs[1]) : '';
  const threadIds = rawArgs.slice(2).filter(Boolean);
  if (!reviewPath || threadIds.length === 0) {
    process.stderr.write(
      'open-codiff: expected --resolve-plan-comments <review-path> <thread-id>... .\n',
    );
    process.exit(1);
  }
  const require = createRequire(import.meta.url);
  const { resolvePlanReviewThreadsAtPath } = require(join(codiffRoot, 'electron/plan-review.cjs'));
  try {
    const { missingIds, resolvedIds } = await resolvePlanReviewThreadsAtPath(
      reviewPath,
      threadIds,
      'agent-handled',
    );
    process.stdout.write(
      `CODIFF_PLAN_COMMENTS_RESOLVED ${JSON.stringify({ missingIds, resolvedIds })}\n`,
    );
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
  process.exit(0);
}

// `--guide`: print Codiff's current walkthrough authoring guide and exit. The
// guidance lives in Codiff (not this skill), so it stays current across updates.
if (rawArgs.includes('--guide')) {
  const binEntry = join(codiffRoot, 'bin/codiff.js');
  const guide = existsSync(binEntry)
    ? { args: [binEntry, '--walkthrough-guide'], command: process.execPath }
    : (() => {
        const resolved = getCodiffCommand();
        return { args: [...resolved.args, '--walkthrough-guide'], command: resolved.command };
      })();
  const guideResult = spawnSync(guide.command, guide.args, { encoding: 'utf8', stdio: 'inherit' });
  if (guideResult.error) {
    process.stderr.write(`${guideResult.error.message}\n`);
    process.exit(1);
  }
  process.exit(guideResult.status ?? 0);
}

// Pull `--file <path>` (or `--file=<path>`) out of the forwarded arguments.
const forwardedArgs = [];
let openSharedWalkthrough = false;
let planFile = '';
let shareWalkthrough = false;
let walkthroughFile = '';
for (let index = 0; index < rawArgs.length; index += 1) {
  const arg = rawArgs[index];
  if (arg === '--file') {
    walkthroughFile = rawArgs[index + 1] || '';
    index += 1;
    continue;
  }
  if (arg.startsWith('--file=')) {
    walkthroughFile = arg.slice('--file='.length);
    continue;
  }
  if (arg === '--plan') {
    planFile = rawArgs[index + 1] || '';
    index += 1;
    continue;
  }
  if (arg.startsWith('--plan=')) {
    planFile = arg.slice('--plan='.length);
    continue;
  }
  if (arg === '--share') {
    shareWalkthrough = true;
    continue;
  }
  if (arg === '--open') {
    openSharedWalkthrough = true;
    continue;
  }
  forwardedArgs.push(arg);
}

const sessionCwd = getFallbackSessionCwd();
const explicitRepositoryTarget = forwardedArgs.find(
  (arg) => !arg.startsWith('-') && existsSync(resolve(sessionCwd, arg)),
);
const sessionLookupCwd = explicitRepositoryTarget
  ? resolve(sessionCwd, explicitRepositoryTarget)
  : sessionCwd;
const resolveSessionId = () =>
  envConversationId ||
  findAgySessionIdForCwd(sessionLookupCwd) ||
  (sessionLookupCwd !== sessionCwd ? findAgySessionIdForCwd(sessionCwd) : '');

if (planFile && shareWalkthrough) {
  const planFilePath = resolve(sessionCwd, planFile);
  if (!existsSync(planFilePath) || !/\.md$/i.test(planFilePath)) {
    process.stderr.write(`open-codiff: plan file not found at ${planFilePath}.\n`);
    process.exit(1);
  }
  const resolvedSessionId = resolveSessionId();
  const shareCommand = getShareCommand();
  const shareResult = spawnSync(
    shareCommand.command,
    [
      ...shareCommand.args,
      '--plan',
      planFilePath,
      '--agent',
      'agy',
      ...(resolvedSessionId ? ['--agy-session', resolvedSessionId] : []),
      ...(openSharedWalkthrough ? ['--open'] : []),
      ...forwardedArgs,
    ],
    { cwd: sessionCwd, encoding: 'utf8' },
  );
  if (shareResult.stdout) {
    process.stdout.write(shareResult.stdout);
  }
  if (shareResult.stderr) {
    process.stderr.write(shareResult.stderr);
  }
  if (shareResult.error) {
    process.stderr.write(`${shareResult.error.message}\n`);
    process.exit(1);
  }
  process.exit(shareResult.status ?? 0);
}

if (planFile) {
  const planFilePath = resolve(sessionCwd, planFile);
  if (!existsSync(planFilePath) || !/\.md$/i.test(planFilePath)) {
    process.stderr.write(`open-codiff: plan file not found at ${planFilePath}.\n`);
    process.exit(1);
  }
  const resolvedSessionId = resolveSessionId();
  const codiffCommand = getCodiffCommand();
  const result = spawnSync(
    codiffCommand.command,
    [
      ...codiffCommand.args,
      '--plan',
      planFilePath,
      '--agent',
      'agy',
      ...(resolvedSessionId ? ['--agy-session', resolvedSessionId] : []),
      ...forwardedArgs,
    ],
    { cwd: sessionCwd, encoding: 'utf8', stdio: 'inherit' },
  );
  if (result.error) {
    process.stderr.write(`${result.error.message}\n`);
    process.exit(1);
  }
  process.exit(result.status ?? 0);
}

if (!walkthroughFile) {
  process.stderr.write('open-codiff: missing --file <path> to the walkthrough JSON.\n');
  process.exit(1);
}

const walkthroughFilePath = resolve(sessionCwd, walkthroughFile);
if (!existsSync(walkthroughFilePath)) {
  process.stderr.write(`open-codiff: walkthrough file not found at ${walkthroughFilePath}.\n`);
  process.exit(1);
}

if (shareWalkthrough) {
  const shareCommand = getShareCommand();
  const shareResult = spawnSync(
    shareCommand.command,
    [
      ...shareCommand.args,
      '--file',
      walkthroughFilePath,
      '--agent',
      'agy',
      ...(openSharedWalkthrough ? ['--open'] : []),
      ...forwardedArgs,
    ],
    {
      cwd: sessionCwd,
      encoding: 'utf8',
    },
  );
  if (shareResult.stdout) {
    process.stdout.write(shareResult.stdout);
  }
  if (shareResult.stderr) {
    process.stderr.write(shareResult.stderr);
  }
  if (shareResult.error) {
    process.stderr.write(`${shareResult.error.message}\n`);
    process.exit(1);
  }
  process.exit(shareResult.status ?? 0);
}

const hasRepositoryTarget = Boolean(explicitRepositoryTarget);
const resolvedSessionId = resolveSessionId();
const codiffCommand = getCodiffCommand();
const args = [
  ...codiffCommand.args,
  '-w',
  '--agent',
  'agy',
  '--walkthrough-file',
  walkthroughFilePath,
  ...(resolvedSessionId ? ['--agy-session', resolvedSessionId] : []),
  ...forwardedArgs,
  ...(hasRepositoryTarget ? [] : [sessionCwd]),
];
const result = spawnSync(codiffCommand.command, args, {
  encoding: 'utf8',
  stdio: 'inherit',
});

if (result.error) {
  process.stderr.write(`${result.error.message}\n`);
  process.exit(1);
}

process.exit(result.status ?? 0);
