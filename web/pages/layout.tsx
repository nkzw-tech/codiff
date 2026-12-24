import '@nkzw/codiff-core/styles.css';
import '../src/styles.css';
import { StrictMode, type ReactNode } from 'react';
import { FateClient } from 'react-fate';
import { createFateClient } from 'react-fate/client';
import PageSuspense from '../src/PageSuspense.tsx';

const fate = createFateClient({
  requestMode: { staleAfter: 30_000 },
});

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <StrictMode>
      <FateClient client={fate}>
        <div className="codiff-web-root" data-density="compact" data-nkzw="auto">
          <PageSuspense>{children}</PageSuspense>
        </div>
      </FateClient>
    </StrictMode>
  );
}
