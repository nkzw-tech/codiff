/**
 * @vitest-environment jsdom
 */

import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { expect, test, vi } from 'vite-plus/test';
import {
  MarkdownDocumentEditor,
  type MarkdownDocumentEditorHandle,
} from '../app/components/MarkdownDocumentEditor.tsx';
import type { CodiffMarkdownDocument } from '../types.ts';
import { renderReact, waitFor } from './helpers/react.tsx';

const markdownDocument = {
  content: '# Notes\n\n[Reference][target]\n\n[target]: https://example.com\n',
  id: 'repository:notes.md',
  kind: 'repository',
  path: 'notes.md',
  version: 'initial-version',
} satisfies CodiffMarkdownDocument;

test('edits preserve reference links and their definitions', async () => {
  const saveMarkdownDocument = vi.fn(async ({ content }: { content: string }) => ({
    document: { ...markdownDocument, content, version: 'saved' },
    status: 'saved',
  }));
  const ref = createRef<MarkdownDocumentEditorHandle>();
  window.codiff = {
    onMarkdownDocumentChanged: vi.fn(() => () => {}),
    saveMarkdownDocument,
  } as unknown as Window['codiff'];

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<MarkdownDocumentEditor document={markdownDocument} ref={ref} />);
  });
  await waitFor(() => {
    expect(container.querySelector('[contenteditable="true"]')).not.toBeNull();
  });
  expect(saveMarkdownDocument).not.toHaveBeenCalled();
  await act(async () => {
    container.querySelector('h1')!.textContent = 'Updated notes';
  });
  await act(async () => {
    expect(await ref.current!.flush()).toBe(true);
  });
  expect(saveMarkdownDocument).toHaveBeenCalledWith(
    expect.objectContaining({
      baseVersion: 'initial-version',
      content: '# Updated notes\n\n[Reference][target]\n\n[target]: https://example.com\n',
    }),
  );
});

test('standard Markdown images remain editable', async () => {
  const imageDocument = {
    ...markdownDocument,
    content: '# Notes\n\n![Diagram](diagram.png)\n',
  };
  window.codiff = {
    onMarkdownDocumentChanged: vi.fn(() => () => {}),
    saveMarkdownDocument: vi.fn(),
  } as unknown as Window['codiff'];

  const container = document.createElement('div');
  document.body.append(container);
  let root: Root | null = null;

  await using _resource = {
    async [Symbol.asyncDispose]() {
      if (root) {
        await act(async () => root?.unmount());
      }
      container.remove();
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<MarkdownDocumentEditor document={imageDocument} />);
  });
  await waitFor(() => {
    expect(container.querySelector('[contenteditable="true"]')).not.toBeNull();
  });
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

test('preserves local edits when the file version changes before a save', async () => {
  const externalDocument = { ...markdownDocument, content: '# Disk edit\n', version: 'external' };
  const saveMarkdownDocument = vi.fn(
    async ({ baseVersion, content }: { baseVersion: string; content: string }) =>
      baseVersion === 'initial-version'
        ? { document: externalDocument, status: 'conflict' }
        : { document: { ...externalDocument, content, version: 'saved' }, status: 'saved' },
  );
  const ref = createRef<MarkdownDocumentEditorHandle>();
  window.codiff = {
    onMarkdownDocumentChanged: vi.fn(() => () => {}),
    saveMarkdownDocument,
  } as unknown as Window['codiff'];
  await using app = await renderReact(
    <MarkdownDocumentEditor document={markdownDocument} ref={ref} />,
  );

  await act(async () => {
    app.container.querySelector('h1')!.textContent = 'Local edit';
  });
  await act(async () => {
    expect(await ref.current!.flush()).toBe(false);
  });
  expect(app.container.querySelector('h1')?.textContent).toBe('Local edit');
  const keep = Array.from(app.container.querySelectorAll('button')).find(
    (button) => button.textContent === 'Keep my version',
  );
  expect(keep).toBeDefined();
  await act(async () => keep!.click());
  expect(saveMarkdownDocument).toHaveBeenCalledTimes(2);
  expect(saveMarkdownDocument).toHaveBeenLastCalledWith(
    expect.objectContaining({
      baseVersion: 'external',
      content: expect.stringMatching(/^# Local edit\n/),
    }),
  );
  expect(app.container.querySelector('[role="alert"]')).toBeNull();
});
