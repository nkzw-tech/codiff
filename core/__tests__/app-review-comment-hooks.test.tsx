/**
 * @vitest-environment jsdom
 */

import { act, useRef } from 'react';
import { afterEach, expect, test, vi } from 'vite-plus/test';
import { CodiffProvider } from '../app/data/Provider.tsx';
import { useAppReviewComments } from '../app/hooks/useAppReviewComments.ts';
import type { ReviewComment } from '../lib/app-types.ts';
import type { RepositoryState } from '../types.ts';
import { renderReact, waitFor } from './helpers/react.tsx';
import { createReviewDraftStore } from './helpers/review-drafts.ts';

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
    reviewUrl: state?.source.type === 'pull-request' ? state.source.url : undefined,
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
      <CodiffProvider>
        {' '}
        <AppReviewCommentsHarness
          onCommentFileChange={onCommentFileChange}
          onState={(comments) => (stateRef.current = comments)}
          state={state}
        />
      </CodiffProvider>,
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

test('a late review response keeps new inline edits and the next active draft', async () => {
  const result = Promise.withResolvers<void>();
  window.codiff = { ...originalCodiff, submitPullRequestReview: () => result.promise };
  await using view = await renderAppReviewComments(pullRequestState);
  const { getState } = view;
  await act(async () => getState().setReviewComments([comment]));
  let pending: Promise<void> | void;
  await act(async () => {
    pending = getState().submitPullRequestReview('COMMENT');
  });
  const next = { body: 'Next draft', id: 'next' };
  const edited = { ...comment, body: 'Changed since submission' };
  await act(async () => {
    getState().setReviewComments([edited]);
    getState().updateActiveReviewCommentDraft(next);
  });
  await act(async () => {
    result.resolve();
    await pending;
  });
  expect(getState().reviewComments).toEqual([edited]);
  expect(getState().activeReviewCommentDraftRef.current).toEqual(next);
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

test.each([workingTreeState, pullRequestState])(
  'interleaved inline saves and delayed blur keep independent SQLite versions for $source.type',
  async (state) => {
    using store = createReviewDraftStore();
    using alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
    window.codiff = { ...originalCodiff, ...store.bridge };
    const draftScope = 'test-scope';
    const a = { ...comment, body: '' };
    const b = { ...a, id: 'comment-2', lineNumber: 12 };
    await using view = await renderAppReviewComments({ ...state, draftScope });
    await act(async () => view.getState().setReviewComments([a, b]));
    const { savePendingComment: flush, updateActiveReviewCommentDraft: type } = view.getState();
    await act(async () => {
      type({ body: 'A', id: a.id });
      type({ body: 'B', id: b.id });
      // The pointer gesture defers the first editor's blur past the next edit.
      flush(a.id, 'A');
      type({ body: 'B2', id: b.id });
      type({ body: '', id: b.id });
      type({ body: 'B3', id: b.id });
      flush(b.id, 'B3');
    });
    expect(alert).not.toHaveBeenCalled();
    expect(store.bridge.readReviewDrafts(draftScope)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ body: 'A', id: a.id }),
        expect.objectContaining({ body: 'B3', id: b.id }),
      ]),
    );
    expect(view.getState().reviewComments.map((c) => c.body)).toEqual(['A', 'B3']);
  },
);

test('a deferred empty draft deletion leaves the other active comment intact', async () => {
  using store = createReviewDraftStore();
  window.codiff = { ...originalCodiff, ...store.bridge };
  await using view = await renderAppReviewComments({ ...pullRequestState, draftScope: 'pr' });
  const a = { ...comment, body: '' };
  const b = { ...a, id: 'second', lineNumber: 7 };
  await act(async () => view.getState().setReviewComments([a, b]));
  const active = { body: 'Keep typing', id: b.id };
  await act(async () => {
    view.getState().updateActiveReviewCommentDraft(active);
    view.getState().deleteComment(a.id);
  });
  expect(view.getState().activeReviewCommentDraftRef.current).toEqual(active);
  expect(store.bridge.readReviewDrafts('pr')).toEqual([{ ...b, body: active.body }]);
});

test('a real competing inline edit cannot be overwritten by typing, blur or submission', async () => {
  using store = createReviewDraftStore();
  using alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
  const publish = vi.fn();
  window.codiff = {
    ...originalCodiff,
    ...store.bridge,
    submitPullRequestReview: (request) => store.publishDrafts('pr', request.drafts, publish),
  };
  const { id } = comment;
  store.bridge.changeReviewDraft('pr', id, null, comment);
  await using view = await renderAppReviewComments({ ...pullRequestState, draftScope: 'pr' });
  await act(async () => view.getState().setReviewComments([comment]));
  const { savePendingComment: flush, updateActiveReviewCommentDraft: type } = view.getState();
  await act(async () => type({ body: 'One', id }));
  const external = { ...comment, body: 'From TUI' };
  store.bridge.changeReviewDraft('pr', id, 'One', external);
  await act(async () => type({ body: 'Two', id }));
  expect(alert).toHaveBeenCalledWith(expect.stringContaining('changed in another review'));
  expect(() => flush(id, 'Two')).toThrow('changed in another review');
  await act(async () => {
    await expect(view.getState().submitPullRequestReview('COMMENT')).rejects.toThrow(
      'another review',
    );
  });
  expect(publish).not.toHaveBeenCalled();
  expect(store.bridge.readReviewDrafts('pr')).toEqual([external]);
  expect(view.getState().activeReviewCommentDraftRef.current?.body).toBe('Two');
});
