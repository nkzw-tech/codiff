// @ts-check

const { execFileSync } = require('node:child_process');
const { realpathSync } = require('node:fs');
const { dirname, resolve } = require('node:path');
const { resolveRangeRefs } = require('./git-state/commit.cjs');
const { parseReviewUrl } = require('./review-source.cjs');

/**
 * @typedef {import('../core/types.ts').ReviewSource} ReviewSource
 * @typedef {import('../core/types.ts').CodiffLaunchOptions} CodiffLaunchOptions
 * @typedef {{key: string; repositoryRoot: string; sourceKey: string; planDirectory?: string}} WindowIdentity
 * @typedef {{number: number; owner: string; repo: string}} ParsedPullRequest
 */

/** @param {string} path */
const getRealPath = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/** @param {string} repositoryPath */
const resolveRepositoryRoot = (repositoryPath) => {
  const resolvedPath = resolve(repositoryPath);

  try {
    return getRealPath(
      execFileSync('git', ['-C', resolvedPath, 'rev-parse', '--show-toplevel'], {
        encoding: 'utf8',
      }).trim(),
    );
  } catch {
    return getRealPath(resolvedPath);
  }
};

/** @param {string} repositoryRoot @param {string} ref */
const resolveCommitRef = (repositoryRoot, ref) => {
  try {
    return execFileSync('git', ['-C', repositoryRoot, 'rev-parse', '--verify', `${ref}^{commit}`], {
      encoding: 'utf8',
    })
      .trim()
      .toLowerCase();
  } catch {
    return null;
  }
};

/** @param {string} repositoryRoot */
const hasWorkingTreeChanges = (repositoryRoot) => {
  try {
    return Boolean(
      execFileSync(
        'git',
        ['-C', repositoryRoot, 'status', '--porcelain=v1', '-z', '--untracked-files=normal'],
        { encoding: 'utf8' },
      ),
    );
  } catch {
    return false;
  }
};

/** @param {string} repositoryRoot @param {string} baseRef @param {string} headRef */
const resolveMergeBase = (repositoryRoot, baseRef, headRef) => {
  try {
    return execFileSync('git', ['-C', repositoryRoot, 'merge-base', baseRef, headRef], {
      encoding: 'utf8',
    })
      .trim()
      .toLowerCase();
  } catch {
    return null;
  }
};

/** @param {Extract<ReviewSource, {type: 'pull-request'}>} source */
const getPullRequestSourceKey = (source) => {
  const review = parseReviewUrl(source.url);
  if (review?.provider === 'gitlab') {
    return `pull-request:gitlab:${review.host}/${review.projectPath.toLowerCase()}#${
      review.number
    }`;
  }
  const pullRequest =
    source.owner && source.repo && source.number
      ? {
          number: source.number,
          owner: source.owner,
          repo: source.repo,
        }
      : review?.provider === 'github'
        ? /** @type {ParsedPullRequest} */ ({
            number: review.number,
            owner: review.owner,
            repo: review.repo,
          })
        : null;

  return pullRequest
    ? `pull-request:${pullRequest.owner.toLowerCase()}/${pullRequest.repo.toLowerCase()}#${
        pullRequest.number
      }`
    : null;
};

/** @param {string} repositoryRoot @param {ReviewSource} [source] */
const getSourceKey = (repositoryRoot, source = { type: 'working-tree' }) => {
  if (source.type === 'range' || source.type === 'working-tree') {
    return getResolvedSourceKey(source);
  }

  if (source.type === 'commit') {
    const commit = resolveCommitRef(repositoryRoot, source.ref);
    return commit ? `commit:${commit}` : null;
  }

  if (source.type === 'branch') {
    const head = resolveCommitRef(repositoryRoot, 'HEAD');
    const target = resolveCommitRef(repositoryRoot, source.ref);
    const nextBase = target && head ? resolveMergeBase(repositoryRoot, target, head) : null;
    return nextBase && head ? `branch-diff:${source.ref}:${nextBase}:${head}` : null;
  }

  if (source.type === 'branch-diff') {
    const base = resolveCommitRef(repositoryRoot, source.baseRef);
    const head = resolveCommitRef(repositoryRoot, source.headRef);
    return base && head ? `branch-diff:${source.ref}:${base}:${head}` : null;
  }

  if (source.type === 'branch-working-tree') {
    if (
      typeof source.baseRef === 'string' &&
      typeof source.headRef === 'string' &&
      source.baseRef &&
      source.headRef
    ) {
      const base = resolveCommitRef(repositoryRoot, source.baseRef);
      const head = resolveCommitRef(repositoryRoot, source.headRef);
      return base && head ? `branch-working-tree:${source.ref}:${base}:${head}` : null;
    }

    const head = resolveCommitRef(repositoryRoot, 'HEAD');
    const target = resolveCommitRef(repositoryRoot, source.ref);
    const nextBase = target && head ? resolveMergeBase(repositoryRoot, target, head) : null;
    return nextBase && head ? `branch-working-tree:${source.ref}:${nextBase}:${head}` : null;
  }

  if (source.type === 'pull-request') {
    return getPullRequestSourceKey(source);
  }

  return null;
};

/** @param {ReviewSource} source */
const getResolvedSourceKey = (source) => {
  if (source.type === 'range') {
    return `range:${JSON.stringify([source.base, source.head, source.symmetric])}`;
  }
  if (source.type === 'working-tree') {
    return 'working-tree';
  }
  if (source.type === 'commit') {
    return `commit:${source.ref.toLowerCase()}`;
  }
  if (source.type === 'branch-diff') {
    return `branch-diff:${source.ref}:${source.baseRef.toLowerCase()}:${source.headRef.toLowerCase()}`;
  }
  if (source.type === 'branch-working-tree' && source.baseRef && source.headRef) {
    return `branch-working-tree:${source.ref}:${source.baseRef.toLowerCase()}:${source.headRef.toLowerCase()}`;
  }
  if (source.type === 'pull-request') {
    return getPullRequestSourceKey(source);
  }
  return null;
};

/** @param {string} repositoryPath @param {Partial<CodiffLaunchOptions>} [launchOptions] */
const getWindowIdentity = (repositoryPath, launchOptions = {}) => {
  if (launchOptions.planFile) {
    const planPath = getRealPath(launchOptions.planFile);
    const resultPath = launchOptions.planResultFile
      ? getRealPath(launchOptions.planResultFile)
      : 'standalone';
    return {
      key: `plan:${planPath}\0${resultPath}`,
      planDirectory: dirname(planPath),
      repositoryRoot: getRealPath(repositoryPath),
      sourceKey: `plan:${planPath}`,
    };
  }
  const repositoryRoot = resolveRepositoryRoot(repositoryPath);
  const implicitWalkthroughHead =
    launchOptions.walkthrough &&
    !launchOptions.walkthroughFile &&
    !launchOptions.source &&
    !hasWorkingTreeChanges(repositoryRoot)
      ? resolveCommitRef(repositoryRoot, 'HEAD')
      : null;
  const sourceKey = implicitWalkthroughHead
    ? `commit:${implicitWalkthroughHead}`
    : getSourceKey(repositoryRoot, launchOptions.source);
  return sourceKey
    ? {
        key: `${repositoryRoot}\0${sourceKey}`,
        repositoryRoot,
        sourceKey,
      }
    : null;
};

/** @param {string} repositoryPath @param {ReviewSource} source */
const getWindowIdentityForSource = (repositoryPath, source) =>
  getWindowIdentity(repositoryPath, { source });

/** @param {{root: string; source: ReviewSource}} state */
const getWindowIdentityForRepositoryState = (state) => {
  const repositoryRoot = getRealPath(state.root);
  const sourceKey = getResolvedSourceKey(state.source);
  return sourceKey
    ? {
        key: `${repositoryRoot}\0${sourceKey}`,
        repositoryRoot,
        sourceKey,
      }
    : null;
};

/**
 * Working-tree windows survive checkouts. Bind review material to the branch
 * it came from, or to the commit when HEAD is detached.
 * @param {WindowIdentity | null} identity
 * @param {string | null} [branch] Branch captured when the review was read.
 * @param {import('../core/types.ts').RepositoryState['resolvedRange']} [range]
 */
const getReviewHandoffKey = (identity, branch, range) => {
  if (!identity) return undefined;
  if (identity.sourceKey.startsWith('range:')) {
    return range ? `${identity.key}\0${range.oldRef}..${range.newRef}` : undefined;
  }
  if (
    identity.sourceKey !== 'working-tree' &&
    !identity.sourceKey.startsWith('branch-working-tree:')
  ) {
    return identity.key;
  }
  if (branch === undefined) {
    try {
      branch = execFileSync(
        'git',
        ['-C', identity.repositoryRoot, 'symbolic-ref', '--short', 'HEAD'],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      ).trim();
    } catch {
      branch = null;
    }
  }
  if (branch) return `${identity.key}\0branch:${branch}`;
  const head = resolveCommitRef(identity.repositoryRoot, 'HEAD');
  return head ? `${identity.key}\0detached:${head}` : undefined;
};

/**
 * @param {WindowIdentity | null} identity
 * @param {ReadonlyMap<number, WindowIdentity | null>} existingIdentities
 */
const findMatchingWindowIdentity = (identity, existingIdentities) => {
  if (!identity) {
    return null;
  }

  for (const [id, existingIdentity] of existingIdentities) {
    if (existingIdentity?.key === identity.key) {
      return id;
    }
  }

  return null;
};

// A session-only launch reuses the window without loading a repository snapshot.
/** @param {WindowIdentity | null} identity @param {ReviewSource} [source] */
const getLaunchReviewHandoffKey = async (identity, source) => {
  const range =
    identity && source?.type === 'range'
      ? await resolveRangeRefs(
          identity.repositoryRoot,
          source.base,
          source.head,
          source.symmetric,
        ).catch(() => undefined)
      : undefined;
  return getReviewHandoffKey(identity, undefined, range);
};

module.exports = {
  getLaunchReviewHandoffKey,
  findMatchingWindowIdentity,
  getReviewHandoffKey,
  getWindowIdentity,
  getWindowIdentityForRepositoryState,
  getWindowIdentityForSource,
};
