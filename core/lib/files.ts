import type { ChangedFile, GitFileStatus } from '../types.ts';
import { getDiffFileCategory } from './diff-summary.ts';

export const statusForTree: Record<
  GitFileStatus,
  'added' | 'deleted' | 'modified' | 'renamed' | 'untracked'
> = {
  added: 'added',
  conflicted: 'modified',
  deleted: 'deleted',
  modified: 'modified',
  renamed: 'renamed',
  untracked: 'untracked',
};

export const fileTreeSort = (
  left: { isDirectory: boolean; path: string; segments?: ReadonlyArray<string> },
  right: { isDirectory: boolean; path: string; segments?: ReadonlyArray<string> },
) => compareTreePaths(left.path, right.path);

export const abbreviateHomePath = (path: string) =>
  path
    .replace(/^\/Users\/[^/]+(?=\/|$)/, '~')
    .replace(/^\/home\/[^/]+(?=\/|$)/, '~')
    .replace(/^[A-Za-z]:[/\\]Users[/\\][^/\\]+(?=[/\\]|$)/, '~');

/**
 * Splits a repository path into a shrinkable head and the repository's own
 * directory, so the sidebar can keep the repository name visible and put the
 * ellipsis in the middle when the full path overflows.
 */
export const splitRepositoryPath = (path: string) => {
  const homePath = abbreviateHomePath(path);
  const separator = Math.max(homePath.lastIndexOf('/'), homePath.lastIndexOf('\\'));
  return separator > 0
    ? { head: homePath.slice(0, separator), tail: homePath.slice(separator) }
    : { head: '', tail: homePath };
};

function compareTreePaths(leftPath: string, rightPath: string) {
  const leftParts = leftPath.split('/');
  const rightParts = rightPath.split('/');
  const length = Math.min(leftParts.length, rightParts.length);

  for (let index = 0; index < length; index += 1) {
    const left = leftParts[index];
    const right = rightParts[index];
    if (left === right) {
      continue;
    }

    const leftIsDirectory = index < leftParts.length - 1;
    const rightIsDirectory = index < rightParts.length - 1;
    if (leftIsDirectory !== rightIsDirectory) {
      return leftIsDirectory ? -1 : 1;
    }

    return left.localeCompare(right);
  }

  return leftParts.length - rightParts.length;
}

const groupNames = { other: 'Other', prod: 'Production', tests: 'Tests' };
const groups = [groupNames.prod, groupNames.tests, groupNames.other];
export const groupedPath = (path: string) => groupNames[getDiffFileCategory(path)] + '/' + path;

export const groupedTreeSort: typeof fileTreeSort = (left, right) =>
  groups.indexOf(left.path.split('/')[0]) - groups.indexOf(right.path.split('/')[0]) ||
  fileTreeSort(left, right);

export const sortFiles = (files: ReadonlyArray<ChangedFile>, productionFirst = false) => {
  const sorted = [...files].sort((a, b) => compareTreePaths(a.path, b.path));
  if (!productionFirst) {
    return sorted;
  }
  const buckets = Object.groupBy(sorted, (file) => getDiffFileCategory(file.path));
  return [...(buckets.prod ?? []), ...(buckets.tests ?? []), ...(buckets.other ?? [])];
};

export function nextUnviewedPath(
  files: ReadonlyArray<ChangedFile>,
  viewed: Readonly<Record<string, string>>,
  path: string | null,
) {
  const start = files.findIndex((file) => file.path === path);
  for (let i = 1; i <= files.length; i++) {
    const file = files[(start + i) % files.length];
    if (viewed[file.path] !== file.fingerprint) {
      return file.path;
    }
  }
  return null;
}

export const fuzzyMatches = (path: string, query: string) => {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) {
    return true;
  }

  const normalizedPath = path.toLowerCase();
  let pathIndex = 0;
  for (const character of normalizedQuery) {
    pathIndex = normalizedPath.indexOf(character, pathIndex);
    if (pathIndex === -1) {
      return false;
    }
    pathIndex += 1;
  }
  return true;
};
