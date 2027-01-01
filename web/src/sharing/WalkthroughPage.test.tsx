// @vitest-environment jsdom

import { PendingReviewDraftContext } from '@nkzw/codiff-core/react';
import { act, Suspense, use } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';

const fate = vi.hoisted(() => ({
  client: {
    clearFailedReads: vi.fn(),
    mutations: {
      shareComment: {
        createThread: vi.fn(),
        deleteMessage: vi.fn(),
        reply: vi.fn(),
        resolveThread: vi.fn(),
        updateMessage: vi.fn(),
      },
      walkthrough: { delete: vi.fn() },
    },
    request: vi.fn().mockResolvedValue({}),
  },
  useFateClient: vi.fn(),
  useRequest: vi.fn(),
  useView: vi.fn(),
}));
const router = vi.hoisted(() => ({ visit: vi.fn().mockResolvedValue(undefined) }));
const guard = vi.hoisted(() => ({ asking: false, leave: vi.fn(), stay: vi.fn() }));
const useConfirmLeave = vi.hoisted(() => vi.fn(() => ({ ...guard })));
vi.mock('@void/react', () => ({ useConfirmLeave, useRouter: () => router }));
const auth = vi.hoisted(() => ({
  signIn: { social: vi.fn() },
  useSession: vi.fn(),
}));
const rendered = vi.hoisted(() => ({
  props: null as null | Record<string, unknown>,
  register: null as null | (() => () => void),
}));

vi.mock('@nkzw/codiff-service/react', () => ({
  resolveSubmittedShareReply: vi.fn(),
  resolveSubmittedShareThread: vi.fn(),
  SharedWalkthroughApp: (props: Record<string, unknown>) => {
    rendered.register = use(PendingReviewDraftContext);
    rendered.props = props;
    return <div>Walkthrough</div>;
  },
}));
vi.mock('react-fate', async (importOriginal) => ({
  useFateAction: (await importOriginal<typeof import('react-fate')>()).useFateAction,
  useFateClient: fate.useFateClient,
  useRefetch: () => fate.client.request,
  useRequest: fate.useRequest,
  useView: fate.useView,
  view: () => (selection: unknown) => selection,
}));
vi.mock('void/client/react', () => ({ auth }));
vi.mock('./ShareComments.tsx', () => ({
  ShareCommentMessageView: {},
  ShareComments: ({ children }: { children: (threads: []) => unknown }) => children([]),
  ShareCommentThreadConnectionView: { items: { node: {} } },
  ShareCommentThreadView: {},
}));

vi.mock('void/ws', () => ({ connect: () => ({ close: vi.fn(), on: vi.fn() }) }));

import WalkthroughPage from './WalkthroughPage.tsx';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (
    globalThis as typeof globalThis & {
      IS_REACT_ACT_ENVIRONMENT: boolean;
    }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  window.localStorage.clear();
  guard.asking = false;
  rendered.props = null;
  router.visit.mockClear();
  rendered.register = null;
  fate.useFateClient.mockReset().mockReturnValue(fate.client);
  fate.useRequest.mockReset().mockReturnValue({
    walkthroughBySlug: { __typename: 'Walkthrough', id: 'walkthrough-id' },
  });
  fate.useView.mockReset().mockReturnValue({
    canDelete: false,
    canResolveComments: true,
    commentThreads: {},
    id: 'walkthrough-id',
    slug: 'optimistic-walkthrough',
  });
  for (const mutation of Object.values(fate.client.mutations.shareComment)) {
    mutation.mockReset().mockResolvedValue({ error: null });
  }
  auth.useSession.mockReset().mockReturnValue({
    data: {
      user: {
        displayUsername: 'ada',
        email: 'ada@example.com',
        id: 'user-id',
        image: 'https://example.com/ada.png',
        name: 'Ada Lovelace',
      },
    },
    isPending: false,
  });
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({
      kind: 'codiff-walkthrough-share',
      repository: {},
      version: 1,
      walkthrough: { chapters: [], title: 'Walkthrough' },
    }),
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

test('optimistically adds walkthrough-level comments and replies', async () => {
  await act(async () => {
    root.render(
      <Suspense fallback={null}>
        <WalkthroughPage slug="optimistic-walkthrough" />
      </Suspense>,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  const commenting = rendered.props?.commenting as {
    onReplyGeneralComment(threadId: string, body: string): Promise<void>;
    onSubmitGeneralComment(body: string): Promise<void>;
  };
  await commenting.onSubmitGeneralComment('An immediate top-level comment.');
  await commenting.onReplyGeneralComment('thread-id', 'An immediate reply.');

  expect(fate.client.mutations.shareComment.createThread).toHaveBeenCalledWith({
    input: {
      body: 'An immediate top-level comment.',
      shareId: 'walkthrough-id',
      target: { kind: 'walkthrough-general' },
    },
    optimistic: {
      createdAt: expect.any(Date),
      filePath: null,
      id: expect.stringMatching(/^optimistic:/),
      kind: 'walkthrough-general',
      lineNumber: null,
      messages: [
        {
          authorImage: 'https://example.com/ada.png',
          authorName: 'Ada Lovelace',
          authorUsername: 'ada',
          body: 'An immediate top-level comment.',
          canEdit: true,
          createdAt: expect.any(Date),
          id: expect.stringMatching(/^optimistic:/),
          threadId: expect.stringMatching(/^optimistic:/),
          updatedAt: expect.any(Date),
        },
      ],
      resolvedAt: null,
      side: null,
      startLineNumber: null,
      startSide: null,
      status: 'open',
      updatedAt: expect.any(Date),
      walkthroughId: 'walkthrough-id',
    },
    view: {},
  });
  expect(fate.client.mutations.shareComment.reply).toHaveBeenCalledWith({
    input: { body: 'An immediate reply.', threadId: 'thread-id' },
    optimistic: {
      authorImage: 'https://example.com/ada.png',
      authorName: 'Ada Lovelace',
      authorUsername: 'ada',
      body: 'An immediate reply.',
      canEdit: true,
      createdAt: expect.any(Date),
      id: expect.stringMatching(/^optimistic:/),
      threadId: 'thread-id',
      updatedAt: expect.any(Date),
    },
    view: {},
  });
});

test('passes device-local review preferences and settings to the public viewer', async () => {
  window.localStorage.setItem(
    'codiff:web-review-preferences:v1',
    JSON.stringify({
      codeFontFamily: 'JetBrains Mono',
      codeFontSize: 15,
      diffStyle: 'unified',
      diffView: 'classic',
      productionFirst: false,
      renderMarkdownAs: 'source',
      showWhitespace: true,
      theme: 'dark',
      wordWrap: true,
    }),
  );

  await act(async () => {
    root.render(
      <Suspense fallback={null}>
        <WalkthroughPage slug="optimistic-walkthrough" />
      </Suspense>,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  expect(rendered.props?.settingsBar).toBeTruthy();
  const snapshot = rendered.props?.snapshot as { preferences?: unknown } | undefined;
  expect(snapshot?.preferences).toEqual({
    codeFontFamily: 'JetBrains Mono',
    codeFontSize: 15,
    diffStyle: 'unified',
    diffView: 'classic',
    productionFirst: false,
    renderMarkdownAs: 'source',
    showWhitespace: true,
    theme: 'dark',
    wordWrap: true,
  });
});

test('preserves snapshot defaults for missing device-local preferences', async () => {
  fate.useView.mockReturnValue({
    canDelete: false,
    canResolveComments: true,
    commentThreads: {},
    id: 'walkthrough-id',
    slug: 'fallback-walkthrough',
  });
  vi.mocked(globalThis.fetch).mockResolvedValueOnce(
    Response.json({
      kind: 'codiff-walkthrough-share',
      preferences: {
        codeFontFamily: 'Fira Code',
        codeFontSize: 18,
        diffStyle: 'split',
        showWhitespace: true,
        theme: 'light',
        wordWrap: true,
      },
      repository: {},
      version: 1,
      walkthrough: { chapters: [], title: 'Walkthrough' },
    }),
  );
  window.localStorage.setItem(
    'codiff:web-review-preferences:v1',
    JSON.stringify({ codeFontFamily: 'JetBrains Mono' }),
  );

  await act(async () => {
    root.render(
      <Suspense fallback={null}>
        <WalkthroughPage slug="fallback-walkthrough" />
      </Suspense>,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  const snapshot = rendered.props?.snapshot as { preferences?: unknown } | undefined;
  expect(snapshot?.preferences).toEqual({
    codeFontFamily: 'JetBrains Mono',
    codeFontSize: 18,
    diffStyle: 'split',
    diffView: 'new',
    productionFirst: true,
    renderMarkdownAs: 'preview',
    showWhitespace: true,
    theme: 'light',
    wordWrap: true,
  });
});

const renderOwned = async () => {
  fate.useView.mockReturnValue({
    canDelete: true,
    canResolveComments: true,
    commentThreads: {},
    id: 'owned-id',
    slug: 'owned',
  });
  await act(async () =>
    root.render(
      <Suspense fallback={null}>
        <WalkthroughPage slug="owned" />
      </Suspense>,
    ),
  );
  return rendered.props?.onDeleteShare as () => void;
};

test('returns home after removing the shared walkthrough', async () => {
  fate.client.mutations.walkthrough.delete.mockResolvedValue({ error: null });
  const remove = await renderOwned();
  await act(async () => remove());
  expect(fate.client.mutations.walkthrough.delete).toHaveBeenCalledWith(
    expect.objectContaining({ input: { id: 'owned-id' } }),
  );
  expect(router.visit).toHaveBeenCalledWith('/', { confirmLeave: false, replace: true });
});

test('protects the walkthrough until the last unsent comment is cleared', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  await act(async () => root.render(<WalkthroughPage slug="drafts" />));
  expect(useConfirmLeave).toHaveBeenLastCalledWith(false);
  let clearFirst!: () => void;
  let clearSecond!: () => void;
  await act(async () => {
    clearFirst = rendered.register!();
    clearSecond = rendered.register!();
  });
  guard.asking = true;
  await act(async () => clearFirst());
  expect(useConfirmLeave).toHaveBeenLastCalledWith(true);
  expect(confirm).toHaveBeenCalledOnce();
  expect(guard.stay).toHaveBeenCalledOnce();
  expect(guard.leave).not.toHaveBeenCalled();
  guard.asking = false;
  await act(async () => clearSecond());
  expect(useConfirmLeave).toHaveBeenLastCalledWith(false);
});

test('retries a failed walkthrough read without reloading the page', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  fate.useRequest.mockImplementation(() => {
    if (!fate.client.clearFailedReads.mock.calls.length) {
      throw new Error('Network unavailable');
    }
    return { walkthroughBySlug: { id: 'example' } };
  });
  await act(async () => root.render(<WalkthroughPage slug="retry" />));
  expect(container.textContent).toContain('Network unavailable');
  await act(async () => container.querySelector('button')!.click());
  expect(fate.client.clearFailedReads).toHaveBeenCalledOnce();
  expect(container.textContent).toContain('Walkthrough');
});

test('leaving while deletion is pending does not redirect the next page', async () => {
  const deletion = Promise.withResolvers<{ error: null }>();
  fate.client.mutations.walkthrough.delete.mockReturnValueOnce(deletion.promise);
  const remove = await renderOwned();
  await act(async () => remove());
  expect(rendered.props?.deletingShare).toBe(true);
  await act(async () => root.render(null));
  await act(async () => deletion.resolve({ error: null }));
  expect(router.visit).not.toHaveBeenCalled();
});

test('a failed deletion leaves the walkthrough open for retry', async () => {
  const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
  fate.client.mutations.walkthrough.delete.mockRejectedValueOnce(new Error('Offline'));
  const remove = await renderOwned();
  await act(async () => remove());
  expect(rendered.props?.deletingShare).toBe(false);
  expect(alert).toHaveBeenCalledWith('Offline');
  expect(router.visit).not.toHaveBeenCalled();
});
