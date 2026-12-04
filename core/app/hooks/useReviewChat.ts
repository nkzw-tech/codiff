import { useEffect, useState, useSyncExternalStore } from 'react';
import type { CodiffAgentBackend } from '../../config/types.ts';
import { getSourceKey } from '../../lib/source.ts';
import type {
  NarrativeWalkthrough,
  RepositoryState,
  ReviewChatAnchor,
  ReviewChatExchange,
  ReviewChatReplyTextEvent,
} from '../../types.ts';

/**
 * A `ReviewChatTurn` is one question to the agent and its reply.
 *
 * The reply fills in while the agent writes it, so a turn starts as
 * `streaming` and ends as `ready` or `error`.
 */
export type ReviewChatTurn = {
  agentId: CodiffAgentBackend;
  /** The code the question was asked on. Questions typed in the chat have none. */
  anchor?: ReviewChatAnchor;
  error?: string;
  id: string;
  question: string;
  reply: string;
  status: 'error' | 'ready' | 'streaming';
};

/**
 * What a question is asked against: the review on screen and where the reader
 * is in its walkthrough. The app knows these, and the chat sends them along.
 */
export type ReviewChatContext = {
  agentId: CodiffAgentBackend;
  state: RepositoryState;
  walkthrough: NarrativeWalkthrough | null;
  /** The walkthrough stop on screen, so "this stop" in a question means something. */
  walkthroughStopId?: string;
};

export type ReviewChatStore = ReturnType<typeof createReviewChatStore>;

type TurnsByReview = Readonly<Record<string, ReadonlyArray<ReviewChatTurn>>>;

const noTurns: ReadonlyArray<ReviewChatTurn> = [];

/** A review is a repository and what is being reviewed in it. Each has its own conversation. */
export const getReviewChatKey = (state: RepositoryState) =>
  `${state.root}\0${getSourceKey(state.source)}`;

/** Electron wraps an error from the main process in this prefix, which means nothing to a reader. */
const getErrorMessage = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']+': Error: /,
    '',
  );

/**
 * Agent runs keep no memory between calls, so the chat's memory lives here.
 *
 * Every question is sent with the finished turns before it, and that is how
 * the agent follows a thread. The turns are kept in memory only: they last
 * while the window is open and nothing is written to disk.
 *
 * The turns sit in a store outside React because a reply arrives in many small
 * pieces. Only the chat pane subscribes to them, so a growing reply redraws the
 * pane and not the diff beside it.
 */
const createReviewChatStore = () => {
  let turnsByReview: TurnsByReview = {};
  const listeners = new Set<() => void>();

  const setTurns = (next: TurnsByReview) => {
    turnsByReview = next;
    for (const listener of listeners) {
      listener();
    }
  };

  const updateTurn = (turnId: string, update: (turn: ReviewChatTurn) => ReviewChatTurn) => {
    setTurns(
      Object.fromEntries(
        Object.entries(turnsByReview).map(([reviewKey, turns]) => [
          reviewKey,
          turns.map((turn) => (turn.id === turnId ? update(turn) : turn)),
        ]),
      ),
    );
  };

  const getTurns = (reviewKey: string | null) =>
    (reviewKey != null && turnsByReview[reviewKey]) || noTurns;

  const isReplying = (reviewKey: string | null) =>
    getTurns(reviewKey).some((turn) => turn.status === 'streaming');

  /** `ask` returns false when the question wasn't sent, so a caller can keep the user's text. */
  const ask = (context: ReviewChatContext, question: string, anchor?: ReviewChatAnchor) => {
    const reviewKey = getReviewChatKey(context.state);
    const trimmedQuestion = question.trim();
    if (!trimmedQuestion || isReplying(reviewKey)) {
      return false;
    }

    const turn: ReviewChatTurn = {
      agentId: context.agentId,
      ...(anchor ? { anchor } : {}),
      id: crypto.randomUUID(),
      question: trimmedQuestion,
      reply: '',
      status: 'streaming',
    };
    const earlierTurns = getTurns(reviewKey);
    const history: ReadonlyArray<ReviewChatExchange> = earlierTurns
      .filter((earlier) => earlier.status === 'ready')
      .map((earlier) => ({
        ...(earlier.anchor ? { anchor: earlier.anchor } : {}),
        question: earlier.question,
        reply: earlier.reply,
      }));

    setTurns({ ...turnsByReview, [reviewKey]: [...earlierTurns, turn] });
    void window.codiff
      .askReviewChat({
        ...(anchor ? { anchor } : {}),
        history,
        question: trimmedQuestion,
        source: context.state.source,
        turnId: turn.id,
        ...(context.walkthrough ? { walkthrough: context.walkthrough } : {}),
        ...(context.walkthroughStopId ? { walkthroughStopId: context.walkthroughStopId } : {}),
      })
      .then(
        (result) =>
          (current: ReviewChatTurn): ReviewChatTurn =>
            result.status === 'ready'
              ? { ...current, agentId: result.agentId, reply: result.reply, status: 'ready' }
              : { ...current, agentId: result.agentId, error: result.reason, status: 'error' },
        (error: unknown) =>
          (current: ReviewChatTurn): ReviewChatTurn => ({
            ...current,
            error: getErrorMessage(error),
            status: 'error',
          }),
      )
      .then((finish) => updateTurn(turn.id, finish));
    return true;
  };

  return {
    ask,
    getTurns,
    isReplying,
    receiveReplyText: ({ text, turnId }: ReviewChatReplyTextEvent) => {
      updateTurn(turnId, (turn) => (turn.status === 'streaming' ? { ...turn, reply: text } : turn));
    },
    /** `retry` asks a failed turn's question again, in place of the failed turn. */
    retry: (context: ReviewChatContext, failedTurn: ReviewChatTurn) => {
      const reviewKey = getReviewChatKey(context.state);
      if (isReplying(reviewKey)) {
        return;
      }
      setTurns({
        ...turnsByReview,
        [reviewKey]: getTurns(reviewKey).filter((turn) => turn.id !== failedTurn.id),
      });
      ask(context, failedTurn.question, failedTurn.anchor);
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};

/** `useReviewChatStore` creates the window's chat store and feeds it the reply text the main process sends. */
export function useReviewChatStore() {
  const [store] = useState(createReviewChatStore);
  // Reply text arrives from the main process, outside React, so the store listens for it here.
  useEffect(() => window.codiff.onReviewChatReplyText(store.receiveReplyText), [store]);
  return store;
}

export const useReviewChatTurns = (store: ReviewChatStore, reviewKey: string | null) =>
  useSyncExternalStore(store.subscribe, () => store.getTurns(reviewKey));

export const useIsReviewChatReplying = (store: ReviewChatStore, reviewKey: string | null) =>
  useSyncExternalStore(store.subscribe, () => store.isReplying(reviewKey));
