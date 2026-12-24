import { expect, test } from 'vite-plus/test';
import { parseReviewLink, reviewLinkArgument } from '../review-link.js';

test('accepts only a GitHub pull request and preserves the project spelling', () => {
  const native = 'codiff://github.com/Some-Org/Mixed_case.js/pull/42';
  expect(parseReviewLink(native + '/')).toEqual({
    native,
    number: 42,
    repo: 'Some-Org/Mixed_case.js',
    url: 'https://github.com/Some-Org/Mixed_case.js/pull/42',
  });
  expect(reviewLinkArgument(['Codiff.exe', '--', native, '--original-process-start-time=5'])).toBe(
    native,
  );
  expect(reviewLinkArgument(['codiff', 'https://github.com/o/r/pull/2'])).toBeUndefined();
});

test('rejects non-PR routes, other hosts, paths, and extra parameters', () => {
  for (const path of [
    'evil.example/o/r/pull/1',
    'github.com@evil.example/o/r/pull/1',
    'github.com/o/../pull/1',
    'github.com/o/%2e%2e/pull/1',
    'github.com/-o/r/pull/1',
    'github.com/o/r/pull/0',
    'github.com/o/r/pull/2147483648',
    'github.com/o/r/issues/1',
    'github.com/o/r/pull/1?clone=true',
    'github.com/o/r/pull/1#merge',
    'github.com/o/r/pull/1/files',
    'github.com/o/r/pull/1 --apply-update',
  ]) {
    expect(parseReviewLink('codiff://' + path), path).toBeNull();
  }
});
