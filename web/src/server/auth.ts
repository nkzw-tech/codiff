import type { AuthState } from 'void/auth';

// Void already resolved this request's session and will forward its refreshed cookies. Keep the
// sharing service provider-neutral while avoiding repeated Better Auth/database lookups within it.
export const getRequestAuth = (auth: unknown, session?: AuthState | null) =>
  session !== undefined && auth ? { api: { getSession: async () => session } } : auth;
