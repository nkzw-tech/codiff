import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { createPlaceholderWalkthrough, createReviewSnapshot } from '../../lib/review-snapshot.ts';
import { getSourceLabel } from '../../lib/source.ts';
import type { CodiffPreferences, NarrativeWalkthrough, RepositoryState } from '../../types.ts';

type UseHtmlExportOptions = {
  narrativeWalkthroughRef: RefObject<NarrativeWalkthrough | null>;
  preferencesRef: RefObject<CodiffPreferences>;
  stateRef: RefObject<RepositoryState | null>;
};

export function useHtmlExport({
  narrativeWalkthroughRef,
  preferencesRef,
  stateRef,
}: UseHtmlExportOptions) {
  const exportingRef = useRef(false);

  const exportHtml = useCallback(() => {
    const state = stateRef.current;
    if (!state || exportingRef.current) {
      return;
    }

    const snapshot = createReviewSnapshot(
      state,
      narrativeWalkthroughRef.current ??
        createPlaceholderWalkthrough(state, getSourceLabel(state.source)),
      preferencesRef.current,
    );
    exportingRef.current = true;
    void window.codiff
      .exportHtml({
        ...snapshot,
        repository: { ...snapshot.repository, generalComments: state.generalComments },
      })
      .then((result) => {
        if (result.status === 'failed') {
          window.alert(`Could not export to HTML: ${result.reason}`);
        }
      })
      .catch((error: unknown) => {
        window.alert(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        exportingRef.current = false;
      });
  }, [narrativeWalkthroughRef, preferencesRef, stateRef]);

  useEffect(() => window.codiff.onExportHtmlRequest(exportHtml), [exportHtml]);

  return exportHtml;
}
