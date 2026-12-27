import { Avatar, Button } from '@nkzw/design';
import { Path } from '@nkzw/design/path';
import { ArrowBendUpLeftIcon } from '@phosphor-icons/react/ArrowBendUpLeft';
import { PencilSimpleIcon } from '@phosphor-icons/react/PencilSimple';
import { TrashIcon } from '@phosphor-icons/react/Trash';
import { memo, useEffect, useRef } from 'react';
import type { ReviewComment } from '../../../lib/app-types.ts';
import { isDraftFromEarlierRevision } from '../../../lib/review-comments.ts';
import type { PullRequestDiscussionEntry, PullRequestGeneralComment } from '../../../types.ts';
import { renderComments } from '../BotComments.tsx';
import { ReadOnlyMarkdownView } from '../ReadOnlyMarkdownView.tsx';
import { elapsed } from './format.ts';
import { RecentComments } from './RecentComments.tsx';

export type TimelineEntry = PullRequestGeneralComment & {
  inline?: { filePath: string; line?: number; outdated: boolean };
  reply?: (body: string) => Promise<void>;
  resolve?: () => Promise<void>;
  review?: PullRequestDiscussionEntry['review'];
  thread?: { id: string; resolved: boolean; root: boolean };
  update?: (body: string) => Promise<void>;
};

export type TimelineData = {
  entries: ReadonlyArray<TimelineEntry>;
  error?: string;
  loading?: boolean;
  recent?: { lastReviewedAt?: string };
  reload?: () => Promise<void> | void;
};

export type TimelineEdit =
  | { entry: TimelineEntry; kind: 'reply' | 'update' }
  | { comment: ReviewComment; kind: 'edit' };

const Body = memo(function Body({ author, body }: { author: string; body: string }) {
  return (
    <ReadOnlyMarkdownView
      ariaLabel={'Comment by ' + author}
      className="review-comment-markdown-editor ib-timeline-body"
      contentClassName="review-comment-input read-only"
      density="compact"
      value={body}
      variant="embedded"
    />
  );
});

export function ReviewTimeline({
  base,
  busy,
  data,
  discard,
  edit,
  focusedCommentId,
  focusedCommentRequest,
  head,
  locate,
  onResolve,
  pending,
  quote,
}: {
  base?: string;
  busy: boolean;
  data: TimelineData;
  discard?: (id: string) => void;
  edit: (target: TimelineEdit) => void;
  focusedCommentId?: string | null;
  focusedCommentRequest?: number;
  head: string;
  locate: (file: string, line?: number) => void;
  onResolve: (entry: TimelineEntry) => void;
  pending: ReadonlyArray<ReviewComment>;
  quote: (entry: TimelineEntry) => void;
}) {
  const { entries, error, loading, reload } = data;
  const focused = useRef<HTMLElement>(null);
  useEffect(() => {
    if (focusedCommentId) {
      focused.current?.scrollIntoView?.({ block: 'nearest' });
      focused.current?.focus({ preventScroll: true });
    }
  }, [focusedCommentId, focusedCommentRequest]);
  const path = (file: string, line?: number) => (
    <button className="ib-timeline-path" onClick={() => locate(file, line)} type="button">
      <Path
        abbreviateHome={false}
        focusable={false}
        inline
        path={line == null ? file : file + ':' + line}
        shortening="middle-ellipsis"
      />
    </button>
  );

  const render = (list: ReadonlyArray<TimelineEntry>) =>
    renderComments(list, (entry, previous) => {
      const { author, body, id, inline, review, submittedAt } = entry;
      const { thread } = entry;
      const root = thread?.root;
      const continuation = thread && !root && previous?.thread?.id === thread.id;
      const selected = id === focusedCommentId;
      const stamp = submittedAt && Date.parse(submittedAt);
      return (
        <article
          className={'ib-timeline-note' + (continuation ? ' ib-continuation' : '')}
          key={id}
          ref={selected ? focused : undefined}
          tabIndex={selected ? -1 : undefined}
        >
          <div className="ib-row">
            <Avatar decorative name={author.login} size="small" url={author.avatarUrl} />
            <strong>{author.login}</strong>
            {review && (
              <span
                className={
                  review === 'approved'
                    ? 'ib-ready'
                    : review === 'requested changes'
                      ? 'ib-feedback'
                      : 'ib-sub'
                }
              >
                {review}
              </span>
            )}
            {typeof stamp === 'number' && Number.isFinite(stamp) && (
              <time dateTime={submittedAt} title={new Date(stamp).toLocaleString()}>
                {elapsed(stamp / 1000)}
              </time>
            )}
            <span className="ib-sp" />
            {root && thread.resolved && !entry.resolve && <span className="ib-sub">Resolved</span>}
            {root && entry.resolve && (
              <button
                className="ib-timeline-link"
                disabled={busy}
                onClick={() => onResolve(entry)}
                type="button"
              >
                {thread.resolved ? 'Reopen' : 'Resolve'}
              </button>
            )}
            {entry.update && (
              <button
                className="ib-timeline-link"
                disabled={busy}
                onClick={() => edit({ entry, kind: 'update' })}
                type="button"
              >
                <PencilSimpleIcon />
                Edit
              </button>
            )}
            {(!inline || entry.reply) && (
              <button
                className="ib-timeline-link"
                disabled={busy}
                onClick={() => (entry.reply ? edit({ entry, kind: 'reply' }) : quote(entry))}
                type="button"
              >
                <ArrowBendUpLeftIcon />
                Reply
              </button>
            )}
          </div>
          {inline && !continuation && (
            <div className="ib-row">
              {path(inline.filePath, inline.outdated ? undefined : inline.line)}
              {inline.outdated && <span className="ib-sub">Outdated</span>}
              {thread && !root && <span className="ib-sub">Reply</span>}
            </div>
          )}
          {body && <Body author={author.login} body={body} />}
        </article>
      );
    });
  return (
    <>
      {error && (
        <div className="ib-row ib-error" role="alert">
          {error}
          {reload && (
            <Button disabled={busy} onClick={reload} size="small">
              Retry
            </Button>
          )}
        </div>
      )}
      {loading && !error && (
        <span className="ib-sub" role="status">
          Loading discussion…
        </span>
      )}
      {!loading && !error && !entries.length && !pending.length && (
        <span className="ib-sub">No comments yet</span>
      )}
      {data.recent ? (
        <RecentComments
          entries={entries}
          focus={focusedCommentId}
          lastReviewedAt={data.recent.lastReviewedAt}
          render={render}
        />
      ) : (
        render(entries)
      )}
      {pending.length > 0 && (
        <section className="ib-timeline-pending">
          <strong>
            Pending <span className="ib-sub">{pending.length}</span>
          </strong>
          {pending.map((comment) => {
            const earlier = isDraftFromEarlierRevision(comment, head, base);
            return (
              <article key={comment.id}>
                <div className="ib-row">
                  {path(comment.filePath, comment.lineNumber)}
                  <span className="ib-sp" />
                  {!earlier && (
                    <Button
                      aria-label="Edit pending comment"
                      disabled={busy}
                      icon={<PencilSimpleIcon />}
                      iconOnly
                      onClick={() => edit({ comment, kind: 'edit' })}
                      variant="quiet"
                    />
                  )}
                  <Button
                    aria-label="Discard pending comment"
                    disabled={busy}
                    icon={<TrashIcon />}
                    iconOnly
                    onClick={() => discard?.(comment.id)}
                    variant="quiet"
                  />
                </div>
                {earlier && <span className="ib-error">Earlier revision</span>}
                <Body author="you" body={comment.body} />
              </article>
            );
          })}
        </section>
      )}
    </>
  );
}
