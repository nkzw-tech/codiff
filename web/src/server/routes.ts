import { handleSharingApiRequest, type SharingEnv } from '@nkzw/codiff-service/api';
import { createRequestDb } from '@nkzw/codiff-service/db';
import { getSession } from 'void/auth';
import { getRequestAuth } from './auth.ts';
import { fateServer } from './fate.ts';

export const handleApiRequest = (request: Request, env: SharingEnv, auth: unknown) =>
  handleSharingApiRequest(request, env, {
    auth: getRequestAuth(auth, getSession()),
    enforceDailyQuota: true,
  });

export const handleFateRequest = async (request: Request, env: SharingEnv, auth: unknown) => {
  // Another viewer can be notified of a commit newer than their own D1 bookmark.
  const database = createRequestDb(env.DB, request, 'first-primary');
  return database.withBookmark(
    await fateServer.handleRequest(request, {
      auth: getRequestAuth(auth, getSession()),
      db: database.db,
      env,
      request,
    }),
  );
};
