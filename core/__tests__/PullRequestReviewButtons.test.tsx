/**
 * @vitest-environment jsdom
 */

import { act, type KeyboardEventHandler } from 'react';
import { expect, test, vi } from 'vite-plus/test';
import { PullRequestReviewButtons } from '../app/components/Panels.tsx';
import { renderReact, setInputValue, waitFor } from './helpers/react.tsx';
import { createReviewDraftStore } from './helpers/review-drafts.ts';

vi.mock('../app/components/MarkdownEditor.tsx', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  return {
    MarkdownEditor: forwardRef(function MockMarkdownEditor(
      {
        ariaLabel,
        onChange,
        onKeyDown,
        placeholder,
        readOnly,
        value,
      }: {
        ariaLabel: string;
        onChange: (value: string) => void;
        onKeyDown?: KeyboardEventHandler<HTMLTextAreaElement>;
        placeholder?: string;
        readOnly?: boolean;
        value: string;
      },
      ref,
    ) {
      useImperativeHandle(ref, () => ({ focus: () => {} }));
      return (
        <textarea
          aria-label={ariaLabel}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder={placeholder}
          readOnly={readOnly}
          value={value}
        />
      );
    }),
  };
});

const reviewBodyEditor = async (container: HTMLElement) => {
  const query = () =>
    container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Add review comment"]');
  await waitFor(() => expect(query()).not.toBeNull());
  return query()!;
};

test('GitHub comment reviews require inline comments or a review body', async () => {
  const onSubmitReview = vi.fn(async () => {});
  await using view = await renderReact(
    <PullRequestReviewButtons
      disabled={false}
      hasPendingComments={false}
      onSubmitReview={onSubmitReview}
      showCommentReview
    />,
  );

  const submitComments = view.container.querySelector<HTMLButtonElement>(
    '[aria-label="Submit review comments"]',
  );
  const addReviewComment = view.container.querySelector<HTMLButtonElement>(
    '[aria-label="Add review comment"]',
  );
  expect(submitComments?.disabled).toBe(true);
  expect(addReviewComment?.disabled).toBe(false);
  await act(async () => addReviewComment?.click());
  const textarea = await reviewBodyEditor(view.container);
  expect(textarea?.placeholder).toBe('Add a review comment…');
  await setInputValue(textarea!, 'Neutral review feedback.');
  const submitBody = view.container.querySelector<HTMLButtonElement>(
    '.review-submit-popover-submit.comment',
  );
  expect(submitBody?.disabled).toBe(false);
  await act(async () => submitBody?.click());
  await waitFor(() => {
    expect(onSubmitReview).toHaveBeenCalledWith('COMMENT', 'Neutral review feedback.');
    expect(view.container.querySelector('[aria-label="Comment with comment"]')).toBeNull();
  });
});

test('GitHub comment reviews submit pending inline comments without a body', async () => {
  const onSubmitReview = vi.fn(async () => {});
  await using view = await renderReact(
    <PullRequestReviewButtons
      disabled={false}
      hasPendingComments
      onSubmitReview={onSubmitReview}
      showCommentReview
    />,
  );

  const submitComments = view.container.querySelector<HTMLButtonElement>(
    '[aria-label="Submit review comments"]',
  );
  expect(submitComments?.disabled).toBe(false);
  await act(async () => submitComments?.click());
  expect(onSubmitReview).toHaveBeenCalledWith('COMMENT');
});

test('GitHub comment reviews preserve the review body after submission fails', async () => {
  const onSubmitReview = vi.fn(async () => {
    throw new Error('GitHub rejected the review.');
  });
  await using view = await renderReact(
    <PullRequestReviewButtons
      disabled={false}
      hasPendingComments={false}
      onSubmitReview={onSubmitReview}
      showCommentReview
    />,
  );

  await act(async () =>
    view.container.querySelector<HTMLButtonElement>('[aria-label="Add review comment"]')?.click(),
  );
  const textarea = await reviewBodyEditor(view.container);
  await setInputValue(textarea!, 'Keep this draft.');
  await act(async () =>
    view.container
      .querySelector<HTMLButtonElement>('.review-submit-popover-submit.comment')
      ?.click(),
  );
  await waitFor(() => expect(onSubmitReview).toHaveBeenCalledOnce());
  expect(textarea?.value).toBe('Keep this draft.');
  expect(view.container.querySelector('[aria-label="Comment with comment"]')).not.toBeNull();
});

test('comment review remains available when decision reviews are provider-blocked', async () => {
  await using view = await renderReact(
    <PullRequestReviewButtons
      disabled={false}
      hasPendingComments={false}
      onSubmitReview={vi.fn()}
      reviewStatus={{
        approve: {
          disabled: true,
          reason: 'You cannot review your own pull request.',
        },
        requestChanges: {
          disabled: true,
          reason: 'You cannot review your own pull request.',
        },
      }}
      showCommentReview
    />,
  );

  expect(view.container.querySelector('[aria-label="Submit review comments"]')).not.toBeNull();
  expect(view.container.querySelector('[aria-label="Approve review"]')).toBeNull();
  expect(view.container.querySelector('[aria-label="Request changes"]')).toBeNull();
});

test('non-GitHub reviews keep the existing review actions', async () => {
  await using view = await renderReact(
    <PullRequestReviewButtons disabled={false} hasPendingComments onSubmitReview={vi.fn()} />,
  );

  expect(view.container.querySelector('[aria-label="Submit review comments"]')).toBeNull();
  expect(view.container.querySelector('[aria-label="Approve review"]')).not.toBeNull();
  expect(view.container.querySelector('[aria-label="Request changes"]')).not.toBeNull();
});

test('marks a draft merge request as ready when the action is available', async () => {
  const onMarkPullRequestReady = vi.fn(async () => {});
  await using view = await renderReact(
    <PullRequestReviewButtons
      disabled={false}
      hasPendingComments={false}
      onMarkPullRequestReady={onMarkPullRequestReady}
      onSubmitReview={vi.fn()}
      reviewStatus={{
        markReady: {
          reason: 'Mark merge request as ready',
        },
      }}
    />,
  );

  const markReady = view.container.querySelector<HTMLButtonElement>(
    '[aria-label="Mark merge request as ready"]',
  );
  expect(markReady?.textContent).toContain('Mark ready');
  await act(async () => markReady?.click());
  expect(onMarkPullRequestReady).toHaveBeenCalledOnce();
});

test('hides the mark ready action when it is unavailable', async () => {
  await using view = await renderReact(
    <PullRequestReviewButtons
      disabled={false}
      hasPendingComments={false}
      onMarkPullRequestReady={vi.fn()}
      onSubmitReview={vi.fn()}
      reviewStatus={{
        markReady: {
          disabled: true,
          reason: 'You cannot update this merge request.',
        },
      }}
    />,
  );

  expect(view.container.querySelector('[aria-label="Mark merge request as ready"]')).toBeNull();
});

test('the review popover picks up a terminal summary and submits the saved version', async () => {
  const previous = window.codiff;
  const readReviewSummary = vi.fn(() => ({
    body: 'From terminal',
    id: 'summary:COMMENT',
    reviewedHead: 'abc',
  }));
  const changeReviewDraft = vi.fn();
  const onSubmitReview = vi.fn(async () => {});
  window.codiff = { ...previous, changeReviewDraft, readReviewSummary };
  try {
    await using view = await renderReact(
      <PullRequestReviewButtons
        disabled={false}
        draftScope="scope"
        hasPendingComments={false}
        onSubmitReview={onSubmitReview}
        reviewedHead="abc"
        showCommentReview
      />,
    );
    await act(async () =>
      view.container.querySelector<HTMLButtonElement>('[aria-label="Add review comment"]')!.click(),
    );
    const editor = await reviewBodyEditor(view.container);
    expect(editor.value).toBe('From terminal');
    await setInputValue(editor, 'Edited in desktop');
    const saved = { body: 'Edited in desktop', id: 'summary:COMMENT', reviewedHead: 'abc' };
    expect(changeReviewDraft).toHaveBeenLastCalledWith('scope', saved.id, 'From terminal', saved);
    await act(async () =>
      view.container
        .querySelector<HTMLButtonElement>('.review-submit-popover-submit.comment')!
        .click(),
    );
    expect(onSubmitReview).toHaveBeenCalledWith('COMMENT', saved.body, saved);
  } finally {
    window.codiff = previous;
  }
});

test.each([
  ['COMMENT', 'Add review comment'],
  ['APPROVE', 'Add approval comment'],
  ['REQUEST_CHANGES', 'Add request changes comment'],
])(
  'the %s popover preserves edits through clear, retype and a genuine conflict',
  async (event, label) => {
    const previous = window.codiff;
    using store = createReviewDraftStore();
    window.codiff = { ...previous, ...store.bridge };
    try {
      const id = 'summary:' + event;
      const onSubmitReview = vi.fn();
      await using view = await renderReact(
        <PullRequestReviewButtons
          disabled={false}
          draftScope="scope"
          hasPendingComments={false}
          onSubmitReview={onSubmitReview}
          showCommentReview
        />,
      );
      const button = view.container.querySelector<HTMLButtonElement>(
        'button[aria-label="' + label + '"]',
      )!;
      await act(async () => button.click());
      const input = () => view.container.querySelector<HTMLTextAreaElement>('textarea')!;
      await waitFor(() => expect(input()).toBeTruthy());
      for (const text of ['Draft', '', 'New draft']) {
        await setInputValue(input(), text);
      }
      expect(store.bridge.readReviewSummary('scope', id)?.body).toBe('New draft');
      store.bridge.changeReviewDraft('scope', id, 'New draft', { body: 'Other window', id });
      await setInputValue(input(), 'Local text');
      expect(input().value).toBe('Local text');
      expect(view.container.querySelector('[role="alert"]')?.textContent).toContain(
        'changed in another review',
      );
      const submit = view.container.querySelector<HTMLButtonElement>(
        '.review-submit-popover-submit',
      )!;
      expect(submit.disabled).toBe(true);
      expect(store.bridge.readReviewSummary('scope', id)?.body).toBe('Other window');
      expect(onSubmitReview).not.toHaveBeenCalled();
    } finally {
      window.codiff = previous;
    }
  },
);
