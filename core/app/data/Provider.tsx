import { useEffect, useState, type ReactNode } from 'react';
import { FateClient } from 'react-fate';
import { createCodiffClient, DesktopContext } from './client.ts';
import { createInboxActions } from './inbox-actions.ts';
import type { DesktopInitial } from './review.ts';

export function CodiffProvider({ children, ...initial }: DesktopInitial & { children: ReactNode }) {
  const [desktop] = useState(() => {
    const client = createCodiffClient(initial);
    return { client, inbox: createInboxActions(client) };
  });
  useEffect(() => desktop.inbox.listen(), [desktop]);
  return (
    <FateClient client={desktop.client}>
      <DesktopContext value={desktop}>{children}</DesktopContext>
    </FateClient>
  );
}
