import { expect, test } from 'vite-plus/test';
import { groupedPath, groupedTreeSort, nextUnviewedPath, sortFiles } from '../lib/files.ts';
import { createChangedFile } from './helpers/fixtures.ts';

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
