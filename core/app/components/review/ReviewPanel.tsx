import { ArrowsInSimpleIcon } from '@phosphor-icons/react/ArrowsInSimple';
import { ArrowsOutSimpleIcon } from '@phosphor-icons/react/ArrowsOutSimple';
import { CaretDownIcon } from '@phosphor-icons/react/CaretDown';
import { ChatTextIcon } from '@phosphor-icons/react/ChatText';
import { CheckIcon } from '@phosphor-icons/react/Check';
import { WarningCircleIcon } from '@phosphor-icons/react/WarningCircle';
import { useEffect, useLayoutEffect, useState, useRef, type ReactNode } from 'react';
import { getShortcutLabel } from '../../../config/keymap.ts';
import type { CodiffKeymap } from '../../../config/types.ts';
import type { ReviewComment } from '../../../lib/app-types.ts';
import type {
  PullRequestReviewActionStatus,
  PullRequestReviewEvent,
  PullRequestReviewStatus,
} from '../../../types.ts';
import { usePendingReviewDraft } from '../../hooks/usePendingReviewDraft.ts';
import { Button } from '../Button.tsx';
import { MarkdownEditor } from '../LazyMarkdownEditor.tsx';
import type { MarkdownEditorHandle } from '../MarkdownEditor.tsx';
import { Sheet } from '../Sheet.tsx';
import { RequestRefresh } from './RequestHeading.tsx';
import { RevisionNotice } from './ReviewNotices.tsx';
import { ReviewTimeline, type TimelineData, type TimelineEdit } from './ReviewTimeline.tsx';
import { useFooterPopover } from './useFooterPopover.ts';
import { submitShortcut, useOperation } from './useOperation.tsx';

const reviewEvents = ['COMMENT', 'REQUEST_CHANGES', 'APPROVE'] as const;
const reviewLabels = {
  APPROVE: 'Approve',
  COMMENT: 'Comment',
  REQUEST_CHANGES: 'Request changes',
};
const reviewIcons = {
  APPROVE: CheckIcon,
  COMMENT: ChatTextIcon,
  REQUEST_CHANGES: WarningCircleIcon,
};

function ReviewAction({ event }: { event: PullRequestReviewEvent }) {
  const Icon = reviewIcons[event];
  return (
    <>
      <Icon weight={event === 'APPROVE' ? 'bold' : 'regular'} />
      {reviewLabels[event]}
    </>
  );
}

function ReviewActions({
  action,
  blocked,
  disabled,
  keymap,
  select,
  send,
  status,
}: {
  action: PullRequestReviewEvent | null;
  blocked: boolean;
  disabled: (event: PullRequestReviewEvent) => boolean;
  keymap: CodiffKeymap;
  select: (event: PullRequestReviewEvent) => void;
  send: (event: PullRequestReviewEvent) => void;
  status: Record<PullRequestReviewEvent, PullRequestReviewActionStatus | undefined>;
}) {
  const { id, open, root, setOpen } = useFooterPopover();
  useLayoutEffect(() => {
    if (open) {
      const menu = root.current?.querySelector('[role="menu"]');
      const current = menu?.querySelector<HTMLButtonElement>('[aria-checked="true"]:enabled');
      (current ?? menu?.querySelector<HTMLButtonElement>('button:enabled'))?.focus({
        preventScroll: true,
      });
    }
  }, [open, root]);
  const button = (event: PullRequestReviewEvent) => (
    <Button
      className={event === 'APPROVE' ? 'ib-approve' : undefined}
      disabled={disabled(event)}
      onClick={() => send(event)}
      title={status[event]?.reason}
      variant={
        event === 'REQUEST_CHANGES' ? 'destructive' : event === 'APPROVE' ? 'positive' : 'default'
      }
    >
      <ReviewAction event={event} />
      {action && (
        <kbd aria-hidden="true">
          {getShortcutLabel(keymap, 'submitComment').replaceAll(/([⌘⇧⌥⌃])\+/g, '$1')}
        </kbd>
      )}
    </Button>
  );
  if (!action) {
    return (
      <>
        {button('COMMENT')}
        <span className="ib-sp" />
        {button('REQUEST_CHANGES')}
        {button('APPROVE')}
      </>
    );
  }
  return (
    <div className="ib-review-action" data-action={action} ref={root}>
      {button(action)}
      <Button
        aria-controls={open ? id : undefined}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label="Choose review action"
        disabled={blocked}
        onClick={() => setOpen(!open)}
        title="Choose review action"
      >
        <CaretDownIcon />
      </Button>
      {open && (
        <div
          aria-label="Review action"
          className="ib-menu"
          id={id}
          onKeyDown={(event) => {
            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
              return;
            }
            event.preventDefault();
            const buttons = [
              ...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'),
            ];
            const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
            const next =
              event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? buttons.length - 1
                  : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) %
                    buttons.length;
            buttons[next]?.focus();
          }}
          role="menu"
        >
          {reviewEvents.map((event) => (
            <button
              aria-checked={action === event}
              className="ib-nav"
              data-action={event}
              disabled={blocked || status[event]?.disabled}
              key={event}
              onClick={() => {
                select(event);
                setOpen(false);
              }}
              role="menuitemradio"
              tabIndex={-1}
              title={status[event]?.reason}
              type="button"
            >
              <ReviewAction event={event} />
              <span className="ib-sp" />
              {action === event && <CheckIcon weight="bold" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

type PanelDiscussion = TimelineData & {
  discard: (id: string) => void;
  edit: (id: string, body: string) => void;
  locate: (file: string, line?: number) => void;
};

export function ReviewPanel({
  action = null,
  base,
  blocked: unavailable,
  body,
  close,
  discussion,
  earlier,
  focusedCommentId,
  focusedCommentRequest,
  head,
  heading,
  keymap,
  pending,
  readDraft,
  refreshRevision,
  saveError,
  selectAction,
  side,
  stale = !!refreshRevision,
  status: reviewStatus,
  submit,
  submitting,
  targetWarning,
  timeline,
  update,
}: {
  action?: PullRequestReviewEvent | null;
  base?: string;
  blocked?: boolean;
  body: string;
  close: () => void;
  discussion?: boolean;
  earlier?: boolean;
  focusedCommentId?: string | null;
  focusedCommentRequest?: number;
  head: string;
  heading: ReactNode;
  keymap: CodiffKeymap;
  pending: ReadonlyArray<ReviewComment>;
  readDraft?: () => string | undefined;
  refreshRevision?: () => Promise<void>;
  saveError?: string;
  selectAction?: (event: PullRequestReviewEvent) => void;
  side: boolean;
  stale?: boolean;
  status?: PullRequestReviewStatus;
  submit: (event: PullRequestReviewEvent, text?: string) => Promise<void>;
  submitting?: boolean;
  targetWarning?: ReactNode;
  timeline?: PanelDiscussion;
  update: (body: string) => void;
}) {
  const { busy, clearError, error, run } = useOperation();
  const editor = useRef<MarkdownEditorHandle>(null);
  const feed = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (discussion && !focusedCommentId && feed.current) {
      feed.current.scrollTop = 0;
      feed.current.focus({ preventScroll: true });
    }
  }, [discussion, focusedCommentId]);
  const [expanded, expand] = useState(false);
  const [editing, select] = useState<TimelineEdit>();
  const [response, write] = useState('');
  // A Tiptap update and the submit shortcut can arrive in one React batch.
  // Read the active editor synchronously, including before the first render of a reply.
  const value = editing ? response : body;
  const latest = useRef(value);
  useLayoutEffect(() => {
    latest.current = value;
  }, [value, editing]);
  const change = (text: string) => {
    latest.current = text;
    if (editing) {
      write(text);
    } else {
      update(text);
    }
  };
  const begin = (next: TimelineEdit | undefined) => {
    clearError();
    write(
      next?.kind === 'edit' ? next.comment.body : next?.kind === 'update' ? next.entry.body : '',
    );
    select(next);
  };
  usePendingReviewDraft(!!editing && !!response.trim());
  const blocked = !!(busy || unavailable || stale || submitting || earlier || saveError);
  const status = {
    APPROVE: reviewStatus?.approve,
    COMMENT: reviewStatus?.comment,
    REQUEST_CHANGES: reviewStatus?.requestChanges,
  };
  const disabled = (event: PullRequestReviewEvent, text = body) =>
    blocked ||
    !!status[event]?.disabled ||
    (!text.trim() && (event === 'REQUEST_CHANGES' || (event === 'COMMENT' && !pending.length)));
  const saveBlocked = busy || stale || submitting;
  const save = () =>
    run(async () => {
      const text = latest.current.trim();
      if (!editing || !timeline || saveBlocked || !text) {
        return;
      }
      if (editing.kind === 'edit') {
        const current = pending.find((c) => c.id === editing.comment.id);
        if (current?.body !== editing.comment.body) {
          throw new Error('This comment changed. Reopen it before editing.');
        }
        timeline.edit(current.id, text);
      } else {
        const current = timeline.entries.find((entry) => entry.id === editing.entry.id);
        const handler = editing.kind === 'update' ? current?.update : current?.reply;
        if (!handler || (editing.kind === 'update' && current?.body !== editing.entry.body)) {
          throw new Error('This comment changed. Reopen it before editing.');
        }
        await handler(text);
      }
      begin(undefined);
    });
  const send = (event: PullRequestReviewEvent) =>
    run(async () => {
      const text = readDraft ? readDraft() : latest.current;
      if (text == null || disabled(event, text)) {
        return;
      }
      await submit(event, text.trim() || undefined);
    });
  const refresh = timeline?.reload;
  const reload = refresh
    ? () =>
        run(async () => {
          await refresh();
        })
    : undefined;
  return (
    <Sheet
      busy={busy}
      close={close}
      expanded={expanded}
      footer={
        editing ? (
          <>
            <Button disabled={busy} onClick={() => begin(undefined)} variant="ghost">
              Cancel
            </Button>
            <Button disabled={saveBlocked || !response.trim()} onClick={() => void save()}>
              {editing.kind === 'reply' ? 'Send reply' : 'Save'}
            </Button>
          </>
        ) : (
          <ReviewActions
            action={action}
            blocked={blocked}
            disabled={disabled}
            keymap={keymap}
            select={(event) => {
              selectAction?.(event);
              editor.current?.focus();
            }}
            send={send}
            status={status}
          />
        )
      }
      headerActions={
        timeline && (
          <>
            {reload && (
              <RequestRefresh disabled={busy} label="Refresh discussion" onClick={reload} />
            )}
            <Button
              aria-label={expanded ? 'Dock review' : 'Pop out review'}
              onClick={() => expand(!expanded)}
              size="icon"
              title={expanded ? 'Dock review' : 'Pop out review'}
              variant="ghost"
            >
              {expanded ? <ArrowsInSimpleIcon /> : <ArrowsOutSimpleIcon />}
            </Button>
          </>
        )
      }
      kind={expanded ? 'ib-review ib-review-expanded' : 'ib-review'}
      side={side}
      title={side ? 'Review & discuss' : 'Review'}
    >
      {stale && (
        <RevisionNotice
          disabled={busy || !!submitting || !!(editing && response.trim())}
          refresh={refreshRevision ? () => run(refreshRevision) : undefined}
        />
      )}
      <div
        aria-label={timeline ? 'Discussion' : undefined}
        className={timeline ? 'ib-pad ib-timeline' : 'ib-pad'}
        ref={feed}
        role={timeline ? 'region' : undefined}
        tabIndex={timeline ? -1 : undefined}
      >
        {heading}
        {timeline ? (
          <ReviewTimeline
            base={base}
            busy={!!(busy || editing || stale || submitting)}
            data={{ ...timeline, reload }}
            discard={timeline.discard}
            edit={begin}
            focusedCommentId={focusedCommentId}
            focusedCommentRequest={focusedCommentRequest}
            head={head}
            locate={(file, line) => {
              expand(false);
              timeline.locate(file, line);
            }}
            onResolve={(entry) => {
              if (entry.resolve) {
                void run(entry.resolve);
              }
            }}
            pending={pending}
            quote={(entry) => {
              const author = '@' + entry.author.login;
              const mention = entry.url ? '[' + author + '](' + entry.url + ')' : author;
              update((body.trimEnd() ? body.trimEnd() + '\n\n' : '') + mention + ' ');
              requestAnimationFrame(() => editor.current?.focus({ defaultSelection: 'rootEnd' }));
            }}
          />
        ) : (
          !!pending.length && <span>Includes pending line comments</span>
        )}
      </div>
      <div className="ib-review-compose ib-stack">
        {timeline && (
          <div className="ib-row">
            <strong>
              {editing?.kind === 'reply'
                ? 'Reply to ' + editing.entry.author.login
                : editing
                  ? 'Edit comment'
                  : 'Your review'}
            </strong>
            {!editing && pending.length > 0 && (
              <>
                <span className="ib-sp" />
                <button
                  className="ib-timeline-link"
                  onClick={() => {
                    const element = feed.current;
                    if (element) {
                      element.scrollTop = element.scrollHeight;
                    }
                  }}
                  type="button"
                >
                  {pending.length} pending
                </button>
              </>
            )}
          </div>
        )}
        <MarkdownEditor
          ariaLabel={editing ? 'Comment draft' : 'Review draft'}
          autoFocus={!!editing || !discussion}
          contentClassName="ib-editor"
          emojiShortcodes
          key={editing?.kind ?? 'review'}
          onChange={change}
          onKeyDown={(event) => {
            if (!submitShortcut(event, keymap)) {
              return;
            }
            if (editing) {
              void save();
            } else {
              void send(action ?? 'APPROVE');
            }
          }}
          placeholder={editing ? 'Write a comment…' : 'Write a review…'}
          readOnly={busy}
          ref={editor}
          value={value}
        />
        {earlier && (
          <p className="ib-error">
            This draft is from an earlier revision. Review and edit it before submitting.
          </p>
        )}
        {saveError && <p className="ib-error">{saveError}</p>}
        {error}
      </div>
      {!editing && targetWarning}
    </Sheet>
  );
}
