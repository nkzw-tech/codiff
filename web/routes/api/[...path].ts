import { defineHandler } from 'void';
import { getAuth, getSession } from 'void/auth';
import { handleInboxRequest } from '../../src/server/inbox.ts';
import { handleApiRequest } from '../../src/server/routes.ts';

const handle = defineHandler((context) => {
  const request = context.req.raw;
  const auth = getAuth(context);
  if (new URL(request.url).pathname.startsWith('/api/inbox/')) {
    return handleInboxRequest(request, context.env, {
      async githubToken(accountId, userId) {
        const result = await auth.api.getAccessToken({ body: { accountId, userId } });
        return result.accessToken;
      },
      userId: getSession()?.user.id,
    });
  }
  return handleApiRequest(request, context.env, auth);
});

export const GET = handle;
export const POST = handle;
