import { Suspense, type ReactNode } from 'react';
// The shared layout also renders on the Worker, where the viewer's WASM is unavailable.
import { Thinking } from '../../core/app/components/Thinking.tsx';

export default function PageSuspense({ children }: { children: ReactNode }) {
  return (
    <Suspense
      fallback={
        <div className="codiff-web-page-thinking">
          <Thinking />
        </div>
      }
    >
      {children}
    </Suspense>
  );
}
