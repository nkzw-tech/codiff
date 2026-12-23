import source from '@pierre/diffs/worker/worker-portable.js?raw';

// A single file has no sibling script to load, so the worker starts from its inlined source.
let url: string | undefined;

export const createCodeViewWorker = () =>
  new Worker((url ??= URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))));
