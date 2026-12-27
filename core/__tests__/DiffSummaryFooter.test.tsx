/**
 * @vitest-environment jsdom
 */

import { act } from 'react';
import { expect, test } from 'vite-plus/test';
import { DiffSummaryFooter } from '../app/components/DiffSummaryFooter.tsx';
import { createChangedFile } from './helpers/fixtures.ts';
import { renderReact } from './helpers/react.tsx';

const files = [
  createChangedFile('src/app.ts', {
    patch: 'diff --git a/src/app.ts b/src/app.ts\n@@ -1,2 +1 @@\n-one\n-two\n+new\n',
  }),
  createChangedFile('tests/app.ts', {
    patch: 'diff --git a/tests/app.ts b/tests/app.ts\n@@ -1 +1,3 @@\n-old\n+one\n+two\n+three\n',
  }),
  createChangedFile('README.md'),
];

test('shows changed and net lines with a production breakdown above the commit action', async () => {
  await using app = await renderReact(
    <DiffSummaryFooter files={files} showWhitespace={false}>
      <button type="button">Commit</button>
    </DiffSummaryFooter>,
  );
  const summary = app.container.querySelector('.change-size')!;
  expect([...summary.querySelectorAll('.change-matrix > *')].map((n) => n.textContent)).toEqual([
    'Lines',
    'Changed',
    'Net',
    'Total',
    '9',
    '+1',
    'Prod',
    '3',
    '−1',
  ]);
  await act(async () => (summary as HTMLElement).focus());
  // Base UI keeps the popup mounted during the exit transition.
  const openTooltip = '[role="tooltip"][data-open]';
  const tooltip = document.querySelector(openTooltip)!;
  expect(tooltip.querySelector('.change-scale')).toBeNull();
  expect([...tooltip.querySelectorAll('code')].map((n) => n.textContent)).toEqual(['src/app.ts']);
  expect([...tooltip.querySelectorAll('b')].map((n) => n.textContent)).toEqual([
    '9',
    '+5',
    '−4',
    '+1',
    '3',
    '+1',
    '−2',
    '−1',
    '3',
  ]);
  await act(async () => {
    summary.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));
  });
  expect(document.querySelector(openTooltip)).toBeNull();
  expect(summary.querySelector('.codiff-line-count-added')?.textContent).toBe('+1');
  expect(summary.querySelector('.codiff-line-count-deleted')?.textContent).toBe('−1');
  expect(app.container.querySelector('button')?.textContent).toBe('Commit');
});

const rewrite = (path: string, lines: number) =>
  createChangedFile(path, {
    patch: `diff --git a/${path} b/${path}\n@@ -1,${lines} +1,${lines} @@\n${'-old\n'.repeat(lines)}${'+new\n'.repeat(lines)}`,
  });

test('scales only changed production lines, even when the net change is zero', async () => {
  await using app = await renderReact(
    <DiffSummaryFooter
      files={[rewrite('src/app.ts', 5), rewrite('tests/app.ts', 45)]}
      showWhitespace={false}
    />,
  );
  const scales = app.container.querySelectorAll('.change-scale');
  expect(scales).toHaveLength(1);
  expect(scales[0].parentElement?.textContent).toBe('Prod');
  expect(scales[0].children).toHaveLength(6);
  expect(scales[0].querySelectorAll('[data-active="true"]')).toHaveLength(2);
});

test('distinguishes unloaded counts from a zero net change', async () => {
  await using app = await renderReact(
    <DiffSummaryFooter files={files} loading showWhitespace={false} />,
  );
  const counts = () =>
    [...app.container.querySelectorAll('.change-size b')].map((n) => n.textContent);
  expect(app.container.querySelector('[aria-busy="true"]')).not.toBeNull();
  expect(app.container.querySelector('.change-scale')).toBeNull();
  expect(counts()).toEqual(['—', '—', '—', '—']);
  await app.rerender(<DiffSummaryFooter files={[]} showWhitespace={false} />);
  expect(counts()).toEqual(['—', '—', '—', '—']);
  await app.rerender(<DiffSummaryFooter files={[files[2]]} showWhitespace={false} />);
  expect(counts()).toEqual(['2', '0', '0', '0']);
  expect(app.container.querySelectorAll('.change-scale [data-active="false"]')).toHaveLength(6);
});
