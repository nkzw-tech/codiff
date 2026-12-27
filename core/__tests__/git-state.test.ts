import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vite-plus/test';
import { fileHasVisibleDiff, getDiffLineCount } from '../lib/diff.ts';
import { getRefreshSource } from '../lib/source.ts';
import type {
  DiffSection,
  DiffSectionContentRequest,
  RepositoryState,
  ReviewSource,
} from '../types.ts';
import { getGitTestEnvironmentForSubprocess, withGitTestEnvironment } from './helpers/git.ts';
import { createTemporaryDirectory, createTemporaryEnvironment } from './helpers/resources.ts';

type StatusEntry = {
  conflictStage?: 1 | 2 | 3;
  oldPath?: string;
  path: string;
  staged: boolean;
  status: string;
  unstaged: boolean;
  untracked: boolean;
};

type PullRequestFileContent = {
  binary: boolean;
  file?: { cacheKey?: string; contents: string; name: string };
  fingerprint?: string;
  loadState?: string;
  summary?: unknown;
};

type GeneratedFilesModule = {
  readGeneratedAttributeStates: (
    repoRoot: string,
    paths: ReadonlyArray<string>,
    source?: string,
  ) => Promise<ReadonlyMap<string, boolean>>;
};

type GitStateModule = {
  collectResolvedReviewCommentIds: (
    threads: ReadonlyArray<{
      comments?: { nodes?: ReadonlyArray<{ databaseId?: number | null }> } | null;
      isResolved?: boolean;
    }>,
  ) => Set<number>;
  createPullRequestHistoryFetchRefspecs: (
    pullRequest: { number: number; owner: string; repo: string; url: string },
    metadata: { base?: { ref?: string; sha?: string } },
  ) => ReadonlyArray<string>;
  createPullRequestSection: (
    pullRequest: { number: number; owner: string; repo: string; url: string },
    file: { filename: string; patch?: string; previous_filename?: string; status: string },
    patch: string,
    oldFile?: PullRequestFileContent,
    newFile?: PullRequestFileContent,
  ) => DiffSection;
  createPullRequestSource: (
    pullRequest: { number: number; owner: string; repo: string; url: string },
    metadata: {
      body?: string | null;
      head?: { sha?: string };
      title?: string;
      user?: { avatar_url?: string; html_url?: string; login?: string };
    },
  ) => Extract<ReviewSource, { type: 'pull-request' }>;
  getPullRequestHeadImageSource: (
    pullRequest: { number: number; owner: string; repo: string; url: string },
    metadata: {
      head?: {
        ref?: string;
        repo?: { full_name?: string; name?: string; owner?: { login?: string } } | null;
        sha?: string;
      };
    },
  ) => { owner: string; ref: string; repo: string };
  listRepositoryHistory: (
    launchPath: string,
    limit?: number,
    source?: ReviewSource,
  ) => Promise<{ entries: ReadonlyArray<unknown>; root: string }>;
  normalizeGitHubPullRequestCommit: (commit: Record<string, unknown>) => unknown;
  normalizeGitHubReviewComment: (comment: Record<string, unknown>) => unknown;
  normalizePullRequestComment: (comment: Record<string, unknown>) => Record<string, unknown>;
  parseGitHubPullRequestUrl: (value: string) => {
    number: number;
    owner: string;
    repo: string;
    url: string;
  };
  parseStatus: (raw: string) => Array<StatusEntry>;
  PENDING_REVIEW_COMMENT_ERROR: string;
  readDiffSectionContent: (
    launchPath: string,
    request: DiffSectionContentRequest,
  ) => Promise<DiffSection>;
  readRepositoryChangeSignature: (
    launchPath: string,
  ) => Promise<{ root: string; signature: string }>;
  readRepositoryState: (
    launchPath: string,
    source?: ReviewSource,
    options?: { showWhitespace?: boolean },
  ) => Promise<RepositoryState>;
  readWalkthroughRepositoryState: (
    launchPath: string,
    source?: ReviewSource,
    options?: { showWhitespace?: boolean },
  ) => Promise<RepositoryState>;
  readWorkingTreeState: (
    launchPath: string,
    options?: { eagerContents?: boolean; showWhitespace?: boolean },
  ) => Promise<RepositoryState>;
  resolvePullRequestContentRefs: (
    repoRoot: string,
    pullRequest: { number: number; owner: string; repo: string; url: string },
    metadata: { base?: { ref?: string; sha?: string }; head?: { ref?: string; sha?: string } },
  ) => Promise<{ base: string; head: string } | null>;
  selectUnresolvedReviewComments: (
    comments: ReadonlyArray<Record<string, unknown>>,
    resolvedCommentIds: ReadonlySet<number>,
  ) => Array<Record<string, unknown>>;
  submitPullRequestComment: (
    launchPath: string,
    request: {
      comment: {
        body: string;
        filePath: string;
        lineNumber: number;
        side: 'additions' | 'deletions';
      };
      source: Extract<ReviewSource, { type: 'pull-request' }>;
    },
  ) => Promise<Record<string, unknown>>;
  validateRepositoryPath: (path: unknown) => string;
};

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const { readGeneratedAttributeStates } =
  require('../../electron/generated-files.cjs') as GeneratedFilesModule;
const {
  collectResolvedReviewCommentIds,
  createPullRequestHistoryFetchRefspecs,
  createPullRequestSection,
  createPullRequestSource,
  getPullRequestHeadImageSource,
  listRepositoryHistory,
  normalizeGitHubPullRequestCommit,
  normalizeGitHubReviewComment,
  normalizePullRequestComment,
  parseGitHubPullRequestUrl,
  parseStatus,
  PENDING_REVIEW_COMMENT_ERROR,
  readDiffSectionContent,
  readRepositoryChangeSignature,
  readRepositoryState,
  readWalkthroughRepositoryState,
  readWorkingTreeState,
  resolvePullRequestContentRefs,
  selectUnresolvedReviewComments,
  submitPullRequestComment,
  validateRepositoryPath,
} = require('../../electron/git-state.cjs') as GitStateModule;

const git = async (repo: string, args: ReadonlyArray<string>) => {
  const { stdout } = await execFileAsync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: getGitTestEnvironmentForSubprocess(),
    maxBuffer: 1024 * 1024 * 16,
  });
  return stdout;
};

const writeRepoFile = async (repo: string, path: string, contents: string | Uint8Array) => {
  const absolutePath = join(repo, path);
  await mkdir(dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, contents);
};

const commitAll = async (repo: string, message: string) => {
  await git(repo, ['add', '--all']);
  await git(repo, ['commit', '-m', message]);
};

const withFakeGitHub = async (
  mode: 'diagnosis-fails' | 'no-pending-review' | 'pending-review' | 'success',
  callback: (repo: string, readCalls: () => ReadonlyArray<ReadonlyArray<string>>) => Promise<void>,
) => {
  await using repoDirectory = await createTemporaryDirectory('codiff-git-state-');
  const repo = await realpath(repoDirectory.path);
  await git(repo, ['init']);
  await using fakeBinDirectory = await createTemporaryDirectory('codiff-github-');
  const fakeGh = join(fakeBinDirectory.path, 'gh');
  const callsPath = join(fakeBinDirectory.path, 'calls.jsonl');

  await git(repo, ['remote', 'add', 'origin', 'https://github.com/octo/example.git']);
  await writeFile(
    fakeGh,
    `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  appendFileSync(process.env.CODIFF_GITHUB_TEST_CALLS, JSON.stringify({ args, input }) + '\\n');
  const endpoint = args.find((argument) => argument.startsWith('repos/')) || '';
  if (endpoint.endsWith('/comments')) {
    if (process.env.CODIFF_GITHUB_TEST_MODE === 'success') {
      process.stdout.write(JSON.stringify({
        body: 'Keep this comment.',
        created_at: '2026-07-10T12:00:00Z',
        html_url: 'https://github.com/octo/example/pull/118#discussion_r1',
        id: 1,
        line: 1,
        path: 'src/app.ts',
        side: 'RIGHT',
        user: { login: 'octocat' },
      }));
      return;
    }
    process.stderr.write('gh: Validation Failed (HTTP 422)\\n');
    process.exitCode = 1;
    return;
  }
  if (endpoint.includes('/reviews?')) {
    if (process.env.CODIFF_GITHUB_TEST_MODE === 'diagnosis-fails') {
      process.stderr.write('gh: review lookup failed\\n');
      process.exitCode = 1;
      return;
    }
    process.stdout.write(
      process.env.CODIFF_GITHUB_TEST_MODE === 'pending-review'
        ? '[[{"id": 7, "state": "PENDING"}]]'
        : '[[]]',
    );
    return;
  }
  process.stdout.write(JSON.stringify({ head: { sha: 'head-sha' } }));
});
`,
  );
  await chmod(fakeGh, 0o755);
  using _environment = createTemporaryEnvironment({
    CODIFF_GITHUB_TEST_CALLS: callsPath,
    CODIFF_GITHUB_TEST_MODE: mode,
    PATH: `${fakeBinDirectory.path}:${process.env.PATH ?? ''}`,
  });

  await callback(repo, () =>
    readFileSync(callsPath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as { args: ReadonlyArray<string> }).args),
  );
};

const pullRequestCommentRequest = {
  comment: {
    body: 'Keep this comment.',
    filePath: 'src/app.ts',
    lineNumber: 1,
    side: 'additions' as const,
  },
  source: {
    provider: 'github' as const,
    type: 'pull-request' as const,
    url: 'https://github.com/octo/example/pull/118',
  },
};

const withRepo = async (run: (repo: string) => Promise<void>) => {
  await withGitTestEnvironment(async () => {
    await using directory = await createTemporaryDirectory('codiff-git-state-');
    const repo = await realpath(directory.path);
    await git(repo, ['init']);
    await run(repo);
  });
};

test('readRepositoryState marks generated files from gitattributes and path heuristics', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(
      repo,
      '.gitattributes',
      '*.gen.yaml gitlab-generated\n*.generated.txt linguist-generated\nignored.txt -linguist-generated\npnpm-lock.yaml linguist-generated=false\nsrc/__generated__/** -gitlab-generated\n',
    );
    await writeRepoFile(repo, 'service.gen.yaml', 'generated\n');
    await writeRepoFile(repo, 'schema.generated.txt', 'generated\n');
    await writeRepoFile(repo, 'ignored.txt', 'source\n');
    await writeRepoFile(repo, 'pnpm-lock.yaml', 'lockfileVersion: 9\n');
    await writeRepoFile(repo, 'src/__generated__/api.ts', 'export const api = 1;\n');
    await writeRepoFile(repo, 'lib/__generated__/api.ts', 'export const api = 1;\n');
    await writeRepoFile(repo, 'src/__snapshots__/output.txt', 'snapshot\n');
    const sourceFolders = [
      'codegen',
      'gen',
      'generated',
      'generated-sources',
      'generated-src',
      '.generated',
    ];
    for (const folder of sourceFolders) {
      await writeRepoFile(repo, `src/${folder}/api.ts`, 'export const api = 1;\n');
    }
    await writeRepoFile(repo, 'src/codegen/client.generated.ts', 'export const client = 1;\n');
    await writeRepoFile(repo, 'src/gen/service.gen.yaml', 'generated\n');

    const state = await readRepositoryState(repo);
    const generatedByPath = new Map(state.files.map((file) => [file.path, file.generated]));

    expect(generatedByPath.get('service.gen.yaml')).toBe(true);
    expect(generatedByPath.get('schema.generated.txt')).toBe(true);
    expect(generatedByPath.get('pnpm-lock.yaml')).toBe(false);
    expect(generatedByPath.get('src/__generated__/api.ts')).toBe(false);
    expect(generatedByPath.get('ignored.txt')).toBe(false);
    expect(generatedByPath.get('lib/__generated__/api.ts')).toBe(true);
    expect(generatedByPath.get('src/__snapshots__/output.txt')).toBe(true);
    for (const folder of sourceFolders) {
      expect(generatedByPath.has(`src/${folder}/api.ts`)).toBe(true);
      expect(generatedByPath.get(`src/${folder}/api.ts`)).toBeUndefined();
    }
    expect(generatedByPath.get('src/codegen/client.generated.ts')).toBe(true);
    expect(generatedByPath.get('src/gen/service.gen.yaml')).toBe(true);
  });
});

test('commit reviews evaluate generated attributes from the reviewed commit', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, '.gitattributes', '*.api.ts linguist-generated\n');
    await writeRepoFile(repo, 'client.api.ts', 'export const client = 1;\n');
    await commitAll(repo, 'generated client');
    const commit = (await git(repo, ['rev-parse', 'HEAD'])).trim();

    await writeRepoFile(repo, '.gitattributes', '*.api.ts -linguist-generated\n');
    const state = await readRepositoryState(repo, { ref: commit, type: 'commit' });

    expect(state.files.find((file) => file.path === 'client.api.ts')?.generated).toBe(true);
  });
});

test('historical generated attributes fall back to a temporary index without --source', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(
      repo,
      '.gitattributes',
      '*.api.ts linguist-generated\npnpm-lock.yaml linguist-generated=false\n',
    );
    await writeRepoFile(repo, 'client.api.ts', 'export const client = 1;\n');
    await writeRepoFile(repo, 'pnpm-lock.yaml', 'lockfileVersion: 9\n');
    await commitAll(repo, 'generated client');
    const commit = (await git(repo, ['rev-parse', 'HEAD'])).trim();

    await writeRepoFile(
      repo,
      '.gitattributes',
      '*.api.ts -linguist-generated\npnpm-lock.yaml linguist-generated\n',
    );
    await using wrapperDirectory = await createTemporaryDirectory('codiff-old-git-');
    const wrapperPath = join(wrapperDirectory.path, 'git');
    await writeFile(
      wrapperPath,
      `#!/bin/sh
for argument in "$@"; do
  if [ "$argument" = "--source" ]; then
    echo "error: unknown option 'source'" >&2
    exit 129
  fi
done
PATH="$CODIFF_TEST_ORIGINAL_PATH"
export PATH
exec git "$@"
`,
    );
    await chmod(wrapperPath, 0o755);

    using _environment = createTemporaryEnvironment({
      CODIFF_TEST_ORIGINAL_PATH: process.env.PATH ?? '',
      PATH: `${wrapperDirectory.path}:${process.env.PATH ?? ''}`,
    });
    const generatedStates = await readGeneratedAttributeStates(
      repo,
      ['client.api.ts', 'pnpm-lock.yaml'],
      commit,
    );
    expect(generatedStates).toEqual(
      new Map([
        ['client.api.ts', true],
        ['pnpm-lock.yaml', false],
      ]),
    );
  });
});

test('parseStatus reads staged rename paths in porcelain v1 -z order', () => {
  expect(parseStatus('R  new.txt\0old.txt\0')).toEqual([
    {
      oldPath: 'old.txt',
      path: 'new.txt',
      staged: true,
      status: 'renamed',
      unstaged: false,
      untracked: false,
    },
  ]);
});

test('parseStatus identifies every unmerged status without fake staged changes', () => {
  for (const [code, conflictStage] of [
    ['AA', 2],
    ['AU', 2],
    ['DD', 1],
    ['DU', undefined],
    ['UA', undefined],
    ['UD', 2],
    ['UU', 2],
  ] as const) {
    expect(parseStatus(`${code} file.txt\0`)).toEqual([
      {
        ...(conflictStage ? { conflictStage } : {}),
        oldPath: undefined,
        path: 'file.txt',
        staged: false,
        status: 'conflicted',
        unstaged: true,
        untracked: false,
      },
    ]);
  }
});

test('readWorkingTreeState renders a merge conflict against our version', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'file.txt', 'base\n');
    await commitAll(repo, 'base');
    const baseBranch = (await git(repo, ['branch', '--show-current'])).trim();

    await git(repo, ['checkout', '-b', 'other']);
    await writeRepoFile(repo, 'file.txt', 'theirs\n');
    await commitAll(repo, 'theirs');

    await git(repo, ['checkout', baseBranch]);
    await writeRepoFile(repo, 'file.txt', 'ours\n');
    await commitAll(repo, 'ours');
    await expect(git(repo, ['merge', 'other'])).rejects.toThrow();

    const state = await readWorkingTreeState(repo);
    expect(state.files).toHaveLength(1);
    expect(state.files[0]).toMatchObject({ path: 'file.txt', status: 'conflicted' });
    expect(state.files[0].sections).toHaveLength(1);
    expect(state.files[0].sections[0].kind).toBe('unstaged');
    expect(state.files[0].sections[0].oldFile?.contents).toBe('ours\n');
    expect(state.files[0].sections[0].newFile?.contents).toContain('<<<<<<< HEAD');
    expect(state.files[0].sections[0].patch).toContain('+<<<<<<< HEAD');
    expect(state.files[0].sections[0].patch).not.toContain('* Unmerged path');
  });
});

test('readWorkingTreeState compares delete-by-us conflicts against an empty file', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'file.txt', 'base\n');
    await commitAll(repo, 'base');
    const baseBranch = (await git(repo, ['branch', '--show-current'])).trim();

    await git(repo, ['checkout', '-b', 'other']);
    await writeRepoFile(repo, 'file.txt', 'theirs\n');
    await commitAll(repo, 'theirs');

    await git(repo, ['checkout', baseBranch]);
    await git(repo, ['rm', 'file.txt']);
    await git(repo, ['commit', '-m', 'ours deletion']);
    await expect(git(repo, ['merge', 'other'])).rejects.toThrow();

    const state = await readWorkingTreeState(repo);
    const conflict = state.files[0];
    expect(conflict.status).toBe('conflicted');
    expect(conflict.sections).toHaveLength(1);
    expect(conflict.sections[0].oldFile?.contents).toBe('');
    expect(conflict.sections[0].newFile?.contents).toBe('theirs\n');
    expect(conflict.sections[0].patch).toContain('new file mode');
    expect(conflict.sections[0].patch).toContain('+theirs');
    expect(conflict.sections[0].patch).not.toContain('* Unmerged path');

    const patchOnlyState = await readWorkingTreeState(repo, { eagerContents: false });
    expect(patchOnlyState.files[0].sections[0].oldFile?.contents).toBe('');
    expect(patchOnlyState.files[0].sections[0].newFile?.contents).toBe('theirs\n');
  });
});

test('readWorkingTreeState omits unmerged diagnostics when our conflict version is unchanged', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'file.txt', 'base\n');
    await commitAll(repo, 'base');
    const baseBranch = (await git(repo, ['branch', '--show-current'])).trim();

    await git(repo, ['checkout', '-b', 'other']);
    await git(repo, ['rm', 'file.txt']);
    await git(repo, ['commit', '-m', 'theirs deletion']);

    await git(repo, ['checkout', baseBranch]);
    await writeRepoFile(repo, 'file.txt', 'ours\n');
    await commitAll(repo, 'ours');
    await expect(git(repo, ['merge', 'other'])).rejects.toThrow();

    const state = await readWorkingTreeState(repo);
    expect(state.files[0].sections[0]).toMatchObject({
      kind: 'unstaged',
      newFile: { contents: 'ours\n' },
      oldFile: { contents: 'ours\n' },
      patch: '',
    });

    const patchOnlyState = await readWorkingTreeState(repo, { eagerContents: false });
    expect(patchOnlyState.files[0].sections[0].patch).toBe('');
  });
});

test('parseGitHubPullRequestUrl reads canonical pull request URLs', () => {
  expect(parseGitHubPullRequestUrl('https://github.com/nkzw-tech/codiff/pull/3')).toEqual({
    number: 3,
    owner: 'nkzw-tech',
    repo: 'codiff',
    url: 'https://github.com/nkzw-tech/codiff/pull/3',
  });
});

test('parseGitHubPullRequestUrl canonicalizes URLs copied from a review tab', () => {
  for (const value of [
    'https://github.com/nkzw-tech/codiff/pull/3/changes#r4821',
    'https://github.com/nkzw-tech/codiff/pull/3/files',
    'https://github.com/nkzw-tech/codiff/pull/3/commits/0f1e2d3c',
    'https://www.github.com/nkzw-tech/codiff/pull/3?diff=split',
    'github.com/nkzw-tech/codiff/pull/3',
  ]) {
    expect(parseGitHubPullRequestUrl(value)).toEqual({
      number: 3,
      owner: 'nkzw-tech',
      repo: 'codiff',
      url: 'https://github.com/nkzw-tech/codiff/pull/3',
    });
  }
});

test('parseGitHubPullRequestUrl rejects values that are not GitHub pull requests', () => {
  expect(() => parseGitHubPullRequestUrl('not a url')).toThrow(
    'Codiff expected a GitHub pull request URL.',
  );
  expect(() => parseGitHubPullRequestUrl('https://github.com/nkzw-tech/codiff')).toThrow(
    'Codiff expected a GitHub pull request URL.',
  );
  expect(() =>
    parseGitHubPullRequestUrl('https://gitlab.example.com/group/project/-/merge_requests/3'),
  ).toThrow('Codiff only supports GitHub pull request URLs.');
});

test('validateRepositoryPath returns normalized repository paths', () => {
  expect(validateRepositoryPath('src/./file.ts')).toBe(join('src', 'file.ts'));
  expect(validateRepositoryPath('src//nested/file.ts')).toBe(join('src', 'nested', 'file.ts'));
});

test('validateRepositoryPath rejects traversal segments', () => {
  for (const path of [
    '..',
    '../file.ts',
    'src/..',
    'src/../file.ts',
    'src/nested/../../file.ts',
    String.raw`src\..\file.ts`,
  ]) {
    expect(() => validateRepositoryPath(path)).toThrow('Invalid repository path.');
  }
});

test('createPullRequestHistoryFetchRefspecs fetches PR and base refs into Codiff refs', () => {
  expect(
    createPullRequestHistoryFetchRefspecs(
      {
        number: 25,
        owner: 'nkzw-tech',
        repo: 'codiff',
        url: 'https://github.com/nkzw-tech/codiff/pull/25',
      },
      {
        base: {
          ref: 'main',
          sha: 'base-sha',
        },
      },
    ),
  ).toEqual([
    '+refs/pull/25/head:refs/codiff/pull-requests/25/head',
    '+refs/heads/main:refs/codiff/pull-requests/25/base',
  ]);
});

const pullRequestFixture = {
  number: 7,
  owner: 'nkzw-tech',
  repo: 'codiff',
  url: 'https://github.com/nkzw-tech/codiff/pull/7',
};

test('createPullRequestSource normalizes non-empty GitHub PR descriptions', () => {
  expect(
    createPullRequestSource(pullRequestFixture, {
      body: '\n## Intent\n\nShip the focused fix.\n',
      head: { sha: 'head-sha' },
      title: 'Focused fix',
      user: {
        avatar_url: 'https://avatars.githubusercontent.com/u/1?v=4',
        html_url: 'https://github.com/octocat',
        login: 'octocat',
      },
    }),
  ).toMatchObject({
    author: {
      avatarUrl: 'https://avatars.githubusercontent.com/u/1?v=4',
      login: 'octocat',
      url: 'https://github.com/octocat',
    },
    description: '## Intent\n\nShip the focused fix.',
    provider: 'github',
    title: 'Focused fix',
    type: 'pull-request',
  });
});

test('createPullRequestSource omits blank GitHub PR descriptions', () => {
  expect(createPullRequestSource(pullRequestFixture, { body: ' \n\t ' })).not.toHaveProperty(
    'description',
  );
});

test('createPullRequestSource preserves indentation at the start of a GitHub PR description', () => {
  const code =
    '    https://github.com/user-attachments/assets/013867d7-8788-4446-9c66-75d6ba74a91a';
  expect(createPullRequestSource(pullRequestFixture, { body: `\n${code}\n` }).description).toBe(
    code,
  );
});

test('createPullRequestSection renders full contents so pull request diffs can expand context', () => {
  const section = createPullRequestSection(
    pullRequestFixture,
    { filename: 'src/app.ts', status: 'modified' },
    'diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n',
    { binary: false, file: { cacheKey: 'base:src/app.ts', contents: 'old\n', name: 'src/app.ts' } },
    { binary: false, file: { cacheKey: 'head:src/app.ts', contents: 'new\n', name: 'src/app.ts' } },
  );

  expect(section.id).toBe('src/app.ts:pull-request:7');
  expect(section.binary).toBe(false);
  expect(section.loadState).toBe('ready');
  expect(section.oldFile?.contents).toBe('old\n');
  expect(section.newFile?.contents).toBe('new\n');
});

test('createPullRequestSection falls back to a non-loadable patch section without contents', () => {
  const section = createPullRequestSection(
    pullRequestFixture,
    { filename: 'src/app.ts', status: 'modified' },
    'diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n',
  );

  expect(section.oldFile).toBeUndefined();
  expect(section.newFile).toBeUndefined();
  expect(section.loadState).toBe('ready');
  // Pull request contents load up front, so a patch-only fallback is not
  // loadable on demand (there is no pull-request section-content loader).
  expect(section.summary?.canLoad).toBe(false);
});

test('createPullRequestSection treats the binary marker as a diff line, not patch content', () => {
  // The patch's content adds a line that contains the binary-marker text. It
  // must not be mistaken for an actual binary diff.
  const patch =
    'diff --git a/re.ts b/re.ts\n@@ -1 +1 @@\n-const a = 1;\n+const re = /Binary files .* differ/;\n';
  const section = createPullRequestSection(
    pullRequestFixture,
    { filename: 're.ts', status: 'modified' },
    patch,
    { binary: false, file: { cacheKey: 'old', contents: 'const a = 1;\n', name: 're.ts' } },
    {
      binary: false,
      file: { cacheKey: 'new', contents: 'const re = /Binary files .* differ/;\n', name: 're.ts' },
    },
  );

  expect(section.binary).toBe(false);
  expect(section.loadState).toBe('ready');
  expect(section.oldFile?.contents).toBe('const a = 1;\n');
  expect(section.newFile?.contents).toBe('const re = /Binary files .* differ/;\n');
});

test('createPullRequestSection keeps full contents for added files', () => {
  const section = createPullRequestSection(
    pullRequestFixture,
    { filename: 'new.ts', status: 'added' },
    'diff --git a/new.ts b/new.ts\n--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1 @@\n+hello\n',
    { binary: false, file: { cacheKey: 'base:new.ts:empty', contents: '', name: 'new.ts' } },
    { binary: false, file: { cacheKey: 'head:new.ts', contents: 'hello\n', name: 'new.ts' } },
  );

  expect(section.oldFile?.contents).toBe('');
  expect(section.newFile?.contents).toBe('hello\n');
  expect(section.loadState).toBe('ready');
});

test('createPullRequestSection falls back to the patch for binary files', () => {
  const section = createPullRequestSection(
    pullRequestFixture,
    { filename: 'logo.png', status: 'modified' },
    'diff --git a/logo.png b/logo.png\nBinary files a/logo.png and b/logo.png differ\n',
  );

  expect(section.binary).toBe(true);
  expect(section.loadState).toBe('binary');
  expect(section.oldFile).toBeUndefined();
  expect(section.newFile).toBeUndefined();
});

test('createPullRequestSection falls back to the patch when modified contents fail to load', () => {
  const patch = 'diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n';
  const section = createPullRequestSection(
    pullRequestFixture,
    { filename: 'src/app.ts', status: 'modified' },
    patch,
    { binary: false, file: { cacheKey: 'base:empty', contents: '', name: 'src/app.ts' } },
    { binary: false, file: { cacheKey: 'head:empty', contents: '', name: 'src/app.ts' } },
  );

  expect(section.oldFile).toBeUndefined();
  expect(section.newFile).toBeUndefined();
  expect(section.loadState).toBe('ready');
  expect(section.patch).toBe(patch);
  // Once a load has been attempted but could not produce usable contents, the
  // section is marked non-loadable so it is not requested again.
  expect(section.summary?.canLoad).toBe(false);
});

test('resolvePullRequestContentRefs resolves the diff against the merge base', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'file.txt', 'base\n');
    await commitAll(repo, 'base');
    const mergeBase = (await git(repo, ['rev-parse', 'HEAD'])).trim();

    // The pull request head branches off the merge base.
    await writeRepoFile(repo, 'file.txt', 'head change\n');
    await commitAll(repo, 'head');
    const headSha = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    await git(repo, ['update-ref', 'refs/codiff/pull-requests/7/head', headSha]);

    // The base branch advances past the merge base after the PR was opened.
    await git(repo, ['checkout', '-q', mergeBase]);
    await writeRepoFile(repo, 'file.txt', 'base advanced\n');
    await commitAll(repo, 'base advanced');
    const baseTip = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    await git(repo, ['update-ref', 'refs/codiff/pull-requests/7/base', baseTip]);

    const refs = await resolvePullRequestContentRefs(repo, pullRequestFixture, {
      base: { ref: 'main' },
      head: { sha: headSha },
    });

    expect(refs).toEqual({ base: mergeBase, head: headSha });
    // The base tip is intentionally not used; only the PR's own changes show.
    expect(refs?.base).not.toBe(baseTip);
  });
});

test('resolvePullRequestContentRefs refetches when the fetched base no longer matches the base sha', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'file.txt', 'base\n');
    await commitAll(repo, 'base');
    const mergeBase = (await git(repo, ['rev-parse', 'HEAD'])).trim();

    await writeRepoFile(repo, 'file.txt', 'head change\n');
    await commitAll(repo, 'head');
    const headSha = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    await git(repo, ['update-ref', 'refs/codiff/pull-requests/7/head', headSha]);
    await git(repo, ['checkout', '-q', mergeBase]);
    await writeRepoFile(repo, 'file.txt', 'base advanced\n');
    await commitAll(repo, 'base advanced');
    const baseTip = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    await git(repo, ['update-ref', 'refs/codiff/pull-requests/7/base', baseTip]);

    // GitHub reports a base sha that no longer matches the fetched base ref (the
    // base branch moved or the pull request was retargeted). Resolution must
    // refetch rather than diff against the stale local base; with no remote
    // configured here the refetch fails and resolution reports it cannot resolve.
    const refs = await resolvePullRequestContentRefs(repo, pullRequestFixture, {
      base: { ref: 'main', sha: '0'.repeat(40) },
      head: { sha: headSha },
    });

    expect(refs).toBeNull();
  });
});

test('getPullRequestHeadImageSource uses fork repository metadata', () => {
  expect(
    getPullRequestHeadImageSource(
      {
        number: 25,
        owner: 'base-owner',
        repo: 'base-repo',
        url: 'https://github.com/base-owner/base-repo/pull/25',
      },
      {
        head: {
          repo: {
            name: 'fork-repo',
            owner: {
              login: 'fork-owner',
            },
          },
          sha: 'fork-head-sha',
        },
      },
    ),
  ).toEqual({
    owner: 'fork-owner',
    ref: 'fork-head-sha',
    repo: 'fork-repo',
  });
});

test('getPullRequestHeadImageSource falls back to the base repository PR head ref', () => {
  expect(
    getPullRequestHeadImageSource(
      {
        number: 25,
        owner: 'base-owner',
        repo: 'base-repo',
        url: 'https://github.com/base-owner/base-repo/pull/25',
      },
      {
        head: {
          sha: 'fork-head-sha',
        },
      },
    ),
  ).toEqual({
    owner: 'base-owner',
    ref: 'refs/pull/25/head',
    repo: 'base-repo',
  });
});

test('normalizeGitHubReviewComment preserves multi-line ranges', () => {
  expect(
    normalizeGitHubReviewComment({
      body: 'Check these together.',
      created_at: '2026-05-19T00:00:00Z',
      html_url: 'https://github.com/nkzw-tech/codiff/pull/1#discussion_r1',
      id: 1,
      line: 8,
      path: 'src/file.ts',
      side: 'RIGHT',
      start_line: 5,
      start_side: 'RIGHT',
      user: {
        login: 'reviewer',
      },
    }),
  ).toMatchObject({
    body: 'Check these together.',
    filePath: 'src/file.ts',
    lineNumber: 8,
    side: 'additions',
    startLineNumber: 5,
  });
});

test('normalizeGitHubReviewComment flags comments anchored to outdated lines', () => {
  expect(
    normalizeGitHubReviewComment({
      body: 'This moved.',
      created_at: '2026-05-19T00:00:00Z',
      html_url: 'https://github.com/nkzw-tech/codiff/pull/1#discussion_r7',
      id: 7,
      line: null,
      original_line: 12,
      path: 'src/file.ts',
      side: 'RIGHT',
      user: {
        login: 'reviewer',
      },
    }),
  ).toMatchObject({
    body: 'This moved.',
    isOutdated: true,
    lineNumber: 12,
  });
});

test('normalizeGitHubReviewComment leaves current comments unflagged', () => {
  const comment = normalizeGitHubReviewComment({
    body: 'Still current.',
    created_at: '2026-05-19T00:00:00Z',
    html_url: 'https://github.com/nkzw-tech/codiff/pull/1#discussion_r8',
    id: 8,
    line: 20,
    path: 'src/file.ts',
    side: 'RIGHT',
    user: {
      login: 'reviewer',
    },
  });

  expect(comment).toMatchObject({ lineNumber: 20 });
  expect(comment).not.toHaveProperty('isOutdated');
});

test('collectResolvedReviewCommentIds gathers comment ids from resolved threads only', () => {
  expect(
    collectResolvedReviewCommentIds([
      {
        comments: { nodes: [{ databaseId: 1 }, { databaseId: 2 }] },
        isResolved: true,
      },
      {
        comments: { nodes: [{ databaseId: 3 }] },
        isResolved: false,
      },
      {
        comments: { nodes: [{ databaseId: 4 }, { databaseId: null }] },
        isResolved: true,
      },
    ]),
  ).toEqual(new Set([1, 2, 4]));
});

test('collectResolvedReviewCommentIds tolerates missing thread and comment data', () => {
  expect(
    collectResolvedReviewCommentIds([
      { isResolved: true },
      { comments: null, isResolved: true },
      { comments: { nodes: undefined }, isResolved: true },
    ]),
  ).toEqual(new Set());
});

test('selectUnresolvedReviewComments drops comments that belong to resolved threads', () => {
  const comments = [
    {
      body: 'This is resolved already.',
      id: 1,
      line: 5,
      path: 'src/a.ts',
      side: 'RIGHT',
      user: { login: 'reviewer' },
    },
    {
      body: 'This still needs attention.',
      id: 2,
      line: 8,
      path: 'src/b.ts',
      side: 'RIGHT',
      user: { login: 'reviewer' },
    },
  ];

  const result = selectUnresolvedReviewComments(comments, new Set([1]));

  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({
    body: 'This still needs attention.',
    filePath: 'src/b.ts',
    id: 'github:2',
  });
});

test('selectUnresolvedReviewComments keeps every comment when nothing is resolved', () => {
  const comments = [
    { body: 'One.', id: 10, line: 1, path: 'src/a.ts', side: 'RIGHT', user: { login: 'reviewer' } },
    { body: 'Two.', id: 11, line: 2, path: 'src/a.ts', side: 'RIGHT', user: { login: 'reviewer' } },
  ];

  expect(selectUnresolvedReviewComments(comments, new Set()).map((comment) => comment.id)).toEqual([
    'github:10',
    'github:11',
  ]);
});

test('normalizeGitHubPullRequestCommit reads GitHub PR commit metadata', () => {
  expect(
    normalizeGitHubPullRequestCommit({
      author: {
        avatar_url: 'https://avatars.githubusercontent.com/u/1?v=4',
      },
      commit: {
        author: {
          date: '2026-05-22T12:34:56Z',
          email: 'author@example.com',
          name: 'PR Author',
        },
        message: 'Feature commit\n\nBody',
      },
      parents: [{ sha: 'parent-sha' }],
      sha: 'commit-sha',
    }),
  ).toEqual({
    author: 'PR Author',
    committedAt: Date.parse('2026-05-22T12:34:56Z'),
    gravatarUrl: 'https://avatars.githubusercontent.com/u/1?v=4',
    parents: ['parent-sha'],
    ref: 'commit-sha',
    scope: 'pull-request',
    subject: 'Feature commit',
  });
});

test('normalizePullRequestComment uses the start side for ranged comments', () => {
  expect(
    normalizePullRequestComment({
      body: 'Check the old context.',
      filePath: 'src/file.ts',
      lineNumber: 8,
      side: 'additions',
      startLineNumber: 5,
      startSide: 'deletions',
    }),
  ).toMatchObject({
    body: 'Check the old context.',
    line: 8,
    path: 'src/file.ts',
    side: 'RIGHT',
    start_line: 5,
    start_side: 'LEFT',
  });
});

test('pull request comments explain when a pending GitHub review blocks submission', async () => {
  await withFakeGitHub('pending-review', async (repo, readCalls) => {
    await expect(submitPullRequestComment(repo, pullRequestCommentRequest)).rejects.toThrow(
      PENDING_REVIEW_COMMENT_ERROR,
    );

    expect(
      readCalls().some((args) =>
        args.some((argument) => argument.includes('/reviews?per_page=100')),
      ),
    ).toBe(true);
  });
});

test('pull request comments preserve GitHub validation errors when no pending review is found', async () => {
  for (const mode of ['diagnosis-fails', 'no-pending-review'] as const) {
    await withFakeGitHub(mode, async (repo) => {
      await expect(submitPullRequestComment(repo, pullRequestCommentRequest)).rejects.toThrow(
        'gh: Validation Failed (HTTP 422)',
      );
    });
  }
});

test('successful pull request comments skip pending review diagnosis', async () => {
  await withFakeGitHub('success', async (repo, readCalls) => {
    await expect(submitPullRequestComment(repo, pullRequestCommentRequest)).resolves.toMatchObject({
      body: 'Keep this comment.',
      filePath: 'src/app.ts',
      id: 'github:1',
      lineNumber: 1,
      side: 'additions',
    });

    expect(
      readCalls().some((args) =>
        args.some((argument) => argument.includes('/reviews?per_page=100')),
      ),
    ).toBe(false);
  });
});

test('parseStatus preserves staged and unstaged flags on the same file', () => {
  expect(parseStatus('MM file.txt\0')).toEqual([
    {
      oldPath: undefined,
      path: 'file.txt',
      staged: true,
      status: 'modified',
      unstaged: true,
      untracked: false,
    },
  ]);
});

test('readWorkingTreeState separates staged and unstaged modifications', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'file.txt', 'one\n');
    await commitAll(repo, 'initial commit');
    await writeRepoFile(repo, 'file.txt', 'two\n');
    await git(repo, ['add', 'file.txt']);
    await writeRepoFile(repo, 'file.txt', 'three\n');

    const state = await readWorkingTreeState(repo);

    expect(state.root).toBe(repo);
    expect(state.files).toHaveLength(1);
    expect(state.files[0].path).toBe('file.txt');
    expect(state.files[0].status).toBe('modified');
    expect(state.files[0].sections.map((section) => section.kind)).toEqual(['staged', 'unstaged']);
    expect(state.files[0].sections[0].oldFile?.contents).toBe('one\n');
    expect(state.files[0].sections[0].newFile?.contents).toBe('two\n');
    expect(state.files[0].sections[1].oldFile?.contents).toBe('two\n');
    expect(state.files[0].sections[1].newFile?.contents).toBe('three\n');
  });
});

test('readRepositoryState uses hidden-whitespace patches for patch-only working tree files', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'src/code.ts', 'const value = 1;\n');
    await commitAll(repo, 'initial commit');
    await writeRepoFile(repo, 'src/code.ts', 'const  value = 1;\n');

    const state = await readRepositoryState(repo, undefined, { showWhitespace: false });
    const file = state.files.find((candidate) => candidate.path === 'src/code.ts');

    expect(file?.sections[0]?.oldFile).toBeUndefined();
    expect(file?.sections[0]?.newFile).toBeUndefined();
    expect(file?.sections[0]?.patch).toBe('');
    expect(file ? fileHasVisibleDiff(file, false) : null).toBe(false);
    expect(file ? getDiffLineCount(file, false) : null).toEqual({
      additions: 0,
      countable: false,
      deletions: 0,
    });
  });
});

test('working tree Markdown defers full revisions until requested, preserving staged and unstaged contents', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'notes.md', '# Original\n');
    await commitAll(repo, 'initial commit');
    await writeRepoFile(repo, 'notes.md', '# Staged\n');
    await git(repo, ['add', 'notes.md']);
    await writeRepoFile(repo, 'notes.md', '# Working tree\n');

    const state = await readRepositoryState(repo);
    expect(state.files[0].sections.map((section) => section.kind)).toEqual(['staged', 'unstaged']);
    for (const section of state.files[0].sections) {
      expect(section.oldFile).toBeUndefined();
      expect(section.newFile).toBeUndefined();
      expect(section.patch).toContain('-# ');
      expect(section.patch).toContain('+# ');
    }

    const staged = await readDiffSectionContent(repo, { kind: 'staged', path: 'notes.md' });
    const unstaged = await readDiffSectionContent(repo, { kind: 'unstaged', path: 'notes.md' });
    expect(staged.oldFile?.contents).toBe('# Original\n');
    expect(staged.newFile?.contents).toBe('# Staged\n');
    expect(unstaged.oldFile?.contents).toBe('# Staged\n');
    expect(unstaged.newFile?.contents).toBe('# Working tree\n');
  });
});

test('readWorkingTreeState ignores files saved only in the stash', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'tracked.txt', 'tracked\n');
    await writeRepoFile(repo, 'other.txt', 'other\n');
    await commitAll(repo, 'initial commit');
    await writeRepoFile(repo, 'tracked.txt', 'stashed tracked\n');
    await writeRepoFile(repo, 'new.txt', 'stashed untracked\n');
    await git(repo, ['stash', 'push', '--include-untracked', '-m', 'codiff test stash']);
    await writeRepoFile(repo, 'other.txt', 'visible local change\n');

    const state = await readWorkingTreeState(repo);

    expect(state.files.map((file) => file.path)).toEqual(['other.txt']);
    expect(state.files[0].sections[0].newFile?.contents).toBe('visible local change\n');
  });
});

test('readRepositoryState and history handle fresh repositories', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'notes/todo.txt', 'write tests\n');

    const [state, history] = await Promise.all([
      readRepositoryState(repo),
      listRepositoryHistory(repo),
    ]);

    expect(history).toEqual({
      entries: [],
      root: repo,
    });
    expect(state.root).toBe(repo);
    expect(state.files.map((file) => file.path)).toEqual(['notes/todo.txt']);
  });
});

test('readWalkthroughRepositoryState falls back to HEAD only for a clean implicit source', () =>
  withRepo(async (repo) => {
    await writeRepoFile(repo, 'example.txt', 'before\n');
    await commitAll(repo, 'initial commit');
    await writeRepoFile(repo, 'example.txt', 'after\n');
    await commitAll(repo, 'update example');

    const cleanState = await readWalkthroughRepositoryState(repo);
    expect(cleanState.source).toMatchObject({ type: 'commit' });
    expect(cleanState.commitMetadata?.subject).toBe('update example');

    const explicitWorkingTreeState = await readWalkthroughRepositoryState(repo, {
      type: 'working-tree',
    });
    expect(explicitWorkingTreeState.source).toEqual({ type: 'working-tree' });
    expect(explicitWorkingTreeState.files).toEqual([]);

    await writeRepoFile(repo, 'example.txt', 'local\n');
    const dirtyState = await readWalkthroughRepositoryState(repo);
    expect(dirtyState.source).toEqual({ type: 'working-tree' });
  }));

test('readWalkthroughRepositoryState keeps a fresh repository on the working tree', () =>
  withRepo(async (repo) => {
    const state = await readWalkthroughRepositoryState(repo);
    expect(state.source).toEqual({ type: 'working-tree' });
    expect(state.files).toEqual([]);
  }));

test('readWalkthroughRepositoryState preserves nested launch paths', () =>
  withRepo(async (repo) => {
    await writeRepoFile(repo, 'nested/example.txt', 'before\n');
    await commitAll(repo, 'initial commit');
    const launchPath = join(repo, 'nested');

    const cleanState = await readWalkthroughRepositoryState(launchPath);
    expect(cleanState.launchPath).toBe(launchPath);
    expect(cleanState.root).toBe(repo);

    await writeRepoFile(repo, 'nested/example.txt', 'after\n');
    const dirtyState = await readWalkthroughRepositoryState(launchPath);
    expect(dirtyState.launchPath).toBe(launchPath);
    expect(dirtyState.root).toBe(repo);
  }));

test(
  'clean implicit walkthrough reads use a bounded number of Git processes',
  { concurrent: false },
  () =>
    withRepo(async (repo) => {
      await writeRepoFile(repo, 'example.txt', 'before\n');
      await commitAll(repo, 'initial commit');

      const tracePath = join(repo, '.git', 'walkthrough-trace.jsonl');
      using _environment = createTemporaryEnvironment({ GIT_TRACE2_EVENT: tracePath });
      await readWalkthroughRepositoryState(repo);
      const processCount = readFileSync(tracePath, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { event?: string })
        .filter(({ event }) => event === 'version').length;
      expect(processCount).toBeLessThanOrEqual(14);
    }),
);

test('readRepositoryState reports commit metadata for root commits', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'notes/todo.txt', 'write tests\nship polish\n');
    await commitAll(repo, 'initial commit');
    const commit = (await git(repo, ['rev-parse', 'HEAD'])).trim();

    const state = await readRepositoryState(repo, { ref: commit, type: 'commit' });
    const metadata = state.commitMetadata;

    if (!metadata) {
      throw new Error('Expected commit metadata.');
    }
    expect(metadata.ref).toBe(commit);
    expect(metadata.subject).toBe('initial commit');
    expect(metadata.parents).toEqual([]);
    expect(metadata.stats).toEqual({
      additions: 2,
      binaryFiles: 0,
      deletions: 0,
      files: 1,
      renamedFiles: 0,
    });
    expect(metadata.files).toEqual([
      {
        additions: 2,
        binary: false,
        deletions: 0,
        oldPath: undefined,
        path: 'notes/todo.txt',
        status: 'added',
      },
    ]);
  });
});

test('readRepositoryState reports commit body, trailers, refs, and rename stats', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'old.txt', 'one\n');
    await commitAll(repo, 'initial commit');
    await git(repo, ['mv', 'old.txt', 'new.txt']);
    await writeRepoFile(repo, 'new.txt', 'one\ntwo\n');
    await git(repo, ['add', '--all']);
    await git(repo, [
      'commit',
      '-m',
      'rename file',
      '-m',
      'Detailed comment.',
      '-m',
      'Co-authored-by: Second Author <second@example.com>',
    ]);
    const commit = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    await git(repo, ['tag', 'v-test', commit]);

    const state = await readRepositoryState(repo, { ref: 'HEAD', type: 'commit' });
    const metadata = state.commitMetadata;

    if (!metadata) {
      throw new Error('Expected commit metadata.');
    }
    expect(metadata.ref).toBe(commit);
    expect(metadata.body).toBe('Detailed comment.');
    expect(metadata.body).not.toContain('Co-authored-by');
    expect(metadata.trailers).toEqual([
      {
        key: 'Co-authored-by',
        value: 'Second Author <second@example.com>',
      },
    ]);
    expect(metadata.refs).toContain('v-test');
    expect(metadata.stats).toMatchObject({
      additions: 1,
      binaryFiles: 0,
      deletions: 0,
      files: 1,
      renamedFiles: 1,
    });
    expect(metadata.files).toEqual([
      {
        additions: 1,
        binary: false,
        deletions: 0,
        oldPath: 'old.txt',
        path: 'new.txt',
        status: 'renamed',
      },
    ]);
  });
});

test('readRepositoryState preserves numstat for committed paths with tabs', async () => {
  await withRepo(async (repo) => {
    const path = 'notes/with\ttab.txt';
    await writeRepoFile(repo, path, 'one\n');
    await commitAll(repo, 'initial commit');
    await writeRepoFile(repo, path, 'one\ntwo\n');
    await commitAll(repo, 'modify tab path');

    const state = await readRepositoryState(repo, { ref: 'HEAD', type: 'commit' });
    const metadata = state.commitMetadata;

    if (!metadata) {
      throw new Error('Expected commit metadata.');
    }
    expect(metadata.stats).toMatchObject({
      additions: 1,
      deletions: 0,
      files: 1,
    });
    expect(metadata.files).toEqual([
      {
        additions: 1,
        binary: false,
        deletions: 0,
        oldPath: undefined,
        path,
        status: 'modified',
      },
    ]);
  });
});

test('readRepositoryState opens branch refs as current branch diffs against the target branch', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'file.txt', 'base\n');
    await commitAll(repo, 'initial commit');
    const baseBranch = (await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();

    await git(repo, ['checkout', '-b', 'feature']);
    await writeRepoFile(repo, 'file.txt', 'feature one\n');
    await commitAll(repo, 'feature one');
    await writeRepoFile(repo, 'file.txt', 'feature two\n');
    await commitAll(repo, 'feature two');

    await git(repo, ['checkout', baseBranch]);
    await writeRepoFile(repo, 'file.txt', 'main change\n');
    await commitAll(repo, 'main change');
    await git(repo, ['checkout', 'feature']);

    const state = await readRepositoryState(repo, { ref: baseBranch, type: 'branch' });
    const source = state.source as Extract<ReviewSource, { type: 'branch-diff' }>;
    const history = await listRepositoryHistory(repo, 10, source);

    expect(source.ref).toBe(baseBranch);
    expect(source.type).toBe('branch-diff');
    expect(source.baseRef).toBeTruthy();
    expect(source.headRef).toBeTruthy();
    expect(state.files.map((file) => file.path)).toEqual(['file.txt']);
    expect(state.files[0].sections[0].oldFile?.contents).toBe('base\n');
    expect(state.files[0].sections[0].newFile?.contents).toBe('feature two\n');
    expect(history.entries.map((entry) => (entry as { subject: string }).subject)).toEqual([
      'feature two',
      'feature one',
    ]);

    await writeRepoFile(repo, 'file.txt', 'feature three\n');
    await commitAll(repo, 'feature three');

    const [section, staleHistory] = await Promise.all([
      readDiffSectionContent(repo, {
        force: true,
        kind: state.files[0].sections[0].kind,
        path: 'file.txt',
        source,
      }),
      listRepositoryHistory(repo, 10, source),
    ]);

    expect(section.oldFile?.contents).toBe('base\n');
    expect(section.newFile?.contents).toBe('feature two\n');
    expect(staleHistory.entries.map((entry) => (entry as { subject: string }).subject)).toEqual([
      'feature two',
      'feature one',
    ]);
  });
});

test('readRepositoryState reports missing branch refs clearly', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'file.txt', 'base\n');
    await commitAll(repo, 'initial commit');

    await expect(
      readRepositoryState(repo, { ref: 'definitely-missing-branch', type: 'branch' }),
    ).rejects.toThrow('Branch "definitely-missing-branch" does not exist in this repository.');
  });
});

test('readRepositoryState suggests nearby branch refs', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'file.txt', 'base\n');
    await commitAll(repo, 'initial commit');
    await git(repo, ['branch', 'feature/login']);

    await expect(
      readRepositoryState(repo, { ref: 'feature/logn', type: 'branch' }),
    ).rejects.toThrow(
      'Branch "feature/logn" does not exist in this repository. Did you mean "feature/login"?',
    );
  });
});

test('readRepositoryState suggests master when main is missing', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'file.txt', 'base\n');
    await commitAll(repo, 'initial commit');
    await git(repo, ['checkout', '-B', 'master']);
    await git(repo, ['branch', '-D', 'main']).catch(() => undefined);

    await expect(readRepositoryState(repo, { ref: 'main', type: 'branch' })).rejects.toThrow(
      'Branch "main" does not exist in this repository. Did you mean "master"?',
    );
  });
});

test('readRepositoryState suggests main when master is missing', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'file.txt', 'base\n');
    await commitAll(repo, 'initial commit');
    await git(repo, ['checkout', '-B', 'main']);
    await git(repo, ['branch', '-D', 'master']).catch(() => undefined);

    await expect(readRepositoryState(repo, { ref: 'master', type: 'branch' })).rejects.toThrow(
      'Branch "master" does not exist in this repository. Did you mean "main"?',
    );
  });
});

test('readWorkingTreeState reports staged pure renames with old and new paths', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'old.txt', 'same contents\n');
    await commitAll(repo, 'initial commit');
    await git(repo, ['mv', 'old.txt', 'new.txt']);

    const state = await readWorkingTreeState(repo);

    expect(state.files).toHaveLength(1);
    expect(state.files[0].oldPath).toBe('old.txt');
    expect(state.files[0].path).toBe('new.txt');
    expect(state.files[0].status).toBe('renamed');
    expect(state.files[0].sections).toHaveLength(1);
    expect(state.files[0].sections[0].kind).toBe('staged');
    expect(state.files[0].sections[0].oldFile?.name).toBe('old.txt');
    expect(state.files[0].sections[0].oldFile?.contents).toBe('same contents\n');
    expect(state.files[0].sections[0].newFile?.name).toBe('new.txt');
    expect(state.files[0].sections[0].newFile?.contents).toBe('same contents\n');
    expect(state.files[0].sections[0].patch).toContain('rename from old.txt');
    expect(state.files[0].sections[0].patch).toContain('rename to new.txt');
  });
});

test('readWorkingTreeState keeps rename metadata and the renamed index baseline', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'old.txt', 'one\ntwo\n');
    await commitAll(repo, 'initial commit');
    await git(repo, ['mv', 'old.txt', 'new.txt']);
    await writeRepoFile(repo, 'new.txt', 'one\nchanged\n');

    const state = await readWorkingTreeState(repo);
    const [staged, unstaged] = state.files[0].sections;

    expect(state.files[0]).toMatchObject({
      oldPath: 'old.txt',
      path: 'new.txt',
      status: 'renamed',
    });
    expect(staged.kind).toBe('staged');
    expect(staged.patch).toContain('rename from old.txt');
    expect(staged.patch).toContain('rename to new.txt');
    expect(staged.patch).not.toContain('+changed');
    expect(unstaged.kind).toBe('unstaged');
    expect(unstaged.oldFile).toMatchObject({ contents: 'one\ntwo\n', name: 'new.txt' });
    expect(unstaged.newFile).toMatchObject({ contents: 'one\nchanged\n', name: 'new.txt' });
    expect(unstaged.patch).toContain('-two');
    expect(unstaged.patch).toContain('+changed');

    const patchOnlyState = await readWorkingTreeState(repo, { eagerContents: false });
    expect(patchOnlyState.files[0].sections[0].patch).toContain('rename from old.txt');
    expect(patchOnlyState.files[0].sections[1].patch).toContain('+changed');
  });
});

test('readRepositoryState keeps diffs apart when a path with spaces ends in another path', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'report.md', 'old report\n');
    await writeRepoFile(repo, 'summary report.md', 'old summary\n');
    await commitAll(repo, 'initial commit');
    await writeRepoFile(repo, 'report.md', 'new report\n');
    await writeRepoFile(repo, 'summary report.md', 'new summary\n');

    const state = await readRepositoryState(repo);

    expect(state.files.map((file) => file.path)).toEqual(['report.md', 'summary report.md']);
    expect(state.files[0].sections[0].patch).toContain('+new report');
    expect(state.files[1].sections[0].patch).toContain('+new summary');
  });
});

test('readRepositoryState keeps diffs apart when a renamed path has spaces', async () => {
  await withRepo(async (repo) => {
    // Splitting this rename in the middle and removing the prefix would give `mary report.md`.
    await writeRepoFile(repo, 'Q report.md', 'summary\n');
    await writeRepoFile(repo, 'mary report.md', 'old mary\n');
    await writeRepoFile(repo, 'report.md', 'old report\n');
    await commitAll(repo, 'initial commit');
    await git(repo, ['mv', 'Q report.md', 'summary report.md']);
    await writeRepoFile(repo, 'mary report.md', 'new mary\n');
    await writeRepoFile(repo, 'report.md', 'new report\n');
    await git(repo, ['add', '--all']);

    const state = await readRepositoryState(repo);
    const patches = Object.fromEntries(
      state.files.map((file) => [file.path, file.sections[0].patch]),
    );

    expect(patches['mary report.md']).toContain('+new mary');
    expect(patches['report.md']).toContain('+new report');
    expect(patches['summary report.md']).toContain('rename to summary report.md');
  });
});

test('readRepositoryState keeps diffs apart when Git omits path prefixes', async () => {
  await withRepo(async (repo) => {
    await git(repo, ['config', 'diff.noprefix', 'true']);
    await writeRepoFile(repo, 'app.ts', 'old root\n');
    await writeRepoFile(repo, 'b/app.ts', 'old nested\n');
    await commitAll(repo, 'initial commit');
    await writeRepoFile(repo, 'app.ts', 'new root\n');
    await writeRepoFile(repo, 'b/app.ts', 'new nested\n');

    const state = await readRepositoryState(repo);
    const patches = Object.fromEntries(
      state.files.map((file) => [file.path, file.sections[0].patch]),
    );

    expect(patches['app.ts']).toContain('+new root');
    expect(patches['b/app.ts']).toContain('+new nested');
  });
});

test('readRepositoryState keeps unmerged paths out of staged diffs', async () => {
  await withRepo(async (repo) => {
    // Git does not quote unmerged paths, so this one adds a line that looks like a diff header.
    const conflictPath = 'z\ndiff --git a/guide.md b/guide.md';
    await writeRepoFile(repo, 'guide.md', 'old guide\n');
    await writeRepoFile(repo, conflictPath, 'base\n');
    await commitAll(repo, 'initial commit');
    await git(repo, ['checkout', '-b', 'topic']);
    await writeRepoFile(repo, conflictPath, 'theirs\n');
    await commitAll(repo, 'topic report');
    await git(repo, ['checkout', '-']);
    await writeRepoFile(repo, conflictPath, 'ours\n');
    await commitAll(repo, 'main report');
    await expect(git(repo, ['merge', 'topic'])).rejects.toThrow();
    await writeRepoFile(repo, 'guide.md', 'new guide\n');
    await git(repo, ['add', 'guide.md']);

    const state = await readRepositoryState(repo);
    const guide = state.files.find((file) => file.path === 'guide.md');

    expect(guide?.sections[0].patch).toContain('+new guide');
    expect(guide?.sections[0].patch).not.toContain('Unmerged path');
  });
});

test.each(['log', 'diff'])(
  'readRepositoryState keeps submodule changes out of other diffs with diff.submodule=%s',
  async (format) => {
    await withRepo(async (repo) => {
      const submodule = join(repo, 'vendor');
      await git(repo, ['config', 'diff.submodule', format]);
      await writeRepoFile(repo, 'guide.md', 'old guide\n');
      await git(repo, ['init', 'vendor']);
      await git(submodule, ['config', 'user.name', 'Codiff Test']);
      await git(submodule, ['config', 'user.email', 'codiff@example.com']);
      await writeRepoFile(submodule, 'readme.md', 'vendor guide\n');
      await commitAll(submodule, 'add readme');
      await commitAll(repo, 'initial commit');
      await git(submodule, ['mv', 'readme.md', 'guide.md']);
      await commitAll(submodule, 'rename readme');
      await writeRepoFile(repo, 'guide.md', 'new guide\n');

      const state = await readRepositoryState(repo);
      const guide = state.files.find((file) => file.path === 'guide.md');
      const vendor = state.files.find((file) => file.path === 'vendor');

      expect(guide?.sections[0].patch).toContain('+new guide');
      expect(guide?.sections[0].patch).not.toContain('Submodule');
      expect(guide?.sections[0].patch).not.toContain('vendor');
      expect(vendor?.sections[0].patch).toContain('+Subproject commit');
    });
  },
);

test('readRepositoryState keeps text after a carriage return that looks like a diff header', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'log.txt', 'old\n');
    await commitAll(repo, 'initial commit');
    await writeRepoFile(repo, 'log.txt', 'first\rdiff --git a/x b/x\nlast\n');

    const state = await readRepositoryState(repo);

    expect(state.files[0].sections[0].patch).toContain('+last');
  });
});

test('readRepositoryState keeps diffs apart when a path has a control character', async () => {
  await withRepo(async (repo) => {
    const deletePath = 'log\u007f.txt';
    const backslashPath = String.raw`log\177.txt`;
    await writeRepoFile(repo, deletePath, 'old delete\n');
    await writeRepoFile(repo, backslashPath, 'old backslash\n');
    await commitAll(repo, 'initial commit');
    await writeRepoFile(repo, deletePath, 'new delete\n');
    await writeRepoFile(repo, backslashPath, 'new backslash\n');

    const state = await readRepositoryState(repo);
    const patches = Object.fromEntries(
      state.files.map((file) => [file.path, file.sections[0].patch]),
    );

    expect(patches[deletePath]).toContain('+new delete');
    expect(patches[deletePath]).not.toContain('+new backslash');
    expect(patches[backslashPath]).toContain('+new backslash');
    expect(patches[backslashPath]).not.toContain('+new delete');
  });
});

test('readRepositoryState keeps diffs apart when a renamed path has a Unicode line separator', async () => {
  await withRepo(async (repo) => {
    await git(repo, ['config', 'core.quotePath', 'false']);
    await writeRepoFile(repo, 'app', 'old app\n');
    await writeRepoFile(repo, 'draft', 'summary\n');
    await commitAll(repo, 'initial commit');
    await writeRepoFile(repo, 'app', 'new app\n');
    await git(repo, ['mv', 'draft', 'app\u2028notes']);
    await git(repo, ['add', '--all']);

    const state = await readRepositoryState(repo);
    const app = state.files.find((file) => file.path === 'app');

    expect(app?.sections[0].patch).toContain('+new app');
  });
});

test('readRepositoryState treats brackets in a quoted path literally, even when hiding whitespace', async () => {
  await withRepo(async (repo) => {
    await git(repo, ['config', 'core.quotePath', 'true']);
    const path = '日本 [1].md';
    await writeRepoFile(repo, path, 'notes\n');
    await writeRepoFile(repo, '日本 1.md', 'draft\n');
    await commitAll(repo, 'initial commit');
    await writeRepoFile(repo, path, '  notes\n');
    await writeRepoFile(repo, '日本 1.md', 'published\n');

    const state = await readRepositoryState(repo);
    const patch = state.files.find((file) => file.path === path)?.sections[0].patch;
    expect(patch).toContain('+  notes');
    expect(patch).not.toContain('+published');

    // Git omits whitespace-only changes from the shared diff, forcing a per-file lookup.
    const hidden = await readRepositoryState(repo, undefined, { showWhitespace: false });
    expect(hidden.files.find((file) => file.path === path)?.sections[0].patch).toBe('');
  });
});

test.each(['team notes.md', '日本 notes.md', '日本\t"notes"\u0007\v.md'])(
  'readRepositoryState shows the new symlink when it replaces %j',
  async (path) => {
    await withRepo(async (repo) => {
      await git(repo, ['config', 'core.quotePath', 'true']);
      await writeRepoFile(repo, path, 'old notes\n');
      await commitAll(repo, 'initial commit');
      await rm(join(repo, path));
      await symlink('README.md', join(repo, path));

      const state = await readRepositoryState(repo);

      // Git also writes a patch that deletes the old file. The app renders the first patch only.
      expect(state.files[0].sections[0].patch.split('\n')[1]).toBe('new file mode 120000');
    });
  },
);

test('readWorkingTreeState reports staged and unstaged deletions', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'staged-delete.txt', 'staged\n');
    await writeRepoFile(repo, 'unstaged-delete.txt', 'unstaged\n');
    await commitAll(repo, 'initial commit');
    await git(repo, ['rm', 'staged-delete.txt']);
    await rm(join(repo, 'unstaged-delete.txt'));

    const state = await readWorkingTreeState(repo);
    const stagedDelete = state.files.find((file) => file.path === 'staged-delete.txt');
    const unstagedDelete = state.files.find((file) => file.path === 'unstaged-delete.txt');

    expect(stagedDelete?.status).toBe('deleted');
    expect(stagedDelete?.sections).toHaveLength(1);
    expect(stagedDelete?.sections[0].kind).toBe('staged');
    expect(stagedDelete?.sections[0].oldFile?.contents).toBe('staged\n');
    expect(stagedDelete?.sections[0].newFile?.contents).toBe('');

    expect(unstagedDelete?.status).toBe('deleted');
    expect(unstagedDelete?.sections).toHaveLength(1);
    expect(unstagedDelete?.sections[0].kind).toBe('unstaged');
    expect(unstagedDelete?.sections[0].oldFile?.contents).toBe('unstaged\n');
    expect(unstagedDelete?.sections[0].newFile?.contents).toBe('');
  });
});

test('readWorkingTreeState reports untracked text and binary files', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'tracked.txt', 'tracked\n');
    await commitAll(repo, 'initial commit');
    await writeRepoFile(repo, 'notes/new.txt', 'untracked\n');
    await writeRepoFile(repo, 'raw.bin', Uint8Array.from([0, 1, 2, 3]));

    const state = await readWorkingTreeState(repo);
    const textFile = state.files.find((file) => file.path === 'notes/new.txt');
    const binaryFile = state.files.find((file) => file.path === 'raw.bin');

    expect(textFile?.status).toBe('untracked');
    expect(textFile?.sections).toHaveLength(1);
    expect(textFile?.sections[0].kind).toBe('unstaged');
    expect(textFile?.sections[0].binary).toBe(false);
    expect(textFile?.sections[0].oldFile?.contents).toBe('');
    expect(textFile?.sections[0].newFile?.contents).toBe('untracked\n');
    expect(textFile?.sections[0].patch).toContain('new file mode');

    expect(binaryFile?.status).toBe('untracked');
    expect(binaryFile?.sections).toHaveLength(1);
    expect(binaryFile?.sections[0].kind).toBe('unstaged');
    expect(binaryFile?.sections[0].binary).toBe(true);
    expect(binaryFile?.sections[0].newFile).toBeUndefined();
  });
});

test('readWorkingTreeState defers large untracked text files and loads them on demand', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'tracked.txt', 'tracked\n');
    await commitAll(repo, 'initial commit');
    const contents = `${'large line\n'.repeat(100_000)}end\n`;
    await writeRepoFile(repo, 'large.txt', contents);

    const state = await readWorkingTreeState(repo);
    const file = state.files.find((candidate) => candidate.path === 'large.txt');
    const section = file?.sections[0];

    expect(file?.status).toBe('untracked');
    expect(section?.loadState).toBe('deferred');
    expect(section?.newFile).toBeUndefined();
    expect(section?.patch).toBe('');

    const loadedSection = await readDiffSectionContent(repo, {
      force: true,
      kind: 'unstaged',
      path: 'large.txt',
    });

    expect(loadedSection.loadState).toBe('ready');
    expect(loadedSection.newFile?.contents).toBe(contents);
    expect(loadedSection.patch).toContain('new file mode');
  });
});

test('readWorkingTreeState summarizes extremely large untracked files', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'tracked.txt', 'tracked\n');
    await commitAll(repo, 'initial commit');
    await writeRepoFile(repo, 'huge.txt', 'x'.repeat(2 * 1024 * 1024 + 1));

    const state = await readWorkingTreeState(repo);
    const section = state.files.find((file) => file.path === 'huge.txt')?.sections[0];

    expect(section?.loadState).toBe('too-large');
    expect(section?.summary?.canLoad).toBe(false);
    expect(section?.newFile).toBeUndefined();
    expect(section?.patch).toBe('');
  });
});

test('readWorkingTreeState collapses generated untracked directories', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'tracked.txt', 'tracked\n');
    await commitAll(repo, 'initial commit');
    await writeRepoFile(repo, 'node_modules/pkg/index.js', 'module.exports = 1;\n');
    await writeRepoFile(repo, 'packages/app/node_modules/pkg/index.js', 'module.exports = 2;\n');
    await writeRepoFile(repo, 'src/new.ts', 'export const value = 1;\n');

    const state = await readWorkingTreeState(repo);
    const paths = state.files.map((file) => file.path);
    const nodeModules = state.files.find((file) => file.path === 'node_modules');
    const nestedNodeModules = state.files.find((file) => file.path === 'packages/app/node_modules');
    const sourceFile = state.files.find((file) => file.path === 'src/new.ts');

    expect(paths).not.toContain('node_modules/pkg/index.js');
    expect(paths).not.toContain('packages/app/node_modules/pkg/index.js');
    expect(nodeModules?.status).toBe('untracked');
    expect(nodeModules?.sections[0].loadState).toBe('directory');
    expect(nestedNodeModules?.sections[0].loadState).toBe('directory');
    expect(sourceFile?.sections[0].loadState).toBe('ready');
    expect(sourceFile?.sections[0].newFile?.contents).toBe('export const value = 1;\n');
  });
});

test('readWorkingTreeState marks modified binary files as binary sections', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'raw.bin', Uint8Array.from([0, 1, 2, 3]));
    await commitAll(repo, 'initial commit');
    await writeRepoFile(repo, 'raw.bin', Uint8Array.from([0, 9, 2, 3]));

    const state = await readWorkingTreeState(repo);

    expect(state.files).toHaveLength(1);
    expect(state.files[0].path).toBe('raw.bin');
    expect(state.files[0].status).toBe('modified');
    expect(state.files[0].sections).toHaveLength(1);
    expect(state.files[0].sections[0].binary).toBe(true);
    expect(state.files[0].sections[0].oldFile).toBeUndefined();
    expect(state.files[0].sections[0].newFile).toBeUndefined();
  });
});

test('working tree text diffs that mention the binary marker stay readable', async () => {
  await withRepo(async (repo) => {
    const marker = 'Binary files a/logo.png and b/logo.png differ';
    await writeRepoFile(repo, 'notes.txt', 'Git output:\n');
    await commitAll(repo, 'initial commit');
    await writeRepoFile(repo, 'notes.txt', `Git output:\n${marker}\n`);
    await git(repo, ['add', 'notes.txt']);
    await writeRepoFile(repo, 'notes.txt', `Git output:\n${marker}\nReplace the logo.\n`);

    const { sections } = (await readRepositoryState(repo)).files[0];
    const loadedSection = await readDiffSectionContent(repo, { kind: 'staged', path: 'notes.txt' });

    expect(sections).toMatchObject([
      { binary: false, kind: 'staged', loadState: 'ready' },
      { binary: false, kind: 'unstaged', loadState: 'ready' },
    ]);
    expect(sections[0].patch).toContain(`\n+${marker}\n`);
    expect(sections[1].patch).toContain(`\n ${marker}\n+Replace the logo.\n`);
    expect(loadedSection.binary).toBe(false);
  });
});

test('readWorkingTreeState reads changed symlinks as link text', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'target-v1.txt', 'target v1 contents\n');
    await writeRepoFile(repo, 'target-v2.txt', 'target v2 contents\n');
    await symlink('target-v1.txt', join(repo, 'link.txt'));
    await commitAll(repo, 'initial commit');
    await rm(join(repo, 'link.txt'));
    await symlink('target-v2.txt', join(repo, 'link.txt'));

    const state = await readWorkingTreeState(repo);
    const link = state.files.find((file) => file.path === 'link.txt');

    expect(link?.status).toBe('modified');
    expect(link?.sections).toHaveLength(1);
    expect(link?.sections[0].oldFile?.contents).toBe('target-v1.txt');
    expect(link?.sections[0].newFile?.contents).toBe('target-v2.txt');
    expect(link?.sections[0].patch).toContain('-target-v1.txt');
    expect(link?.sections[0].patch).toContain('+target-v2.txt');
  });
});

test('readRepositoryChangeSignature changes for unstaged content edits', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'file.txt', 'one\n');
    await commitAll(repo, 'initial commit');
    await writeRepoFile(repo, 'file.txt', 'two changed\n');

    const before = await readRepositoryChangeSignature(repo);
    await writeRepoFile(repo, 'file.txt', 'three\n');
    const after = await readRepositoryChangeSignature(repo);

    expect(before.root).toBe(repo);
    expect(after.signature).not.toBe(before.signature);
  });
});

test('readRepositoryChangeSignature ignores staging and unstaging tracked changes', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'file.txt', 'one\n');
    await commitAll(repo, 'initial commit');
    await writeRepoFile(repo, 'file.txt', 'two changed\n');

    const before = await readRepositoryChangeSignature(repo);
    await git(repo, ['add', 'file.txt']);
    const staged = await readRepositoryChangeSignature(repo);
    await git(repo, ['reset', 'HEAD', '--', 'file.txt']);
    const unstaged = await readRepositoryChangeSignature(repo);

    expect(staged.signature).toBe(before.signature);
    expect(unstaged.signature).toBe(before.signature);
  });
});

test('readRepositoryChangeSignature changes for untracked content edits', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'file.txt', 'one\n');

    const before = await readRepositoryChangeSignature(repo);
    await writeRepoFile(repo, 'file.txt', 'two changed\n');
    const after = await readRepositoryChangeSignature(repo);

    expect(after.signature).not.toBe(before.signature);
  });
});

test('readRepositoryChangeSignature changes for edits inside untracked directories', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'nested/file.txt', 'one\n');

    const before = await readRepositoryChangeSignature(repo);
    await writeRepoFile(repo, 'nested/file.txt', 'two changed\n');
    const after = await readRepositoryChangeSignature(repo);

    expect(after.signature).not.toBe(before.signature);
  });
});

test('readWorkingTreeState changes binary fingerprints when binary contents change', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'raw.bin', Uint8Array.from([0, 1, 2, 3]));
    await commitAll(repo, 'initial commit');
    await writeRepoFile(repo, 'raw.bin', Uint8Array.from([0, 9, 2, 3]));

    const before = await readWorkingTreeState(repo);
    await writeRepoFile(repo, 'raw.bin', Uint8Array.from([0, 8, 2, 3]));
    const after = await readWorkingTreeState(repo);

    expect(after.files[0].fingerprint).not.toBe(before.files[0].fingerprint);
  });
});

test('readRepositoryChangeSignature ignores staging and unstaging untracked files', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'file.txt', 'one\n');

    const before = await readRepositoryChangeSignature(repo);
    await git(repo, ['add', 'file.txt']);
    const staged = await readRepositoryChangeSignature(repo);
    await git(repo, ['reset', 'HEAD', '--', 'file.txt']);
    const unstaged = await readRepositoryChangeSignature(repo);

    expect(staged.signature).toBe(before.signature);
    expect(unstaged.signature).toBe(before.signature);
  });
});

test('readRepositoryChangeSignature ignores staging and unstaging renamed files', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'old.txt', 'one\n');
    await commitAll(repo, 'initial commit');
    await git(repo, ['mv', 'old.txt', 'new.txt']);
    await git(repo, ['reset', 'HEAD', '--', 'old.txt', 'new.txt']);

    const before = await readRepositoryChangeSignature(repo);
    await git(repo, ['add', '--all']);
    const staged = await readRepositoryChangeSignature(repo);
    await git(repo, ['reset', 'HEAD', '--', 'old.txt', 'new.txt']);
    const unstaged = await readRepositoryChangeSignature(repo);

    expect(staged.signature).toBe(before.signature);
    expect(unstaged.signature).toBe(before.signature);
  });
});

test('readRepositoryChangeSignature changes when a commit is made', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'file.txt', 'one\n');
    await commitAll(repo, 'initial commit');
    await writeRepoFile(repo, 'file.txt', 'two changed\n');

    const before = await readRepositoryChangeSignature(repo);
    await commitAll(repo, 'second commit');
    const after = await readRepositoryChangeSignature(repo);

    expect(after.signature).not.toBe(before.signature);
  });
});

test('readRepositoryChangeSignature changes when switching branches at the same commit', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'file.txt', 'one\n');
    await commitAll(repo, 'initial commit');

    const before = await readRepositoryChangeSignature(repo);
    await git(repo, ['checkout', '-b', 'same-commit']);
    const after = await readRepositoryChangeSignature(repo);

    expect(after.signature).not.toBe(before.signature);
  });
});

test('readRepositoryState reads commit diffs from short hashes', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'file.txt', 'one\n');
    await commitAll(repo, 'initial commit');
    await writeRepoFile(repo, 'file.txt', 'two\n');
    await writeRepoFile(repo, 'new.txt', 'created\n');
    await commitAll(repo, 'second commit');
    const commit = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    const shortCommit = commit.slice(0, 8);

    const state = await readRepositoryState(repo, {
      ref: shortCommit,
      type: 'commit',
    });

    expect(state.source).toEqual({
      ref: commit,
      type: 'commit',
    });
    expect(state.files.map((file) => file.path).sort()).toEqual(['file.txt', 'new.txt']);
    expect(state.files.every((file) => file.sections[0]?.kind === 'commit')).toBe(true);
    expect(state.files.find((file) => file.path === 'file.txt')?.sections[0].patch).toContain(
      '+two',
    );
  });
});

test('commit text diffs that mention the binary marker stay readable', async () => {
  await withRepo(async (repo) => {
    const marker = 'Binary files a/logo.png and b/logo.png differ';
    await writeRepoFile(repo, 'notes.txt', 'Git output:\n');
    await commitAll(repo, 'initial commit');
    await writeRepoFile(repo, 'notes.txt', `Git output:\n${marker}\n`);
    await commitAll(repo, 'document binary output');

    const [section] = (await readRepositoryState(repo, { ref: 'HEAD', type: 'commit' })).files[0]
      .sections;

    expect(section).toMatchObject({ binary: false, loadState: 'ready' });
    expect(section.patch).toContain(`\n+${marker}\n`);
  });
});

test('readRepositoryState reads merge commits against the first parent', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'base.txt', 'base\n');
    await commitAll(repo, 'initial commit');
    const baseBranch = (await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();

    await git(repo, ['checkout', '-b', 'feature']);
    await writeRepoFile(repo, 'feature.txt', 'feature\n');
    await commitAll(repo, 'feature commit');
    await git(repo, ['checkout', baseBranch]);
    await git(repo, ['merge', '--no-ff', 'feature', '-m', 'merge feature']);

    const mergeCommit = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    const state = await readRepositoryState(repo, {
      ref: mergeCommit,
      type: 'commit',
    });

    expect(state.files.map((file) => file.path)).toEqual(['feature.txt']);
    expect(state.files[0].sections[0].oldFile?.contents).toBe('');
    expect(state.files[0].sections[0].newFile?.contents).toBe('feature\n');
    expect(state.files[0].sections[0].patch).toContain('+feature');
  });
});

test('reads commit diffs for many changed files', async () => {
  await withRepo(async (repo) => {
    const fileCount = 80;
    await Promise.all(
      Array.from({ length: fileCount }, (_, index) =>
        writeRepoFile(
          repo,
          `src/module-${index.toString().padStart(3, '0')}.ts`,
          `${'export const beforeValue = 1;\n'.repeat(60)}export const file = ${index};\n`,
        ),
      ),
    );
    await commitAll(repo, 'initial commit');
    await Promise.all(
      Array.from({ length: fileCount }, (_, index) =>
        writeRepoFile(
          repo,
          `src/module-${index.toString().padStart(3, '0')}.ts`,
          `${'export const afterValue = 2;\n'.repeat(80)}export const file = ${index};\n`,
        ),
      ),
    );
    await commitAll(repo, 'large history commit');
    const commit = (await git(repo, ['rev-parse', 'HEAD'])).trim();

    const state = await readRepositoryState(repo, {
      ref: commit,
      type: 'commit',
    });

    expect(state.files).toHaveLength(fileCount);
  });
});

test('readRepositoryState summarizes committed files over the manual text limit', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'base.txt', 'base\n');
    await commitAll(repo, 'initial commit');
    await writeRepoFile(repo, 'huge.txt', 'x'.repeat(2 * 1024 * 1024 + 1));
    await commitAll(repo, 'large commit');

    const state = await readRepositoryState(repo, {
      ref: 'HEAD',
      type: 'commit',
    });
    const section = state.files.find((file) => file.path === 'huge.txt')?.sections[0];

    expect(section?.loadState).toBe('too-large');
    expect(section?.summary?.canLoad).toBe(false);
    expect(section?.newFile).toBeUndefined();
    expect(section?.patch).toBe('');
  });
});

test('readRepositoryState defers medium committed files and loads them on demand', async () => {
  await withRepo(async (repo) => {
    await writeRepoFile(repo, 'base.txt', 'base\n');
    await commitAll(repo, 'initial commit');
    const contents = `${'large committed line\n'.repeat(60_000)}end\n`;
    await writeRepoFile(repo, 'large.txt', contents);
    await commitAll(repo, 'large commit');
    const commit = (await git(repo, ['rev-parse', 'HEAD'])).trim();

    const state = await readRepositoryState(repo, {
      ref: commit,
      type: 'commit',
    });
    const section = state.files.find((file) => file.path === 'large.txt')?.sections[0];

    expect(section?.loadState).toBe('deferred');
    expect(section?.summary?.canLoad).toBe(true);
    expect(section?.newFile).toBeUndefined();
    expect(section?.patch).toBe('');

    const loadedSection = await readDiffSectionContent(repo, {
      force: true,
      kind: 'commit',
      path: 'large.txt',
      source: {
        ref: commit,
        type: 'commit',
      },
    });

    expect(loadedSection.loadState).toBe('ready');
    expect(loadedSection.newFile?.contents).toBe(contents);
    expect(loadedSection.patch).toContain('+large committed line');
  });
});

test('readRepositoryState rejects non-repository launch paths', async () => {
  await using directory = await createTemporaryDirectory('codiff-not-a-repo-');
  await expect(readRepositoryState(directory.path)).rejects.toThrow(/not a git repository/i);
});

test('readRepositoryState builds a diff for a base...head range', () =>
  withRepo(async (repo) => {
    await writeRepoFile(repo, 'keep.txt', 'base\n');
    await commitAll(repo, 'first');
    const baseCommit = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    await git(repo, ['branch', 'base']);
    await writeRepoFile(repo, 'keep.txt', 'base\nmore\n');
    await writeRepoFile(repo, 'added.txt', 'new file\n');
    await commitAll(repo, 'second');
    const headCommit = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    await git(repo, ['branch', 'head']);
    // A commit made only on base must not appear in base...head (merge-base diff).
    await git(repo, ['checkout', 'base']);
    await writeRepoFile(repo, 'base-only.txt', 'base only\n');
    await commitAll(repo, 'base-only');

    const state = await readRepositoryState(repo, {
      base: 'base',
      head: 'head',
      symmetric: true,
      type: 'range',
    });

    expect(state.source).toEqual({
      base: 'base',
      head: 'head',
      resolved: {
        newRef: headCommit,
        oldRef: baseCommit,
      },
      symmetric: true,
      type: 'range',
    });
    expect(state.files.map((file) => file.path).sort()).toEqual(['added.txt', 'keep.txt']);
    const added = state.files.find((file) => file.path === 'added.txt');
    expect(added?.status).toBe('added');
    expect(added?.sections[0]?.patch).toContain('new file');
  }));

test('range content stays on the displayed commits until a refresh', () =>
  withRepo(async (repo) => {
    const padding = 'large committed line\n'.repeat(60_000);
    const commitVersion = async (version: string) => {
      await writeRepoFile(repo, 'large.txt', padding + version + '\n');
      await commitAll(repo, version);
    };
    await commitVersion('one');
    await commitVersion('two');
    const source = { base: 'HEAD~1', head: 'HEAD', symmetric: false, type: 'range' } as const;
    const displayed = await readRepositoryState(repo, source);
    expect(displayed.files[0].sections[0].loadState).toBe('deferred');
    await commitVersion('three');

    const loadPatch = async (source: ReviewSource) =>
      (
        await readDiffSectionContent(repo, {
          force: true,
          kind: 'commit',
          path: 'large.txt',
          source,
        })
      ).patch;
    expect(await loadPatch(displayed.source)).toContain('-one\n+two');
    expect((await readRepositoryState(repo, displayed.source)).source).toEqual(displayed.source);
    const refreshed = await readRepositoryState(repo, getRefreshSource(displayed.source));
    expect(await loadPatch(refreshed.source)).toContain('-two\n+three');
  }));
