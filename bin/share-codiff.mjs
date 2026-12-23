#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import process from 'node:process';
import packageJson from '../package.json' with { type: 'json' };
import { getReviewSource, parseArguments, resolvePullRequestTargetUrl } from './arguments.js';

const require = createRequire(import.meta.url);
const { shareWalkthroughFile } = require('../electron/headless-walkthrough-share.cjs');

const openExternal = (url) =>
  new Promise((resolveOpen, reject) => {
    const command =
      process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
    const args = process.platform === 'win32' ? ['/d', '/s', '/c', 'start', '""', url] : [url];
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolveOpen();
    });
  });

const rawArgs = process.argv.slice(2);
const forwardedArgs = [];
let openResult = false;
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
  if (arg === '--open') {
    openResult = true;
    continue;
  }
  forwardedArgs.push(arg);
}

const parsed = parseArguments(forwardedArgs);
if (!walkthroughFile) {
  process.stderr.write('share-codiff: missing --file <path>.\n');
  process.exit(1);
}

const walkthroughFilePath = resolve(walkthroughFile);
if (!existsSync(walkthroughFilePath)) {
  process.stderr.write(`share-codiff: walkthrough file not found at ${walkthroughFilePath}.\n`);
  process.exit(1);
}

let pullRequestUrl = parsed.pullRequestUrl;
if (!pullRequestUrl && (parsed.pullRequestBranch || parsed.pullRequestNumber != null)) {
  try {
    pullRequestUrl = resolvePullRequestTargetUrl({
      branch: parsed.pullRequestBranch,
      number: parsed.pullRequestNumber,
      provider: parsed.pullRequestProvider,
      remote: parsed.remote,
      repositoryPath: parsed.requestedPath,
      url: pullRequestUrl,
    });
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}

const source = getReviewSource({
  branchRef: parsed.branchRef,
  commitRef: parsed.commitRef,
  pullRequestProvider: parsed.pullRequestProvider,
  pullRequestUrl,
  range: parsed.range,
}) ?? { type: 'working-tree' };

try {
  const url = await shareWalkthroughFile({
    agent: parsed.agentBackend ?? undefined,
    codiffVersion: packageJson.version,
    forcePublic: parsed.public,
    openExternal,
    repositoryPath: parsed.requestedPath,
    serviceUrlOverride: process.env.CODIFF_SHARE_SERVER_URL,
    source,
    walkthroughFile: walkthroughFilePath,
  });
  if (openResult) {
    await openExternal(url);
  }
  process.stdout.write(`${url}\n`);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
