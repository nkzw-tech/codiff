import { createSharingFateServer } from '@nkzw/codiff-service/fate';

export const fateServer = createSharingFateServer({
  async onShareChanged(shareId) {
    try {
      // Fate also loads this module in Node to generate the client manifest.
      const { getRoom } = await import('void/ws/server');
      await getRoom('/review-updates/[shareId]', {
        params: { shareId },
      }).actions.changed();
    } catch {
      // The mutation already committed. Viewers also reconcile when they reconnect or return.
    }
  },
  providerLabel: 'GitHub',
});

export {
  SharingRoot as Root,
  type ShareCommentMessage,
  type ShareCommentThread,
  type ShareStats,
  type ShareStatsDay,
  type UploadIntent,
  type Walkthrough,
} from '@nkzw/codiff-service/views';
