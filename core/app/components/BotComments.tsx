import { CaretRightIcon } from '@phosphor-icons/react/CaretRight';
import { useState, type ReactNode } from 'react';
import type { ReviewAuthor } from '../../types.ts';

type Comment = { author?: ReviewAuthor; id: string };

export function isBot({ author }: Comment) {
  return author?.isBot || author?.login.toLowerCase().endsWith('[bot]');
}

export function countHumanComments(comments: ReadonlyArray<Comment & { body: string }>) {
  let count = 0;
  for (const comment of comments) {
    if (!isBot(comment) && comment.body.trim()) {
      count++;
    }
  }
  return count;
}

function BotComments({ children }: { children: ReadonlyArray<ReactNode> }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        aria-expanded={open}
        className="bot-comments-toggle"
        onClick={() => setOpen(!open)}
        type="button"
      >
        <CaretRightIcon aria-hidden size={14} />
        {children.length === 1 ? '1 bot comment' : children.length + ' bot comments'}
      </button>
      {open && children}
    </>
  );
}

// Only fold adjacent bot messages. A human reply always stays in the timeline,
// with its own file link even when the parent is hidden.
export function renderComments<T extends Comment>(
  comments: ReadonlyArray<T>,
  render: (comment: T, previous?: T) => ReactNode,
) {
  const rows: Array<ReactNode> = [];
  for (let i = 0; i < comments.length;) {
    const comment = comments[i];
    if (!isBot(comment)) {
      rows.push(render(comment, i && !isBot(comments[i - 1]) ? comments[i - 1] : undefined));
      i++;
      continue;
    }
    const start = i;
    const bots: Array<ReactNode> = [];
    while (i < comments.length && isBot(comments[i])) {
      bots.push(render(comments[i], i === start ? undefined : comments[i - 1]));
      i++;
    }
    rows.push(<BotComments key={'bots:' + comment.id}>{bots}</BotComments>);
  }
  return rows;
}
