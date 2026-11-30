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
import { existsSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join, relative, resolve } from 'node:path';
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

const runCommand = ({ args, command }, forwarded = [], cwd = process.cwd()) => {
  const result = spawnSync(command, [...args, ...forwarded], { cwd, stdio: 'inherit' });
  if (result.error) {
    process.stderr.write(`${result.error.message}\n`);
  } else if (result.signal) {
    process.stderr.write(`open-codiff: command terminated by ${result.signal}.\n`);
  }
  process.exit(result.status ?? 1);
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
  runCommand(guide);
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

if (planFile) {
  const planFilePath = resolve(planFile);
  if (!existsSync(planFilePath) || !/\.md$/i.test(planFilePath)) {
    process.stderr.write(`open-codiff: plan file not found at ${planFilePath}.\n`);
    process.exit(1);
  }

  if (isPathInside(skillRoot, realpathSync(process.cwd()))) {
    // The share destination depends on the Git identity of the target repository.
    const { parseArguments } = await import('../../../../bin/arguments.js');
    const { requestedPath } = parseArguments(
      shareWalkthrough ? forwardedArgs : ['--plan', planFilePath, ...forwardedArgs],
    );
    if (
      !statSync(requestedPath, { throwIfNoEntry: false })?.isDirectory() ||
      isPathInside(skillRoot, realpathSync(requestedPath))
    ) {
      process.stderr.write(
        'open-codiff: pass the repository directory when opening a plan from the skill directory.\n',
      );
      process.exit(1);
    }
  }
  runCommand(shareWalkthrough ? getShareCommand() : getCodiffCommand(), [
    '--plan',
    planFilePath,
    '--agent',
    'agy',
    ...(envConversationId ? ['--agy-session', envConversationId] : []),
    ...(shareWalkthrough && openSharedWalkthrough ? ['--open'] : []),
    ...forwardedArgs,
  ]);
}

if (!walkthroughFile) {
  process.stderr.write('open-codiff: missing --file <path> to the walkthrough JSON.\n');
  process.exit(1);
}

const sessionCwd = getFallbackSessionCwd();
const walkthroughFilePath = resolve(sessionCwd, walkthroughFile);
if (!existsSync(walkthroughFilePath)) {
  process.stderr.write(`open-codiff: walkthrough file not found at ${walkthroughFilePath}.\n`);
  process.exit(1);
}

if (shareWalkthrough) {
  runCommand(
    getShareCommand(),
    [
      '--file',
      walkthroughFilePath,
      '--agent',
      'agy',
      ...(openSharedWalkthrough ? ['--open'] : []),
      ...forwardedArgs,
    ],
    sessionCwd,
  );
}

const hasRepositoryTarget = forwardedArgs.some(
  (arg) => !arg.startsWith('-') && existsSync(resolve(sessionCwd, arg)),
);
runCommand(getCodiffCommand(), [
  '-w',
  '--agent',
  'agy',
  '--walkthrough-file',
  walkthroughFilePath,
  ...(envConversationId ? ['--agy-session', envConversationId] : []),
  ...forwardedArgs,
  ...(hasRepositoryTarget ? [] : [sessionCwd]),
]);
