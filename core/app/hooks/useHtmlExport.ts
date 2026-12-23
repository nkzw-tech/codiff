import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { createPlaceholderWalkthrough, createReviewSnapshot } from '../../lib/review-snapshot.ts';
import { getSourceLabel } from '../../lib/source.ts';
import type { CodiffPreferences, NarrativeWalkthrough, RepositoryState } from '../../types.ts';

const GITHUB_ATTACHMENT_LIMIT = 25 * 1024 * 1024;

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
        } else if (result.status === 'saved' && result.size > GITHUB_ATTACHMENT_LIMIT) {
          window.alert(
            `The export is ${Math.ceil(result.size / 1024 / 1024)} MB. GitHub only accepts attachments up to 25 MB.`,
          );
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
