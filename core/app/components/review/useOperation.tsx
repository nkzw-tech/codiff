import {
  createContext,
  use,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { matchesShortcut } from '../../../config/keymap.ts';
import type { CodiffKeymap } from '../../../config/types.ts';
import { message } from './format.ts';

export function submitShortcut(event: ReactKeyboardEvent<HTMLDivElement>, keymap: CodiffKeymap) {
  if (
    event.defaultPrevented ||
    event.nativeEvent.isComposing ||
    !matchesShortcut(event, keymap, 'submitComment')
  ) {
    return false;
  }
  event.preventDefault();
  event.stopPropagation();
  return !event.repeat;
}

// Only the mounted panel owns the close action. Completing a request after
// navigation may update the data, but must never dismiss a different panel.
export function usePanelClose(close: () => void) {
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  return useCallback(() => {
    if (active.current) {
      close();
    }
  }, [close]);
}

export const PanelPendingContext = createContext<((pending: boolean) => void) | null>(null);

export function useOperation() {
  const onPending = use(PanelPendingContext);
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  useLayoutEffect(() => {
    if (busy && onPending) {
      onPending(true);
      return () => onPending(false);
    }
  }, [busy, onPending]);
  const running = useRef(false);
  const run = async (work: () => Promise<void>) => {
    if (running.current) {
      return;
    }
    running.current = true;
    setError('');
    setBusy(true);
    try {
      await work();
    } catch (error_) {
      setError(message(error_));
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  return {
    busy,
    clearError: () => setError(''),
    error: error ? (
      <p className="ib-error" role="alert">
        {error}
      </p>
    ) : null,
    errorMessage: error,
    run,
  };
}
