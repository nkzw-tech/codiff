import { useCallback, useRef, useState } from 'react';
import type { ReviewSummaryDraft } from '../../types.ts';
import { ReviewDraftWriter } from '../data/review-drafts.ts';

type Summary = {
  body?: string;
  error?: string;
  saved?: ReviewSummaryDraft | null;
};

// A submit shortcut may follow the last edit before React renders it. Read
// the text and the SQLite reservation from the same synchronous snapshot.
export function useReviewSummaryDraft(
  scope: string | undefined,
  id: string,
  reviewedHead?: string,
  reviewedBase?: string,
  initial?: ReviewSummaryDraft | null,
) {
  const [summary, render] = useState<Summary>({ body: initial?.body, saved: initial });
  const latest = useRef(summary);
  const writer = useRef<ReviewDraftWriter | null>(null);
  const update = useCallback((next: Summary) => {
    latest.current = next;
    render(next);
  }, []);
  const reset = useCallback(
    (saved?: ReviewSummaryDraft | null) => {
      writer.current = null;
      update({ body: saved?.body, saved });
    },
    [update],
  );
  const change = (body: string) => {
    if (!scope || !window.codiff?.changeReviewDraft) {
      update({ body });
      return;
    }
    writer.current ??= new ReviewDraftWriter(scope, id, latest.current.saved);
    try {
      const saved = writer.current.write({ body, reviewedBase, reviewedHead });
      update({ body, saved });
    } catch (error) {
      update({
        body,
        error: error instanceof Error ? error.message : String(error),
        saved: writer.current.saved,
      });
    }
  };
  return { change, latest, reset, summary };
}
