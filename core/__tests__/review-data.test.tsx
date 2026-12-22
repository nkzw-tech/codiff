/** @vitest-environment jsdom */
import { act, useLayoutEffect } from 'react';
import { type EntityOf, view } from 'react-fate';
import { afterEach, expect, test, vi } from 'vite-plus/test';
import { type CodiffClient, useCodiffClient } from '../app/data/client.ts';
import { CodiffProvider } from '../app/data/Provider.tsx';
import { reviewRevisionId } from '../app/data/review.ts';
import { useReviewComments, useReviewDocument, useViewedFiles } from '../app/data/useReviewData.ts';
import { useReviewRequests } from '../app/hooks/useReviewRequests.ts';
import type { RepositoryState, ReviewRequestPage } from '../types.ts';
import { createChangedFile } from './helpers/fixtures.ts';
import { renderReact } from './helpers/react.tsx';

const initial: RepositoryState = {
  branch: 'main',
  files: [createChangedFile('src/app.ts')],
  generatedAt: 1,
  launchPath: '/repo',
  root: '/repo',
  source: { type: 'working-tree' },
};

afterEach(() => vi.unstubAllGlobals());

test('a source change releases the previous diff and keeps sessions separate by checkout', async () => {
  const Revision = view<EntityOf<CodiffClient, 'ReviewRevision'>>()({ document: true });
  vi.stubGlobal('codiff', {});
  let client!: CodiffClient;
  let review!: ReturnType<typeof useReviewDocument>;
  function Document() {
    const current = useReviewDocument();
    const activeClient = useCodiffClient();
    useLayoutEffect(() => {
      client = activeClient;
      review = current;
    }, [activeClient, current]);
    return current.state?.root;
  }
  await using mounted = await renderReact(
    <CodiffProvider>
      <Document />
    </CodiffProvider>,
  );
  await act(async () => {
    review.setState(initial);
    review.setState((state) => state && { ...state, branch: 'feature' });
    review.setState(
      (state) => state && { ...state, files: [...state.files, createChangedFile('README.md')] },
    );
  });
  const ref = client.ref('ReviewRevision', reviewRevisionId(initial), Revision);
  expect(review.state?.branch).toBe('feature');
  expect(client.peekView(Revision, ref)?.data.document.files).toHaveLength(2);
  const other = { ...initial, root: '/other' };
  await act(async () => {
    review.saveSession(initial, {
      collapsed: new Set(['src/app.ts']),
      expandedReviewKeys: new Set(),
      reviewComments: [],
      selectedPath: 'src/app.ts',
      viewed: {},
      walkthroughError: null,
      walkthroughFiles: [],
    });
    review.setState(other);
  });
  expect(mounted.container.textContent).toBe('/other');
  expect(client.peekView(Revision, ref)?.data).toBeUndefined();
  expect(review.readSession(other)).toBeUndefined();
  expect(review.readSession(initial)?.collapsed.has('src/app.ts')).toBe(true);
});

test('viewed file updates compose and stay isolated from comment readers', async () => {
  vi.stubGlobal('codiff', {});
  const renderedComments = vi.fn();
  let update!: ReturnType<typeof useViewedFiles>[1];
  function Comments() {
    const [comments] = useReviewComments();
    renderedComments(comments);
    return comments.length;
  }
  function Viewed() {
    const [viewed, setViewed] = useViewedFiles();
    useLayoutEffect(() => {
      update = setViewed;
    }, [setViewed]);
    return Object.keys(viewed).join(',');
  }
  await using mounted = await renderReact(
    <CodiffProvider>
      <Comments />
      <Viewed />
    </CodiffProvider>,
  );
  renderedComments.mockClear();
  await act(async () => {
    update((before) => ({ ...before, a: 'first' }));
    update((before) => ({ ...before, b: 'second' }));
  });
  expect(mounted.container.textContent).toBe('0a,b');
  expect(renderedComments).not.toHaveBeenCalled();
});

function Requests({ search }: { search: string }) {
  const { loading, page } = useReviewRequests(
    { filter: 'all', projectId: 'owner/repo', search, sort: 'updated' },
    true,
  );
  return loading ? 'loading' : page?.nextCursor;
}

const tree = (search: string) => (
  <CodiffProvider>
    <Requests search={search} />
    <Requests search={search} />
  </CodiffProvider>
);

test('multiple readers share pending PR pages and late results stay with the original query', async () => {
  const pending = Promise.withResolvers<ReviewRequestPage>();
  const listReviewRequests = vi
    .fn()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue({ entries: [], nextCursor: 'second' });
  vi.stubGlobal('codiff', { listReviewRequests });
  await using mounted = await renderReact(tree('first'));
  expect(listReviewRequests).toHaveBeenCalledTimes(1);
  await mounted.rerender(tree('second'));
  await act(async () => {
    pending.resolve({ entries: [], nextCursor: 'first' });
  });
  expect(mounted.container.textContent).toBe('secondsecond');
  await mounted.rerender(tree('first'));
  expect(mounted.container.textContent).toBe('firstfirst');
  expect(listReviewRequests).toHaveBeenCalledTimes(2);
});
