// @vitest-environment jsdom

import { act, type ComponentProps } from 'react';
import { expect, test, vi } from 'vite-plus/test';
import { PullRequestMergePanel } from '../app/components/MergePanel.tsx';
import { PanelPendingContext } from '../app/components/review/useOperation.tsx';
import type { PullRequestMergeState } from '../types.ts';
import { renderReact } from './helpers/react.tsx';

const state: PullRequestMergeState = {
  autoMergeEnabled: false,
  canCancelAutoMerge: false,
  canMerge: true,
  canSetAutoMerge: false,
  checks: [{ label: 'Pipeline passed', status: 'success', url: 'https://example.org/pipeline' }],
  forceRemoveSourceBranch: false,
  options: { removeSourceBranch: false, squash: false },
  sha: 'reviewed',
  status: 'ready',
  statusLabel: 'Ready to merge',
};

type Props = ComponentProps<typeof PullRequestMergePanel>;
const source: Props['source'] = {
  baseRef: 'stable',
  defaultBranch: 'trunk',
  headSha: state.sha,
  mergeState: state,
  number: 42,
  projectPath: 'org/team/project',
  provider: 'gitlab',
  title: 'Fix navigation',
  type: 'pull-request',
  url: 'https://example.org/org/team/project/-/merge_requests/42',
};

const setup = async () => {
  const pending = vi.fn();
  const callbacks = {
    close: vi.fn(),
    onCancelAutoMerge: vi.fn(),
    onClosePullRequest: vi.fn(),
    onMarkPullRequestReady: vi.fn(),
    onMergePullRequest: vi.fn(),
    onRefresh: vi.fn(),
  };
  const render = (changes: Partial<PullRequestMergeState>, request: Partial<Props['source']>) => (
    <PanelPendingContext value={pending}>
      <PullRequestMergePanel
        {...callbacks}
        source={{ ...source, ...request, mergeState: { ...state, ...changes } }}
      />
    </PanelPendingContext>
  );
  const view = await renderReact(render({}, {}));
  const button = (name: string) => {
    const element = [...view.container.querySelectorAll('button')].find(
      (node) => (node.getAttribute('aria-label') || node.textContent) === name,
    );
    if (!element) {
      throw new Error('Missing button ' + name);
    }
    return element;
  };
  return {
    ...view,
    ...callbacks,
    button,
    click: (name: string) => act(async () => button(name).click()),
    pending,
    update: (changes: Partial<PullRequestMergeState>, request: Partial<Props['source']> = {}) =>
      view.rerender(render(changes, request)),
  };
};

test('merges the reviewed head with the selected options across a status refresh', async () => {
  await using panel = await setup();
  expect(panel.container.textContent).toContain('!42: Fix navigation');
  expect(panel.container.textContent).toContain('Merges into stable (default trunk)');
  expect(panel.container.querySelector('a')?.href).toBe('https://example.org/pipeline');
  expect(panel.button('Queue merge').disabled).toBe(true);
  await act(async () =>
    panel.container.querySelector<HTMLInputElement>('.ib-merge-controls input')!.click(),
  );
  await panel.click('Options');
  await act(async () =>
    panel.container.querySelector<HTMLInputElement>('.ib-merge-options input')!.click(),
  );
  await panel.update({ statusLabel: 'Ready' });
  await panel.click('Merge now');
  expect(panel.onMergePullRequest).toHaveBeenCalledWith({
    autoMerge: false,
    removeSourceBranch: true,
    squash: true,
  });
  expect(panel.close).toHaveBeenCalledOnce();
});

test('queues and cancels only with permission and honors forced source deletion', async () => {
  await using panel = await setup();
  await panel.update(
    { canMerge: false, canSetAutoMerge: true, forceRemoveSourceBranch: true },
    { baseRef: 'trunk' },
  );
  expect(panel.container.querySelector('.ib-target-warning')).toBeNull();
  expect(panel.button('Merge now').disabled).toBe(true);
  await panel.click('Options');
  expect(panel.container.querySelector('.ib-merge-options input:disabled:checked')).toBeTruthy();
  await panel.click('Queue merge');
  expect(panel.onMergePullRequest).toHaveBeenCalledWith({
    autoMerge: true,
    removeSourceBranch: true,
    squash: false,
  });
  await panel.update({ autoMergeEnabled: true });
  expect(panel.button('Cancel queue').disabled).toBe(true);
  expect(panel.button('Merge now').disabled).toBe(true);
  await panel.update({ autoMergeEnabled: true, canCancelAutoMerge: true });
  await panel.click('Cancel queue');
  expect(panel.onCancelAutoMerge).toHaveBeenCalledOnce();
  expect(panel.close).not.toHaveBeenCalled();
});

test('blocks an unseen revision, refreshes, and keeps submission errors visible', async () => {
  await using panel = await setup();
  await panel.update({ canSetAutoMerge: true, sha: 'new' });
  expect(panel.button('Merge now').disabled).toBe(true);
  expect(panel.button('Queue merge').disabled).toBe(true);
  await panel.click('Refresh');
  expect(panel.onRefresh).toHaveBeenCalledOnce();
  await panel.update({ sha: 'new' }, { headSha: 'new' });
  panel.onMergePullRequest.mockRejectedValueOnce(new Error('Cannot merge'));
  await panel.click('Merge now');
  expect(panel.container.querySelector('[role="alert"]')?.textContent).toContain('Cannot merge');
  expect(panel.close).not.toHaveBeenCalled();
  await panel.update({ status: 'merged' });
  expect(panel.container.querySelector('aside')).toBeNull();
});

test('marks a draft ready or closes it only when allowed by the server', async () => {
  await using panel = await setup();
  expect(panel.container.textContent).not.toContain('Close merge request');
  await panel.update({ canMerge: false }, { reviewStatus: { close: {}, markReady: {} } });
  await panel.click('Mark merge request as ready');
  expect(panel.onMarkPullRequestReady).toHaveBeenCalledOnce();
  await panel.click('Close merge request');
  expect(panel.onClosePullRequest).toHaveBeenCalledOnce();
  expect(panel.close).toHaveBeenCalledOnce();
});

test('a pending merge survives polling and cannot close a replacement panel', async () => {
  await using panel = await setup();
  const { promise, resolve } = Promise.withResolvers<void>();
  panel.onMergePullRequest.mockReturnValueOnce(promise);
  await panel.click('Merge now');
  expect(panel.pending).toHaveBeenLastCalledWith(true);
  await panel.update({ options: { removeSourceBranch: true, squash: true } });
  expect(panel.button('Merge now').disabled).toBe(true);
  await panel.click('Merge now');
  expect(panel.onMergePullRequest).toHaveBeenCalledOnce();
  await panel.update({}, { number: 43, url: source.url + '3' });
  expect(panel.pending).toHaveBeenLastCalledWith(false);
  await act(async () => resolve());
  expect(panel.close).not.toHaveBeenCalled();
  expect(panel.button('Merge now').disabled).toBe(false);
});

test('uses the same controls for a GitHub request without inventing permissions', async () => {
  await using panel = await setup();
  await panel.update(
    { canMerge: false, reason: 'Approval required' },
    { owner: 'team', projectPath: undefined, provider: 'github', repo: 'app' },
  );
  expect(panel.container.textContent).toContain('team/app');
  expect(panel.container.textContent).toContain('#42: Fix navigation');
  expect(panel.container.textContent).toContain('Approval required');
  expect(panel.button('Merge now').disabled).toBe(true);
  expect(panel.button('Queue merge').disabled).toBe(true);
  expect(panel.container.textContent).not.toContain('Override');
});
