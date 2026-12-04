import { expect, test } from 'vite-plus/test';
import { linkRepositoryFiles, readRepositoryFileLink } from '../lib/review-chat-links.ts';

const root = '/Users/me/repo';

/** The file each link in the Markdown opens, as a click on it would read it. */
const readLinks = (markdown: string) =>
  [...linkRepositoryFiles(markdown, root, new Set()).matchAll(/\]\(([^)]+)\)/g)].map(([, target]) =>
    readRepositoryFileLink(target!),
  );

test('a link to a file opens that file, however the agent wrote it', () => {
  expect(
    readLinks(
      '[a](core/App.tsx#L12) [b](core/App.tsx:12-20) [c](/Users/me/repo/core/My%20File.ts#L3-L9) [d](./README.md)',
    ),
  ).toEqual([
    { lineNumber: 12, path: 'core/App.tsx' },
    { lineNumber: 12, path: 'core/App.tsx' },
    { lineNumber: 3, path: 'core/My File.ts' },
    { path: 'README.md' },
  ]);
});

test('web links, links outside the repository and code blocks are left as written', () => {
  const markdown = [
    '[site](https://example.com/a.ts#L3) [up](../other/secret.ts) [abs](/etc/passwd)',
    '```',
    '[code](core/App.tsx)',
    '```',
  ].join('\n');

  expect(linkRepositoryFiles(markdown, root, new Set())).toBe(markdown);
  expect(readRepositoryFileLink('https://example.com/a.ts#L3')).toBeNull();
});
