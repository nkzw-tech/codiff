import { useSyncExternalStore, type ComponentProps } from 'react';

type Editor = typeof import('./MarkdownEditor.tsx').MarkdownEditor;
let LoadedEditor: Editor | undefined;
let pending: Promise<void> | undefined;
let failure: { error: unknown } | undefined;
export const preloadMarkdownEditor = () =>
  (pending ??= import('./MarkdownEditor.tsx').then(
    (module) => {
      LoadedEditor = module.MarkdownEditor;
    },
    (error: unknown) => {
      failure = { error };
      throw error;
    },
  ));

// An editor can mount inside an already revealed Suspense boundary. Publish
// the module as soon as it arrives without another suspended render/retry.
const isReady = () => {
  if (failure) {
    throw failure.error;
  }
  return !!LoadedEditor;
};
function subscribe(notify: () => void) {
  if (LoadedEditor) {
    return () => {};
  }
  let mounted = true;
  const ready = () => {
    if (mounted) {
      notify();
    }
  };
  void preloadMarkdownEditor().then(ready, ready);
  return () => {
    mounted = false;
  };
}
export function MarkdownEditor(props: ComponentProps<Editor>) {
  const ready = useSyncExternalStore(subscribe, isReady, () => false);
  return ready && LoadedEditor ? (
    <LoadedEditor {...props} />
  ) : (
    <div className="codiff-readonly-markdown-loading">Loading…</div>
  );
}
