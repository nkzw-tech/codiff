import { createContext, use } from 'react';
import { clientSchema, createClient, type ClientOf } from 'react-fate';
import type { createInboxActions } from './inbox-actions.ts';
import { inboxMutations, inboxSchema } from './inbox-schema.ts';
import { reviewMutations, reviewSchema, type DesktopInitial } from './review.ts';

const schema = clientSchema({
  roots: { ...inboxSchema.roots, ...reviewSchema.roots },
  types: { ...inboxSchema.types, ...reviewSchema.types },
});
export type CodiffClient = ClientOf<
  typeof schema,
  ReturnType<typeof inboxMutations> & ReturnType<typeof reviewMutations>
>;
export function createCodiffClient(initial: DesktopInitial = {}): CodiffClient {
  const client = createClient().registerClientSchema(schema, (builder) => ({
    ...inboxMutations(builder),
    ...reviewMutations(builder),
  }));
  if (initial.initialConfig || initial.initialLaunchOptions) {
    void client.mutations.desktop.initialize({ input: initial });
  }
  return client;
}

// Scope the desktop schema to this provider. The shared renderer also builds
// in the website, which has its own generated client registration.
export const DesktopContext = createContext<{
  client: CodiffClient;
  inbox: ReturnType<typeof createInboxActions>;
} | null>(null);
export function useDesktop() {
  const desktop = use(DesktopContext);
  if (!desktop) {
    throw new Error('Missing CodiffProvider');
  }
  return desktop;
}
export function useCodiffClient(): CodiffClient {
  return useDesktop().client;
}
