import { useCallback, useEffect } from 'react';
import { connect } from 'void/ws';

export function useShareRefresh(
  kind: 'plan' | 'walkthrough',
  shareId: string,
  refetch: () => Promise<unknown>,
) {
  useEffect(() => {
    let active = true;
    let reading = false;
    let dirty = false;
    const refresh = async () => {
      dirty = true;
      if (reading || document.hidden) {
        return;
      }
      reading = true;
      try {
        // A second write during a read needs a snapshot taken after that write.
        while (active && dirty && !document.hidden) {
          dirty = false;
          await refetch();
        }
      } catch {
        // Reconnect or returning to the page reconciles missed updates.
      } finally {
        reading = false;
      }
    };
    const room = connect('/review-updates/[kind]/[shareId]', {
      params: { kind, shareId },
      reconnectDelayMs: 5000,
    });
    room.on('open', refresh);
    room.on('message', refresh);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      active = false;
      room.close();
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [kind, shareId, refetch]);

  return useCallback(() => {
    void refetch().catch(() => {});
  }, [refetch]);
}
