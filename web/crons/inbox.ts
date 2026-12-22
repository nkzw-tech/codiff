import { defineScheduled } from 'void';

export const cron = '17 * * * *';

export default defineScheduled(async (_, env) => {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM InboxDelivery WHERE revision <= (unixepoch() - 86400) * 1000'),
    env.DB.prepare('DELETE FROM InboxDevice WHERE expiresAt <= unixepoch()'),
  ]);
});
