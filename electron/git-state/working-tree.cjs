// @ts-check

const { readRepositoryChangeSignature } = require('../repository-watcher.cjs');
const {
  BINARY_DIFF_MARKER,
  createSection,
  createSummary,
  fileSort,
  generatedDirectoryPathspecExcludes,
  generatedDirectoryPathspecs,
  getFingerprint,
  getGravatarHash,
  getWhitespaceDiffArgs,
  git,
  MAX_UNTRACKED_INITIAL_ITEMS,
  parseStatus,
  readFileStat,
  readGitImageFile,
  readIndexImageFile,
  readWorkingTreeImageFile,
  validateRepositoryPath,
} = require('./common.cjs');

/**
 * @typedef {import('../../core/types.ts').ChangedFile} ChangedFile
 * @typedef {import('../../core/types.ts').DiffImageContentRequest} DiffImageContentRequest
 * @typedef {import('../../core/types.ts').DiffImageContentResult} DiffImageContentResult
 * @typedef {import('../../core/types.ts').DiffSection} DiffSection
 * @typedef {import('../../core/types.ts').DiffSectionContentRequest} DiffSectionContentRequest
 * @typedef {import('../../core/types.ts').RepositoryState} RepositoryState
 * @typedef {import('./common.cjs').StatusItem} StatusItem
 * @typedef {'staged' | 'unstaged'} WorkingTreeSectionKind
 */

const gitPathEscapes = new Map([
  ['a', '\u0007'],
  ['b', '\b'],
  ['f', '\f'],
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
  ['v', '\v'],
]);

/** @param {string} value */
const unquoteGitPath = (value) => {
  if (!value.startsWith('"')) {
    return value;
  }

  // Git quotes UTF-8 bytes individually. Decode adjacent octal escapes together
  // and consume escaped backslashes before interpreting any following digits.
  return value.slice(1, -1).replace(/(?:\\[0-3][0-7]{2})+|\\(.)/g, (escape, character) => {
    if (character) {
      return gitPathEscapes.get(character) ?? character;
    }

    const bytes = escape
      .split('\\')
      .slice(1)
      .map((octal) => Number.parseInt(octal, 8));
    return Buffer.from(bytes).toString('utf8');
  });
};

/**
 * Git does not quote spaces, so `diff --git a/x b/x` cannot be split on them.
 * Renames and copies name both paths on their own lines. Otherwise both sides
 * name the same path, so the separator is the middle of the header.
 *
 * @param {string} patch
 */
const getPatchPath = (patch) => {
  const [metadata] = patch.split('\n@@', 1);
  const paths = metadata.split('\n', 1)[0].slice('diff --git '.length);
  const moved = metadata.match(/\n(?:rename|copy) to ([^\n]+)/);
  return moved
    ? unquoteGitPath(moved[1])
    : unquoteGitPath(paths.slice((paths.length + 1) / 2)).slice('b/'.length);
};

/** @param {string} rawPatch @returns {Map<string, {binary: boolean; patch: string}>} */
const splitPatchByPath = (rawPatch) => {
  const patches = new Map();
  const starts = [];
  // The `m` flag would also match after a carriage return inside a changed line.
  const pattern = /(?<=^|\n)diff --git /g;
  let match;

  while ((match = pattern.exec(rawPatch))) {
    starts.push(match.index);
  }

  for (let index = 0; index < starts.length; index += 1) {
    const start = starts[index];
    const end = starts[index + 1] ?? rawPatch.length;
    const patch = rawPatch.slice(start, end);
    const path = getPatchPath(patch);
    if (path) {
      patches.set(path, { binary: BINARY_DIFF_MARKER.test(patch), patch });
    }
  }

  return patches;
};

/**
 * @param {string} repoRoot
 * @param {WorkingTreeSectionKind} kind
 * @param {{showWhitespace?: boolean}} [options]
 * @returns {Promise<Map<string, {binary: boolean; patch: string}>>}
 */
const readPatchMap = async (repoRoot, kind, options = {}) => {
  const whitespaceArgs = getWhitespaceDiffArgs(options);
  const args = [
    'diff',
    ...(kind === 'staged' ? ['--cached'] : []),
    '--patch',
    '--no-ext-diff',
    // Leave out unmerged paths, because Git lists them without a patch.
    '--diff-filter=u',
    // Override `diff.submodule`, because its other formats are not patches of the submodule path.
    '--submodule=short',
    // Override prefix settings such as `diff.noprefix`, so paths are parsed reliably.
    '--src-prefix=a/',
    '--dst-prefix=b/',
    ...whitespaceArgs,
  ];
  return splitPatchByPath(await git(repoRoot, args));
};

/** @param {string} repoRoot @returns {Promise<Array<StatusItem>>} */
const listUntrackedItems = async (repoRoot) => {
  const [rawFiles, rawDirectories] = await Promise.all([
    git(repoRoot, [
      'ls-files',
      '--others',
      '--exclude-standard',
      '-z',
      '--',
      '.',
      ...generatedDirectoryPathspecExcludes,
    ]),
    git(repoRoot, [
      'ls-files',
      '--others',
      '--exclude-standard',
      '--directory',
      '-z',
      '--',
      ...generatedDirectoryPathspecs,
    ]),
  ]);
  const paths = rawFiles.split('\0').filter(Boolean).sort();
  /** @type {Array<StatusItem>} */
  const items = paths.slice(0, MAX_UNTRACKED_INITIAL_ITEMS).map((path) => ({
    path,
    staged: false,
    status: 'untracked',
    unstaged: true,
    untracked: true,
  }));

  if (paths.length > MAX_UNTRACKED_INITIAL_ITEMS) {
    const omitted = paths.length - MAX_UNTRACKED_INITIAL_ITEMS;
    items.push({
      directory: true,
      path: `Untracked files not shown (${omitted} more)`,
      staged: false,
      status: 'untracked',
      summary: createSummary(`${omitted} untracked files are not shown.`, {
        canLoad: false,
        fileCount: omitted,
        loadState: 'directory',
      }),
      unstaged: true,
      untracked: true,
    });
  }

  for (const path of rawDirectories.split('\0').filter(Boolean)) {
    items.push({
      directory: true,
      path: path.endsWith('/') ? path.slice(0, -1) : path,
      staged: false,
      status: 'untracked',
      unstaged: true,
      untracked: true,
    });
  }

  const unique = new Map();
  for (const item of items) {
    unique.set(item.path, item);
  }

  return [...unique.values()].sort(fileSort);
};

/**
 * @param {string} launchPath
 * @param {{eagerContents?: boolean; showWhitespace?: boolean}} [options]
 * @returns {Promise<RepositoryState>}
 */
const readWorkingTreeState = async (launchPath, options = {}) => {
  const repoRoot = (await git(launchPath, ['rev-parse', '--show-toplevel'])).trim();
  const shouldUsePatchOnly = options.eagerContents === false;
  const [trackedStatus, untrackedItems, stagedPatches, unstagedPatches] = await Promise.all([
    git(repoRoot, ['status', '--porcelain=v1', '-z', '-uno']),
    listUntrackedItems(repoRoot),
    shouldUsePatchOnly ? readPatchMap(repoRoot, 'staged', options) : new Map(),
    shouldUsePatchOnly ? readPatchMap(repoRoot, 'unstaged', options) : new Map(),
  ]);
  const status = [...parseStatus(trackedStatus), ...untrackedItems].sort(fileSort);
  /** @type {Array<ChangedFile>} */
  const files = new Array(status.length);
  // Untracked files need separate stat and read calls. Bound concurrency for
  // large working trees and retain Git order even when reads finish out of order.
  let cursor = 0;
  async function readFiles() {
    while (cursor < status.length) {
      const index = cursor++;
      const item = status[index];
      /** @type {Array<DiffSection>} */
      const sections = [];

      if (item.staged) {
        sections.push(
          await createSection(repoRoot, item, 'staged', {
            patch: stagedPatches.get(item.path),
            patchOnly: shouldUsePatchOnly,
            showWhitespace: options.showWhitespace,
          }),
        );
      }

      if (item.unstaged) {
        sections.push(
          await createSection(repoRoot, item, 'unstaged', {
            patch: item.status === 'conflicted' ? undefined : unstagedPatches.get(item.path),
            patchOnly: shouldUsePatchOnly,
            showWhitespace: options.showWhitespace,
          }),
        );
      }

      const fingerprint = getFingerprint(
        `${item.status}\n${item.oldPath || ''}\n${sections
          .map(
            (section) =>
              `${section.loadState || 'ready'}\n${section.binary ? 'binary' : 'text'}\n${
                section.patch
              }\n${section.summary?.reason || ''}\n${section.summary?.fingerprint || ''}\n${
                section.oldFile?.contents || ''
              }\n${section.newFile?.contents || ''}`,
          )
          .join('\n')}`,
      );

      files[index] = {
        fingerprint,
        oldPath: item.oldPath,
        path: item.path,
        sections,
        status: item.status,
      };
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, status.length) }, readFiles));

  return {
    files,
    generatedAt: Date.now(),
    launchPath,
    root: repoRoot,
    source: {
      type: 'working-tree',
    },
  };
};

// A search or a viewport full of images can request several paths at once.
// Share only the running Git command. The next read sees fresh index state.
/** @type {Map<string, Promise<Map<string, StatusItem>>>} */
const pendingStatus = new Map();
/** @param {string} repoRoot @param {string} path @returns {Promise<StatusItem>} */
const getStatusItemForPath = async (repoRoot, path) => {
  let pending = pendingStatus.get(repoRoot);
  if (!pending) {
    pending = git(repoRoot, ['status', '--porcelain=v1', '-z', '-uno'])
      .then((raw) => new Map(parseStatus(raw).map((item) => [item.path, item])))
      .finally(() => pendingStatus.delete(repoRoot));
    pendingStatus.set(repoRoot, pending);
  }
  const trackedItem = (await pending).get(path);
  if (trackedItem) {
    return trackedItem;
  }

  const stat = await readFileStat(repoRoot, path);
  return {
    directory: Boolean(stat?.isDirectory()),
    path,
    staged: false,
    status: 'untracked',
    unstaged: true,
    untracked: true,
  };
};

/** @param {string} launchPath @param {DiffSectionContentRequest} request */
const readDiffSectionContent = async (launchPath, request) => {
  const repoRoot = (await git(launchPath, ['rev-parse', '--show-toplevel'])).trim();
  const path = validateRepositoryPath(request.path);
  if (request.kind === 'commit' || request.source?.type === 'commit') {
    throw new Error('Lazy loading commit diffs is not supported.');
  }

  const item = await getStatusItemForPath(repoRoot, path);
  return createSection(repoRoot, item, /** @type {WorkingTreeSectionKind} */ (request.kind), {
    force: request.force,
    showWhitespace: request.showWhitespace,
  });
};

/**
 * @param {string} launchPath
 * @param {DiffImageContentRequest} request
 * @returns {Promise<DiffImageContentResult>}
 */
const readDiffImageContent = async (launchPath, request) => {
  try {
    const repoRoot = (await git(launchPath, ['rev-parse', '--show-toplevel'])).trim();
    const path = validateRepositoryPath(request.path);
    if (request.kind === 'commit' || request.source?.type === 'commit') {
      throw new Error('Commit image diffs are loaded through the commit reader.');
    }

    const item = await getStatusItemForPath(repoRoot, path);
    const oldPath = item.oldPath || item.path;
    const [oldImage, newImage] =
      request.kind === 'staged'
        ? await Promise.all([
            readGitImageFile(repoRoot, 'HEAD', oldPath),
            readIndexImageFile(repoRoot, item.path),
          ])
        : await Promise.all([
            item.untracked
              ? undefined
              : readIndexImageFile(repoRoot, item.path, item.conflictStage),
            readWorkingTreeImageFile(repoRoot, item.path),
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

/** @param {string} repoRoot @param {ReadonlyArray<string>} args */
const gitOrEmpty = async (repoRoot, args) => {
  try {
    return await git(repoRoot, args);
  } catch {
    return '';
  }
};

/** @param {string} launchPath */
const readGitIdentity = async (launchPath) => {
  const [configuredName, configuredEmail] = await Promise.all([
    gitOrEmpty(launchPath, ['config', '--get', 'user.name']),
    gitOrEmpty(launchPath, ['config', '--get', 'user.email']),
  ]);
  const email = configuredEmail.trim();
  const name = configuredName.trim();

  return {
    email,
    gravatarUrl: email
      ? `https://www.gravatar.com/avatar/${getGravatarHash(email)}?s=80&d=identicon`
      : undefined,
    name,
  };
};

module.exports = {
  readDiffSectionContent,
  readDiffImageContent,
  readGitIdentity,
  readRepositoryChangeSignature,
  readWorkingTreeState,
};
