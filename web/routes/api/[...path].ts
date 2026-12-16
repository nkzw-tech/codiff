import { defineHandler } from 'void';
import { getAuth } from 'void/auth';
import { handleApiRequest } from '../../src/server/routes.ts';

const handle = defineHandler((context) =>
  handleApiRequest(context.req.raw, context.env, getAuth(context)),
);

export const GET = handle;
export const POST = handle;
