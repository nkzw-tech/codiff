import { ArrowsClockwiseIcon } from '@phosphor-icons/react/ArrowsClockwise';
import { ArrowSquareOutIcon } from '@phosphor-icons/react/ArrowSquareOut';
import { CaretLeftIcon } from '@phosphor-icons/react/CaretLeft';
import { CaretRightIcon } from '@phosphor-icons/react/CaretRight';
import { ChatTextIcon } from '@phosphor-icons/react/ChatText';
import { CheckIcon } from '@phosphor-icons/react/Check';
import { MagnifyingGlassIcon } from '@phosphor-icons/react/MagnifyingGlass';
import { PlusIcon } from '@phosphor-icons/react/Plus';
import { WebhooksLogoIcon } from '@phosphor-icons/react/WebhooksLogo';
import { useEffect, useState } from 'react';
import type { InboxRepository, ReviewThread, ReviewThreadOption } from '../../../inbox.ts';
import { useInboxActions } from '../../data/inbox.ts';
import { Button } from '../Button.tsx';
import { elapsed, message, type Actions } from './model.ts';

export function ThreadLink({
  notify,
  repo,
  thread,
}: Pick<Actions, 'notify'> & { repo: string; thread: ReviewThread }) {
  const { invoke } = useInboxActions();
  return (
    <button
      className="ib-row ib-thread-link"
      onClick={() =>
        void invoke({ repo, verb: 'open-review-thread' }).catch((error) => notify(message(error)))
      }
      title={'Open ' + thread.name + ' in Codex'}
      type="button"
    >
      <ChatTextIcon size={14} />
      <span className="ib-ellipsis">{thread.name}</span>
      <ArrowSquareOutIcon size={14} />
    </button>
  );
}

export function RepositorySync({ webhooks }: Pick<InboxRepository, 'webhooks'>) {
  const Icon = webhooks ? WebhooksLogoIcon : ArrowsClockwiseIcon;
  const title = webhooks ? 'Webhooks' : 'Polling every 3 minutes';
  return (
    <span aria-label={title} className={webhooks ? 'ib-ready' : 'ib-sub'} role="img" title={title}>
      <Icon aria-hidden="true" size={16} />
    </span>
  );
}

export function ThreadCard({
  busy,
  choose,
  compact,
  repository,
  staged,
  thread,
}: {
  busy: boolean;
  choose: () => void;
  compact: boolean;
  repository: InboxRepository;
  staged: boolean;
  thread: ReviewThread | null;
}) {
  return (
    <div className="ib-job ib-subscription">
      {!compact && (
        <div className="ib-row">
          <RepositorySync webhooks={repository.webhooks} />
          <strong className="ib-sp ib-ellipsis" title={repository.repo}>
            {repository.repo}
          </strong>
          <small>Codex</small>
        </div>
      )}
      <button
        aria-label={'Review thread for ' + repository.repo}
        className="ib-row"
        disabled={busy}
        onClick={choose}
        type="button"
      >
        {compact ? (
          <>
            <ChatTextIcon />
            <span className="ib-ellipsis">{repository.repo}</span>
          </>
        ) : (
          'Review thread'
        )}
        <strong className="ib-sp ib-ellipsis" title={thread?.name}>
          {thread?.name ?? 'New thread'}
        </strong>
        <CaretRightIcon />
      </button>
      {staged && thread?.id !== repository.reviewThread?.id && (
        <p className="ib-sub">
          {thread
            ? 'Codiff will read this conversation and add future reviews to it.'
            : 'The next review will start a new thread.'}
        </p>
      )}
    </div>
  );
}

type ThreadChoice = {
  choose: (thread: ReviewThread | null) => void;
  repo: string;
  reserved: ReadonlyMap<string, string>;
  selected?: string;
};

// Search results stay local to this picker. Remount on a new query so a slow
// response (including a later page) cannot replace the current search.
function ThreadResults({
  choose,
  query,
  repo,
  reserved,
  selected,
}: ThreadChoice & { query: string }) {
  const { invoke } = useInboxActions();
  const [threads, setThreads] = useState<ReadonlyArray<ReviewThreadOption>>([]);
  const [cursor, next] = useState<string>();
  const [busy, setBusy] = useState(true);
  const [error, report] = useState('');
  const [page, load] = useState<{ cursor?: string }>({});
  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(
      () => {
        setBusy(true);
        void invoke({
          cursor: page.cursor,
          query: query || undefined,
          repo,
          verb: 'review-threads',
        })
          .then((result) => {
            if (active) {
              report('');
              setThreads((previous) => [
                ...new Map(
                  [...previous, ...result.threads].map((thread) => [thread.id, thread]),
                ).values(),
              ]);
              next(result.cursor);
            }
          })
          .catch((error) => {
            if (active) {
              report(message(error));
            }
          })
          .finally(() => {
            if (active) {
              setBusy(false);
            }
          });
      },
      query && !page.cursor ? 180 : 0,
    );
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [invoke, page, query, repo]);
  return (
    <>
      {(threads.length > 0 || !query) && (
        <div className="ib-group ib-thread-options">
          {!query && (
            <button
              aria-pressed={!selected}
              className="ib-row"
              onClick={() => choose(null)}
              type="button"
            >
              <PlusIcon />
              <span className="ib-sp">
                <strong>New thread</strong>
                <small className="ib-ellipsis">{repo} PR reviews</small>
              </span>
              {!selected && <CheckIcon />}
            </button>
          )}
          {threads.map(({ cwd, id, name, updatedAt }) => (
            <button
              aria-pressed={selected === id}
              className="ib-row"
              disabled={reserved.has(id)}
              key={id}
              onClick={() => choose({ id, name })}
              title={name + '\n' + cwd}
              type="button"
            >
              <ChatTextIcon />
              <span className="ib-sp">
                <strong className="ib-ellipsis">{name}</strong>
                <small className="ib-ellipsis">
                  {reserved.has(id) ? 'Connected to ' + reserved.get(id) : cwd}
                </small>
              </span>
              <small>{elapsed(updatedAt)}</small>
              {selected === id && <CheckIcon />}
            </button>
          ))}
        </div>
      )}
      {error && (
        <p className="ib-error" role="alert">
          {error}
        </p>
      )}
      {error || cursor ? (
        <Button
          disabled={busy}
          onClick={() => {
            setBusy(true);
            load({ cursor });
          }}
          size="sm"
        >
          {error ? 'Retry' : 'Load more'}
        </Button>
      ) : busy ? (
        <span className="ib-sub" role="status">
          Loading threads…
        </span>
      ) : (
        !threads.length && (
          <span className="ib-sub" role="status">
            {query ? 'No matches' : 'No existing threads'}
          </span>
        )
      )}
    </>
  );
}

export function ThreadPicker({ back, ...props }: ThreadChoice & { back?: () => void }) {
  const [query, search] = useState('');
  return (
    <>
      {back && (
        <div className="ib-row">
          <Button aria-label="Back to Inbox settings" onClick={back} size="icon" variant="ghost">
            <CaretLeftIcon />
          </Button>
          <strong className="ib-ellipsis">{props.repo}</strong>
        </div>
      )}
      <label className="ib-search">
        <MagnifyingGlassIcon />
        <input
          aria-label="Search Codex threads"
          autoFocus
          onChange={(event) => search(event.target.value)}
          placeholder="Search Codex threads"
          type="search"
          value={query}
        />
      </label>
      <ThreadResults {...props} key={query.trim()} query={query.trim()} />
    </>
  );
}
