import { execFile } from 'node:child_process';
import { chmod, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vite-plus/test';
import { getGitTestEnvironment } from '../../core/__tests__/helpers/git.ts';
import {
  createTemporaryDirectory,
  createTemporaryEnvironment,
} from '../../core/__tests__/helpers/resources.ts';

const require = createRequire(import.meta.url);
const { findMatchingWindowIdentity, getWindowIdentity, getWindowIdentityForRepositoryState } =
  require('../window-identity.cjs') as {
    findMatchingWindowIdentity: (
      identity: { key: string } | null,
      existingIdentities: ReadonlyMap<number, { key: string } | null>,
    ) => number | null;
    getWindowIdentity: typeof import('../window-identity.cjs').getWindowIdentity;
    getWindowIdentityForRepositoryState: typeof import('../window-identity.cjs').getWindowIdentityForRepositoryState;
  };

const execFileAsync = promisify(execFile);

const git = async (repo: string, args: ReadonlyArray<string>) => {
  const result = await execFileAsync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: getGitTestEnvironment(),
  });
  return result.stdout.trim();
};

const initRepository = async (path: string) => {
  await git(path, ['init']);
  await git(path, ['commit', '--allow-empty', '-m', 'initial']);
};

test(
  'plan window identities do not invoke Git outside repositories',
  { concurrent: false },
  async () => {
    await using directory = await createTemporaryDirectory('codiff-plan-window-identity-');
    const fakeBin = join(directory.path, 'bin');
    const gitMarker = join(directory.path, 'git-invoked');
    const planFile = join(directory.path, 'plan.md');
    await using _environment = createTemporaryEnvironment({
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
    });

    await mkdir(fakeBin);
    await writeFile(join(fakeBin, 'git'), `#!/bin/sh\nprintf invoked > "${gitMarker}"\nexit 99\n`);
    await chmod(join(fakeBin, 'git'), 0o755);
    await writeFile(planFile, '# Plan\n');
    const realDirectory = await realpath(directory.path);
    const realPlanFile = await realpath(planFile);

    expect(
      await getWindowIdentity(directory.path, {
        planFile,
        planResultFile: join(directory.path, 'result.json'),
      }),
    ).toMatchObject({
      repositoryRoot: realDirectory,
      sourceKey: `plan:${realPlanFile}`,
    });
    expect(await readFile(gitMarker, 'utf8').catch(() => null)).toBeNull();
  },
);

test('desktop plan shares use the invoking repository identity for an external plan file', async () => {
  const { readGitIdentity } = require('../git-state.cjs') as typeof import('../git-state.cjs');
  const { resolvePlanShareTarget } =
    require('../walkthrough-sharing.cjs') as typeof import('../walkthrough-sharing.cjs');
  await using repo = await createTemporaryDirectory('codiff-plan-repo-');
  await using docs = await createTemporaryDirectory('codiff-plan-files-');
  await initRepository(repo.path);
  await git(repo.path, ['config', 'user.email', 'reviewer@cloudflare.com']);
  const planFile = join(docs.path, 'plan.md');
  await writeFile(planFile, '# Plan');
  const identity = (await getWindowIdentity(repo.path, { planFile }))!;
  expect(identity.planDirectory).toBe(await realpath(docs.path));
  expect(resolvePlanShareTarget(await readGitIdentity(identity.repositoryRoot))).toMatchObject({
    internal: true,
    serviceUrl: 'https://codiff.cloudflare.dev',
  });
});

test('a range handoff matches the loaded review and distinguishes two-dot and three-dot ranges', async () => {
  await using repo = await createTemporaryDirectory('codiff-range-window-');
  await initRepository(repo.path);
  await git(repo.path, ['commit', '--allow-empty', '-m', 'next']);
  const source = { base: 'HEAD~1', head: 'HEAD', symmetric: false, type: 'range' as const };
  const { readRepositoryState } = require('../git-state.cjs') as typeof import('../git-state.cjs');
  const loaded = getWindowIdentityForRepositoryState(await readRepositoryState(repo.path, source))!;
  const windows = new Map([[42, loaded]]);
  expect(findMatchingWindowIdentity(await getWindowIdentity(repo.path, { source }), windows)).toBe(
    42,
  );
  expect(
    findMatchingWindowIdentity(
      await getWindowIdentity(repo.path, { source: { ...source, symmetric: true } }),
      windows,
    ),
  ).toBeNull();
  await git(repo.path, ['commit', '--allow-empty', '-m', 'advance the range']);
  expect(
    findMatchingWindowIdentity(await getWindowIdentity(repo.path, { source }), windows),
  ).toBeNull();
});

test.each([true, false])(
  'range handoffs follow the compared commits (symmetric=%s)',
  async (symmetric) => {
    const { getReviewHandoffKey } =
      require('../window-identity.cjs') as typeof import('../window-identity.cjs');
    const { getAgent, getReviewHandoffOptions } =
      require('../agent.cjs') as typeof import('../agent.cjs');
    const { readRepositoryState } =
      require('../git-state.cjs') as typeof import('../git-state.cjs');
    await using repo = await createTemporaryDirectory('codiff-moving-range-');
    await initRepository(repo.path);
    await git(repo.path, ['commit', '--allow-empty', '-m', 'second']);
    const source = { base: 'HEAD~1', head: 'HEAD', symmetric, type: 'range' as const };
    const identity = await getWindowIdentity(repo.path, { source });
    const key = getReviewHandoffKey(identity);
    const keys = { file: Promise.resolve(key), session: Promise.resolve(key) };
    const options = {
      agySessionId: 'session',
      walkthroughFile: '/walkthrough.json',
      repositoryPathProvided: true,
      walkthrough: true,
    };
    await git(repo.path, ['commit', '--allow-empty', '-m', 'third']);
    const original = await readRepositoryState(repo.path, identity?.range);
    const agent = getAgent('agy');
    expect(await getReviewHandoffOptions(agent, options, keys, original)).toEqual(options);
    const moved = await getReviewHandoffOptions(
      agent,
      options,
      keys,
      await readRepositoryState(repo.path, source),
    );
    expect(moved?.agySessionId).toBeUndefined();
    expect(moved?.walkthroughFile).toBeUndefined();
  },
);

test('working-tree handoffs follow a branch through edits and commits, and distinguish detached commits', async () => {
  const { getReviewHandoffKey } =
    require('../window-identity.cjs') as typeof import('../window-identity.cjs');
  const { getAgent, getReviewHandoffOptions } =
    require('../agent.cjs') as typeof import('../agent.cjs');
  await using repo = await createTemporaryDirectory('codiff-working-tree-handoff-');
  await initRepository(repo.path);
  await git(repo.path, ['checkout', '-b', 'feature-a']);
  const identity = await getWindowIdentity(repo.path);
  const keys = { session: Promise.resolve(getReviewHandoffKey(identity)) };
  const options = { agySessionId: 'session-a', walkthrough: false, repositoryPathProvided: true };
  const state = { branch: 'feature-a', root: repo.path, source: { type: 'working-tree' as const } };
  const agent = getAgent('agy');
  await writeFile(join(repo.path, 'local.txt'), 'change');
  await git(repo.path, ['commit', '--allow-empty', '-m', 'next']);
  expect((await getReviewHandoffOptions(agent, options, keys, state))?.agySessionId).toBe(
    'session-a',
  );
  await git(repo.path, ['checkout', '-b', 'feature-b']);
  expect(
    (await getReviewHandoffOptions(agent, options, keys, { ...state, branch: 'feature-b' }))
      ?.agySessionId,
  ).toBeUndefined();

  await git(repo.path, ['checkout', '--detach', 'HEAD']);
  const detached = { session: Promise.resolve(getReviewHandoffKey(identity)) };
  expect(
    (await getReviewHandoffOptions(agent, options, detached, { ...state, branch: null }))
      ?.agySessionId,
  ).toBe('session-a');
  await git(repo.path, ['checkout', '--detach', 'HEAD~1']);
  expect(
    (await getReviewHandoffOptions(agent, options, detached, { ...state, branch: null }))
      ?.agySessionId,
  ).toBeUndefined();
});

test('window identities match working-tree launches inside the same repository', async () => {
  await using directory = await createTemporaryDirectory('codiff-window-identity-');
  await initRepository(directory.path);

  const nestedPath = join(directory.path, 'src');
  await mkdir(nestedPath);

  expect((await getWindowIdentity(nestedPath))?.key).toBe(
    (await getWindowIdentity(directory.path))?.key,
  );
});

test('window identities resolve commit refs to the same commit sha', async () => {
  await using directory = await createTemporaryDirectory('codiff-window-identity-');
  await initRepository(directory.path);

  const head = await git(directory.path, ['rev-parse', 'HEAD']);

  expect(
    (
      await getWindowIdentity(directory.path, {
        source: { ref: 'HEAD', type: 'commit' },
      })
    )?.sourceKey,
  ).toBe(`commit:${head}`);
  expect(
    (
      await getWindowIdentity(directory.path, {
        source: { ref: head.slice(0, 8), type: 'commit' },
      })
    )?.key,
  ).toBe(
    (
      await getWindowIdentity(directory.path, {
        source: { ref: 'HEAD', type: 'commit' },
      })
    )?.key,
  );
});

test(
  'resolved repository states build identities without invoking Git',
  { concurrent: false },
  async () => {
    await using repository = await createTemporaryDirectory('codiff-window-identity-');
    await initRepository(repository.path);
    await using fakeBin = await createTemporaryDirectory('codiff-resolved-window-identity-');
    const gitMarker = join(fakeBin.path, 'git-invoked');
    await using _environment = createTemporaryEnvironment({
      PATH: `${fakeBin.path}:${process.env.PATH ?? ''}`,
    });

    const head = await git(repository.path, ['rev-parse', 'HEAD']);
    await writeFile(
      join(fakeBin.path, 'git'),
      `#!/bin/sh\nprintf invoked > "${gitMarker}"\nexit 99\n`,
    );
    await chmod(join(fakeBin.path, 'git'), 0o755);

    expect(
      getWindowIdentityForRepositoryState({
        root: repository.path,
        source: { ref: head, type: 'commit' },
      }),
    ).toMatchObject({
      repositoryRoot: await realpath(repository.path),
      sourceKey: `commit:${head}`,
    });
    expect(await readFile(gitMarker, 'utf8').catch(() => null)).toBeNull();
  },
);

test('implicit walkthrough identities use HEAD only when the working tree is clean', async () => {
  await using directory = await createTemporaryDirectory('codiff-window-identity-');
  await initRepository(directory.path);

  const headIdentity = await getWindowIdentity(directory.path, {
    source: { ref: 'HEAD', type: 'commit' },
  });
  expect((await getWindowIdentity(directory.path, { walkthrough: true }))?.key).toBe(
    headIdentity?.key,
  );

  await writeFile(join(directory.path, 'local.txt'), 'change\n');
  expect((await getWindowIdentity(directory.path, { walkthrough: true }))?.sourceKey).toBe(
    'working-tree',
  );

  await rm(join(directory.path, 'local.txt'));
  expect(
    (
      await getWindowIdentity(directory.path, {
        walkthrough: true,
        walkthroughFile: '/tmp/walkthrough.json',
      })
    )?.sourceKey,
  ).toBe('working-tree');
});

test('window identities distinguish branch history launches', async () => {
  await using directory = await createTemporaryDirectory('codiff-window-identity-');
  await initRepository(directory.path);

  await git(directory.path, ['checkout', '-b', 'feature']);
  const head = (await git(directory.path, ['rev-parse', 'HEAD'])).trim().toLowerCase();

  expect(
    (
      await getWindowIdentity(directory.path, {
        source: { ref: 'feature', type: 'branch' },
      })
    )?.sourceKey,
  ).toBe(`branch-diff:feature:${head}:${head}`);

  await git(directory.path, ['commit', '--allow-empty', '-m', 'feature update']);
  const nextHead = (await git(directory.path, ['rev-parse', 'HEAD'])).trim().toLowerCase();

  expect(
    (
      await getWindowIdentity(directory.path, {
        source: { baseRef: head, headRef: nextHead, ref: 'feature', type: 'branch-diff' },
      })
    )?.sourceKey,
  ).toBe(`branch-diff:feature:${head}:${nextHead}`);
});

test('window identities normalize GitHub pull request sources', async () => {
  await using directory = await createTemporaryDirectory('codiff-window-identity-');
  await initRepository(directory.path);

  expect(
    (
      await getWindowIdentity(directory.path, {
        source: {
          type: 'pull-request',
          url: 'https://github.com/NKZW-Tech/Codiff/pull/8',
        },
      })
    )?.sourceKey,
  ).toBe('pull-request:nkzw-tech/codiff#8');
  expect(
    (
      await getWindowIdentity(directory.path, {
        source: {
          number: 8,
          owner: 'nkzw-tech',
          repo: 'codiff',
          type: 'pull-request',
          url: 'https://github.com/nkzw-tech/codiff/pull/8',
        },
      })
    )?.key,
  ).toBe(
    (
      await getWindowIdentity(directory.path, {
        source: {
          type: 'pull-request',
          url: 'https://github.com/NKZW-Tech/Codiff/pull/8',
        },
      })
    )?.key,
  );
});

test('window identities normalize pull request URLs copied from a review tab', async () => {
  await using directory = await createTemporaryDirectory('codiff-window-identity-');
  await initRepository(directory.path);

  expect(
    (
      await getWindowIdentity(directory.path, {
        source: {
          type: 'pull-request',
          url: 'https://github.com/NKZW-Tech/Codiff/pull/8/changes#r4821',
        },
      })
    )?.sourceKey,
  ).toBe('pull-request:nkzw-tech/codiff#8');
  expect(
    (
      await getWindowIdentity(directory.path, {
        source: {
          type: 'pull-request',
          url: 'https://gitlab.example.com/group/subgroup/project/-/merge_requests/8/diffs',
        },
      })
    )?.sourceKey,
  ).toBe('pull-request:gitlab:gitlab.example.com/group/subgroup/project#8');
});

test('window identities normalize GitLab merge request sources', async () => {
  await using directory = await createTemporaryDirectory('codiff-window-identity-');
  await initRepository(directory.path);

  expect(
    (
      await getWindowIdentity(directory.path, {
        source: {
          type: 'pull-request',
          url: 'https://gitlab.example.com/group/subgroup/project/-/merge_requests/8',
        },
      })
    )?.sourceKey,
  ).toBe('pull-request:gitlab:gitlab.example.com/group/subgroup/project#8');
});

test('window identity matching requires exact identity matches', () => {
  expect(
    findMatchingWindowIdentity(
      { key: 'repo-a\0working-tree' },
      new Map([
        [1, { key: 'repo-a\0commit:abc' }],
        [2, { key: 'repo-a\0working-tree' }],
      ]),
    ),
  ).toBe(2);
  expect(
    findMatchingWindowIdentity(
      { key: 'repo-a\0pull-request:nkzw-tech/codiff#9' },
      new Map([[1, { key: 'repo-a\0pull-request:nkzw-tech/codiff#8' }]]),
    ),
  ).toBeNull();
  expect(findMatchingWindowIdentity(null, new Map([[1, { key: 'repo-a\0working-tree' }]]))).toBe(
    null,
  );
});
