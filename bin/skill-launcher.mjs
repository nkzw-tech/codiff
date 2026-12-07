import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import process from 'node:process';
import reviewSource from '../electron/review-source.cjs';
import { waitForWalkthroughResult } from './walkthrough-result.js';

const codiffRoot = resolve(import.meta.dirname, '..');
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

const runCommand = ({ args, command }, forwarded, cwd) => {
  const result = spawnSync(command, [...args, ...forwarded], { cwd, stdio: 'inherit' });
  if (result.error) {
    process.stderr.write(`${result.error.message}\n`);
  } else if (result.signal) {
    process.stderr.write(`open-codiff: command terminated by ${result.signal}.\n`);
  }
  process.exit(result.status ?? 1);
};

// As crates/codiff/src/rex.rs finds `rex`.
const getRexCommand = () => {
  if (process.env.CODIFF_REX_PATH) {
    return process.env.CODIFF_REX_PATH;
  }
  const bundled = process.env.REX_BIN_DIR ? join(process.env.REX_BIN_DIR, 'rex') : '';
  return bundled && statSync(bundled, { throwIfNoEntry: false })?.isFile() ? bundled : 'rex';
};

// Rex's action reads the target with a shell's rules.
const shellQuote = (word) =>
  /^[\w\-./:=@%+,#]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;

const openInRex = async (args, cwd) => {
  if (!process.env.REX_BLOCK) {
    return false;
  }
  const directory = mkdtempSync(join(tmpdir(), 'codiff-rex-result-'));
  const resultPath = join(directory, 'result.txt');
  try {
    const result = spawnSync(
      getRexCommand(),
      [
        'do',
        'codiff_open',
        '--timeout',
        '10s',
        `target=${['--walkthrough-result-file', resultPath, ...args].map(shellQuote).join(' ')}`,
        `cwd=${cwd}`,
      ],
      { stdio: 'ignore' },
    );
    if (result.status !== 0) return false;
    const reply = await waitForWalkthroughResult(resultPath);
    if (reply.status === 'unavailable') throw new Error(reply.reason);
    return true;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

export const openCodiff = async ({
  agent,
  getSessionId,
  getSessionCwd,
  validateTarget,
  inferRepository = true,
}) => {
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
    const { resolvePlanReviewThreadsAtPath } = require(
      join(codiffRoot, 'electron/plan-review.cjs'),
    );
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
    runCommand(
      existsSync(binEntry) ? { command: process.execPath, args: [binEntry] } : getCodiffCommand(),
      ['--walkthrough-guide'],
    );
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

  validateTarget?.(planFile ? ['--plan', planFile, ...forwardedArgs] : forwardedArgs);
  const cwd = process.cwd();
  const skillRoot = join(codiffRoot, agent, 'skills/codiff');
  const sessionCwd =
    getSessionCwd?.() ||
    (inferRepository && (cwd === skillRoot || cwd.startsWith(skillRoot + sep)) ? codiffRoot : cwd);

  if (!planFile && !walkthroughFile) {
    process.stderr.write('open-codiff: missing --file <path> to the walkthrough JSON.\n');
    process.exit(1);
  }
  const file = resolve(sessionCwd, planFile || walkthroughFile);
  if (!existsSync(file) || (planFile && !/\.md$/i.test(file))) {
    process.stderr.write(
      `open-codiff: ${planFile ? 'plan' : 'walkthrough'} file not found at ${file}.\n`,
    );
    process.exit(1);
  }
  const sessionId = (planFile || !shareWalkthrough) && getSessionId(sessionCwd);
  const sessionArgs = sessionId ? [`--${agent}-session`, sessionId] : [];
  if (planFile || shareWalkthrough) {
    runCommand(
      shareWalkthrough ? getShareCommand() : getCodiffCommand(),
      [
        planFile ? '--plan' : '--file',
        file,
        '--agent',
        agent,
        ...sessionArgs,
        ...(shareWalkthrough && openSharedWalkthrough ? ['--open'] : []),
        ...forwardedArgs,
      ],
      sessionCwd,
    );
  }

  const needsRepository =
    inferRepository &&
    !forwardedArgs.some((arg) => !arg.startsWith('-') && existsSync(resolve(sessionCwd, arg)));
  const reviewArgs = [
    '--agent',
    agent,
    '--walkthrough-file',
    file,
    ...sessionArgs,
    ...forwardedArgs,
    ...(needsRepository ? [sessionCwd] : []),
  ];
  // The terminal review doesn't take GitLab merge requests yet.
  const terminalCanReview = !forwardedArgs.some(
    (arg) =>
      arg === '--app' ||
      arg === '-a' ||
      /^(mr|merge-request)$/i.test(arg) ||
      reviewSource.parseReviewUrl(arg)?.provider === 'gitlab',
  );
  if (terminalCanReview && (await openInRex(reviewArgs, sessionCwd))) {
    process.stdout.write('Opened the walkthrough in Rex.\n');
    process.exit(0);
  }
  runCommand(getCodiffCommand(), [
    ...(process.env.REX_BLOCK || !process.stdin.isTTY || !process.stdout.isTTY ? ['--app'] : []),
    '-w',
    ...reviewArgs,
  ]);
};
