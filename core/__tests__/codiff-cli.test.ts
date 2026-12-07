import { execFile } from 'node:child_process';
import {
  appendFile,
  chmod,
  cp,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  symlink,
  truncate,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, test } from 'vite-plus/test';
import {
  formatHelpText,
  getReviewSource,
  parseArguments,
  resolvePullRequestTargetUrl,
  resolvePullRequestUrl,
} from '../../bin/arguments.js';
import type { PlanReview } from '../types.ts';
import { createFakeCommandLogger, createFakeOpenLogger } from './helpers/cli.ts';
import { removeGitTestDirectory } from './helpers/git.ts';
import { getGitTestEnvironment } from './helpers/git.ts';
import {
  createTemporaryDirectory,
  createTemporaryEnvironment,
  createTemporaryWorkingDirectory,
} from './helpers/resources.ts';

const execFileAsync = promisify(execFile);

const git = async (repo: string, args: ReadonlyArray<string>) => {
  await execFileAsync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: getGitTestEnvironment(),
  });
};

let refRepositoryPath = '';
let refRepositoryShortHash = '';

beforeAll(async () => {
  refRepositoryPath = await realpath(await mkdtemp(join(tmpdir(), 'codiff-cli-refs-')));
  await git(refRepositoryPath, ['init']);
  await git(refRepositoryPath, ['commit', '--allow-empty', '-m', 'first']);
  await git(refRepositoryPath, ['branch', 'base']);
  await git(refRepositoryPath, ['commit', '--allow-empty', '-m', 'second']);
  await git(refRepositoryPath, ['branch', 'feature']);
  await git(refRepositoryPath, ['branch', 'feature.v1']);
  const { stdout } = await execFileAsync('git', ['-C', refRepositoryPath, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  });
  refRepositoryShortHash = stdout.trim().slice(0, 8);
  await git(refRepositoryPath, ['branch', refRepositoryShortHash]);
  await git(refRepositoryPath, ['branch', 'target']);
});

afterAll(async () => {
  if (refRepositoryPath) {
    await removeGitTestDirectory(refRepositoryPath);
  }
});

const withCwd = async <T>(cwd: string, callback: () => T | Promise<T>) => {
  using _workingDirectory = createTemporaryWorkingDirectory(cwd);
  return await callback();
};

const withFakeGitHubCli = async <T>(
  response: Record<string, unknown>,
  callback: (argsPath: string) => T | Promise<T>,
) => {
  await using directory = await createTemporaryDirectory('codiff-cli-gh-');
  const argsPath = join(directory.path, 'args.txt');
  const commandPath = join(directory.path, 'gh');

  await writeFile(
    commandPath,
    '#!/bin/sh\nfor arg in "$@"; do\n  printf "%s\\n" "$arg" >> "$CODIFF_TEST_GH_ARGS"\ndone\nprintf "%s\\n" "$CODIFF_TEST_GH_RESPONSE"\n',
  );
  await chmod(commandPath, 0o755);
  using _environment = createTemporaryEnvironment({
    CODIFF_TEST_GH_ARGS: argsPath,
    CODIFF_TEST_GH_RESPONSE: JSON.stringify(response),
    PATH: `${directory.path}:${process.env.PATH ?? ''}`,
  });
  return await callback(argsPath);
};

test('parseArguments treats a hash positional as a commit ref', () => {
  const commitRef = 'a1b2c3d4e5f678901234567890abcdef12345678';

  expect(parseArguments(['-w', commitRef])).toEqual({
    commitRef,
    help: false,
    pullRequestNumber: null,
    pullRequestUrl: null,
    requestedPath: resolve(process.cwd()),
    version: false,
    walkthrough: true,
  });
});

test('parseArguments treats HEAD positional revisions as commit refs', () => {
  expect(parseArguments(['HEAD'])).toEqual({
    commitRef: 'HEAD',
    help: false,
    pullRequestNumber: null,
    pullRequestUrl: null,
    requestedPath: resolve(process.cwd()),
    version: false,
    walkthrough: false,
  });

  expect(parseArguments(['HEAD^1'])).toEqual({
    commitRef: 'HEAD^1',
    help: false,
    pullRequestNumber: null,
    pullRequestUrl: null,
    requestedPath: resolve(process.cwd()),
    version: false,
    walkthrough: false,
  });
});

test('parseArguments canonicalizes review URLs copied from a review tab', () => {
  for (const value of [
    'https://github.com/nkzw-tech/codiff/pull/1728/changes#r4821',
    'https://github.com/nkzw-tech/codiff/pull/1728/files',
    'https://www.github.com/nkzw-tech/codiff/pull/1728?diff=split',
    'github.com/nkzw-tech/codiff/pull/1728',
  ]) {
    expect(parseArguments([value])).toMatchObject({
      pullRequestUrl: 'https://github.com/nkzw-tech/codiff/pull/1728',
    });
  }

  for (const value of [
    'https://gitlab.example.com/group/subgroup/project/-/merge_requests/23/diffs#note_991',
    'https://gitlab.example.com/group/subgroup/project/merge_requests/23',
  ]) {
    expect(parseArguments([value])).toMatchObject({
      pullRequestUrl: 'https://gitlab.example.com/group/subgroup/project/-/merge_requests/23',
    });
  }
});

test('parseArguments treats plain branch refs as branch refs', async () => {
  await withCwd(refRepositoryPath, () => {
    expect(parseArguments(['feature'])).toEqual({
      branchRef: 'feature',
      commitRef: null,
      help: false,
      pullRequestNumber: null,
      pullRequestUrl: null,
      requestedPath: refRepositoryPath,
      version: false,
      walkthrough: false,
    });
  });
});

test('shared branch reviews include uncommitted changes', () => {
  expect(
    getReviewSource({
      branchRef: 'main',
      commitRef: null,
      pullRequestProvider: null,
      pullRequestUrl: null,
      range: null,
    }),
  ).toEqual({
    ref: 'main',
    type: 'branch-working-tree',
  });
});

test('parseArguments treats missing plain refs in Git repositories as branch refs', async () => {
  await withCwd(refRepositoryPath, () => {
    expect(parseArguments(['definitely-missing-branch'])).toMatchObject({
      branchRef: 'definitely-missing-branch',
      commitRef: null,
      requestedPath: refRepositoryPath,
    });

    expect(parseArguments(['definitely-missing-branch', refRepositoryPath])).toMatchObject({
      branchRef: 'definitely-missing-branch',
      commitRef: null,
      requestedPath: refRepositoryPath,
    });
  });
});

test('parseArguments treats hex-like refs as commits before branches', async () => {
  await withCwd(refRepositoryPath, () => {
    expect(parseArguments([refRepositoryShortHash])).toMatchObject({
      commitRef: refRepositoryShortHash,
      requestedPath: refRepositoryPath,
    });

    expect(parseArguments(['--branch', refRepositoryShortHash])).toMatchObject({
      branchRef: refRepositoryShortHash,
      commitRef: null,
      requestedPath: refRepositoryPath,
    });
  });
});

test('parseArguments keeps existing hash-like paths as repository paths', async () => {
  await using directory = await createTemporaryDirectory('codiff-cli-');
  const repositoryPath = join(directory.path, 'deadbeef');

  await mkdir(repositoryPath);

  expect(parseArguments([repositoryPath])).toEqual({
    commitRef: null,
    help: false,
    pullRequestNumber: null,
    pullRequestUrl: null,
    requestedPath: repositoryPath,
    version: false,
    walkthrough: false,
  });
});

test(
  'parseArguments does not inspect Git refs for plan working directories',
  { concurrent: false },
  async () => {
    await using directory = await createTemporaryDirectory('codiff-plan-arguments-');
    const fakeBin = join(directory.path, 'bin');
    const gitMarker = join(directory.path, 'git-invoked');
    const planFile = join(directory.path, 'plan.md');
    const workspace = join(directory.path, 'workspace');

    await mkdir(fakeBin);
    await mkdir(workspace);
    await writeFile(planFile, '# Plan\n');
    await writeFile(join(fakeBin, 'git'), `#!/bin/sh\nprintf invoked > "${gitMarker}"\nexit 99\n`);
    await chmod(join(fakeBin, 'git'), 0o755);
    using _environment = createTemporaryEnvironment({
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
    });
    const realWorkspace = await realpath(workspace);

    await withCwd(directory.path, () => {
      expect(parseArguments(['--plan', planFile, 'workspace'])).toMatchObject({
        commitRef: null,
        planFilePath: planFile,
        requestedPath: realWorkspace,
      });
    });
    expect(await readFile(gitMarker, 'utf8').catch(() => null)).toBeNull();
  },
);

test('parseArguments treats GitHub pull request URLs as review sources', () => {
  const pullRequestUrl = 'https://github.com/nkzw-tech/codiff/pull/3';

  expect(parseArguments([pullRequestUrl])).toEqual({
    commitRef: null,
    help: false,
    pullRequestNumber: null,
    pullRequestUrl,
    requestedPath: resolve(process.cwd()),
    version: false,
    walkthrough: false,
  });
});

test('parseArguments treats PR number shorthands as review sources', () => {
  expect(parseArguments(['#75'])).toEqual({
    commitRef: null,
    help: false,
    pullRequestNumber: 75,
    pullRequestUrl: null,
    requestedPath: resolve(process.cwd()),
    version: false,
    walkthrough: false,
  });
});

test('parseArguments treats PR marker arguments as review sources', () => {
  expect(parseArguments(['pr', '75'])).toEqual({
    commitRef: null,
    help: false,
    pullRequestNumber: 75,
    pullRequestProvider: 'github',
    pullRequestUrl: null,
    requestedPath: resolve(process.cwd()),
    version: false,
    walkthrough: false,
  });
});

test('parseArguments treats GitHub PR branch markers as review sources', () => {
  expect(
    parseArguments(['pr', 'iminoso:feat/pr-branch-lookup', '/path/to/repository']),
  ).toMatchObject({
    pullRequestBranch: 'iminoso:feat/pr-branch-lookup',
    pullRequestNumber: null,
    pullRequestProvider: 'github',
    requestedPath: '/path/to/repository',
  });
});

test('parseArguments recognizes Codex walkthrough seed options', () => {
  expect(
    parseArguments([
      '-w',
      '--codex-session',
      '019e5e57-e7d6-7392-9ad1-ad959319d2fb',
      '--walkthrough-context',
      'seed.json',
    ]),
  ).toEqual({
    codexSessionId: '019e5e57-e7d6-7392-9ad1-ad959319d2fb',
    commitRef: null,
    help: false,
    pullRequestNumber: null,
    pullRequestUrl: null,
    requestedPath: resolve(process.cwd()),
    version: false,
    walkthrough: true,
    walkthroughContextPath: resolve('seed.json'),
  });
});

test('parseArguments recognizes a pre-authored walkthrough file', () => {
  expect(parseArguments(['-w', '--walkthrough-file', '.codiff/walkthrough.json'])).toMatchObject({
    walkthrough: true,
    walkthroughFilePath: resolve('.codiff/walkthrough.json'),
  });
});

test('parseArguments recognizes a blocking Markdown plan', () => {
  expect(parseArguments(['--plan', 'plan.md'])).toMatchObject({
    planFilePath: resolve('plan.md'),
    requestedPath: resolve(process.cwd()),
    walkthrough: false,
  });
});

test('parseArguments treats --share as a headless walkthrough for the same target syntax', () => {
  expect(parseArguments(['--share', 'HEAD'])).toMatchObject({
    commitRef: 'HEAD',
    requestedPath: resolve(process.cwd()),
    share: true,
    walkthrough: true,
  });
});

test('parseArguments recognizes the walkthrough guide flag', () => {
  expect(parseArguments(['--walkthrough-guide'])).toMatchObject({ walkthroughGuide: true });
  expect(parseArguments([])).not.toHaveProperty('walkthroughGuide');
});

test('parseArguments recognizes Claude walkthrough seed options and the agent override', () => {
  expect(
    parseArguments([
      '-w',
      '--agent',
      'claude',
      '--claude-session',
      '019e5e57-e7d6-7392-9ad1-ad959319d2fb',
    ]),
  ).toMatchObject({
    agentBackend: 'claude',
    claudeSessionId: '019e5e57-e7d6-7392-9ad1-ad959319d2fb',
    walkthrough: true,
  });
});

test('parseArguments recognizes the Antigravity agent override and session id', () => {
  expect(
    parseArguments([
      '-w',
      '--agent',
      'agy',
      '--agy-session',
      '1e807545-aa93-4558-bb39-4014af89e368',
    ]),
  ).toMatchObject({
    agentBackend: 'agy',
    agySessionId: '1e807545-aa93-4558-bb39-4014af89e368',
    walkthrough: true,
  });
});

test('parseArguments recognizes the OpenCode agent override', () => {
  expect(
    parseArguments([
      '-w',
      '--agent',
      'opencode',
      '--opencode-session',
      'ses_121b4816bffebMr9YE52O4870p',
    ]),
  ).toMatchObject({
    agentBackend: 'opencode',
    opencodeSessionId: 'ses_121b4816bffebMr9YE52O4870p',
    walkthrough: true,
  });
});

test('parseArguments ignores unknown agent backends', () => {
  const result = parseArguments(['--agent', 'gpt']) as { agentBackend?: string };
  expect(result.agentBackend).toBeUndefined();
});

test('parseArguments treats hash-prefixed PR marker values as review sources', () => {
  expect(parseArguments(['pr', '#75'])).toEqual({
    commitRef: null,
    help: false,
    pullRequestNumber: 75,
    pullRequestProvider: 'github',
    pullRequestUrl: null,
    requestedPath: resolve(process.cwd()),
    version: false,
    walkthrough: false,
  });
});

test('parseArguments treats GitLab MR marker values as review sources', () => {
  expect(parseArguments(['mr', '23'])).toMatchObject({
    pullRequestNumber: 23,
    pullRequestProvider: 'gitlab',
  });
});

test('parseArguments accepts nested GitLab merge request URLs', () => {
  expect(
    parseArguments(['https://gitlab.example.com/group/subgroup/project/-/merge_requests/23']),
  ).toMatchObject({
    pullRequestUrl: 'https://gitlab.example.com/group/subgroup/project/-/merge_requests/23',
  });
});

test('resolvePullRequestUrl builds GitHub PR URLs from the origin remote', async () => {
  await using directory = await createTemporaryDirectory('codiff-cli-');
  const repositoryPath = directory.path;

  await git(repositoryPath, ['init']);
  await git(repositoryPath, ['remote', 'add', 'upstream', 'https://github.com/other/repo.git']);
  await git(repositoryPath, ['remote', 'add', 'origin', 'git@github.com:nkzw-tech/codiff.git']);

  expect(resolvePullRequestUrl(repositoryPath, 75)).toBe(
    'https://github.com/nkzw-tech/codiff/pull/75',
  );
});

test('resolvePullRequestUrl builds GitLab MR URLs from an arbitrary GitLab remote', async () => {
  await using directory = await createTemporaryDirectory('codiff-cli-');
  const repositoryPath = directory.path;

  await git(repositoryPath, ['init']);
  await git(repositoryPath, [
    'remote',
    'add',
    'origin',
    'git@gitlab.example.com:group/subgroup/project.git',
  ]);

  expect(resolvePullRequestUrl(repositoryPath, 23, 'gitlab')).toBe(
    'https://gitlab.example.com/group/subgroup/project/-/merge_requests/23',
  );
});

test(
  'PR branch lookup preserves the canonical GitHub URL returned by gh',
  { concurrent: false },
  async () => {
    await withFakeGitHubCli(
      {
        state: 'OPEN',
        url: 'https://github.com/nkzw-tech/codiff/pull/129',
      },
      async (argsPath) => {
        expect(
          resolvePullRequestTargetUrl({
            branch: 'iminoso:feat/pr-branch-lookup',
            number: null,
            provider: 'github',
            repositoryPath: process.cwd(),
            url: null,
          }),
        ).toBe('https://github.com/nkzw-tech/codiff/pull/129');
        expect(await readFile(argsPath, 'utf8')).toBe(
          ['pr', 'view', 'iminoso:feat/pr-branch-lookup', '--json', 'state,url', ''].join('\n'),
        );
      },
    );
  },
);

test('PR branch lookup rejects merged pull requests', { concurrent: false }, async () => {
  await withFakeGitHubCli(
    {
      state: 'MERGED',
      url: 'https://github.com/nkzw-tech/codiff/pull/127',
    },
    () => {
      expect(() =>
        resolvePullRequestTargetUrl({
          branch: 'owner:merged-branch',
          number: null,
          provider: 'github',
          repositoryPath: process.cwd(),
          url: null,
        }),
      ).toThrow('Could not find an open GitHub pull request for branch "owner:merged-branch".');
    },
  );
});

test('packaged terminal helper forwards --commit HEAD to Electron', async () => {
  await using logger = await createFakeOpenLogger();
  const repositoryPath = join(logger.directory, 'repo');

  await mkdir(repositoryPath);

  await execFileAsync(resolve('bin/codiff-app'), ['--commit', 'HEAD', repositoryPath], {
    env: logger.env,
  });

  expect(await logger.readArgs()).toEqual([
    '-n',
    resolve('bin/../../../..'),
    '--args',
    '--commit',
    'HEAD',
    repositoryPath,
  ]);
});

test('packaged terminal helper resolves GitHub PR branches to canonical URLs', async () => {
  await using logger = await createFakeOpenLogger();
  const ghArgsPath = join(logger.directory, 'gh-args.txt');
  const ghPath = join(logger.directory, 'bin', 'gh');
  const repositoryPath = join(logger.directory, 'repo');

  await mkdir(repositoryPath);
  await writeFile(
    ghPath,
    '#!/bin/sh\nfor arg in "$@"; do\n  printf "%s\\n" "$arg" >> "$GH_ARGS_FILE"\ndone\nprintf "%s\\n" "https://github.com/nkzw-tech/codiff/pull/129"\n',
  );
  await chmod(ghPath, 0o755);

  await execFileAsync(
    resolve('bin/codiff-app'),
    ['pr', 'iminoso:feat/pr-branch-lookup', repositoryPath],
    {
      env: {
        ...logger.env,
        GH_ARGS_FILE: ghArgsPath,
      },
    },
  );

  expect(await readFile(ghArgsPath, 'utf8')).toBe(
    [
      'pr',
      'view',
      'iminoso:feat/pr-branch-lookup',
      '--json',
      'state,url',
      '--jq',
      'select(.state == "OPEN") | .url',
      '',
    ].join('\n'),
  );
  expect(await logger.readArgs()).toEqual([
    '-n',
    resolve('bin/../../../..'),
    '--args',
    'https://github.com/nkzw-tech/codiff/pull/129',
    repositoryPath,
  ]);
});

test('packaged terminal helper forwards GitLab MR markers to Electron', async () => {
  await using logger = await createFakeOpenLogger();

  await execFileAsync(resolve('bin/codiff-app'), ['mr', '23'], {
    env: logger.env,
  });

  expect(await logger.readArgs()).toEqual([
    '-n',
    resolve('bin/../../../..'),
    '--args',
    'mr',
    '23',
    process.cwd(),
  ]);
});

test('packaged terminal helper forwards review URLs copied from a review tab', async () => {
  for (const value of [
    'https://github.com/nkzw-tech/codiff/pull/1728/changes#r4821',
    'https://github.com/nkzw-tech/codiff/pull/1728/files',
    'https://www.github.com/nkzw-tech/codiff/pull/1728?diff=split',
    'github.com/nkzw-tech/codiff/pull/1728',
    'https://gitlab.example.com/group/subgroup/project/-/merge_requests/23/diffs#note_991',
    'https://gitlab.example.com/group/subgroup/project/merge_requests/23',
  ]) {
    await using logger = await createFakeOpenLogger();

    await execFileAsync(resolve('bin/codiff-app'), [value], {
      env: logger.env,
    });

    expect(await logger.readArgs()).toEqual([
      '-n',
      resolve('bin/../../../..'),
      '--args',
      value,
      process.cwd(),
    ]);
  }
});

test('packaged terminal helper forwards HEAD^1 to Electron as a commit', async () => {
  await using logger = await createFakeOpenLogger();

  await execFileAsync(resolve('bin/codiff-app'), ['HEAD^1'], {
    env: logger.env,
  });

  expect(await logger.readArgs()).toEqual([
    '-n',
    resolve('bin/../../../..'),
    '--args',
    '--commit',
    'HEAD^1',
    process.cwd(),
  ]);
});

test('packaged terminal helper forwards branch names to Electron as branches', async () => {
  await using logger = await createFakeOpenLogger();

  await execFileAsync(resolve('bin/codiff-app'), ['feature'], {
    cwd: refRepositoryPath,
    env: logger.env,
  });

  expect(await logger.readArgs()).toEqual([
    '-n',
    resolve('bin/../../../..'),
    '--args',
    '--branch',
    'feature',
    refRepositoryPath,
  ]);
});

test.each(['base...feature', 'base..feature', 'base...feature.v1', 'base..feature.v1'])(
  'packaged terminal helper forwards the %s range to Electron unclassified',
  async (range) => {
    await using logger = await createFakeOpenLogger();

    await execFileAsync(resolve('bin/codiff-app'), [range], {
      cwd: refRepositoryPath,
      env: logger.env,
    });

    expect(await logger.readArgs()).toEqual([
      '-n',
      resolve('bin/../../../..'),
      '--args',
      range,
      refRepositoryPath,
    ]);
  },
);

test.each([
  'base...missing',
  'base....feature',
  'base.....feature',
  'base...feature..base',
  'base..feature...base',
])(
  'packaged terminal helper forwards the invalid %s range to Electron as a branch',
  async (range) => {
    await using logger = await createFakeOpenLogger();

    await execFileAsync(resolve('bin/codiff-app'), [range], {
      cwd: refRepositoryPath,
      env: logger.env,
    });

    expect(await logger.readArgs()).toEqual([
      '-n',
      resolve('bin/../../../..'),
      '--args',
      '--branch',
      range,
      refRepositoryPath,
    ]);
  },
);

test('packaged terminal helper forwards missing branch names to Electron as branches', async () => {
  await using logger = await createFakeOpenLogger();

  await execFileAsync(resolve('bin/codiff-app'), ['definitely-missing-branch'], {
    cwd: refRepositoryPath,
    env: logger.env,
  });

  expect(await logger.readArgs()).toEqual([
    '-n',
    resolve('bin/../../../..'),
    '--args',
    '--branch',
    'definitely-missing-branch',
    refRepositoryPath,
  ]);
});

test('packaged terminal helper forwards hex refs to Electron as commits', async () => {
  await using logger = await createFakeOpenLogger();

  await execFileAsync(resolve('bin/codiff-app'), [refRepositoryShortHash], {
    cwd: refRepositoryPath,
    env: logger.env,
  });

  expect(await logger.readArgs()).toEqual([
    '-n',
    resolve('bin/../../../..'),
    '--args',
    '--commit',
    refRepositoryShortHash,
    refRepositoryPath,
  ]);
});

test('packaged terminal helper forwards relative repository paths as absolute paths', async () => {
  await using logger = await createFakeOpenLogger();
  const repositoryPath = join(logger.directory, 'repo');

  await mkdir(join(repositoryPath, 'sub'), { recursive: true });
  const actualRepositoryPath = await realpath(repositoryPath);

  const runHelper = async (args: ReadonlyArray<string>) => {
    await logger.reset();
    await execFileAsync(resolve('bin/codiff-app'), args, {
      cwd: repositoryPath,
      env: logger.env,
    });
    return logger.readArgs();
  };

  expect(await runHelper(['.'])).toEqual([
    '-n',
    resolve('bin/../../../..'),
    '--args',
    `${actualRepositoryPath}/.`,
  ]);
  expect(await runHelper(['sub'])).toEqual([
    '-n',
    resolve('bin/../../../..'),
    '--args',
    join(actualRepositoryPath, 'sub'),
  ]);
  expect(await runHelper(['-w', '.'])).toEqual([
    '-n',
    resolve('bin/../../../..'),
    '--args',
    '--walkthrough',
    `${actualRepositoryPath}/.`,
  ]);
});

test('packaged terminal helper forwards Codex walkthrough seed options', async () => {
  await using logger = await createFakeOpenLogger();
  const repositoryPath = join(logger.directory, 'repo');
  const contextPath = join(logger.directory, 'seed.json');

  await mkdir(repositoryPath);
  await writeFile(contextPath, '{}');

  await execFileAsync(
    resolve('bin/codiff-app'),
    [
      '-w',
      '--codex-session',
      '019e5e57-e7d6-7392-9ad1-ad959319d2fb',
      '--walkthrough-context',
      contextPath,
      repositoryPath,
    ],
    {
      env: logger.env,
    },
  );

  expect(await logger.readArgs()).toEqual([
    '-n',
    resolve('bin/../../../..'),
    '--args',
    '--codex-session',
    '019e5e57-e7d6-7392-9ad1-ad959319d2fb',
    '--walkthrough-context',
    contextPath,
    '--walkthrough',
    repositoryPath,
  ]);
});

// Windows and Linux packages place the executable next to resources/, so the
// helper lives at <install>/resources/app/bin/codiff-app.
const fakePackagedExecutable = `#!/bin/sh
printf "ELECTRON_RUN_AS_NODE=%s\n" "\${ELECTRON_RUN_AS_NODE:-}" > "$PACKAGED_ARGS_FILE.tmp"
printf "ELECTRON_NO_ATTACH_CONSOLE=%s\n" "\${ELECTRON_NO_ATTACH_CONSOLE:-}" >> "$PACKAGED_ARGS_FILE.tmp"
for arg in "$@"; do
  printf "%s\n" "$arg" >> "$PACKAGED_ARGS_FILE.tmp"
done
mv "$PACKAGED_ARGS_FILE.tmp" "$PACKAGED_ARGS_FILE"
`;

const createPackagedInstall = async (executableName: string, executableScript: string) => {
  const directory = await createTemporaryDirectory('codiff-packaged-app-');
  const binPath = join(directory.path, 'resources', 'app', 'bin');
  const helperPath = join(binPath, 'codiff-app');
  const executablePath = join(directory.path, executableName);
  const argsPath = join(directory.path, 'args.txt');
  const homePath = join(directory.path, 'home');

  await mkdir(binPath, { recursive: true });
  await mkdir(homePath);
  await writeFile(join(binPath, '..', 'package.json'), await readFile(resolve('package.json')));
  await writeFile(helperPath, await readFile(resolve('bin/codiff-app')));
  await chmod(helperPath, 0o755);
  await writeFile(executablePath, executableScript);
  await chmod(executablePath, 0o755);

  const { CODIFF_NODE_COMMAND: _, ...env } = process.env;

  return {
    binPath: await realpath(binPath),
    directory: directory.path,
    env: {
      ...env,
      ELECTRON_NO_ATTACH_CONSOLE: undefined,
      ELECTRON_RUN_AS_NODE: undefined,
      HOME: homePath,
      PACKAGED_ARGS_FILE: argsPath,
    },
    helperPath,
    homePath,
    // The launch is backgrounded, so wait for the fake to finish writing.
    async readArgs() {
      for (let attempt = 0; attempt < 250; attempt++) {
        try {
          return (await readFile(argsPath, 'utf8')).trim().split('\n');
        } catch {
          await new Promise((resolveWait) => setTimeout(resolveWait, 20));
        }
      }
      throw new Error(`Timed out waiting for ${argsPath}.`);
    },
    [Symbol.asyncDispose]: directory[Symbol.asyncDispose],
  };
};

test('the packaged TUI receives the original arguments and working directory', async () => {
  await using install = await createPackagedInstall('codiff', fakePackagedExecutable);
  const binary = join(install.binPath, 'codiff');
  await writeFile(binary, '#!/bin/sh\npwd -P\nprintf "%s\\n" "$@"\n');
  await chmod(binary, 0o755);
  const args = ['--walkthrough-file', 'a b.json', '--commit', 'HEAD'];
  const { stdout } = await execFileAsync(install.helperPath, ['--tui', ...args], {
    cwd: install.directory,
    env: install.env,
  });
  expect(stdout.trimEnd().split('\n')).toEqual([
    await realpath(install.directory),
    '--tui',
    ...args,
  ]);
});

for (const executableName of ['codiff.exe', 'codiff']) {
  test(`packaged terminal helper starts ${executableName} instead of open`, async () => {
    await using install = await createPackagedInstall(executableName, fakePackagedExecutable);
    const repositoryPath = join(install.directory, 'repo');

    await mkdir(repositoryPath);

    await execFileAsync(install.helperPath, ['--commit', 'HEAD', repositoryPath], {
      env: { ...install.env, ELECTRON_NO_ATTACH_CONSOLE: '1', ELECTRON_RUN_AS_NODE: '1' },
    });

    expect(await install.readArgs()).toEqual([
      'ELECTRON_RUN_AS_NODE=',
      'ELECTRON_NO_ATTACH_CONSOLE=',
      '--commit',
      'HEAD',
      repositoryPath,
    ]);
  });

  test(`packaged terminal helper uses ${executableName} as the bundled runtime`, async () => {
    await using install = await createPackagedInstall(executableName, fakePackagedExecutable);

    await execFileAsync(install.helperPath, ['--completions', 'zsh'], { env: install.env });

    expect(await install.readArgs()).toEqual([
      'ELECTRON_RUN_AS_NODE=1',
      'ELECTRON_NO_ATTACH_CONSOLE=',
      join(install.binPath, 'codiff.js'),
      '--completions',
      'zsh',
    ]);
  });
}

test('Antigravity skill opens a packaged walkthrough and waits for the packaged plan result', async () => {
  const executableName = process.platform === 'win32' ? 'codiff.exe' : 'codiff';
  await using install = await createPackagedInstall(executableName, '');
  const executable = join(install.directory, executableName);
  if (process.platform === 'win32') {
    await copyFile(process.execPath, executable);
  } else {
    await unlink(executable);
    await symlink(process.execPath, executable);
  }
  // Stand in for the packaged GUI and complete its blocking handoffs.
  const entry = join(install.directory, 'fake-app.cjs');
  await writeFile(
    entry,
    `
    const fs = require('node:fs');
    if (process.env.CODIFF_AGENT_BACKEND === 'agy') {
      if (process.argv.length !== 1) process.exit(1);
      if (process.env.CODIFF_PLAN_RESULT_FILE) {
        fs.writeFileSync(process.env.CODIFF_PLAN_RESULT_FILE, '{"status":"done"}');
      } else {
        fs.writeFileSync(process.env.CODIFF_WALKTHROUGH_RESULT_FILE, 'ready');
      }
      process.exit(0);
    }
  `,
  );
  const root = resolve(install.binPath, '..');
  for (const dir of ['agy', 'bin', 'config']) {
    await cp(resolve(dir), join(root, dir), { recursive: true });
  }
  await mkdir(join(root, 'electron'));
  for (const file of ['config.cjs', 'config-dir.cjs', 'review-source.cjs', 'update-check.cjs']) {
    await cp(resolve('electron', file), join(root, 'electron', file));
  }
  await mkdir(join(root, 'dist'));
  await writeFile(join(root, 'dist/index.html'), '');
  const launcher = join(root, 'agy/skills/codiff/scripts/open-codiff.mjs');
  for (const [flag, name] of [
    ['--file', 'walkthrough.json'],
    ['--plan', 'plan.md'],
  ]) {
    const file = join(install.directory, name);
    await writeFile(file, '');
    const result = await execFileAsync(process.execPath, [launcher, flag, file], {
      cwd: install.directory,
      env: {
        ...install.env,
        CODIFF_AGENT_BACKEND: undefined,
        CODIFF_COMMAND: undefined,
        NODE_OPTIONS: `--require "${entry}"`,
      },
    });
    if (flag === '--plan') {
      expect(result.stdout).toContain('CODIFF_PLAN_RESULT {"status":"done"}');
    }
  }
});

test('Antigravity resolves walkthrough paths from the invoking skill directory', async () => {
  await using logger = await createFakeCommandLogger('codiff-agy-relative-file-', 'codiff');
  const skill = resolve('agy/skills/codiff');
  const walkthrough = join(await realpath(logger.directory), 'walkthrough.json');
  await writeFile(walkthrough, '{}');
  const repo = relative(skill, refRepositoryPath);
  for (const flags of [[], ['--share']]) {
    await writeFile(logger.env.OPEN_ARGS_FILE, '');
    const options = {
      cwd: skill,
      env: {
        ...logger.env,
        CODIFF_COMMAND: logger.commandPath,
        CODIFF_SHARE_COMMAND: logger.commandPath,
      },
    };
    await expect(
      execFileAsync(
        process.execPath,
        ['scripts/open-codiff.mjs', ...flags, '--file', relative(skill, walkthrough), 'HEAD'],
        options,
      ),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('pass the repository directory'),
    });
    expect(await readFile(logger.env.OPEN_ARGS_FILE, 'utf8')).toBe('');
    await execFileAsync(
      process.execPath,
      ['scripts/open-codiff.mjs', ...flags, '--file', relative(skill, walkthrough), repo],
      options,
    );
    const args = await logger.readArgs();
    expect(args).toContain(walkthrough);
    expect(args.at(-1)).toBe(repo);
  }
});

test('Antigravity plan sharing from the skill directory requires the invoking repository', async () => {
  await using logger = await createFakeCommandLogger('codiff-agy-plan-share-', 'share');
  const planPath = join(logger.directory, 'plan.md');
  await writeFile(planPath, '# Plan');
  const args = ['scripts/open-codiff.mjs', '--plan', planPath, '--share'];
  const options = {
    cwd: resolve('agy/skills/codiff'),
    env: { ...logger.env, CODIFF_SHARE_COMMAND: logger.commandPath },
  };

  await expect(execFileAsync(process.execPath, args, options)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining('pass the repository directory'),
  });
  await expect(logger.readArgs()).rejects.toMatchObject({ code: 'ENOENT' });
  await execFileAsync(process.execPath, [...args, refRepositoryPath], options);
  expect(await logger.readArgs()).toContain(refRepositoryPath);
});

test.skipIf(process.platform === 'win32')(
  'Antigravity reports interrupted desktop and share handoffs',
  async () => {
    await using logger = await createFakeCommandLogger('codiff-agy-interrupted-', 'interrupt');
    await writeFile(logger.commandPath, '#!/bin/sh\nkill -TERM $$\n');
    const plan = join(logger.directory, 'plan.md');
    const walkthrough = join(logger.directory, 'walkthrough.json');
    await writeFile(plan, '# Plan');
    await writeFile(walkthrough, '{}');
    const launcher = resolve('agy/skills/codiff/scripts/open-codiff.mjs');
    const options = {
      cwd: logger.directory,
      env: {
        ...logger.env,
        CODIFF_COMMAND: logger.commandPath,
        CODIFF_SHARE_COMMAND: logger.commandPath,
      },
    };
    for (const args of [
      ['--plan', plan],
      ['--plan', plan, '--share'],
      ['--file', walkthrough],
      ['--file', walkthrough, '--share'],
    ]) {
      await expect(
        execFileAsync(process.execPath, [launcher, ...args], options),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining('SIGTERM'),
      });
    }
  },
);

test('packaged terminal helper launches with a cached update notice', async () => {
  await using install = await createPackagedInstall('codiff', fakePackagedExecutable);
  const configPath = join(install.homePath, '.codiff');

  await mkdir(configPath);
  await writeFile(
    join(configPath, 'update-state.json'),
    JSON.stringify({
      compatible: true,
      lastCheckedAt: new Date().toISOString(),
      latestVersion: '999.0.0',
    }),
  );

  const { stderr } = await execFileAsync(install.helperPath, [install.directory], {
    env: install.env,
  });

  expect(stderr).toContain('-> v999.0.0');
  expect(await install.readArgs()).toEqual([
    'ELECTRON_RUN_AS_NODE=',
    'ELECTRON_NO_ATTACH_CONSOLE=',
    install.directory,
  ]);
});

test('packaged terminal helper checks the plan app PID with tasklist in Git Bash', async () => {
  // The app reports a Windows PID that the MSYS `kill` cannot see.
  const windowsPid = '999999';
  await using install = await createPackagedInstall(
    'codiff.exe',
    `#!/bin/sh
result_file=""
previous=""
for arg in "$@"; do
  if [ "$previous" = "--plan-result-file" ]; then
    result_file="$arg"
  fi
  previous="$arg"
done
printf '{"pid":${windowsPid},"status":"open"}\n' > "$result_file"
sleep 0.2
printf '{"documentChanged":true,"status":"closed"}\n' > "$result_file"
`,
  );
  const fakeBin = join(install.directory, 'fake-bin');
  const repositoryPath = join(install.directory, 'repo');
  const planFile = join(install.directory, 'plan.md');
  const resultFile = join(install.directory, 'result.json');

  await mkdir(fakeBin);
  await mkdir(repositoryPath);
  await writeFile(planFile, '# Plan\n');
  await writeFile(join(fakeBin, 'uname'), '#!/bin/sh\nprintf "MINGW64_NT-10.0-26200\n"\n');
  await writeFile(
    join(fakeBin, 'tasklist'),
    `#!/bin/sh\ncase "$*" in *"PID eq ${windowsPid}"*) printf "codiff.exe ${windowsPid} Console 1 100 K\n" ;; esac\n`,
  );
  await chmod(join(fakeBin, 'uname'), 0o755);
  await chmod(join(fakeBin, 'tasklist'), 0o755);

  const { stdout } = await execFileAsync(
    install.helperPath,
    ['--plan-file', planFile, '--plan-result-file', resultFile, repositoryPath],
    { env: { ...install.env, PATH: `${fakeBin}:${process.env.PATH}` } },
  );

  expect(stdout).toBe('CODIFF_PLAN_RESULT {"documentChanged":true,"status":"closed"}\n');
});

test('packaged terminal helper forwards pre-authored walkthrough files', async () => {
  await using logger = await createFakeOpenLogger();
  const repositoryPath = join(logger.directory, 'repo');
  const walkthroughFile = join(logger.directory, 'walkthrough.json');

  await mkdir(repositoryPath);
  await writeFile(walkthroughFile, '{}');

  await execFileAsync(
    resolve('bin/codiff-app'),
    [
      '-w',
      '--agent',
      'claude',
      '--walkthrough-file',
      walkthroughFile,
      '--claude-session',
      '019e5e57-e7d6-7392-9ad1-ad959319d2fb',
      repositoryPath,
    ],
    {
      env: { ...logger.env, FAKE_WALKTHROUGH_RESULT: 'ready' },
    },
  );

  expect(await logger.readArgs()).toEqual([
    '-n',
    resolve('bin/../../../..'),
    '--args',
    '--claude-session',
    '019e5e57-e7d6-7392-9ad1-ad959319d2fb',
    '--agent',
    'claude',
    '--walkthrough-file',
    walkthroughFile,
    '--walkthrough-result-file',
    expect.stringMatching(/codiff-walkthrough-result\.[^/]+\/result\.txt$/),
    '--walkthrough',
    repositoryPath,
  ]);
});

test('packaged terminal helper fails when the app cannot apply the walkthrough file', async () => {
  await using logger = await createFakeOpenLogger();
  const repositoryPath = join(logger.directory, 'repo');
  const walkthroughFile = join(logger.directory, 'walkthrough.json');

  await mkdir(repositoryPath);
  await writeFile(walkthroughFile, '{}');

  await expect(
    execFileAsync(
      resolve('bin/codiff-app'),
      ['-w', '--walkthrough-file', walkthroughFile, repositoryPath],
      {
        env: {
          ...logger.env,
          FAKE_WALKTHROUGH_RESULT: 'unavailable\nUnresolved hunk ids: README.md:.1.',
          // The app reports after the launcher starts waiting.
          FAKE_WALKTHROUGH_RESULT_DELAY: '0.3',
        },
      },
    ),
  ).rejects.toMatchObject({ code: 1, stderr: 'Unresolved hunk ids: README.md:.1.\n' });
});

test('packaged terminal helper forwards a plan handoff and result file', async () => {
  await using logger = await createFakeOpenLogger();
  const repositoryPath = join(logger.directory, 'repo');
  const planFile = join(logger.directory, 'plan.md');
  const resultFile = join(logger.directory, 'result.json');

  await mkdir(repositoryPath);
  await writeFile(planFile, '# Plan\n');
  await writeFile(resultFile, '{"status":"done"}\n');

  const { stdout } = await execFileAsync(
    resolve('bin/codiff-app'),
    ['--plan-file', planFile, '--plan-result-file', resultFile, repositoryPath],
    {
      env: logger.env,
    },
  );

  expect(await logger.readArgs()).toEqual([
    '-n',
    resolve('bin/../../../..'),
    '--args',
    '--plan-file',
    planFile,
    '--plan-result-file',
    resultFile,
    repositoryPath,
  ]);
  expect(stdout).toBe('CODIFF_PLAN_RESULT {"status":"done"}\n');
});

test('packaged terminal helper waits for an open plan to finish', async () => {
  await using logger = await createFakeOpenLogger();
  const repositoryPath = join(logger.directory, 'repo');
  const planFile = join(logger.directory, 'plan.md');
  const resultFile = join(logger.directory, 'result.json');
  const openPath = join(logger.directory, 'bin', 'open');

  await mkdir(repositoryPath);
  await writeFile(planFile, '# Plan\n');
  await writeFile(
    openPath,
    `#!/bin/sh
result_file=""
previous=""
for arg in "$@"; do
  printf "%s\\n" "$arg" >> "$OPEN_ARGS_FILE"
  if [ "$previous" = "--plan-result-file" ]; then
  result_file="$arg"
  fi
  previous="$arg"
done
(
  sleep 0.05
  printf '{"documentChanged":true,"status":"closed"}\\n' > "$result_file"
) &
app_pid=$!
printf '{"pid":%s,"status":"open"}\\n' "$app_pid" > "$result_file"
`,
  );
  await chmod(openPath, 0o755);

  const { stdout } = await execFileAsync(
    resolve('bin/codiff-app'),
    ['--plan-file', planFile, '--plan-result-file', resultFile, repositoryPath],
    {
      env: logger.env,
    },
  );

  expect(await logger.readArgs()).toEqual([
    '-n',
    resolve('bin/../../../..'),
    '--args',
    '--plan-file',
    planFile,
    '--plan-result-file',
    resultFile,
    repositoryPath,
  ]);
  expect(stdout).toBe('CODIFF_PLAN_RESULT {"documentChanged":true,"status":"closed"}\n');
});

test('Codex skill launcher uses the session cwd as the repository target', async () => {
  await using logger = await createFakeCommandLogger('codiff-skill-launcher-', 'codiff');
  const home = join(logger.directory, 'home');
  const repositoryPath = join(logger.directory, 'repo');
  const sessionDirectory = join(home, '.codex', 'sessions', '2026', '05', '25');
  const sessionId = '019e5e57-e7d6-7392-9ad1-ad959319d2fb';
  const sessionPath = join(sessionDirectory, `rollout-${sessionId}.jsonl`);
  const walkthroughFile = join(logger.directory, 'walkthrough.json');

  await mkdir(repositoryPath, { recursive: true });
  await mkdir(sessionDirectory, { recursive: true });
  await writeFile(walkthroughFile, '{}');
  await writeFile(sessionPath, '');
  await truncate(sessionPath, 17 * 1024 * 1024);
  await appendFile(
    sessionPath,
    `\n${JSON.stringify({
      payload: { cwd: repositoryPath },
      type: 'turn_context',
    })}\n`,
  );

  await execFileAsync(
    process.execPath,
    [resolve('codex/skills/codiff/scripts/open-codiff.mjs'), '--file', walkthroughFile, 'HEAD'],
    {
      cwd: resolve('codex/skills/codiff'),
      env: {
        ...logger.env,
        CODEX_HOME: join(home, '.codex'),
        CODEX_THREAD_ID: sessionId,
        CODIFF_COMMAND: logger.commandPath,
      },
    },
  );

  expect(await logger.readArgs()).toEqual([
    '--app',
    '-w',
    '--agent',
    'codex',
    '--walkthrough-file',
    walkthroughFile,
    '--codex-session',
    sessionId,
    'HEAD',
    repositoryPath,
  ]);
});

test('Codex skill launcher opens a blocking plan handoff', async () => {
  await using logger = await createFakeCommandLogger('codiff-plan-launcher-', 'codiff');
  const repositoryPath = join(logger.directory, 'repo');
  const planFile = join(logger.directory, 'plan.md');

  await mkdir(repositoryPath, { recursive: true });
  await writeFile(planFile, '# Plan\n');

  await execFileAsync(
    process.execPath,
    [resolve('codex/skills/codiff/scripts/open-codiff.mjs'), '--plan', planFile],
    {
      cwd: resolve('codex/skills/codiff'),
      env: {
        ...logger.env,
        CODEX_SESSION_CWD: repositoryPath,
        CODEX_THREAD_ID: '',
        CODIFF_COMMAND: logger.commandPath,
      },
    },
  );

  expect(await logger.readArgs()).toEqual(['--plan', planFile, '--agent', 'codex']);
});

test('Codex skill launcher resolves handled plan comments', async () => {
  await using directory = await createTemporaryDirectory('codiff-plan-comments-');
  const reviewPath = join(directory.path, 'review.json');
  const author = {
    email: 'reviewer@example.com',
    id: 'reviewer@example.com',
    name: 'Reviewer',
  };
  const review = {
    document: {
      id: 'plan:/tmp/plan.md',
      path: '/tmp/plan.md',
      version: 'plan-version',
    },
    threads: ['thread-1', 'thread-2'].map((id) => ({
      anchor: {
        block: {
          fingerprint: `${id}-fingerprint`,
          path: [0],
          text: 'Execute the plan',
          type: 'heading',
        },
        kind: 'block' as const,
        version: 1 as const,
      },
      createdAt: '2026-06-24T00:00:00.000Z',
      createdBy: author,
      id,
      messages: [
        {
          author,
          body: `Handle ${id}.`,
          createdAt: '2026-06-24T00:00:00.000Z',
          id: `${id}-message`,
          updatedAt: '2026-06-24T00:00:00.000Z',
        },
      ],
      status: 'open' as const,
      updatedAt: '2026-06-24T00:00:00.000Z',
    })),
    version: 1 as const,
  } satisfies PlanReview;

  await writeFile(reviewPath, `${JSON.stringify(review)}\n`);
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      resolve('codex/skills/codiff/scripts/open-codiff.mjs'),
      '--resolve-plan-comments',
      reviewPath,
      'thread-1',
      'missing-thread',
    ],
    { cwd: resolve('codex/skills/codiff') },
  );

  expect(stdout).toBe(
    'CODIFF_PLAN_COMMENTS_RESOLVED {"missingIds":["missing-thread"],"resolvedIds":["thread-1"]}\n',
  );
  const savedReview = JSON.parse(await readFile(reviewPath, 'utf8')) as PlanReview;
  expect(savedReview.threads).toEqual([
    expect.objectContaining({
      id: 'thread-1',
      resolution: expect.objectContaining({
        reason: 'agent-handled',
        resolvedAt: expect.any(String),
      }),
      status: 'resolved',
    }),
    review.threads[1],
  ]);
});

test('Codex skill launcher delegates plan shares without opening Electron', async () => {
  await using logger = await createFakeCommandLogger('codiff-plan-share-launcher-', 'share-codiff');
  const repositoryPath = join(logger.directory, 'repo');
  const planFile = join(logger.directory, 'plan.md');
  const sessionId = '019e5e57-e7d6-7392-9ad1-ad959319d2fb';

  await mkdir(repositoryPath, { recursive: true });
  await writeFile(planFile, '# Plan\n');

  await execFileAsync(
    process.execPath,
    [resolve('codex/skills/codiff/scripts/open-codiff.mjs'), '--plan', planFile, '--share'],
    {
      cwd: resolve('codex/skills/codiff'),
      env: {
        ...logger.env,
        CODEX_SESSION_CWD: repositoryPath,
        CODEX_THREAD_ID: sessionId,
        CODIFF_SHARE_COMMAND: logger.commandPath,
      },
    },
  );

  expect(await logger.readArgs()).toEqual([
    '--plan',
    planFile,
    '--agent',
    'codex',
    '--codex-session',
    sessionId,
  ]);
});

test('Codex skill launcher falls back to the source repo when run from the skill directory', async () => {
  await using logger = await createFakeCommandLogger('codiff-skill-launcher-', 'codiff');
  const walkthroughFile = join(logger.directory, 'walkthrough.json');

  await writeFile(walkthroughFile, '{}');

  await execFileAsync(
    process.execPath,
    [resolve('codex/skills/codiff/scripts/open-codiff.mjs'), '--file', walkthroughFile],
    {
      cwd: resolve('codex/skills/codiff'),
      env: {
        ...logger.env,
        CODEX_HOME: join(logger.directory, 'home', '.codex'),
        CODEX_THREAD_ID: '',
        CODIFF_COMMAND: logger.commandPath,
      },
    },
  );

  expect(await logger.readArgs()).toEqual([
    '--app',
    '-w',
    '--agent',
    'codex',
    '--walkthrough-file',
    walkthroughFile,
    resolve('.'),
  ]);
});

test('Codex skill launcher does not override explicit repository targets', async () => {
  await using logger = await createFakeCommandLogger('codiff-skill-launcher-', 'codiff');
  const sessionRepositoryPath = join(logger.directory, 'session-repo');
  const explicitRepositoryPath = join(logger.directory, 'explicit-repo');
  const walkthroughFile = join(logger.directory, 'walkthrough.json');

  await mkdir(sessionRepositoryPath, { recursive: true });
  await mkdir(explicitRepositoryPath, { recursive: true });
  await writeFile(walkthroughFile, '{}');

  await execFileAsync(
    process.execPath,
    [
      resolve('codex/skills/codiff/scripts/open-codiff.mjs'),
      '--file',
      walkthroughFile,
      explicitRepositoryPath,
    ],
    {
      cwd: resolve('codex/skills/codiff'),
      env: {
        ...logger.env,
        CODEX_SESSION_CWD: sessionRepositoryPath,
        CODEX_THREAD_ID: '',
        CODIFF_COMMAND: logger.commandPath,
      },
    },
  );

  expect(await logger.readArgs()).toEqual([
    '--app',
    '-w',
    '--agent',
    'codex',
    '--walkthrough-file',
    walkthroughFile,
    explicitRepositoryPath,
  ]);
});

test('Codex skill launcher delegates share requests without opening Electron', async () => {
  await using logger = await createFakeCommandLogger('codiff-share-launcher-', 'share-codiff');
  const repositoryPath = join(logger.directory, 'repo');
  const walkthroughFile = join(logger.directory, 'walkthrough.json');

  await mkdir(repositoryPath, { recursive: true });
  await writeFile(walkthroughFile, '{}');

  await execFileAsync(
    process.execPath,
    [
      resolve('codex/skills/codiff/scripts/open-codiff.mjs'),
      '--share',
      '--open',
      '--file',
      walkthroughFile,
      'HEAD',
    ],
    {
      cwd: resolve('codex/skills/codiff'),
      env: {
        ...logger.env,
        CODEX_SESSION_CWD: repositoryPath,
        CODEX_THREAD_ID: '',
        CODIFF_SHARE_COMMAND: logger.commandPath,
      },
    },
  );

  expect(await logger.readArgs()).toEqual([
    '--file',
    walkthroughFile,
    '--agent',
    'codex',
    '--open',
    'HEAD',
  ]);
});

test('Claude skill launcher uses the session cwd and forwards --agent claude', async () => {
  await using logger = await createFakeCommandLogger('codiff-claude-launcher-', 'codiff');
  const home = join(logger.directory, 'home');
  const repositoryPath = join(logger.directory, 'repo');
  const sessionId = '019e5e57-e7d6-7392-9ad1-ad959319d2fb';
  const projectDirectory = join(home, '.claude', 'projects', '-tmp-repo');
  const sessionPath = join(projectDirectory, `${sessionId}.jsonl`);
  const walkthroughFile = join(logger.directory, 'walkthrough.json');

  await mkdir(repositoryPath, { recursive: true });
  await mkdir(projectDirectory, { recursive: true });
  await writeFile(walkthroughFile, '{}');
  await writeFile(sessionPath, '');
  await truncate(sessionPath, 17 * 1024 * 1024);
  await appendFile(sessionPath, `\n${JSON.stringify({ cwd: repositoryPath })}\n`);

  await execFileAsync(
    process.execPath,
    [resolve('claude/skills/codiff/scripts/open-codiff.mjs'), '--file', walkthroughFile, 'HEAD'],
    {
      cwd: resolve('claude/skills/codiff'),
      env: {
        ...logger.env,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        CLAUDE_SESSION_ID: sessionId,
        CODIFF_COMMAND: logger.commandPath,
      },
    },
  );

  expect(await logger.readArgs()).toEqual([
    '--app',
    '-w',
    '--agent',
    'claude',
    '--walkthrough-file',
    walkthroughFile,
    '--claude-session',
    sessionId,
    'HEAD',
    repositoryPath,
  ]);
});

test('skill launchers open the walkthrough in Rex when Codiff is set up there', async () => {
  await using logger = await createFakeCommandLogger('codiff-rex-launcher-', 'codiff');
  const repositoryPath = join(logger.directory, 'repo');
  await mkdir(repositoryPath);
  const cwd = await realpath(repositoryPath);
  const walkthroughFile = join(logger.directory, "it's mine.json");
  await writeFile(walkthroughFile, '{}');
  const rexArgs = join(logger.directory, 'rex-args');
  const rex = join(logger.directory, 'rex');
  await writeFile(
    rex,
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(rexArgs)}, args.join('\\n'));
if (process.env.FAKE_REX_STATUS) process.exit(Number(process.env.FAKE_REX_STATUS));
const match = args[4].match(/^target=--walkthrough-result-file (?:'([^']+)'|([^ ]+)) /);
fs.writeFileSync(match[1] || match[2], process.env.FAKE_REX_REPLY || 'ready\\n');
`,
  );
  await chmod(rex, 0o755);
  const open = (args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
    execFileAsync(
      process.execPath,
      [resolve('claude/skills/codiff/scripts/open-codiff.mjs'), '--file', walkthroughFile, ...args],
      {
        cwd,
        env: {
          ...logger.env,
          CLAUDE_CONFIG_DIR: join(logger.directory, 'claude'),
          CODIFF_COMMAND: logger.commandPath,
          CODIFF_REX_PATH: rex,
          REX_BLOCK: 'block:agent',
          ...env,
        },
      },
    );

  const { stdout } = await open(['HEAD']);
  expect(stdout).toContain('Opened the walkthrough in Rex.');
  const rexCall = (await readFile(rexArgs, 'utf8')).trim().split('\n');
  expect(rexCall.slice(0, 4)).toEqual(['do', 'codiff_open', '--timeout', '10s']);
  expect(rexCall[5]).toBe(`cwd=${cwd}`);
  // Rex's action reads the target with a shell's rules.
  const target = rexCall[4].slice('target='.length);
  const { stdout: words } = await execFileAsync('/bin/sh', ['-c', `printf "%s\\n" ${target}`]);
  expect(words.trimEnd().split('\n').slice(2)).toEqual([
    '--agent',
    'claude',
    '--walkthrough-file',
    walkthroughFile,
    'HEAD',
    cwd,
  ]);
  await expect(logger.readArgs()).rejects.toThrow();

  await expect(
    open(['HEAD'], { FAKE_REX_REPLY: 'unavailable\nUnknown hunk ID fixture' }),
  ).rejects.toThrow('Unknown hunk ID fixture');

  // Rex names the directory of its own `rex`.
  await unlink(rexArgs);
  await open(['HEAD'], { CODIFF_REX_PATH: '', REX_BIN_DIR: logger.directory });
  expect(await readFile(rexArgs, 'utf8')).toContain('codiff_open');

  // Without Codiff's action in Rex, the app opens it.
  await open(['HEAD'], { FAKE_REX_STATUS: '1' });
  expect(await logger.readArgs()).toEqual([
    '--app',
    '-w',
    '--agent',
    'claude',
    '--walkthrough-file',
    walkthroughFile,
    'HEAD',
    cwd,
  ]);

  // A GitLab merge request opens in the app, which reviews it.
  await unlink(rexArgs);
  await open(['mr', '12']);
  await expect(readFile(rexArgs)).rejects.toThrow();
  expect((await logger.readArgs()).slice(-3)).toEqual(['mr', '12', cwd]);
  for (const args of [
    ['https://gitlab.example/team/repo/-/merge_requests/12'],
    ['--app', 'HEAD'],
  ]) {
    await open(args);
    await expect(readFile(rexArgs)).rejects.toThrow();
  }
});

test('Pi skill launcher resolves the current session and forwards --agent pi', async () => {
  await using logger = await createFakeCommandLogger('codiff-pi-launcher-', 'codiff');
  const home = join(logger.directory, 'home');
  const repositoryPath = join(logger.directory, 'repo');
  const sessionId = '019e5e57-e7d6-7392-9ad1-ad959319d2fb';
  const sessionDirectory = join(home, '.pi', 'agent', 'sessions', 'encoded-repo');
  const sessionPath = join(sessionDirectory, `2026-06-10_${sessionId}.jsonl`);
  const walkthroughFile = join(logger.directory, 'walkthrough.json');

  await mkdir(repositoryPath, { recursive: true });
  const realRepositoryPath = await realpath(repositoryPath);
  await mkdir(sessionDirectory, { recursive: true });
  await writeFile(walkthroughFile, '{}');
  await writeFile(
    sessionPath,
    `${JSON.stringify({ cwd: realRepositoryPath, id: sessionId, type: 'session' })}\n`,
  );
  await truncate(sessionPath, 17 * 1024 * 1024);

  await execFileAsync(
    process.execPath,
    [resolve('pi/skills/codiff/scripts/open-codiff.mjs'), '--file', walkthroughFile, 'HEAD'],
    {
      cwd: repositoryPath,
      env: {
        ...logger.env,
        CODIFF_COMMAND: logger.commandPath,
        PI_HOME: join(home, '.pi'),
      },
    },
  );

  expect(await logger.readArgs()).toEqual([
    '--app',
    '-w',
    '--agent',
    'pi',
    '--walkthrough-file',
    walkthroughFile,
    '--pi-session',
    sessionId,
    'HEAD',
    realRepositoryPath,
  ]);
});

test('OpenCode skill launcher links the project session from a repository subdirectory', async () => {
  await using logger = await createFakeCommandLogger('codiff-opencode-launcher-', 'codiff');
  const repositoryPath = join(logger.directory, 'repo');
  const workingDirectory = join(repositoryPath, 'nested');
  const walkthroughFile = join(logger.directory, 'walkthrough.json');
  const homePath = join(logger.directory, 'home');
  const openCodePath = join(homePath, '.opencode', 'bin', 'opencode');
  const sessionId = 'ses_121b4816bffebMr9YE52O4870p';

  await mkdir(workingDirectory, { recursive: true });
  await mkdir(join(homePath, '.opencode', 'bin'), { recursive: true });
  const realRepositoryPath = await realpath(repositoryPath);
  const realWorkingDirectory = await realpath(workingDirectory);
  await writeFile(walkthroughFile, '{}');
  await writeFile(
    openCodePath,
    `#!/bin/sh
printf '[{"id":"${sessionId}","directory":"%s"}]\\n' "$OPENCODE_SESSION_DIRECTORY"
`,
  );
  await chmod(openCodePath, 0o755);

  await execFileAsync(
    process.execPath,
    [resolve('opencode/skills/codiff/scripts/open-codiff.mjs'), '--file', walkthroughFile, 'HEAD'],
    {
      cwd: workingDirectory,
      env: {
        ...logger.env,
        CODIFF_COMMAND: logger.commandPath,
        HOME: homePath,
        OPENCODE_SESSION_DIRECTORY: realRepositoryPath,
        PATH: logger.directory,
      },
    },
  );

  expect(await logger.readArgs()).toEqual([
    '--app',
    '-w',
    '--agent',
    'opencode',
    '--walkthrough-file',
    walkthroughFile,
    '--opencode-session',
    sessionId,
    'HEAD',
    realWorkingDirectory,
  ]);
});

test('packaged terminal helper forwards the agent and Claude session to Electron', async () => {
  await using logger = await createFakeOpenLogger();
  const repositoryPath = join(logger.directory, 'repo');
  const sessionId = '019e5e57-e7d6-7392-9ad1-ad959319d2fb';

  await mkdir(repositoryPath);

  await execFileAsync(
    resolve('bin/codiff-app'),
    ['-w', '--agent', 'claude', '--claude-session', sessionId, repositoryPath],
    {
      env: logger.env,
    },
  );

  expect(await logger.readArgs()).toEqual([
    '-n',
    resolve('bin/../../../..'),
    '--args',
    '--claude-session',
    sessionId,
    '--agent',
    'claude',
    '--walkthrough',
    repositoryPath,
  ]);
});

test('packaged terminal helper forwards the Antigravity session to Electron', async () => {
  await using logger = await createFakeOpenLogger();
  const repositoryPath = join(logger.directory, 'repo');
  const sessionId = '1e807545-aa93-4558-bb39-4014af89e368';

  await mkdir(repositoryPath);

  await execFileAsync(
    resolve('bin/codiff-app'),
    ['-w', '--agent', 'agy', '--agy-session', sessionId, repositoryPath],
    {
      env: {
        ...logger.env,
        ANTIGRAVITY_APP_DATA_DIR: join(logger.directory, 'custom data'),
        CODIFF_AGY_PATH: 'custom tools/agy',
      },
    },
  );

  expect(await logger.readArgs()).toEqual([
    '-n',
    resolve('bin/../../../..'),
    '--args',
    '--agy-executable-path',
    join(process.cwd(), 'custom tools/agy'),
    '--agy-data-dir',
    join(logger.directory, 'custom data'),
    '--agy-session',
    sessionId,
    '--agent',
    'agy',
    '--walkthrough',
    repositoryPath,
  ]);
});

test.each(['1e807545-aa93-4558-bb39-4014af89e368', 'not-a-uuid'])(
  'Antigravity only attaches a valid invoking conversation (%s)',
  async (id) => {
    await using logger = await createFakeCommandLogger('codiff-agy-launcher-env-', 'codiff');
    const homePath = join(logger.directory, 'home');
    const repoPath = join(logger.directory, 'repo');
    const nestedDir = join(repoPath, 'packages', 'sub');
    const walkthroughFile = join(logger.directory, 'walkthrough.json');
    const cachedSessionId = '3f6cdf00-947a-4f81-9f8f-c61d98129780';

    await mkdir(nestedDir, { recursive: true });
    await mkdir(join(homePath, '.gemini', 'antigravity-cli', 'cache'), { recursive: true });
    await writeFile(walkthroughFile, '{}\n');
    await writeFile(
      join(homePath, '.gemini', 'antigravity-cli', 'cache', 'last_conversations.json'),
      JSON.stringify({ [homePath]: cachedSessionId, [repoPath]: cachedSessionId }),
    );

    await execFileAsync(
      process.execPath,
      [
        resolve('agy/skills/codiff/scripts/open-codiff.mjs'),
        '--file',
        walkthroughFile,
        'HEAD',
        homePath,
      ],
      {
        cwd: nestedDir,
        env: {
          ...logger.env,
          ANTIGRAVITY_CONVERSATION_ID: id,
          CODIFF_COMMAND: logger.commandPath,
          HOME: homePath,
        },
      },
    );
    expect(await logger.readArgs()).toEqual([
      '--app',
      '-w',
      '--agent',
      'agy',
      '--walkthrough-file',
      walkthroughFile,
      ...(id !== 'not-a-uuid' ? ['--agy-session', id] : []),
      'HEAD',
      homePath,
    ]);
  },
);

test('packaged terminal helper forwards the OpenCode session to Electron', async () => {
  await using logger = await createFakeOpenLogger();
  const repositoryPath = join(logger.directory, 'repo');
  const sessionId = 'ses_121b4816bffebMr9YE52O4870p';

  await mkdir(repositoryPath);

  await execFileAsync(
    resolve('bin/codiff-app'),
    ['-w', '--agent', 'opencode', '--opencode-session', sessionId, repositoryPath],
    {
      env: logger.env,
    },
  );

  expect(await logger.readArgs()).toEqual([
    '-n',
    resolve('bin/../../../..'),
    '--args',
    '--opencode-session',
    sessionId,
    '--agent',
    'opencode',
    '--walkthrough',
    repositoryPath,
  ]);
});

test('packaged terminal helper runs --share through the bundled Node entry point', async () => {
  await using logger = await createFakeCommandLogger('codiff-packaged-share-', 'runtime');

  await execFileAsync(resolve('bin/codiff-app'), ['--share', 'HEAD'], {
    env: {
      ...logger.env,
      CODIFF_NODE_COMMAND: logger.commandPath,
    },
  });

  expect(await logger.readArgs()).toEqual([resolve('bin/codiff.js'), '--share', 'HEAD']);
});

test('parseArguments recognizes --help and -h flags', () => {
  expect(parseArguments(['--help']).help).toBe(true);
  expect(parseArguments(['-h']).help).toBe(true);
});

test('parseArguments recognizes --version and -v flags', () => {
  expect(parseArguments(['--version']).version).toBe(true);
  expect(parseArguments(['-v']).version).toBe(true);
});

test('parseArguments defaults help and version to false', () => {
  const result = parseArguments([]);
  expect(result.help).toBe(false);
  expect(result.version).toBe(false);
});

test('formatHelpText includes version and all flags', () => {
  const text = formatHelpText('1.2.3');
  expect(text).toContain('codiff v1.2.3');
  expect(text).toContain('Usage:');
  expect(text).toContain('--help');
  expect(text).toContain('--version');
  expect(text).toContain('--commit');
  expect(text).toContain('--codex-session');
  expect(text).toContain('--opencode-session');
  expect(text).toContain('--plan');
  expect(text).toContain('--share');
  expect(text).toContain('--walkthrough');
  expect(text).toContain('--walkthrough-context');
  expect(text).toContain('-h');
  expect(text).toContain('-v');
  expect(text).toContain('-w');
  expect(text).toContain('codiff --share');
  expect(text).toContain('codiff --share HEAD');
  expect(text).toContain('codiff pr owner:feature');
});

test('formatHelpText styles titles and descriptions', () => {
  const text = formatHelpText('1.2.3');

  expect(text).toContain('\u001b[1;34mUsage:\u001b[0m');
  expect(text).toContain('\u001b[1;34mOptions:\u001b[0m');
  expect(text).toContain('\u001b[1;34mExamples:\u001b[0m');
  expect(text).toContain('  --help, -h');
  expect(text).not.toContain('\u001b[1;34m--help, -h\u001b[0m');
  expect(text).toContain('\u001b[90mShow this help message and exit.\u001b[0m');
  expect(text).toContain('  codiff -w');
  expect(text).not.toContain('\u001b[1;34mcodiff -w\u001b[0m');
  expect(text).toContain('\u001b[90mWalk through local changes, or HEAD when clean.\u001b[0m');
});

test('codiff-app prints help text and exits 0', async () => {
  const { stdout } = await execFileAsync(resolve('bin/codiff-app'), ['--help'], {
    encoding: 'utf8',
  });
  expect(stdout).toContain('codiff v');
  expect(stdout).toContain('Usage:');
  expect(stdout).toContain('--help');
  expect(stdout).toContain('--agy-session <id>');
  expect(stdout).toContain('--opencode-session <id>');
  expect(stdout).not.toContain('--agent <codex|claude|opencode|pi|agy>Override');
  expect(stdout).toContain('\u001b[1;34mUsage:\u001b[0m');
  expect(stdout).toContain('\u001b[90mShow this help message and exit.\u001b[0m');
});

test('codiff-app prints version and exits 0', async () => {
  const { stdout } = await execFileAsync(resolve('bin/codiff-app'), ['--version'], {
    encoding: 'utf8',
  });
  expect(stdout).toMatch(/^codiff v\d+\.\d+\.\d+\n$/);
});

test('codiff --walkthrough-guide prints the guide and embedded schema, then exits 0', async () => {
  const { stdout } = await execFileAsync(
    process.execPath,
    ['bin/codiff.js', '--walkthrough-guide'],
    {
      cwd: resolve('.'),
      encoding: 'utf8',
    },
  );

  // The authoring prose...
  expect(stdout).toContain('Narrative walkthrough — authoring guide');
  expect(stdout).toContain('chapters');
  expect(stdout).toContain('support');
  // ...followed by the live JSON schema, embedded as a fenced block.
  expect(stdout).toContain('```json');
  expect(stdout).toContain('"chapters"');
  expect(stdout).toContain('"hunkId"');
  expect(stdout).toContain('"const": 4');
});

test('parseArguments reads base...target and base..target as a range', async () => {
  await withCwd(refRepositoryPath, () => {
    expect(parseArguments(['-w', 'base...target'])).toMatchObject({
      range: { base: 'base', head: 'target', symmetric: true },
      requestedPath: refRepositoryPath,
    });
    expect(parseArguments(['base..target'])).toMatchObject({
      range: { base: 'base', head: 'target', symmetric: false },
    });
    // Unresolved refs fall back instead of being silently read as a range.
    expect(parseArguments(['nope...nada']).range).toBeUndefined();
  });
});
