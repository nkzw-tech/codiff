/**
 * @vitest-environment jsdom
 */

import { act, useRef } from 'react';
import { afterEach, expect, test, vi } from 'vite-plus/test';
import { useAppReviewComments } from '../app/hooks/useAppReviewComments.ts';
import type { ReviewComment } from '../lib/app-types.ts';
import type { RepositoryState } from '../types.ts';
import { renderReact, waitFor } from './helpers/react.tsx';

type AppReviewComments = ReturnType<typeof useAppReviewComments>;

const originalCodiff = window.codiff;
const workingTreeState = {
  branch: 'main',
  files: [],
  generatedAt: 1,
  launchPath: '/repo',
  root: '/repo',
  source: { type: 'working-tree' },
} satisfies RepositoryState;
const pullRequestState = {
  ...workingTreeState,
  source: {
    number: 42,
    owner: 'nkzw-tech',
    provider: 'github',
    repo: 'codiff',
    type: 'pull-request',
    url: 'https://github.com/nkzw-tech/codiff/pull/42',
  },
} satisfies RepositoryState;
const comment: ReviewComment = {
  body: 'Review this',
  filePath: 'src/app.ts',
  id: 'comment-1',
  lineNumber: 4,
  sectionId: 'src/app.ts:pull-request',
  side: 'additions',
};

function AppReviewCommentsHarness({
  onCommentFileChange,
  onState,
  state,
}: {
  onCommentFileChange: (filePath: string) => void;
  onState: (comments: AppReviewComments) => void;
  state: RepositoryState;
}) {
  const stateRef = useRef<RepositoryState | null>(state);
  const comments = useAppReviewComments({
    agentId: 'codex',
    isReviewActionDisabled: () => false,
    onCommentFileChange,
    stateRef,
  });
  onState(comments);
  return null;
}

const renderAppReviewComments = async (state: RepositoryState) => {
  const onCommentFileChange = vi.fn();
  const stateRef: { current: AppReviewComments | null } = { current: null };
  const getState = () => {
    if (!stateRef.current) {
      throw new Error('App review comments did not render.');
    }
    return stateRef.current;
  };
  return {
    ...(await renderReact(
      <AppReviewCommentsHarness
        onCommentFileChange={onCommentFileChange}
        onState={(comments) => (stateRef.current = comments)}
        state={state}
      />,
    )),
    getState,
    onCommentFileChange,
  };
};

afterEach(() => {
  window.codiff = originalCodiff;
});

test('app review comments request and store assistant replies', async () => {
  const pending =
    Promise.withResolvers<Awaited<ReturnType<Window['codiff']['askReviewAssistant']>>>();
  const askReviewAssistant = vi.fn(() => pending.promise);
  window.codiff = { askReviewAssistant } as unknown as Window['codiff'];
  await using view = await renderAppReviewComments(workingTreeState);
  const { getState, onCommentFileChange } = view;

  await act(async () => {
    getState().setReviewComments([comment]);
  });
  await act(async () => {
    getState().askCodex(comment.id);
  });
  expect(getState().reviewComments[0]?.codexReply).toEqual({ agentId: 'codex', status: 'loading' });
  expect(askReviewAssistant).toHaveBeenCalledWith({
    comment: {
      body: comment.body,
      filePath: comment.filePath,
      lineNumber: comment.lineNumber,
      sectionId: comment.sectionId,
      side: comment.side,
    },
    source: workingTreeState.source,
  });
  await act(async () => {
    pending.resolve({ agentId: 'agy', reply: 'Use the shared parser.', status: 'ready' });
  });
  await waitFor(() => {
    expect(getState().reviewComments[0]?.codexReply).toEqual({
      agentId: 'agy',
      body: 'Use the shared parser.',
      status: 'ready',
    });
  });
  expect(onCommentFileChange).toHaveBeenCalledTimes(2);
});

test('app review comments submit a draft and replace it with the remote comment', async () => {
  const submitPullRequestComment = vi.fn(async () => ({
    author: {
      login: 'reviewer',
      name: 'Reviewer',
    },
    body: comment.body,
    filePath: comment.filePath,
    id: 'remote-comment',
    lineNumber: comment.lineNumber,
    side: comment.side,
    submittedAt: '2026-07-15T00:00:00.000Z',
    url: 'https://github.com/nkzw-tech/codiff/pull/42#discussion_r1',
  }));
  window.codiff = { submitPullRequestComment } as unknown as Window['codiff'];
  await using view = await renderAppReviewComments(pullRequestState);
  const { getState, onCommentFileChange } = view;

  await act(async () => {
    getState().setReviewComments([comment]);
  });
  await act(async () => {
    getState().submitPullRequestComment(comment.id);
  });
  expect(submitPullRequestComment).toHaveBeenCalledWith({
    comment: {
      body: comment.body,
      filePath: comment.filePath,
      lineNumber: comment.lineNumber,
      side: comment.side,
    },
    source: pullRequestState.source,
  });
  await waitFor(() => {
    expect(getState().reviewComments).toEqual([
      {
        author: {
          login: 'reviewer',
          name: 'Reviewer',
        },
        body: comment.body,
        filePath: comment.filePath,
        id: 'remote-comment',
        isReadOnly: true,
        lineNumber: comment.lineNumber,
        sectionId: comment.sectionId,
        side: comment.side,
        submittedAt: '2026-07-15T00:00:00.000Z',
        url: 'https://github.com/nkzw-tech/codiff/pull/42#discussion_r1',
      },
    ]);
  });
  expect(onCommentFileChange).toHaveBeenCalledTimes(2);
});

test('app review comments submit and clear pending review drafts', async () => {
  const submitPullRequestReview = vi.fn(async () => {});
  window.codiff = { submitPullRequestReview } as unknown as Window['codiff'];
  await using view = await renderAppReviewComments(pullRequestState);
  const { getState } = view;

  await act(async () => {
    getState().setReviewComments([comment]);
  });
  await act(async () => {
    await getState().submitPullRequestReview('COMMENT');
  });
  expect(submitPullRequestReview).toHaveBeenCalledWith({
    comments: [
      {
        body: comment.body,
        filePath: comment.filePath,
        lineNumber: comment.lineNumber,
        side: comment.side,
      },
    ],
    event: 'COMMENT',
    source: pullRequestState.source,
  });
  expect(getState().reviewComments).toEqual([]);
  expect(getState().pullRequestReviewSubmitting).toBeNull();
});

test('a refresh keeps drafts pinned for immediate and batched GitHub submission', async () => {
  const source = { ...pullRequestState.source, headSha: 'before' };
  const submitPullRequestComment = vi.fn();
  const submitPullRequestReview = vi.fn();
  window.codiff = {
    submitPullRequestComment,
    submitPullRequestReview,
  } as unknown as Window['codiff'];
  using _alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
  await using view = await renderAppReviewComments({ ...pullRequestState, source });
  await act(async () => {
    view.getState().createComment(comment);
  });
  const draft = view.getState().reviewComments[0]!;
  expect(draft.reviewedHead).toBe('before');
  await act(async () => {
    view.getState().updateComment(draft.id, 'Keep this');
  });
  source.headSha = 'after';
  await act(async () => {
    view.getState().submitPullRequestComment(draft.id);
  });
  expect(view.getState().reviewComments[0]?.remoteSubmit?.status).toBe('error');
  await expect(view.getState().submitPullRequestReview('COMMENT')).rejects.toThrow(
    'earlier revision',
  );
  expect(submitPullRequestComment).not.toHaveBeenCalled();
  expect(submitPullRequestReview).not.toHaveBeenCalled();
});

test('returning to the desktop picks up terminal edits and deletions without publishing', async () => {
  const readReviewDrafts = vi.fn(() => [] as Array<ReviewComment>);
  const changeReviewDraft = vi.fn();
  window.codiff = { ...originalCodiff, changeReviewDraft, readReviewDrafts };
  await using view = await renderAppReviewComments({ ...workingTreeState, draftScope: 'local' });
  readReviewDrafts.mockReturnValue([comment]);
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
  expect(view.getState().reviewComments).toEqual([comment]);
  const updated = { ...comment, body: 'From terminal' };
  readReviewDrafts.mockReturnValue([updated]);
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
  expect(view.getState().reviewComments).toEqual([updated]);
  readReviewDrafts.mockReturnValue([]);
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
  expect(view.getState().reviewComments).toEqual([]);
  expect(changeReviewDraft).not.toHaveBeenCalled();
});
