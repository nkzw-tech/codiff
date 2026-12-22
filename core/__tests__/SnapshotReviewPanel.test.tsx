/**
 * @vitest-environment jsdom
 */
import type { Editor } from '@tiptap/core';
import { act, type ComponentProps } from 'react';
import { expect, test, vi } from 'vite-plus/test';
import { SnapshotReviewPanel } from '../app/components/review/SnapshotReviewPanel.tsx';
import { createDefaultConfig } from '../config/defaults.ts';
import type { PullRequestReviewComment } from '../types.ts';
import { renderReact, waitFor } from './helpers/react.tsx';

const author = { login: 'ada' };
const pending = {
  body: 'Please clarify',
  filePath: 'src/app.ts',
  id: 'pending',
  lineNumber: 3,
  sectionId: 'file',
  side: 'additions',
} as const;
const createProps = () =>
  ({
    body: 'My draft',
    close: vi.fn(),
    comments: [],
    discard: vi.fn(),
    edit: vi.fn(),
    generalComments: [],
    keymap: createDefaultConfig().keymap,
    locate: vi.fn(),
    onChange: vi.fn(),
    onResolveDiscussion: vi.fn(async () => {}),
    onSubmitComment: vi.fn(async (comment: PullRequestReviewComment) => ({
      ...comment,
      author,
      id: 'new',
    })),
    onSubmitGeneralComment: vi.fn(async () => {}),
    onUpdateComment: vi.fn(async () => {}),
    onUpdateGeneralComment: vi.fn(async () => {}),
    pending: [],
    source: {
      number: 42,
      projectPath: 'org/repo',
      provider: 'gitlab',
      title: 'Add parsing',
      type: 'pull-request',
      url: 'https://example.org/org/repo/-/merge_requests/42',
    },
    submit: vi.fn(async () => {}),
    submitting: false,
  }) satisfies ComponentProps<typeof SnapshotReviewPanel>;

function button(container: Element, label: string) {
  const match = [...container.querySelectorAll('button')].find(
    (item) => item.textContent === label,
  );
  expect(match).toBeTruthy();
  return match!;
}
const click = (container: Element, label: string) =>
  act(async () => button(container, label).click());
const write = async (container: Element, body: string) => {
  const editor = () =>
    container.querySelector<HTMLElement & { editor: Editor }>(
      '[role="textbox"][aria-label="Comment draft"]',
    )?.editor;
  await waitFor(() => expect(editor()).toBeTruthy());
  await act(async () => {
    editor()!.commands.setContent(body);
  });
};

test('GitLab discussion combines positioned and general comments, preserving replies, edits and thread controls', async () => {
  const props = createProps();
  await using view = await renderReact(
    <SnapshotReviewPanel
      {...props}
      comments={[
        {
          ...pending,
          author,
          canResolveThread: true,
          id: 'line',
          submittedAt: '2026-01-01',
          threadId: 'line-thread',
        },
      ]}
      focusedCommentId="general"
      generalComments={[
        {
          canReply: true,
          canResolve: true,
          comments: [
            {
              author,
              body: 'General thought',
              canEdit: true,
              id: 'general',
              submittedAt: '2026-01-02',
            },
          ],
          id: 'thread',
          isResolved: true,
        },
      ]}
      reviewers={<span>Reviewers</span>}
    />,
  );
  const { container } = view;
  expect(container.querySelector('.ib-timeline')?.textContent).toContain('Reviewers');
  const [line, general] = container.querySelectorAll('article');
  expect(document.activeElement).toBe(general);
  await click(line, 'src/app.ts:3');
  expect(props.locate).toHaveBeenCalledWith('src/app.ts', 3);
  await click(line, 'Resolve');
  expect(props.onResolveDiscussion).toHaveBeenCalledWith('line-thread', true);
  await click(general, 'Reopen');
  expect(props.onResolveDiscussion).toHaveBeenCalledWith('thread', false);
  await click(general, 'Edit');
  await write(container, 'Fixed');
  await click(container, 'Save');
  expect(props.onUpdateGeneralComment).toHaveBeenCalledWith('general', 'Fixed');
  await click(general, 'Reply');
  await write(container, 'Thank you');
  await click(container, 'Send reply');
  expect(props.onSubmitGeneralComment).toHaveBeenCalledWith('Thank you', 'thread');
  await click(line, 'Reply');
  await write(container, 'Done');
  await click(container, 'Send reply');
  expect(props.onSubmitComment).toHaveBeenCalledWith({
    body: 'Done',
    filePath: 'src/app.ts',
    lineNumber: 3,
    side: 'additions',
    threadId: 'line-thread',
  });
  expect(props.submit).not.toHaveBeenCalled();
  expect(props.close).not.toHaveBeenCalled();
  expect(container.querySelector('[aria-label="Review draft"]')?.textContent).toBe('My draft');
});

test('comment-only GitLab reviews retire successful lines without a verdict and keep the draft on failure', async () => {
  const props = createProps();
  props.onSubmitGeneralComment.mockRejectedValueOnce(new Error('Could not post'));
  await using view = await renderReact(<SnapshotReviewPanel {...props} pending={[pending]} />);
  await click(view.container, 'Comment');
  expect(props.onSubmitComment).toHaveBeenCalledOnce();
  expect(props.discard).toHaveBeenCalledWith('pending');
  expect(props.submit).not.toHaveBeenCalled();
  expect(view.container.querySelector('[role="alert"]')?.textContent).toContain('Could not post');
  expect(props.onChange).not.toHaveBeenCalled();
  expect(props.close).not.toHaveBeenCalled();
  await view.rerender(<SnapshotReviewPanel {...props} />);
  await click(view.container, 'Comment');
  expect(props.onSubmitComment).toHaveBeenCalledOnce();
  expect(props.onSubmitGeneralComment).toHaveBeenLastCalledWith('My draft');
  expect(props.onChange).toHaveBeenCalledWith('');
  expect(props.close).toHaveBeenCalledOnce();
});

test('completed requests permit comments but disable review verdicts', async () => {
  const props = createProps();
  await using view = await renderReact(
    <SnapshotReviewPanel {...props} source={{ ...props.source, merged: true }} />,
  );
  expect(button(view.container, 'Approve').disabled).toBe(true);
  expect(button(view.container, 'Request changes').disabled).toBe(true);
  await click(view.container, 'Comment');
  expect(props.onSubmitGeneralComment).toHaveBeenCalledWith('My draft');
});

test('GitHub comments use native reviews and respect disabled actions', async () => {
  const props = createProps();
  await using view = await renderReact(
    <SnapshotReviewPanel
      {...props}
      pending={[pending]}
      source={{
        ...props.source,
        provider: 'github',
        reviewStatus: { approve: { disabled: true } },
      }}
    />,
  );
  expect(button(view.container, 'Approve').disabled).toBe(true);
  await click(view.container, 'Comment');
  expect(props.submit).toHaveBeenCalledWith('COMMENT', 'My draft');
  expect(props.onSubmitComment).not.toHaveBeenCalled();
  expect(props.onSubmitGeneralComment).not.toHaveBeenCalled();
});

test('submitting during a Tiptap change captures the final review and reply text', async () => {
  using _platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
  const props = createProps();
  await using view = await renderReact(
    <SnapshotReviewPanel
      {...props}
      generalComments={[
        {
          canReply: true,
          comments: [{ author, body: 'General thought', id: 'general' }],
          id: 'thread',
        },
      ]}
    />,
  );
  const editAndSubmit = async (label: string, body: string) => {
    const input = () =>
      view.container.querySelector<HTMLElement & { editor: Editor }>(
        '[role="textbox"][aria-label="' + label + '"]',
      );
    await waitFor(() => expect(input()?.editor).toBeTruthy());
    await act(async () => {
      input()!.editor.commands.setContent(body);
      input()!.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          code: 'Enter',
          key: 'Enter',
          metaKey: true,
        }),
      );
    });
  };
  await click(view.container, 'Reply');
  await editAndSubmit('Comment draft', 'Updated reply');
  expect(props.onSubmitGeneralComment).toHaveBeenCalledWith('Updated reply', 'thread');
  await editAndSubmit('Review draft', 'Updated review');
  expect(props.submit).toHaveBeenCalledWith('APPROVE', 'Updated review');
});

test('a failed discussion refresh displays an error and leaves the draft untouched', async () => {
  const props = createProps();
  await using view = await renderReact(
    <SnapshotReviewPanel
      {...props}
      onRefresh={async () => {
        throw new Error('Unable to refresh');
      }}
    />,
  );
  await act(async () =>
    view.container.querySelector<HTMLButtonElement>('[aria-label="Refresh discussion"]')!.click(),
  );
  expect(view.container.querySelector('[role=alert]')?.textContent).toContain('Unable to refresh');
  expect(props.close).not.toHaveBeenCalled();
  expect(props.onChange).not.toHaveBeenCalled();
});

test('new revisions block all submissions until reload, then flag earlier review and inline drafts separately', async () => {
  const props = createProps();
  const onRefresh = vi.fn(async () => {});
  const source = { ...props.source, baseSha: 'base', headSha: 'new' };
  const stale = {
    ...source,
    headSha: 'old',
    mergeState: {
      autoMergeEnabled: false,
      canCancelAutoMerge: false,
      canMerge: true,
      canSetAutoMerge: false,
      checks: [],
      forceRemoveSourceBranch: false,
      options: { removeSourceBranch: false, squash: false },
      sha: 'new',
      status: 'ready' as const,
      statusLabel: 'Ready to merge',
    },
  };
  await using view = await renderReact(
    <SnapshotReviewPanel {...props} onRefresh={onRefresh} source={stale} />,
  );
  const blocked = () =>
    ['Comment', 'Request changes', 'Approve'].every(
      (label) => button(view.container, label).disabled,
    );
  expect(blocked()).toBe(true);
  expect(view.container.textContent).toContain('A newer revision is available.');
  await click(view.container, 'Refresh');
  expect(onRefresh).toHaveBeenCalledOnce();
  await view.rerender(<SnapshotReviewPanel {...props} earlier source={source} />);
  expect(blocked()).toBe(true);
  expect(view.container.textContent).toContain('This draft is from an earlier revision.');
  await view.rerender(
    <SnapshotReviewPanel
      {...props}
      pending={[{ ...pending, reviewedHead: 'old' }]}
      source={source}
    />,
  );
  expect(blocked()).toBe(true);
  expect(view.container.querySelector('[aria-label="Edit pending comment"]')).toBeNull();
  await act(async () =>
    view.container
      .querySelector<HTMLButtonElement>('[aria-label="Discard pending comment"]')!
      .click(),
  );
  expect(props.discard).toHaveBeenCalledWith(pending.id);
  await view.rerender(
    <SnapshotReviewPanel
      {...props}
      pending={[{ ...pending, reviewedBase: 'old-base' }]}
      source={source}
    />,
  );
  expect(blocked()).toBe(true);
  await view.rerender(<SnapshotReviewPanel {...props} source={source} />);
  expect(button(view.container, 'Approve').disabled).toBe(false);
  expect(props.submit).not.toHaveBeenCalled();
});
