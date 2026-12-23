import '../styles.css';
import { DEFAULT_THEMES } from '@pierre/diffs';
import { StrictMode, useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import {
  CodiffSettingsBar,
  useOnlineCodiffPreferences,
} from '../app/components/ReviewSettings.tsx';
import { preloadCodeView, workerHighlighterOptions } from '../lib/code-view-options.ts';
import { ReviewSurface } from '../SharedWalkthroughApp.tsx';
import type { HtmlExportPayload } from '../types.ts';
import { ensureStorage } from './storage.ts';
import { unpack } from './unpack.ts';

ensureStorage();

const { images, snapshot } = JSON.parse(await unpack('codiff-export')) as HtmlExportPayload;

const hasWalkthrough = snapshot.walkthrough.chapters.length > 0;

const contentLoader = {
  loadImageContent: async ({ kind, path }: { kind: string; path: string }) =>
    images[`${kind}:${path}`] ?? {
      reason: 'This image is not part of the export.',
      status: 'unavailable' as const,
    },
};

function ExportedReview() {
  const [preferences, setPreferences] = useOnlineCodiffPreferences(snapshot.preferences);
  const currentSnapshot = useMemo(() => ({ ...snapshot, preferences }), [preferences]);
  const { source } = snapshot.repository;
  return (
    <ReviewSurface
      contentLoader={contentLoader}
      hasWalkthrough={hasWalkthrough}
      initialMode={hasWalkthrough ? 'walkthrough' : 'tree'}
      providerLabel={
        source.type === 'pull-request' && source.provider === 'gitlab' ? 'GitLab' : 'GitHub'
      }
      settingsBar={<CodiffSettingsBar preferences={preferences} setPreferences={setPreferences} />}
      snapshot={currentSnapshot}
    />
  );
}

const canCompileWebAssembly = () => {
  try {
    return Boolean(new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)));
  } catch {
    return false;
  }
};

// The default highlighter is WebAssembly, which a strict page policy refuses to compile. Its
// JavaScript replacement cannot read Codiff's Zed themes, so it brings its own.
if (!canCompileWebAssembly()) {
  Object.assign(workerHighlighterOptions, {
    preferredHighlighter: 'shiki-js',
    theme: DEFAULT_THEMES,
  });
}

document.title = `${snapshot.walkthrough.title || snapshot.repository.root} · Codiff`;
preloadCodeView(workerHighlighterOptions);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ExportedReview />
  </StrictMode>,
);
