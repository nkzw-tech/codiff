import { execFile } from 'node:child_process';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vite-plus/test';
import {
  getGitTestEnvironmentForSubprocess,
  withGitTestEnvironment,
} from '../../core/__tests__/helpers/git.ts';
import {
  createTemporaryDirectory,
  createTemporaryEnvironment,
} from '../../core/__tests__/helpers/resources.ts';

const require = createRequire(import.meta.url);
const { createWalkthroughCommit, readPreviousCommit } = require('../walkthrough-commit.cjs') as {
  readPreviousCommit: (
    repoPath: string,
  ) => Promise<import('../../core/types.ts').PreviousCommit | null>;
  createWalkthroughCommit: (
    repoPath: string,
    request: { amendHead?: string; body?: string; paths?: ReadonlyArray<string>; subject?: string },
    onOutput?: (chunk: string) => void,
  ) => Promise<{ hash: string; status: 'committed' } | { reason: string; status: 'failed' }>;
};

const execFileAsync = promisify(execFile);

const git = async (repoPath: string, args: ReadonlyArray<string>) => {
  const { stdout } = await execFileAsync('git', ['-C', repoPath, ...args], {
    encoding: 'utf8',
    env: getGitTestEnvironmentForSubprocess(),
  });
  return stdout;
};

const withRepo = async (testBody: (repoPath: string) => Promise<void>) => {
  await withGitTestEnvironment(async () => {
    await using directory = await createTemporaryDirectory('codiff-walkthrough-commit-');
    await git(directory.path, ['init']);
    await testBody(directory.path);
  });
};

test('rejects a commit with no subject before touching git', async () => {
  const result = await createWalkthroughCommit('/repo', {
    paths: ['src/App.tsx'],
    subject: '   ',
  });
  expect(result.status).toBe('failed');
});

test('rejects a commit with no selected files', async () => {
  const result = await createWalkthroughCommit('/repo', { paths: [], subject: 'Fix it' });
  expect(result.status).toBe('failed');
});

test('rejects a path that escapes the repository', async () => {
  const result = await createWalkthroughCommit('/repo', {
    paths: ['../../etc/passwd'],
    subject: 'Fix it',
  });
  expect(result).toEqual({ reason: 'A selected file path is invalid.', status: 'failed' });
});

test('commits only selected files and leaves unrelated staged files alone', async () => {
  await withRepo(async (repoPath) => {
    await writeFile(join(repoPath, 'selected.txt'), 'before\n');
    await writeFile(join(repoPath, 'other.txt'), 'before\n');
    await git(repoPath, ['add', 'selected.txt', 'other.txt']);
    await git(repoPath, ['commit', '-m', 'Initial commit']);

    await writeFile(join(repoPath, 'selected.txt'), 'after\n');
    await writeFile(join(repoPath, 'other.txt'), 'after\n');
    await git(repoPath, ['add', 'other.txt']);

    const result = await createWalkthroughCommit(repoPath, {
      body: 'Body line',
      paths: ['selected.txt'],
      subject: 'Update selected',
    });

    expect(result.status).toBe('committed');
    expect(await git(repoPath, ['show', '--format=%B', '--no-patch', 'HEAD'])).toBe(
      'Update selected\n\nBody line\n\n',
    );
    expect(await git(repoPath, ['show', '--format=', '--name-only', 'HEAD'])).toBe(
      'selected.txt\n',
    );
    expect(await git(repoPath, ['diff', '--name-only', '--cached'])).toBe('other.txt\n');
  });
});

test('amend replaces only the tip and leaves other staged files alone', async () => {
  await withRepo(async (repoPath) => {
    expect(await readPreviousCommit(repoPath)).toBeNull();
    await git(repoPath, ['commit', '--allow-empty', '-m', 'Initial']);
    const parent = await git(repoPath, ['rev-parse', 'HEAD']);
    await git(repoPath, [
      'commit',
      '--allow-empty',
      '-m',
      'Subject',
      '-m',
      'Summary\n\nTrailer: value',
    ]);
    const previous = (await readPreviousCommit(repoPath))!;
    expect(previous).toMatchObject({ subject: 'Subject', body: 'Summary\n\nTrailer: value' });
    await writeFile(join(repoPath, 'other.txt'), 'unrelated');
    await git(repoPath, ['add', 'other.txt']);
    await writeFile(join(repoPath, 'selected.txt'), 'selected');
    const result = await createWalkthroughCommit(repoPath, {
      amendHead: previous.hash,
      subject: previous.subject,
      body: previous.body,
      paths: ['selected.txt'],
    });
    expect(result.status).toBe('committed');
    expect(await git(repoPath, ['rev-parse', 'HEAD^'])).toBe(parent);
    expect(await git(repoPath, ['show', 'HEAD:selected.txt'])).toBe('selected');
    expect(await git(repoPath, ['diff', '--cached', '--name-only'])).toBe('other.txt\n');
    const amended = (await readPreviousCommit(repoPath))!;
    expect(amended.hash).not.toBe(previous.hash);
    expect(amended.body).toBe(previous.body);
    expect(
      await createWalkthroughCommit(repoPath, {
        amendHead: amended.hash,
        subject: 'New subject',
        body: 'Updated summary',
        paths: [],
      }),
    ).toMatchObject({ status: 'committed' });
    expect(await readPreviousCommit(repoPath)).toMatchObject({
      subject: 'New subject',
      body: 'Updated summary',
    });
    expect(await git(repoPath, ['diff', '--cached', '--name-only'])).toBe('other.txt\n');
    expect(await git(repoPath, ['rev-parse', 'HEAD^'])).toBe(parent);
  });
});

test('amend rejects a changed HEAD before staging files', async () => {
  await withRepo(async (repoPath) => {
    await git(repoPath, ['commit', '--allow-empty', '-m', 'Initial']);
    const previous = (await readPreviousCommit(repoPath))!;
    await git(repoPath, ['commit', '--allow-empty', '-m', 'Another commit']);
    await writeFile(join(repoPath, 'selected.txt'), 'selected');
    const result = await createWalkthroughCommit(repoPath, {
      amendHead: previous.hash,
      subject: 'Updated subject',
      paths: ['selected.txt'],
    });
    expect(result).toMatchObject({
      status: 'failed',
      reason: expect.stringContaining('previous commit changed'),
    });
    expect((await readPreviousCommit(repoPath))?.subject).toBe('Another commit');
    expect(await git(repoPath, ['diff', '--cached', '--name-only'])).toBe('');
  });
});

test('streams hook output and returns stripped failure text', async () => {
  await withRepo(async (repoPath) => {
    await writeFile(join(repoPath, 'example.txt'), 'before\n');
    await git(repoPath, ['add', 'example.txt']);
    await git(repoPath, ['commit', '-m', 'Initial commit']);
    await writeFile(
      join(repoPath, '.git/hooks/pre-commit'),
      [
        '#!/bin/sh',
        'printf "\\033[31mhook started\\033[0m\\n"',
        'printf "hook failed\\n"',
        'exit 1',
        '',
      ].join('\n'),
    );
    await chmod(join(repoPath, '.git/hooks/pre-commit'), 0o755);
    await writeFile(join(repoPath, 'example.txt'), 'after\n');
    await using _localHooks = createTemporaryEnvironment({
      GIT_CONFIG_VALUE_3: join(repoPath, '.git/hooks'),
    });

    const output: Array<string> = [];
    const result = await createWalkthroughCommit(
      repoPath,
      {
        paths: ['example.txt'],
        subject: 'Update example',
      },
      (chunk) => output.push(chunk),
    );

    expect(output.join('')).toContain('hook started');
    expect(result).toEqual({
      reason: 'hook started\nhook failed',
      status: 'failed',
    });
    expect(await readFile(join(repoPath, 'example.txt'), 'utf8')).toBe('after\n');
  });
});

test('Antigravity commit rewrites receive only the selected working-tree patches', async () => {
  const { readRepositoryState } = require('../git-state.cjs');
  const { readCommitMessageReply } = require('../walkthrough-commit-message.cjs');
  await withRepo(async (repoPath) => {
    await writeFile(join(repoPath, 'selected.txt'), 'selected staged change\n');
    await git(repoPath, ['add', 'selected.txt']);
    await writeFile(join(repoPath, 'selected.txt'), 'selected unstaged change\n');
    await writeFile(join(repoPath, 'dropped.txt'), 'dropped change\n');
    const state = await readRepositoryState(repoPath);
    const agent = {
      id: 'agy',
      label: 'Antigravity',
      run: async (_root: string, prompt: string) => {
        expect(prompt).toContain('+selected staged change');
        expect(prompt).toContain('+selected unstaged change');
        expect(prompt).not.toContain('dropped change');
        expect(prompt).not.toContain('git diff --');
        return JSON.stringify({ subject: 'Revise the selected file' });
      },
    };
    expect(
      await readCommitMessageReply(state, { paths: ['selected.txt'] }, agent, {}),
    ).toMatchObject({
      status: 'ready',
      subject: 'Revise the selected file',
    });
  });
});
