import { createContext, use, useLayoutEffect } from 'react';

// The host can register each unsaved editor until its draft clears or it unmounts.
export const PendingReviewDraftContext = createContext<(() => () => void) | null>(null);

export function usePendingReviewDraft(pending: boolean) {
  const register = use(PendingReviewDraftContext);
  useLayoutEffect(() => {
    if (pending && register) {
      return register();
    }
  }, [pending, register]);
}
