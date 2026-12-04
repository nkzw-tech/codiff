/**
 * @vitest-environment jsdom
 */

import { act } from 'react';
import { afterEach, expect, test, vi } from 'vite-plus/test';
import {
  getReviewChatKey,
  useReviewChatStore,
  useReviewChatTurns,
  type ReviewChatContext,
  type ReviewChatStore,
  type ReviewChatTurn,
} from '../app/hooks/useReviewChat.ts';
import type {
  RepositoryState,
  ReviewChatReplyTextEvent,
  ReviewChatRequest,
  ReviewChatResult,
} from '../types.ts';
import { renderReact, waitFor } from './helpers/react.tsx';

type ReviewChat = { store: ReviewChatStore; turns: ReadonlyArray<ReviewChatTurn> };

const originalCodiff = window.codiff;
const state = {
  branch: 'main',
  files: [],
  generatedAt: 1,
  launchPath: '/repo',
  root: '/repo',
  source: { type: 'working-tree' },
} satisfies RepositoryState;

const context: ReviewChatContext = { agentId: 'codex', state, walkthrough: null };

function ReviewChatHarness({ onChat }: { onChat: (chat: ReviewChat) => void }) {
  const store = useReviewChatStore();
  onChat({ store, turns: useReviewChatTurns(store, getReviewChatKey(state)) });
  return null;
}

afterEach(() => {
  window.codiff = originalCodiff;
});

test('a follow-up question carries the finished turns before it and shows its reply as it is written', async () => {
  const replies: Array<PromiseWithResolvers<ReviewChatResult>> = [];
  const askReviewChat = vi.fn((_request: ReviewChatRequest) => {
    const reply = Promise.withResolvers<ReviewChatResult>();
    replies.push(reply);
    return reply.promise;
  });
  const replyTextListeners: Array<(event: ReviewChatReplyTextEvent) => void> = [];
  const sendReplyText = (event: ReviewChatReplyTextEvent) => {
    for (const listener of replyTextListeners) {
      listener(event);
    }
  };
  window.codiff = {
    askReviewChat,
    onReviewChatReplyText: (listener: (event: ReviewChatReplyTextEvent) => void) => {
      replyTextListeners.push(listener);
      return () => {};
    },
  } as unknown as Window['codiff'];
  let chat: ReviewChat | null = null;
  await using _view = await renderReact(<ReviewChatHarness onChat={(next) => (chat = next)} />);
  const getChat = () => chat as unknown as ReviewChat;

  await act(async () => {
    getChat().store.ask(context, 'Why is this lazy?');
  });
  const firstTurnId = askReviewChat.mock.calls[0]![0].turnId;
  await act(async () => {
    sendReplyText({ text: 'To keep', turnId: firstTurnId });
  });
  expect(getChat().turns[0]).toMatchObject({ reply: 'To keep', status: 'streaming' });
  // One question at a time: a second one is refused while the first is being answered.
  expect(getChat().store.ask(context, 'And this?')).toBe(false);

  await act(async () => {
    replies[0]!.resolve({ agentId: 'codex', reply: 'To keep startup fast.', status: 'ready' });
  });
  await waitFor(() => {
    expect(getChat().turns[0]?.status).toBe('ready');
  });
  await act(async () => {
    getChat().store.ask(context, 'And this?');
  });

  expect(askReviewChat.mock.calls[1]![0].history).toEqual([
    { question: 'Why is this lazy?', reply: 'To keep startup fast.' },
  ]);
});
