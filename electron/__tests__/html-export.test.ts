import { createRequire } from 'node:module';
import { gunzipSync } from 'node:zlib';
import { expect, test, vi } from 'vite-plus/test';
import type {
  DiffImageContentRequest,
  DiffImageContentResult,
  DiffSection,
  DiffSectionContentRequest,
  HtmlExportPayload,
  SharedWalkthroughSnapshot,
} from '../../core/types.ts';

const require = createRequire(import.meta.url);
const { createHtmlExportPayload, embedHtmlExportPayload, getHtmlExportName } =
  require('../html-export.cjs') as {
    createHtmlExportPayload: (options: {
      codiffVersion: string;
      readImage: (request: DiffImageContentRequest) => Promise<DiffImageContentResult>;
      readSection: (request: DiffSectionContentRequest) => Promise<DiffSection>;
      snapshot: SharedWalkthroughSnapshot;
    }) => Promise<HtmlExportPayload>;
    embedHtmlExportPayload: (template: string, payload: HtmlExportPayload) => string;
    getHtmlExportName: (snapshot: SharedWalkthroughSnapshot) => string;
  };

const section = (id: string, overrides: Partial<DiffSection> = {}): DiffSection => ({
  binary: false,
  id,
  kind: 'unstaged',
  loadState: 'ready',
  patch: `patch ${id}`,
  ...overrides,
});

const file = (path: string, ...sections: ReadonlyArray<DiffSection>) => ({
  fingerprint: path,
  path,
  sections,
  sharedViewedHunks: ['viewed-hunk'],
  status: 'modified' as const,
});

const source = { type: 'working-tree' } as const;
const createSnapshot = (
  overrides: Partial<SharedWalkthroughSnapshot> = {},
): SharedWalkthroughSnapshot => ({
  branch: 'feat/export',
  codiffVersion: 'dev',
  exportedAt: '2026-01-01T00:00:00.000Z',
  files: [],
  kind: 'codiff-walkthrough-share',
  preferences: {
    codeFontFamily: 'Fira Code',
    codeFontSize: 13,
    diffStyle: 'split',
    showWhitespace: true,
    theme: 'system',
    wordWrap: false,
  },
  repository: { root: '/Users/ada/work/project', source },
  version: 1,
  walkthrough: {
    agent: 'claude',
    chapters: [],
    context: { version: 1 } as never,
    focus: '',
    generatedAt: '2026-01-01T00:00:00.000Z',
    kind: 'narrative',
    repo: { branch: 'feat/export', root: '/Users/ada/work/project' },
    source,
    support: [],
    title: 'Export',
    version: 4,
  },
  ...overrides,
});

const unavailable = vi.fn(async () => ({ reason: 'none', status: 'unavailable' as const }));

test('exports leave out local paths, viewed state and session context', async () => {
  const payload = await createHtmlExportPayload({
    codiffVersion: '2.2.0',
    readImage: unavailable,
    readSection: vi.fn(),
    snapshot: createSnapshot({ files: [file('a.ts', section('a'))] }),
  });

  expect(payload.snapshot.codiffVersion).toBe('2.2.0');
  expect(payload.snapshot.repository.root).toBe('project');
  expect(payload.snapshot.walkthrough).not.toHaveProperty('context');
  expect(payload.snapshot.files[0]).not.toHaveProperty('sharedViewedHunks');
  expect(JSON.stringify(payload)).not.toContain('/Users/ada');
});

test('exports embed deferred files and images in their original position', async () => {
  const image = { status: 'ready' as const };
  const readImage = vi.fn(async () => image);
  const readSection = vi.fn(async ({ path }: DiffSectionContentRequest) => {
    if (path === 'broken.ts') {
      throw new Error('gone');
    }
    return section(path, { patch: 'loaded' });
  });
  const { images, snapshot } = await createHtmlExportPayload({
    codiffVersion: '2.2.0',
    readImage,
    readSection,
    snapshot: createSnapshot({
      files: [
        file('a.ts', section('a')),
        file('large.ts', section('large', { loadState: 'deferred' })),
        file('logo.png', section('logo', { binary: true, loadState: 'binary' })),
        file('broken.ts', section('broken', { loadState: 'deferred' })),
        file(
          'huge.ts',
          section('huge', {
            loadState: 'deferred',
            summary: { canLoad: false, reason: 'Too large' },
          }),
        ),
      ],
    }),
  });

  expect(snapshot.files.map(({ path }) => path)).toEqual([
    'a.ts',
    'large.ts',
    'logo.png',
    'broken.ts',
    'huge.ts',
  ]);
  expect(snapshot.files[0].sections[0].patch).toBe('patch a');
  expect(snapshot.files[1].sections[0].patch).toBe('loaded');
  expect(images).toEqual({ 'unstaged:logo.png': image });
  expect(snapshot.files[3].sections[0]).toMatchObject({
    loadState: 'error',
    summary: { canLoad: false },
  });
  expect(readSection).toHaveBeenCalledTimes(2);
  expect(readSection).toHaveBeenCalledWith({
    force: true,
    kind: 'unstaged',
    path: 'large.ts',
    showWhitespace: true,
    source,
  });
});

test('diff contents cannot break out of the exported page', async () => {
  const hostile = '</script><script>alert(1)</script> $& <!-- é 🎉';
  const payload = {
    images: {},
    snapshot: createSnapshot({ files: [file('a.html', section('a', { patch: hostile }))] }),
  };
  const html = embedHtmlExportPayload(
    '<script>viewer</script><script>__CODIFF_EXPORT_PAYLOAD__</script>',
    payload,
  );

  expect(html).not.toContain('alert(1)');
  const encoded = html.match(/viewer<\/script><script>([\w+/=]+)<\/script>$/)?.[1];
  expect(JSON.parse(gunzipSync(Buffer.from(encoded!, 'base64')).toString())).toEqual(payload);
  expect(() => embedHtmlExportPayload('<html></html>', payload)).toThrow('Build Codiff');
});

test('export names identify the review and stay valid file names', () => {
  const name = (repositorySource: SharedWalkthroughSnapshot['repository']['source']) =>
    getHtmlExportName(
      createSnapshot({ repository: { root: '/work/my project', source: repositorySource } }),
    );
  expect(name(source)).toBe('my-project-feat-export.html');
  expect(name({ ref: '0123456789abcdef', type: 'commit' })).toBe('my-project-0123456789ab.html');
  expect(
    name({ number: 7, type: 'pull-request', url: 'https://github.com/owner/repo/pull/7' }),
  ).toBe('my-project-pr-7.html');
});
