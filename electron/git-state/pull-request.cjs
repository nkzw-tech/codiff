// @ts-check

const { spawn } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');
const { findExecutableOnPath, isExecutableFile } = require('../agent-shared.cjs');
const { getCommandEnvironment } = require('../login-shell-environment.cjs');
const {
  IMAGE_FILE_LIMIT,
  bufferToImageRevision,
  createSummary,
  formatBytes,
  getFingerprint,
  getImageMimeType,
  git,
  gitOrEmpty,
  summarizeContent,
  validateRepositoryPath,
} = require('./common.cjs');
const { readGitFiles } = require('./git-files.cjs');
const { parseReviewRemotes, parseReviewUrl } = require('../review-source.cjs');

/**
 * @typedef {import('../../core/types.ts').ChangedFile} ChangedFile
 * @typedef {import('../../core/types.ts').DiffImageContentResult} DiffImageContentResult
 * @typedef {import('../../core/types.ts').PullRequestReviewComment} PullRequestReviewComment
 * @typedef {import('../../core/types.ts').RepositoryState} RepositoryState
 * @typedef {import('../../core/types.ts').ReviewSource} ReviewSource
 * @typedef {import('../../core/types.ts').SetPullRequestFileViewedRequest} SetPullRequestFileViewedRequest
 * @typedef {import('../../core/types.ts').SubmitPullRequestCommentRequest} SubmitPullRequestCommentRequest
 * @typedef {import('../../core/types.ts').SubmitPullRequestReviewRequest} SubmitPullRequestReviewRequest
 * @typedef {{owner: string; repo: string}} GitHubRepositoryReference
 * @typedef {{name: string; url: string}} LocalGitRemote
 * @typedef {{default_branch?: string; full_name?: string; name?: string; owner?: {login?: string}}} GitHubRepositoryMetadata
 * @typedef {{number: number; owner: string; repo: string; url: string}} PullRequestReference
 * @typedef {{direction: 'fetch' | 'push'; name: string; owner: string; repo: string}} GitHubRemote
 * @typedef {{filename: string; patch?: string; previous_filename?: string; status: string}} GitHubPullRequestFile
 * @typedef {{number?:number; base?: {ref?: string; repo?: GitHubRepositoryMetadata | null; sha?: string}; body?: string | null; body_html?: string | null; changed_files?: number; head?: {ref?: string; repo?: GitHubRepositoryMetadata | null; sha?: string}; merged?: boolean; node_id?: string; title?: string; user?: {avatar_url?: string; html_url?: string; login?: string}}} GitHubPullRequestMetadata
 * @typedef {{author?: {avatar_url?: string}; commit?: {author?: {date?: string; email?: string; name?: string}; message?: string}; parents?: ReadonlyArray<{sha?: string}>; sha?: string}} GitHubCommit
 * @typedef {{[key: string]: any}} GitHubReviewComment
 * @typedef {{comments?: {nodes?: ReadonlyArray<{databaseId?: number | null}>} | null; isResolved?: boolean}} GitHubReviewThread
 */

const GH_NOT_FOUND_CODE = 'GH_NOT_FOUND';
const GH_NOT_FOUND_MESSAGE =
  'GitHub support requires gh. Install gh, authenticate it, and verify `gh --version` works in Terminal. Codiff searches PATH, ~/.local/bin/gh, /opt/homebrew/bin/gh, and /usr/local/bin/gh. If gh is installed somewhere else, quit Codiff, then launch it with `CODIFF_GH_PATH=/absolute/path/to/gh codiff`.';

/** @param {string} [detail] */
const createGhNotFoundError = (detail) =>
  Object.assign(new Error(detail ? `${GH_NOT_FOUND_MESSAGE} ${detail}` : GH_NOT_FOUND_MESSAGE), {
    code: GH_NOT_FOUND_CODE,
  });

/**
 * A Dock or Spotlight launch gives the app a minimal PATH that omits the
 * directories Homebrew and manual installs use, and later `codiff` invocations
 * hand their arguments to that first process rather than replacing it, so `gh`
 * has to be located the same way the other CLIs Codiff shells out to are.
 */
const getGhCommand = () => {
  const ghPath = process.env.CODIFF_GH_PATH?.trim();
  if (ghPath) {
    if (isExecutableFile(ghPath)) {
      return ghPath;
    }

    throw createGhNotFoundError(
      `CODIFF_GH_PATH is set to ${JSON.stringify(ghPath)}, but that file is not executable.`,
    );
  }

  const pathCommand = findExecutableOnPath('gh');
  if (pathCommand) {
    return pathCommand;
  }

  for (const path of [
    join(homedir(), '.local/bin/gh'),
    '/opt/homebrew/bin/gh',
    '/usr/local/bin/gh',
  ]) {
    if (isExecutableFile(path)) {
      return path;
    }
  }

  throw createGhNotFoundError();
};

/** @param {string} value @returns {PullRequestReference} */
const parseGitHubPullRequestUrl = (value) => {
  const parsed = parseReviewUrl(value);
  if (!parsed) {
    throw new Error('Codiff expected a GitHub pull request URL.');
  }

  if (parsed.provider !== 'github') {
    throw new Error('Codiff only supports GitHub pull request URLs.');
  }

  return {
    number: parsed.number,
    owner: parsed.owner,
    repo: parsed.repo,
    url: parsed.url,
  };
};

/** @param {string} value @returns {GitHubRepositoryReference | null} */
const parseGitHubRemoteUrl = (value) => {
  const trimmed = value.trim();
  const sshMatch = trimmed.match(/^(?:git|org-\d+)@github\.com:([^/]+)\/(.+?)(?:\.git)?$/i);
  if (sshMatch) {
    return {
      owner: sshMatch[1],
      repo: sshMatch[2].replace(/\.git$/i, ''),
    };
  }

  try {
    const url = new URL(trimmed);
    if (url.hostname.toLowerCase() !== 'github.com') {
      return null;
    }

    const match = url.pathname.match(/^\/([^/]+)\/(.+?)(?:\.git)?$/);
    return match
      ? {
          owner: match[1],
          repo: match[2].replace(/\.git$/i, ''),
        }
      : null;
  } catch {
    return null;
  }
};

/** @param {string} value @returns {GitHubRepositoryReference | null} */
const parseRemoteRepositoryPath = (value) => {
  const trimmed = value.trim();
  const sshMatch = trimmed.match(/^(?:[^@\s/:]+@)?[^/\s:]+:([^/]+)\/(.+?)(?:\.git)?$/);
  if (sshMatch) {
    return {
      owner: sshMatch[1],
      repo: sshMatch[2].replace(/\.git$/i, ''),
    };
  }

  try {
    const url = new URL(trimmed);
    if (!['git:', 'http:', 'https:', 'ssh:'].includes(url.protocol)) {
      return null;
    }

    const match = url.pathname.match(/^\/([^/]+)\/(.+?)(?:\.git)?\/?$/);
    return match
      ? {
          owner: match[1],
          repo: match[2].replace(/\.git$/i, '').replace(/\/$/, ''),
        }
      : null;
  } catch {
    return null;
  }
};

/** @param {string} repoRoot @returns {Promise<Array<LocalGitRemote>>} */
const readLocalGitRemotes = async (repoRoot) => {
  const names = (await gitOrEmpty(repoRoot, ['remote']))
    .split('\n')
    .map((name) => name.trim())
    .filter(Boolean);
  const remotes = await Promise.all(
    names.map(async (name) => {
      // Read the configured URL instead of `git remote -v`, which applies
      // `insteadOf` rewrites and can hide the original github.com host.
      const url = (await gitOrEmpty(repoRoot, ['config', '--get', `remote.${name}.url`]))
        .split('\n')[0]
        .trim();
      return url ? { name, url } : null;
    }),
  );
  return remotes.filter((remote) => remote != null);
};

/** @param {LocalGitRemote} remote */
const getRemotePriority = (remote) => (remote.name === 'origin' ? 0 : 1);

/**
 * Let Git resolve SSH aliases, credential helpers, and URL rewrites, then make
 * sure the candidate remote exposes this exact GitHub pull request head.
 *
 * @param {string} repoRoot
 * @param {LocalGitRemote} remote
 * @param {PullRequestReference} pullRequest
 * @param {string} expectedHeadSha
 */
const remoteHasPullRequestHead = async (repoRoot, remote, pullRequest, expectedHeadSha) => {
  const headRef = `refs/pull/${pullRequest.number}/head`;
  const output = await gitOrEmpty(repoRoot, ['ls-remote', '--refs', remote.name, headRef]);
  return output.split('\n').some((line) => {
    const [sha, ref] = line.trim().split(/\s+/);
    return ref === headRef && sha?.toLowerCase() === expectedHeadSha.toLowerCase();
  });
};

/** @param {string} repoRoot @param {PullRequestReference} pullRequest @param {string | undefined} expectedHeadSha @returns {Promise<GitHubRemote>} */
const selectPullRequestRemote = async (repoRoot, pullRequest, expectedHeadSha) => {
  const remotes = (await readLocalGitRemotes(repoRoot)).sort(
    (left, right) => getRemotePriority(left) - getRemotePriority(right),
  );
  const remote = remotes
    .map((remote) => ({ remote, repository: parseGitHubRemoteUrl(remote.url) }))
    .filter(
      ({ repository }) =>
        repository?.owner.toLowerCase() === pullRequest.owner.toLowerCase() &&
        repository.repo.toLowerCase() === pullRequest.repo.toLowerCase(),
    )[0]?.remote;

  if (remote) {
    return {
      direction: 'fetch',
      name: remote.name,
      owner: pullRequest.owner,
      repo: pullRequest.repo,
    };
  }

  if (expectedHeadSha) {
    const candidates = remotes.filter(({ url }) => {
      const repository = parseRemoteRepositoryPath(url);
      return (
        repository?.owner.toLowerCase() === pullRequest.owner.toLowerCase() &&
        repository.repo.toLowerCase() === pullRequest.repo.toLowerCase()
      );
    });

    for (const candidate of candidates) {
      if (await remoteHasPullRequestHead(repoRoot, candidate, pullRequest, expectedHeadSha)) {
        return {
          direction: 'fetch',
          name: candidate.name,
          owner: pullRequest.owner,
          repo: pullRequest.repo,
        };
      }
    }
  }

  throw new Error(
    `Pull request ${pullRequest.owner}/${pullRequest.repo} does not match a GitHub remote in this repository.`,
  );
};

/** @param {PullRequestReference} pullRequest @param {GitHubPullRequestMetadata} metadata */
const createPullRequestHistoryFetchRefspecs = (pullRequest, metadata) => [
  `+refs/pull/${pullRequest.number}/head:refs/codiff/pull-requests/${pullRequest.number}/head`,
  ...(metadata.base?.ref
    ? [`+refs/heads/${metadata.base.ref}:refs/codiff/pull-requests/${pullRequest.number}/base`]
    : []),
];

/** @param {string} repoRoot @param {GitHubRemote} remote @param {PullRequestReference} pullRequest @param {GitHubPullRequestMetadata} metadata */
const fetchPullRequestHistoryRefs = (repoRoot, remote, pullRequest, metadata) =>
  git(repoRoot, [
    'fetch',
    '--no-tags',
    remote.name,
    ...createPullRequestHistoryFetchRefspecs(pullRequest, metadata),
  ]);

/**
 * Runs `gh api` and reports how it exited. Callers decide which exit codes are
 * failures because a missing file is a valid answer for content lookups.
 *
 * @param {string} repoRoot
 * @param {ReadonlyArray<string>} args
 * @param {unknown} [input]
 * @returns {Promise<{code: number | null; stderr: string; stdout: Buffer}>}
 */
const runGhApi = async (repoRoot, args, input) => {
  const environment = await getCommandEnvironment();
  return new Promise((resolve, reject) => {
    const child = spawn(getGhCommand(), ['api', ...args], {
      cwd: repoRoot,
      env: environment,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    /** @type {Array<Buffer>} */
    const stdout = [];
    /** @type {Array<Buffer>} */
    const stderr = [];

    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.on('error', (error) => reject(error.code === 'ENOENT' ? createGhNotFoundError() : error));
    child.on('close', (code) =>
      resolve({
        code,
        stderr: Buffer.concat(stderr).toString('utf8'),
        stdout: Buffer.concat(stdout),
      }),
    );

    child.stdin.end(input == null ? undefined : JSON.stringify(input));
  });
};

/**
 * @param {string} repoRoot
 * @param {ReadonlyArray<string>} args
 * @param {unknown} [input]
 * @returns {Promise<string>}
 */
const ghApi = async (repoRoot, args, input) => {
  const { code, stderr, stdout } = await runGhApi(repoRoot, args, input);
  if (code === 0) {
    return stdout.toString('utf8');
  }

  throw new Error(stderr.trim() || `gh api exited with code ${code}.`);
};

/**
 * @param {string} repoRoot
 * @param {ReadonlyArray<string>} args
 * @returns {Promise<Buffer | undefined>}
 */
const ghApiBuffer = async (repoRoot, args) => {
  const { code, stderr, stdout } = await runGhApi(repoRoot, args);
  if (code === 0) {
    return stdout;
  }

  if (code === 1 && /not found|404/i.test(stderr)) {
    return undefined;
  }

  throw new Error(stderr.trim() || `gh api exited with code ${code}.`);
};

/** @param {string} repoRoot @param {PullRequestReference} pullRequest @returns {Promise<GitHubPullRequestMetadata>} */
const readPullRequestMetadata = async (repoRoot, pullRequest) =>
  JSON.parse(
    await ghApi(repoRoot, [
      '-H',
      'Accept: application/vnd.github.full+json',
      `repos/${pullRequest.owner}/${pullRequest.repo}/pulls/${pullRequest.number}`,
    ]),
  );

/** @param {string} repoRoot @param {PullRequestReference} pullRequest @returns {Promise<Array<GitHubPullRequestFile>>} */
const readPullRequestFiles = async (repoRoot, pullRequest) => {
  const pages = JSON.parse(
    await ghApi(repoRoot, [
      '--paginate',
      '--slurp',
      `repos/${pullRequest.owner}/${pullRequest.repo}/pulls/${pullRequest.number}/files?per_page=100`,
    ]),
  );
  return pages.flat();
};

/** @param {string} name */
const githubOperation = (name) =>
  readFileSync(join(__dirname, '../../config/github', name + '.graphql'), 'utf8');
const VIEWED_FILES_QUERY = githubOperation('viewed-files');

/** @param {string} repoRoot @param {PullRequestReference} pullRequest */
const readPullRequestViewedFiles = async (repoRoot, pullRequest) => {
  const paths = new Set();
  /** @type {string | undefined} */
  let cursor;
  /** @type {string | undefined} */
  let headSha;
  do {
    const response = JSON.parse(
      await ghApi(repoRoot, [
        'graphql',
        '-f',
        `query=${VIEWED_FILES_QUERY}`,
        '-f',
        `owner=${pullRequest.owner}`,
        '-f',
        `repo=${pullRequest.repo}`,
        '-F',
        `number=${pullRequest.number}`,
        ...(cursor ? ['-f', `cursor=${cursor}`] : []),
      ]),
    );
    const result = response?.data?.repository?.pullRequest;
    if (response.errors?.length || !Array.isArray(result?.files?.nodes) || !result.headRefOid) {
      throw new Error('GitHub did not return file viewed states.');
    }
    if (headSha && headSha !== result.headRefOid) {
      throw new Error('The pull request changed while loading file viewed states.');
    }
    headSha = result.headRefOid;
    for (const file of result.files.nodes) {
      if (file?.viewerViewedState === 'VIEWED' && typeof file.path === 'string') {
        paths.add(file.path);
      }
    }
    const pageInfo = result.files.pageInfo;
    if (pageInfo?.hasNextPage && (!pageInfo.endCursor || pageInfo.endCursor === cursor)) {
      throw new Error('GitHub did not return the next page of file viewed states.');
    }
    cursor = pageInfo?.hasNextPage ? pageInfo.endCursor : undefined;
  } while (cursor);
  return { headSha, paths };
};

/** @param {string} path */
const encodeGitHubContentPath = (path) => path.split('/').map(encodeURIComponent).join('/');

/** @param {GitHubRepositoryMetadata | null | undefined} repository */
const normalizeGitHubRepositoryReference = (repository) => {
  const owner = repository?.owner?.login;
  const repo = repository?.name;
  if (owner && repo) {
    return { owner, repo };
  }

  const [fullNameOwner, fullNameRepo] = repository?.full_name?.split('/') ?? [];
  return fullNameOwner && fullNameRepo
    ? {
        owner: fullNameOwner,
        repo: fullNameRepo,
      }
    : null;
};

/** @param {PullRequestReference} pullRequest @param {GitHubPullRequestMetadata} metadata */
const getPullRequestHeadImageSource = (pullRequest, metadata) => {
  const repository = normalizeGitHubRepositoryReference(metadata.head?.repo);
  return {
    owner: repository?.owner ?? pullRequest.owner,
    ref: repository
      ? (metadata.head?.sha ?? metadata.head?.ref ?? 'HEAD')
      : `refs/pull/${pullRequest.number}/head`,
    repo: repository?.repo ?? pullRequest.repo,
  };
};

/**
 * @param {string} repoRoot
 * @param {GitHubRepositoryReference} repository
 * @param {string} ref
 * @param {string} path
 */
const readGitHubImageFile = async (repoRoot, repository, ref, path) => {
  if (!getImageMimeType(path)) {
    throw new Error('Unsupported image file type.');
  }

  const buffer = await ghApiBuffer(repoRoot, [
    '-H',
    'Accept: application/vnd.github.raw',
    `repos/${repository.owner}/${repository.repo}/contents/${encodeGitHubContentPath(
      path,
    )}?ref=${encodeURIComponent(ref)}`,
  ]);

  if (!buffer) {
    return undefined;
  }

  if (buffer.length > IMAGE_FILE_LIMIT) {
    throw new Error(`Image is ${formatBytes(buffer.length)}, so Codiff skipped rendering it.`);
  }

  return bufferToImageRevision(path, buffer);
};

/** @param {string} repoRoot @param {PullRequestReference} pullRequest */
const readPullRequestDiff = async (repoRoot, pullRequest) => {
  try {
    return await ghApi(repoRoot, [
      '-H',
      'Accept: application/vnd.github.v3.diff',
      `repos/${pullRequest.owner}/${pullRequest.repo}/pulls/${pullRequest.number}`,
    ]);
  } catch (error) {
    if (error instanceof Error && /diff exceeded the maximum.*\(HTTP 406\)/.test(error.message)) {
      // GitHub still serves per-file patches in the paginated files response.
      return undefined;
    }
    throw error;
  }
};

/** @param {unknown} side */
const fromGitHubReviewSide = (side) => (side === 'LEFT' ? 'deletions' : 'additions');
/** @param {unknown} side */
const isGitHubReviewSide = (side) => side === 'LEFT' || side === 'RIGHT';

/** @param {...unknown} values */
const firstNumber = (...values) => values.find((value) => typeof value === 'number');

/** @param {GitHubReviewComment} comment */
const normalizeGitHubReviewComment = (comment) => {
  const lineNumber = firstNumber(comment.line, comment.original_line);
  if (lineNumber == null || !comment.path || !comment.body) {
    return null;
  }

  const side = fromGitHubReviewSide(comment.side);
  const startLineNumber = firstNumber(comment.start_line, comment.original_start_line);
  const startSide = isGitHubReviewSide(comment.start_side)
    ? fromGitHubReviewSide(comment.start_side)
    : undefined;
  const hasRange =
    startLineNumber != null && (startLineNumber !== lineNumber || (startSide ?? side) !== side);

  return {
    author: {
      avatarUrl: comment.user?.avatar_url,
      ...(comment.user?.type === 'Bot' ? { isBot: true } : {}),
      login: comment.user?.login || 'GitHub user',
      url: comment.user?.html_url,
    },
    body: comment.body,
    filePath: comment.path,
    id: `github:${comment.id}`,
    ...(typeof comment.line !== 'number' ? { isOutdated: true } : {}),
    lineNumber,
    side,
    ...(hasRange ? { startLineNumber } : {}),
    ...(hasRange && startSide != null && startSide !== side ? { startSide } : {}),
    submittedAt: comment.created_at,
    url: comment.html_url,
  };
};

/** @param {ReadonlyArray<GitHubReviewThread>} threads @returns {Set<number>} */
const collectResolvedReviewCommentIds = (threads) => {
  /** @type {Set<number>} */
  const ids = new Set();
  for (const thread of threads) {
    if (!thread?.isResolved) {
      continue;
    }
    for (const comment of thread.comments?.nodes ?? []) {
      if (typeof comment?.databaseId === 'number') {
        ids.add(comment.databaseId);
      }
    }
  }
  return ids;
};

/** @param {ReadonlyArray<GitHubReviewComment>} comments @param {ReadonlySet<number>} resolvedCommentIds */
const selectUnresolvedReviewComments = (comments, resolvedCommentIds) =>
  comments
    .filter((comment) => !resolvedCommentIds.has(comment.id))
    .map(normalizeGitHubReviewComment)
    .filter(Boolean);

const RESOLVED_REVIEW_THREADS_QUERY = githubOperation('resolved-review-threads');

/** @param {string} repoRoot @param {PullRequestReference} pullRequest @returns {Promise<Set<number>>} */
const readResolvedReviewCommentIds = async (repoRoot, pullRequest) => {
  try {
    /** @type {Array<GitHubReviewThread>} */
    const threads = [];
    /** @type {string | undefined} */
    let cursor;
    let hasNextPage = true;
    while (hasNextPage) {
      const response = JSON.parse(
        await ghApi(repoRoot, [
          'graphql',
          '-f',
          `query=${RESOLVED_REVIEW_THREADS_QUERY}`,
          '-f',
          `owner=${pullRequest.owner}`,
          '-f',
          `repo=${pullRequest.repo}`,
          '-F',
          `number=${pullRequest.number}`,
          ...(cursor ? ['-f', `cursor=${cursor}`] : []),
        ]),
      );
      const reviewThreads = response?.data?.repository?.pullRequest?.reviewThreads;
      if (!reviewThreads) {
        break;
      }
      if (Array.isArray(reviewThreads.nodes)) {
        threads.push(...reviewThreads.nodes);
      }
      cursor = reviewThreads.pageInfo?.endCursor ?? undefined;
      hasNextPage = Boolean(reviewThreads.pageInfo?.hasNextPage && cursor);
    }
    return collectResolvedReviewCommentIds(threads);
  } catch {
    return new Set();
  }
};

/** @param {string} repoRoot @param {PullRequestReference} pullRequest */
const readPullRequestComments = async (repoRoot, pullRequest) => {
  const [pages, resolvedCommentIds] = await Promise.all([
    ghApi(repoRoot, [
      '--paginate',
      '--slurp',
      `repos/${pullRequest.owner}/${pullRequest.repo}/pulls/${pullRequest.number}/comments?per_page=100`,
    ]).then((output) => JSON.parse(output)),
    readResolvedReviewCommentIds(repoRoot, pullRequest),
  ]);
  return selectUnresolvedReviewComments(pages.flat(), resolvedCommentIds);
};

/** @param {string} repoRoot @param {PullRequestReference} pullRequest @returns {Promise<Array<GitHubCommit>>} */
const readPullRequestCommits = async (repoRoot, pullRequest) => {
  const pages = JSON.parse(
    await ghApi(repoRoot, [
      '--paginate',
      '--slurp',
      `repos/${pullRequest.owner}/${pullRequest.repo}/pulls/${pullRequest.number}/commits?per_page=100`,
    ]),
  );
  return pages.flat();
};

/** @param {string} repoRoot @param {PullRequestReference} pullRequest @param {string} sha @param {number} limit @returns {Promise<Array<GitHubCommit>>} */
const readRepositoryCommits = async (repoRoot, pullRequest, sha, limit) => {
  /** @type {Array<GitHubCommit>} */
  const commits = [];
  for (let page = 1; commits.length < limit; page += 1) {
    const pageCommits = JSON.parse(
      await ghApi(repoRoot, [
        `repos/${pullRequest.owner}/${pullRequest.repo}/commits?sha=${encodeURIComponent(
          sha,
        )}&per_page=${Math.min(limit - commits.length, 100)}&page=${page}`,
      ]),
    );
    if (!Array.isArray(pageCommits) || pageCommits.length === 0) {
      break;
    }
    commits.push(...pageCommits);
  }
  return commits;
};

/** @param {GitHubCommit} commit @param {'base' | 'pull-request'} [scope] */
const normalizeGitHubCommit = (commit, scope) => {
  const ref = commit.sha;
  const committedAt = Date.parse(commit.commit?.author?.date || '');
  const message = commit.commit?.message || '';
  if (!ref || !message || !Number.isFinite(committedAt)) {
    return null;
  }

  return {
    author: commit.commit?.author?.name || '',
    committedAt,
    gravatarUrl: commit.author?.avatar_url,
    parents: commit.parents?.map((parent) => parent.sha).filter(Boolean) || [],
    ref,
    ...(scope ? { scope } : {}),
    subject: message.split('\n')[0],
  };
};

/** @param {GitHubCommit} commit */
const normalizeGitHubPullRequestCommit = (commit) => normalizeGitHubCommit(commit, 'pull-request');

/** @param {string} launchPath @param {Extract<ReviewSource, {type: 'pull-request'}>} source @param {number} [limit] */
const listPullRequestHistory = async (launchPath, source, limit = 200) => {
  const repoRoot = (await git(launchPath, ['rev-parse', '--show-toplevel'])).trim();
  const pullRequest = parseGitHubPullRequestUrl(source.url);
  const [metadata, commits] = await Promise.all([
    readPullRequestMetadata(repoRoot, pullRequest),
    readPullRequestCommits(repoRoot, pullRequest),
  ]);
  const remote = await selectPullRequestRemote(repoRoot, pullRequest, metadata.head?.sha);
  await fetchPullRequestHistoryRefs(repoRoot, remote, pullRequest, metadata);
  const baseCommits = metadata.base?.sha
    ? await readRepositoryCommits(repoRoot, pullRequest, metadata.base.sha, limit)
    : [];
  return {
    entries: [
      ...commits.map(normalizeGitHubPullRequestCommit).filter(Boolean).reverse(),
      ...baseCommits.map((commit) => normalizeGitHubCommit(commit, 'base')).filter(Boolean),
    ],
    root: repoRoot,
  };
};

/** @param {string} diff @returns {Map<string, string>} */
const splitPullRequestDiff = (diff) => {
  const chunks = diff
    .split(/(?=^diff --git )/m)
    .map((chunk) => chunk.trimEnd())
    .filter((chunk) => chunk.startsWith('diff --git '));
  const map = new Map();

  for (const chunk of chunks) {
    const newPath = chunk.match(/^\+\+\+\s+b\/(.+)$/m)?.[1];
    const oldPath = chunk.match(/^---\s+a\/(.+)$/m)?.[1];
    const renamePath = chunk.match(/^rename to (.+)$/m)?.[1];
    const path = newPath && newPath !== '/dev/null' ? newPath : renamePath || oldPath;
    if (path) {
      map.set(path, `${chunk}\n`);
    }
  }

  return map;
};

/** @param {string} path */
const quotePatchPath = (path) => path.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');

/** @param {GitHubPullRequestFile} file */
const createPatchFromPullRequestFile = (file) => {
  if (!file.patch) {
    return '';
  }

  const oldPath = file.previous_filename || file.filename;
  const header = [
    `diff --git a/${quotePatchPath(oldPath)} b/${quotePatchPath(file.filename)}`,
    file.status === 'added' ? '--- /dev/null' : `--- a/${quotePatchPath(oldPath)}`,
    file.status === 'removed' ? '+++ /dev/null' : `+++ b/${quotePatchPath(file.filename)}`,
  ];

  return `${header.join('\n')}\n${file.patch}\n`;
};

/** @param {string} status @returns {GitFileStatus} */
const normalizePullRequestFileStatus = (status) =>
  status === 'added'
    ? 'added'
    : status === 'removed'
      ? 'deleted'
      : status === 'renamed'
        ? 'renamed'
        : 'modified';

const signedAssetSourcePattern =
  /<(?:img|video)\b[^>]*?\ssrc="(https:\/\/private-user-images\.githubusercontent\.com\/[^"]+)"/gi;
const signedAssetIdPattern =
  /\/\d+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.[a-z0-9]+$/i;

// GitHub only signs private attachment URLs in the rendered HTML. Map each attachment id to
// its signed URL so the renderer can load it without changing the Markdown that gets edited.
/** @param {string | null | undefined} bodyHtml */
const readSignedAssetUrls = (bodyHtml) => {
  /** @type {Record<string, string>} */
  const assetUrls = {};
  for (const match of bodyHtml?.matchAll(signedAssetSourcePattern) ?? []) {
    const url = match[1].replaceAll('&amp;', '&');
    const parsed = URL.parse(url);
    if (parsed?.origin !== 'https://private-user-images.githubusercontent.com') {
      continue;
    }
    const id = signedAssetIdPattern.exec(parsed.pathname)?.[1];
    if (id) {
      assetUrls[id.toLowerCase()] = url;
    }
  }
  return assetUrls;
};

/** @param {PullRequestReference} pullRequest @param {GitHubPullRequestMetadata} metadata @returns {Extract<ReviewSource, {type: 'pull-request'}>} */
const createPullRequestSource = (pullRequest, metadata) => {
  const description = metadata.body?.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd();
  return {
    ...(metadata.user?.login
      ? {
          author: {
            avatarUrl: metadata.user.avatar_url,
            login: metadata.user.login,
            url: metadata.user.html_url,
          },
        }
      : {}),
    ...(description ? { description } : {}),
    baseRef: metadata.base?.ref,
    baseSha: metadata.base?.sha,
    defaultBranch: metadata.base?.repo?.default_branch,
    headSha: metadata.head?.sha,
    host: 'github.com',
    ...(metadata.merged ? { merged: true } : {}),
    number: pullRequest.number,
    owner: pullRequest.owner,
    projectPath: `${pullRequest.owner}/${pullRequest.repo}`,
    provider: 'github',
    repo: pullRequest.repo,
    title: metadata.title,
    type: 'pull-request',
    url: pullRequest.url,
  };
};

/**
 * Make sure the pull request head and base branch are available as local refs
 * and resolve the two commits to diff against. GitHub computes the pull request
 * diff against the merge base of the base branch and the head, so mirror that to
 * keep line numbers and changes aligned with the GitHub review.
 *
 * Returns `null` when the full file contents cannot be resolved, in which case
 * callers fall back to the GitHub-provided patch (which cannot expand
 * unmodified context).
 *
 * @param {string} repoRoot
 * @param {PullRequestReference} pullRequest
 * @param {GitHubPullRequestMetadata} metadata
 * @param {GitHubRemote} [selectedRemote]
 * @returns {Promise<{base: string; head: string} | null>}
 */
const resolvePullRequestContentRefs = async (repoRoot, pullRequest, metadata, selectedRemote) => {
  if (!metadata.base?.ref) {
    return null;
  }

  const headRef = `refs/codiff/pull-requests/${pullRequest.number}/head`;
  const baseRef = `refs/codiff/pull-requests/${pullRequest.number}/base`;
  const headSha = metadata.head?.sha;
  const baseSha = metadata.base?.sha;
  // Other PRs, a regular fetch or an earlier review may have already
  // supplied both immutable commits without creating our private refs.
  if (headSha && baseSha && /^[0-9a-f]{40}$/i.test(headSha) && /^[0-9a-f]{40}$/i.test(baseSha)) {
    const base = (await gitOrEmpty(repoRoot, ['merge-base', baseSha, headSha])).trim();
    if (base) return { base, head: headSha };
  }
  const [localHead, localBase] = await Promise.all(
    [headRef, baseRef].map(async (ref) =>
      (await gitOrEmpty(repoRoot, ['rev-parse', '--verify', '--quiet', ref])).trim(),
    ),
  );

  // Refetch when a ref is missing or has moved -- including when the base branch
  // advanced or the pull request was retargeted (localBase !== base sha) -- so
  // the merge base is always resolved against the current base and head rather
  // than stale contents.
  if (
    localBase === '' ||
    localHead === '' ||
    (headSha != null && localHead !== headSha) ||
    (baseSha != null && localBase !== baseSha)
  ) {
    try {
      const remote =
        selectedRemote ??
        (await selectPullRequestRemote(repoRoot, pullRequest, metadata.head?.sha));
      await fetchPullRequestHistoryRefs(repoRoot, remote, pullRequest, metadata);
    } catch {
      return null;
    }
  }

  const head = headSha || (await gitOrEmpty(repoRoot, ['rev-parse', '--verify', headRef])).trim();
  const mergeBase = (await gitOrEmpty(repoRoot, ['merge-base', baseSha || baseRef, head])).trim();
  return mergeBase ? { base: mergeBase, head } : null;
};

/**
 * git/GitHub emit `Binary files a/x and b/x differ` as a diff metadata line.
 * Anchor to the start of a line so the same text appearing inside a patch's
 * added/removed/context lines (which are prefixed with `+`/`-`/space) does not
 * misclassify a text file as binary.
 */
const BINARY_DIFF_MARKER = /^Binary files .* differ/m;

/**
 * Build a diff section for a pull request file. When the full base and head
 * contents are available the section carries `oldFile`/`newFile` so Codiff
 * renders a recomputed diff with expandable unmodified context (matching commits
 * and the working tree). Otherwise it falls back to the GitHub patch.
 *
 * @param {PullRequestReference} pullRequest
 * @param {GitHubPullRequestFile} file
 * @param {string | undefined} patch
 * @param {import('./common.cjs').FileContentResult} [oldFile]
 * @param {import('./common.cjs').FileContentResult} [newFile]
 * @returns {import('../../core/types.ts').DiffSection}
 */
const createPullRequestSection = (pullRequest, file, patch, oldFile, newFile) => {
  const id = `${file.filename}:pull-request:${pullRequest.number}`;
  if (patch === undefined && !oldFile?.binary && !newFile?.binary) {
    return {
      binary: false,
      id,
      kind: 'pull-request',
      loadState: 'error',
      patch: '',
      summary: createSummary('GitHub did not provide a patch for this file.', { canLoad: false }),
    };
  }
  const patchBinary = !patch || BINARY_DIFF_MARKER.test(patch);
  // Expandable context can only be rendered when both sides' contents are present.
  const attemptedContent = oldFile != null && newFile != null;

  if (attemptedContent && !patchBinary) {
    const summary = summarizeContent(oldFile, newFile);
    const status = normalizePullRequestFileStatus(file.status);
    const oldContents = oldFile.file?.contents ?? '';
    const newContents = newFile.file?.contents ?? '';
    // A modification that reads empty on both sides means the content failed to
    // load; keep the patch instead of rendering it as an empty (no-op) diff.
    const contentMissing =
      (status === 'modified' || status === 'renamed') && oldContents === '' && newContents === '';

    if (!summary.binary && summary.loadState === 'ready' && !contentMissing) {
      return {
        binary: false,
        id,
        kind: 'pull-request',
        loadState: 'ready',
        newFile: newFile.file,
        oldFile: oldFile.file,
        patch,
      };
    }
  }

  // Pull request contents are loaded up front, so a file that falls back to its
  // patch (binary, oversized, or refs unavailable) cannot be loaded on demand.
  return {
    binary: patchBinary,
    id,
    kind: 'pull-request',
    loadState: patchBinary ? 'binary' : 'ready',
    patch: patch ?? '',
    summary: createSummary(
      patchBinary ? 'Binary file changed.' : 'Showing the pull request patch for this file.',
      { canLoad: false },
    ),
  };
};

/** @param {string} repoRoot @param {PullRequestReference} pullRequest @param {GitHubPullRequestMetadata} [initial] */
const readPullRequestSnapshot = async (repoRoot, pullRequest, initial) => {
  let before = initial ?? (await readPullRequestMetadata(repoRoot, pullRequest));
  for (let attempt = 0; attempt < 2; attempt++) {
    const [apiFiles, diff, reviewComments, viewedFiles] = await Promise.all([
      readPullRequestFiles(repoRoot, pullRequest),
      readPullRequestDiff(repoRoot, pullRequest),
      readPullRequestComments(repoRoot, pullRequest),
      readPullRequestViewedFiles(repoRoot, pullRequest).catch(() => undefined),
    ]);
    const metadata = await readPullRequestMetadata(repoRoot, pullRequest);
    if (
      metadata.head?.sha &&
      metadata.head.sha === before.head?.sha &&
      metadata.base?.sha === before.base?.sha
    ) {
      if (metadata.changed_files != null && apiFiles.length < metadata.changed_files) {
        throw new Error(
          `GitHub returned only ${apiFiles.length} of ${metadata.changed_files} changed files.`,
        );
      }
      return { metadata, apiFiles, diff, reviewComments, viewedFiles };
    }
    before = metadata;
  }
  throw new Error('The pull request changed while loading. Refresh to review the latest diff.');
};

/** @param {string} launchPath @param {Extract<ReviewSource, {type: 'pull-request'}>} source
 * @param {{initial:GitHubPullRequestMetadata,pending?:ReturnType<typeof readPullRequestSnapshot>}} [inbox]
 * @returns {Promise<RepositoryState>} */
const readPullRequestState = async (launchPath, source, inbox) => {
  const repoRoot = (await git(launchPath, ['rev-parse', '--show-toplevel'])).trim();
  const pullRequest = parseGitHubPullRequestUrl(source.url);

  // Once we know the initial tips, overlap local Git work with the paginated
  // GitHub reads for direct opens and refreshes too. A hover never fetches refs.
  const initial =
    inbox?.initial ??
    (await readPullRequestMetadata(repoRoot, pullRequest).catch((error) => {
      // A missing diff, file, comment or ref does not mean the PR is missing.
      if (error instanceof Error && /\(HTTP 404\)/i.test(error.message)) {
        throw new Error(
          `PR #${pullRequest.number} not found on ${pullRequest.owner}/${pullRequest.repo}`,
        );
      }
      throw error;
    }));
  /** @param {GitHubPullRequestMetadata} revision */
  const contents = async (revision) => {
    const remote = await selectPullRequestRemote(repoRoot, pullRequest, revision.head?.sha);
    return resolvePullRequestContentRefs(repoRoot, pullRequest, revision, remote).catch(() => null);
  };
  const load = () => readPullRequestSnapshot(repoRoot, pullRequest, initial);
  const [{ metadata, apiFiles, diff, reviewComments, viewedFiles }, prepared] = await Promise.all([
    inbox?.pending?.catch(load) ?? load(),
    contents(initial),
  ]);
  const diffByPath = splitPullRequestDiff(diff ?? '');
  // Load every file's base and head contents up front from the local refs, so
  // each diff renders in its final collapsed layout immediately and never shifts
  // as expandable context becomes available. Files larger than the eager limit
  // stay patch-only.
  const contentRefs =
    initial.head?.sha === metadata.head?.sha &&
    initial.base?.sha === metadata.base?.sha &&
    initial.base?.ref === metadata.base?.ref
      ? prepared
      : await contents(metadata);
  const reviewFiles = [...apiFiles].map((file) => {
    const patch = diffByPath.get(file.filename) || createPatchFromPullRequestFile(file);
    return {
      file,
      oldPath: file.previous_filename || file.filename,
      patch,
    };
  });
  const contentFiles = reviewFiles.filter(({ patch }) => !BINARY_DIFF_MARKER.test(patch));
  const [oldFiles, newFiles] = contentRefs
    ? await Promise.all([
        readGitFiles(
          repoRoot,
          contentRefs.base,
          contentFiles.map(({ oldPath }) => oldPath),
          { refScopedEmptyCacheKey: true },
        ),
        readGitFiles(
          repoRoot,
          contentRefs.head,
          contentFiles.map(({ file }) => file.filename),
          { refScopedEmptyCacheKey: true },
        ),
      ])
    : [new Map(), new Map()];

  /** @type {Array<ChangedFile>} */
  const files = reviewFiles
    .map(({ file, oldPath, patch }) => {
      const oldFile = contentRefs && !BINARY_DIFF_MARKER.test(patch) ? oldFiles.get(oldPath) : null;
      const newFile =
        contentRefs && !BINARY_DIFF_MARKER.test(patch) ? newFiles.get(file.filename) : null;
      const section = createPullRequestSection(
        pullRequest,
        file,
        diff === undefined && !patch ? undefined : patch,
        oldFile,
        newFile,
      );

      return {
        fingerprint: getFingerprint(
          [
            metadata.head?.sha || '',
            file.status,
            file.previous_filename || '',
            file.filename,
            section.loadState || 'ready',
            section.oldFile?.cacheKey || '',
            section.newFile?.cacheKey || '',
            patch,
          ].join('\n'),
        ),
        oldPath: file.previous_filename,
        path: file.filename,
        sections: [section],
        status: normalizePullRequestFileStatus(file.status),
      };
    })
    .sort((left, right) => left.path.localeCompare(right.path));

  const descriptionAssetUrls = readSignedAssetUrls(metadata.body_html);
  return {
    ...(Object.keys(descriptionAssetUrls).length > 0 ? { descriptionAssetUrls } : {}),
    files,
    generatedAt: Date.now(),
    launchPath,
    reviewComments,
    root: repoRoot,
    source: createPullRequestSource(pullRequest, metadata),
    ...(viewedFiles && viewedFiles.headSha === metadata.head?.sha
      ? {
          viewedFiles: Object.fromEntries(
            files
              .filter((file) => viewedFiles.paths.has(file.path))
              .map((file) => [file.path, file.fingerprint]),
          ),
        }
      : {}),
  };
};

/**
 * @param {string} launchPath
 * @param {Extract<ReviewSource, {type: 'pull-request'}>} source
 * @param {string} requestedPath
 * @returns {Promise<DiffImageContentResult>}
 */
const readPullRequestImageContent = async (launchPath, source, requestedPath) => {
  try {
    const repoRoot = (await git(launchPath, ['rev-parse', '--show-toplevel'])).trim();
    const path = validateRepositoryPath(requestedPath);
    const pullRequest = parseGitHubPullRequestUrl(source.url);

    const [metadata, files] = await Promise.all([
      readPullRequestMetadata(repoRoot, pullRequest),
      readPullRequestFiles(repoRoot, pullRequest),
    ]);
    await selectPullRequestRemote(repoRoot, pullRequest, metadata.head?.sha);
    const file = files.find((candidate) => candidate.filename === path);
    if (!file) {
      throw new Error('File is not part of this pull request.');
    }

    const headImageSource = getPullRequestHeadImageSource(pullRequest, metadata);
    const [oldImage, newImage] = await Promise.all([
      metadata.base?.sha
        ? readGitHubImageFile(
            repoRoot,
            pullRequest,
            metadata.base.sha,
            file.previous_filename || file.filename,
          )
        : undefined,
      readGitHubImageFile(repoRoot, headImageSource, headImageSource.ref, file.filename),
    ]);

    if (!oldImage && !newImage) {
      return {
        reason: 'Codiff could not load either side of this image.',
        status: 'unavailable',
      };
    }

    return {
      ...(newImage ? { newImage } : {}),
      ...(oldImage ? { oldImage } : {}),
      status: 'ready',
    };
  } catch (error) {
    return {
      reason: error instanceof Error ? error.message : 'Codiff could not load this image.',
      status: 'unavailable',
    };
  }
};

/** @param {PullRequestReviewComment['side']} side */
const toGitHubReviewSide = (side) => (side === 'deletions' ? 'LEFT' : 'RIGHT');

/** @param {PullRequestReviewComment} comment */
const normalizePullRequestComment = (comment) => {
  /** @type {{body: string; line: number; path: string; side: string; start_line?: number; start_side?: string}} */
  const payload = {
    body: comment.body,
    line: comment.lineNumber,
    path: comment.filePath,
    side: toGitHubReviewSide(comment.side),
  };
  const startSide = comment.startSide ?? comment.side;
  if (
    typeof comment.startLineNumber === 'number' &&
    comment.startLineNumber !== comment.lineNumber
  ) {
    payload.start_line = comment.startLineNumber;
    payload.start_side = toGitHubReviewSide(startSide);
  }
  return payload;
};

const PENDING_REVIEW_COMMENT_ERROR =
  'You already have a pending GitHub review on this pull request. Submit or discard it on GitHub, then retry. Your comment draft is still here.';

/** @param {unknown} error */
const isGitHubValidationError = (error) =>
  error instanceof Error && /(?:validation failed|http 422)/i.test(error.message);

/** @param {string} repoRoot @param {PullRequestReference} pullRequest */
const hasPendingPullRequestReview = async (repoRoot, pullRequest) => {
  const pages = JSON.parse(
    await ghApi(repoRoot, [
      '--paginate',
      '--slurp',
      `repos/${pullRequest.owner}/${pullRequest.repo}/pulls/${pullRequest.number}/reviews?per_page=100`,
    ]),
  );
  return Array.isArray(pages) && pages.flat().some((review) => review?.state === 'PENDING');
};

/** @param {Extract<ReviewSource, {type: 'pull-request'}>} source @param {GitHubPullRequestMetadata} metadata */
const reviewedCommit = (source, metadata) => {
  const current = metadata.head?.sha;
  if (
    !current ||
    (source.headSha && source.headSha !== current) ||
    (source.baseSha && source.baseSha !== metadata.base?.sha)
  ) {
    throw new Error('The pull request has new changes. Refresh before submitting your review.');
  }
  return current;
};

/** @param {string} launchPath @param {SubmitPullRequestCommentRequest} request */
const submitPullRequestComment = async (launchPath, request) => {
  const repoRoot = (await git(launchPath, ['rev-parse', '--show-toplevel'])).trim();
  const pullRequest = parseGitHubPullRequestUrl(request.source.url);
  const metadata = await readPullRequestMetadata(repoRoot, pullRequest);
  await selectPullRequestRemote(repoRoot, pullRequest, metadata.head?.sha);
  const payload = {
    ...normalizePullRequestComment(request.comment),
    commit_id: reviewedCommit(request.source, metadata),
  };

  const rawComment = await ghApi(
    repoRoot,
    [
      '-X',
      'POST',
      `repos/${pullRequest.owner}/${pullRequest.repo}/pulls/${pullRequest.number}/comments`,
      '--input',
      '-',
    ],
    payload,
  ).catch(async (error) => {
    if (isGitHubValidationError(error)) {
      const hasPendingReview = await hasPendingPullRequestReview(repoRoot, pullRequest).catch(
        () => false,
      );
      if (hasPendingReview) {
        throw new Error(PENDING_REVIEW_COMMENT_ERROR);
      }
    }
    throw error;
  });
  const comment = normalizeGitHubReviewComment(JSON.parse(rawComment));
  if (!comment) {
    throw new Error('GitHub accepted the comment but did not return line metadata.');
  }
  return comment;
};

/** @param {string} launchPath @param {SubmitPullRequestReviewRequest} request */
const submitPullRequestReview = async (launchPath, request) => {
  const repoRoot = (await git(launchPath, ['rev-parse', '--show-toplevel'])).trim();
  const pullRequest = parseGitHubPullRequestUrl(request.source.url);
  const metadata = await readPullRequestMetadata(repoRoot, pullRequest);
  await selectPullRequestRemote(repoRoot, pullRequest, metadata.head?.sha);

  await ghApi(
    repoRoot,
    [
      '-X',
      'POST',
      `repos/${pullRequest.owner}/${pullRequest.repo}/pulls/${pullRequest.number}/reviews`,
      '--input',
      '-',
    ],
    {
      ...createPullRequestReviewPayload(request),
      commit_id: reviewedCommit(request.source, metadata),
    },
  );
};

/** @param {string} launchPath @param {SetPullRequestFileViewedRequest} request */
const setPullRequestFileViewed = async (launchPath, request) => {
  const repoRoot = (await git(launchPath, ['rev-parse', '--show-toplevel'])).trim();
  const pullRequest = parseGitHubPullRequestUrl(request.source.url);
  validateRepositoryPath(request.path);
  if (typeof request.viewed !== 'boolean') {
    throw new Error('Expected a boolean file viewed state.');
  }
  const metadata = await readPullRequestMetadata(repoRoot, pullRequest);
  await selectPullRequestRemote(repoRoot, pullRequest, metadata.head?.sha);
  if (!metadata.node_id) {
    throw new Error('GitHub did not return the pull request ID.');
  }
  if (
    request.viewed &&
    ((request.source.headSha && request.source.headSha !== metadata.head?.sha) ||
      (request.source.baseSha && request.source.baseSha !== metadata.base?.sha))
  ) {
    throw new Error('The pull request has new changes. Refresh before marking files as Viewed.');
  }
  const mutation = request.viewed ? 'markFileAsViewed' : 'unmarkFileAsViewed';
  const inputType = request.viewed ? 'MarkFileAsViewedInput' : 'UnmarkFileAsViewedInput';
  const response = JSON.parse(
    await ghApi(repoRoot, ['graphql', '--input', '-'], {
      query: `mutation($input: ${inputType}!) { ${mutation}(input: $input) { clientMutationId } }`,
      variables: { input: { path: request.path, pullRequestId: metadata.node_id } },
    }),
  );
  if (response.errors?.length || !response.data?.[mutation]) {
    throw new Error(response.errors?.[0]?.message || 'GitHub did not save the file viewed state.');
  }
};

/** @param {SubmitPullRequestReviewRequest} request */
const createPullRequestReviewPayload = (request) => {
  const body = request.body?.trim() || '';
  if (request.event === 'COMMENT' && request.comments.length === 0 && !body) {
    throw new Error('A comment review requires an inline comment or a review comment.');
  }

  return {
    body:
      body ||
      (request.event === 'REQUEST_CHANGES' && request.comments.length === 0
        ? 'Requesting changes.'
        : ''),
    comments: request.comments.map(normalizePullRequestComment),
    event: request.event,
  };
};

// Probe only distinct GitHub fetch targets. Never download another diff or
// change the review source until the reviewer chooses one.
/** @param {string} root @param {string} url */
const findPullRequestAlternatives = async (root, url) => {
  const target = parseGitHubPullRequestUrl(url);
  const requested = `${target.owner}/${target.repo}`.toLowerCase();
  const remotes = parseReviewRemotes(await gitOrEmpty(root, ['remote', '-v'])).filter(
    (remote) => remote.provider === 'github' && remote.direction === 'fetch',
  );
  if (!remotes.some((r) => r.name === 'origin' && r.projectPath.toLowerCase() === requested))
    return [];
  const seen = new Set([requested]);
  const candidates = remotes
    .sort((a, b) => Number(b.name === 'upstream') - Number(a.name === 'upstream'))
    .filter(({ projectPath }) => {
      const key = projectPath.toLowerCase();
      if (seen.has(key) || !/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(projectPath)) return false;
      seen.add(key);
      return true;
    });
  const matches = [];
  for (let i = 0; i < candidates.length; i += 4) {
    const batch = await Promise.all(
      candidates.slice(i, i + 4).map(async ({ projectPath }) => {
        const candidate = `https://github.com/${projectPath}/pull/${target.number}`;
        try {
          const metadata = await readPullRequestMetadata(
            root,
            parseGitHubPullRequestUrl(candidate),
          );
          return metadata.number === target.number ? { repo: projectPath, url: candidate } : null;
        } catch {
          return null;
        }
      }),
    );
    matches.push(...batch.filter((item) => item !== null));
  }
  return matches;
};

module.exports = {
  findPullRequestAlternatives,
  GH_NOT_FOUND_CODE,
  PENDING_REVIEW_COMMENT_ERROR,
  collectResolvedReviewCommentIds,
  createPatchFromPullRequestFile,
  createPullRequestHistoryFetchRefspecs,
  createPullRequestSection,
  createPullRequestSource,
  getGhCommand,
  getPullRequestHeadImageSource,
  ghApi,
  githubOperation,
  listPullRequestHistory,
  normalizeGitHubCommit,
  normalizeGitHubPullRequestCommit,
  normalizeGitHubReviewComment,
  normalizePullRequestComment,
  parseGitHubPullRequestUrl,
  readPullRequestImageContent,
  readPullRequestSnapshot,
  readPullRequestState,
  readPullRequestViewedFiles,
  resolvePullRequestContentRefs,
  selectPullRequestRemote,
  selectUnresolvedReviewComments,
  setPullRequestFileViewed,
  submitPullRequestComment,
  submitPullRequestReview,
};
