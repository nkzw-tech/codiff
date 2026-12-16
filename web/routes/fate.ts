import { defineHandler } from 'void';
import { getAuth } from 'void/auth';
import { handleFateRequest } from '../src/server/routes.ts';

const handle = defineHandler((context) =>
  handleFateRequest(context.req.raw, context.env, getAuth(context)),
);

export const GET = handle;
export const POST = handle;
