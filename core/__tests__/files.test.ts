import { expect, test } from 'vite-plus/test';
import {
  abbreviateHomePath,
  splitRepositoryPath,
  groupedPath,
  groupedTreeSort,
  nextUnviewedPath,
  sortFiles,
} from '../lib/files.ts';
import { createChangedFile } from './helpers/fixtures.ts';

test('abbreviates the home directory but keeps the rest of the path complete', () => {
  expect(abbreviateHomePath('/Users/hafez/dev/websites/blog')).toBe('~/dev/websites/blog');
  expect(abbreviateHomePath('/home/ada/projects/analytical-engine')).toBe(
    '~/projects/analytical-engine',
  );
  expect(abbreviateHomePath(String.raw`C:\Users\Ada\dev\analytical-engine`)).toBe(
    String.raw`~\dev\analytical-engine`,
  );
  expect(abbreviateHomePath('/srv/git/deploy-tools')).toBe('/srv/git/deploy-tools');
});

test('splits a home repository path into a head and a repository tail', () => {
  expect(splitRepositoryPath('/Users/hafez/dev/websites/blog')).toEqual({
    head: '~/dev/websites',
    tail: '/blog',
  });
  expect(splitRepositoryPath('/home/ada/projects/analytical-engine')).toEqual({
    head: '~/projects',
    tail: '/analytical-engine',
  });
});

test('keeps paths outside the home directory absolute', () => {
  expect(splitRepositoryPath('/srv/git/deploy-tools')).toEqual({
    head: '/srv/git',
    tail: '/deploy-tools',
  });
  expect(splitRepositoryPath('/repo')).toEqual({ head: '', tail: '/repo' });
});

test('splits and abbreviates Windows repository paths', () => {
  expect(splitRepositoryPath(String.raw`C:\Users\Ada\dev\analytical-engine`)).toEqual({
    head: String.raw`~\dev`,
    tail: String.raw`\analytical-engine`,
  });
  expect(splitRepositoryPath('C:/Users/Ada/dev/analytical-engine')).toEqual({
    head: '~/dev',
    tail: '/analytical-engine',
  });
  expect(splitRepositoryPath(String.raw`D:\srv\deploy-tools`)).toEqual({
    head: String.raw`D:\srv`,
    tail: String.raw`\deploy-tools`,
  });
});

test('handles the home directory itself and short paths', () => {
  expect(splitRepositoryPath('/Users/hafez')).toEqual({ head: '', tail: '~' });
  expect(splitRepositoryPath('~/blog')).toEqual({ head: '~', tail: '/blog' });
});

test('production-first paths in the tree match diff order without changing file identities', () => {
  const files = [
    'docs/index.md',
    'src/z.ts',
    'src/a.test.ts',
    'a.ts',
    'src/nested/x.ts',
    'tests/b.ts',
  ].map((path) => createChangedFile(path));
  const ordered = sortFiles(files, true);
  expect(ordered.map((file) => file.path)).toEqual([
    'src/nested/x.ts',
    'src/z.ts',
    'a.ts',
    'src/a.test.ts',
    'tests/b.ts',
    'docs/index.md',
  ]);
  const rows = files
    .map((file) => ({ isDirectory: false, path: groupedPath(file.path) }))
    .sort(groupedTreeSort);
  expect(rows.map((row) => row.path)).toEqual(ordered.map((file) => groupedPath(file.path)));
  expect(ordered[1]).toBe(files[1]);
  expect(sortFiles(files, false)[0]).toBe(files[0]);
});
test('next unviewed wraps around, respects filters, and counts stale fingerprints as unviewed', () => {
  const a = createChangedFile('a.ts'),
    b = createChangedFile('b.ts'),
    c = createChangedFile('c.ts');
  const viewed = { [a.path]: 'previous', [b.path]: b.fingerprint, [c.path]: c.fingerprint };
  expect(nextUnviewedPath([a, b, c], viewed, b.path)).toBe(a.path);
  expect(nextUnviewedPath([b, c], viewed, b.path)).toBeNull();
  expect(nextUnviewedPath([], viewed, null)).toBeNull();
});
