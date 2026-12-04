import { XIcon as X } from '@phosphor-icons/react/X';
import { useMemo, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { getAgentLabel } from '../../lib/app-constants.ts';
import {
  linkRepositoryFiles,
  readRepositoryFileLink,
  type RepositoryFileLink,
} from '../../lib/review-chat-links.ts';
import type { ReviewChatAnchor } from '../../types.ts';
import {
  useReviewChatTurns,
  type ReviewChatContext,
  type ReviewChatStore,
  type ReviewChatTurn,
} from '../hooks/useReviewChat.ts';
import { ReadOnlyMarkdownView } from './ReadOnlyMarkdownView.tsx';

const getAnchorLabel = (anchor: ReviewChatAnchor) => {
  const fileName = anchor.filePath.split('/').at(-1) ?? anchor.filePath;
  if (anchor.lineNumber == null) {
    return fileName;
  }
  return anchor.startLineNumber != null && anchor.startLineNumber !== anchor.lineNumber
    ? `${fileName}:${anchor.startLineNumber}-${anchor.lineNumber}`
    : `${fileName}:${anchor.lineNumber}`;
};

function ReviewChatTurnView({
  changedPaths,
  onOpenFile,
  onRetry,
  repositoryRoot,
  turn,
}: {
  changedPaths: ReadonlySet<string>;
  onOpenFile: (link: RepositoryFileLink) => void;
  /** Left out while another reply is being written, because only one question runs at a time. */
  onRetry?: (turn: ReviewChatTurn) => void;
  repositoryRoot: string;
  turn: ReviewChatTurn;
}) {
  const { anchor } = turn;
  const agentLabel = getAgentLabel(turn.agentId);

  return (
    <article className="review-chat-turn">
      <div className="review-chat-question">
        {anchor ? (
          <button
            className="review-chat-anchor"
            onClick={() =>
              onOpenFile({
                ...(anchor.lineNumber == null ? {} : { lineNumber: anchor.lineNumber }),
                path: anchor.filePath,
              })
            }
            title={anchor.filePath}
            type="button"
          >
            {getAnchorLabel(anchor)}
          </button>
        ) : null}
        <p>{turn.question}</p>
      </div>
      {turn.status === 'error' ? (
        <div className="review-chat-reply error" role="alert">
          {turn.error}
          {onRetry ? (
            <button className="review-chat-retry" onClick={() => onRetry(turn)} type="button">
              Try again
            </button>
          ) : null}
        </div>
      ) : turn.reply ? (
        <ReadOnlyMarkdownView
          ariaLabel={`${agentLabel} reply`}
          className="review-comment-markdown-editor review-chat-reply"
          contentClassName="review-comment-input read-only"
          value={linkRepositoryFiles(turn.reply, repositoryRoot, changedPaths)}
          variant="embedded"
        />
      ) : (
        <div className="review-chat-reply is-waiting">Waiting for {agentLabel}…</div>
      )}
    </article>
  );
}

/**
 * The review's conversation with the agent, shown beside the diff.
 *
 * One pane holds every question asked in a review, whether it was typed here
 * or asked from a note on a line, so the agent's answers build on each other.
 */
export function ReviewChatPane({
  agentLabel,
  context,
  isReplying,
  onClose,
  onOpenFile,
  reviewKey,
  store,
  width,
}: {
  agentLabel: string;
  context: ReviewChatContext;
  isReplying: boolean;
  onClose: () => void;
  /** Shows a file the conversation points at: a question's code, or a link in a reply. */
  onOpenFile: (link: RepositoryFileLink) => void;
  reviewKey: string;
  store: ReviewChatStore;
  width: number;
}) {
  const turns = useReviewChatTurns(store, reviewKey);
  const [draft, setDraft] = useState('');
  const changedPaths = useMemo(
    () => new Set(context.state.files.map((file) => file.path)),
    [context.state.files],
  );
  const canSend = !isReplying && draft.trim().length > 0;

  const send = () => {
    // A question that wasn't sent stays in the box.
    if (store.ask(context, draft)) {
      setDraft('');
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      send();
    }
  };

  // A reply's links are drawn by the Markdown view, which knows nothing about
  // the repository, so the pane handles a click on any of them here.
  const openLink = (event: MouseEvent<HTMLDivElement>) => {
    const target = (event.target as Element).closest('a')?.getAttribute('href');
    if (!target) {
      return;
    }

    event.preventDefault();
    const fileLink = readRepositoryFileLink(target);
    if (fileLink) {
      onOpenFile(fileLink);
    } else {
      // The app sends a new window for a web address to the system's browser.
      window.open(target, '_blank', 'noreferrer');
    }
  };

  return (
    <aside aria-label={`Chat with ${agentLabel}`} className="review-chat-pane" style={{ width }}>
      <header className="review-chat-header">
        <strong>Ask {agentLabel}</strong>
        <button
          aria-label="Close chat"
          className="review-top-bar-icon-button"
          onClick={onClose}
          title="Close chat"
          type="button"
        >
          <X aria-hidden size={14} weight="bold" />
        </button>
      </header>
      {/* The scroller lays out bottom-up, so it stays on the newest turn while a reply grows. */}
      <div className="review-chat-scroller">
        {turns.length === 0 ? (
          <p className="review-chat-empty">
            Ask about this change. {agentLabel} sees the diff, the walkthrough and your earlier
            questions.
          </p>
        ) : (
          <div className="review-chat-turns" onClick={openLink}>
            {turns.map((turn) => (
              <ReviewChatTurnView
                changedPaths={changedPaths}
                key={turn.id}
                onOpenFile={onOpenFile}
                onRetry={isReplying ? undefined : (failedTurn) => store.retry(context, failedTurn)}
                repositoryRoot={context.state.root}
                turn={turn}
              />
            ))}
          </div>
        )}
      </div>
      <form
        className="review-chat-composer"
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
      >
        <textarea
          aria-label={`Ask ${agentLabel}`}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Ask about this change"
          rows={1}
          value={draft}
        />
        <div className="review-chat-composer-actions">
          <button
            className="review-comment-action"
            disabled={!canSend}
            title={isReplying ? `${agentLabel} is replying` : undefined}
            type="submit"
          >
            Ask
          </button>
        </div>
      </form>
    </aside>
  );
}
