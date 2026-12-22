import { useCallback, useEffect } from 'react';
import { type EntityOf, view, useView } from 'react-fate';
import type { ReviewRequestListQuery } from '../../types.ts';
import { type CodiffClient, useCodiffClient } from '../data/client.ts';
import type { ReviewRequestResult } from '../data/review.ts';
const IndexView = view<EntityOf<CodiffClient, 'ReviewWorkspace'>>()({ requestKeys: true });
const RequestView = view<EntityOf<CodiffClient, 'ReviewRequestResult'>>()({ result: true });

export function useReviewRequests(query: Omit<ReviewRequestListQuery, 'cursor'>, active: boolean) {
  const { filter, projectId, search, sort } = query;
  const key = JSON.stringify([projectId, filter, search, sort]);
  const client = useCodiffClient();
  const { requestKeys } = useView(IndexView, client.ref('ReviewWorkspace', 'main', IndexView));
  const result = useView(
    RequestView,
    requestKeys.includes(key) ? client.ref('ReviewRequestResult', key, RequestView) : null,
  )?.result;
  const readCached = useCallback(
    () =>
      client.peekView(RequestView, client.ref('ReviewRequestResult', key, RequestView))?.data
        .result,
    [client, key],
  );
  const load = useCallback(
    (cursor?: string) => {
      const cached = readCached();
      if (!projectId || cached?.loading) {
        return;
      }
      const previousPage = cached?.page;
      const pending = { error: cached?.error, loading: true, page: previousPage };
      void client.mutations.review.requests({ input: { id: key, result: pending } });
      const update = (next: ReviewRequestResult) => {
        // A result that has since been evicted or superseded must not resurrect an old query.
        if (readCached() === pending) {
          void client.mutations.review.requests({ input: { id: key, result: next } });
        }
      };
      void window.codiff.listReviewRequests({ cursor, filter, projectId, search, sort }).then(
        (page) => {
          const entries = new Map(
            (cursor ? (previousPage?.entries ?? []) : []).map((entry) => [entry.source.url, entry]),
          );
          for (const entry of page.entries) {
            entries.set(entry.source.url, entry);
          }
          update({
            page: {
              entries: [...entries.values()],
              loadedAt: Date.now(),
              nextCursor: page.nextCursor,
              pages: cursor ? (previousPage?.pages ?? 0) + 1 : 1,
            },
          });
        },
        (error: unknown) => {
          update({
            error: error instanceof Error ? error.message : String(error),
            page: previousPage,
            retryCursor: cursor,
          });
        },
      );
    },
    [client, filter, key, projectId, search, readCached, sort],
  );

  useEffect(() => {
    if (!active) {
      return;
    }
    const cached = readCached();
    // Refresh a stale first page without resetting a longer list on tab changes.
    if (!cached || (cached.page?.pages === 1 && Date.now() - cached.page.loadedAt > 60_000)) {
      load();
    }
  }, [active, load, readCached]);

  return {
    error: result?.error,
    load,
    loading: !result || result.loading === true,
    page: result?.page,
    retry: () => load(result?.retryCursor),
  };
}
