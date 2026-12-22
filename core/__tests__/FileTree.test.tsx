/**
 * @vitest-environment jsdom
 */

import { act } from 'react';
import { expect, test, vi } from 'vite-plus/test';
import { ReviewFileTree } from '../app/components/FileTree.tsx';
import { createChangedFile } from './helpers/fixtures.ts';
import { renderReact, waitFor } from './helpers/react.tsx';

test('review file trees share selection, activation, decorations, and row styling', async () => {
  const firstFile = createChangedFile('src/first.ts', {
    fingerprint: 'first-current',
  });
  const secondFile = createChangedFile('src/second.ts', { status: 'added' });
  const onActivatePath = vi.fn();
  await using view = await renderReact(
    <ReviewFileTree
      files={[firstFile, secondFile]}
      onActivatePath={onActivatePath}
      reloadDeltaPaths={new Set([secondFile.path])}
      selectedPath={firstFile.path}
      showWhitespace={false}
      viewed={{ [firstFile.path]: firstFile.fingerprint }}
    />,
  );

  await waitFor(() => {
    const shadowRoot = view.container.querySelector('file-tree-container')?.shadowRoot;
    expect(shadowRoot?.querySelector(`[data-item-path="${firstFile.path}"]`)).not.toBeNull();
    expect(shadowRoot?.querySelector(`[data-item-path="${secondFile.path}"]`)).not.toBeNull();
  });
  const shadowRoot = view.container.querySelector('file-tree-container')?.shadowRoot;
  expect(shadowRoot).not.toBeNull();
  const firstRow = shadowRoot?.querySelector<HTMLElement>(`[data-item-path="${firstFile.path}"]`);
  const secondRow = shadowRoot?.querySelector<HTMLElement>(`[data-item-path="${secondFile.path}"]`);
  expect(firstRow?.hasAttribute('data-item-selected')).toBe(true);
  expect(firstRow?.querySelector("[data-item-section='decoration']")?.textContent).not.toBe('');
  expect(shadowRoot?.querySelector('style[data-codiff-viewed-rows]')?.textContent).toContain(
    `[data-item-path="${firstFile.path}"]`,
  );
  expect(
    shadowRoot?.querySelector('style[data-codiff-reload-delta-git-status]')?.textContent,
  ).toContain(`[data-item-path="${secondFile.path}"][data-item-git-status]`);
  await act(async () => secondRow?.click());
  expect(onActivatePath).toHaveBeenCalledWith(secondFile.path);
  await view.rerender(
    <ReviewFileTree
      files={[firstFile, secondFile]}
      onActivatePath={onActivatePath}
      selectedPath={secondFile.path}
      showWhitespace={false}
    />,
  );
  await waitFor(() => {
    expect(
      shadowRoot
        ?.querySelector(`[data-item-path="${secondFile.path}"]`)
        ?.getAttribute('aria-selected'),
    ).toBe('true');
  });
});

test('external navigation replaces the selection when production groups are enabled', async () => {
  const files = ['src/tools/run.ts', 'bench/parse.ts', 'playground/app.ts'].map((path) =>
    createChangedFile(path),
  );
  const onActivatePath = vi.fn();
  const tree = (selectedPath: string) => (
    <ReviewFileTree
      files={files}
      onActivatePath={onActivatePath}
      productionFirst
      selectedPath={selectedPath}
      showWhitespace={false}
    />
  );
  await using view = await renderReact(tree(files[0].path));
  const selection = () =>
    Array.from(
      view.container
        .querySelector('file-tree-container')!
        .shadowRoot!.querySelectorAll('[aria-selected="true"]'),
      (row) => row.getAttribute('data-item-path'),
    );
  await waitFor(() => expect(selection()).toEqual(['Production/src/tools/run.ts']));
  await view.rerender(tree(files[1].path));
  await waitFor(() => expect(selection()).toEqual(['Tests/bench/parse.ts']));
  await view.rerender(tree(files[2].path));
  await waitFor(() => expect(selection()).toEqual(['Other/playground/app.ts']));
  expect(onActivatePath).not.toHaveBeenCalled();
});
