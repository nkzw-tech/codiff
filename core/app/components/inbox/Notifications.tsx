import { Typeahead, TypeaheadDataSource, TypeaheadDataSourceEntry } from '@nkzw/typeahead';
import { ArrowBendUpLeftIcon } from '@phosphor-icons/react/ArrowBendUpLeft';
import { ArrowLeftIcon } from '@phosphor-icons/react/ArrowLeft';
import { ArrowUpRightIcon } from '@phosphor-icons/react/ArrowUpRight';
import { AtIcon } from '@phosphor-icons/react/At';
import { BellIcon } from '@phosphor-icons/react/Bell';
import { BellSlashIcon } from '@phosphor-icons/react/BellSlash';
import { CaretDownIcon } from '@phosphor-icons/react/CaretDown';
import { CaretRightIcon } from '@phosphor-icons/react/CaretRight';
import { ChatCircleIcon } from '@phosphor-icons/react/ChatCircle';
import { CheckIcon } from '@phosphor-icons/react/Check';
import { ChecksIcon } from '@phosphor-icons/react/Checks';
import { ClockIcon } from '@phosphor-icons/react/Clock';
import { DotsThreeIcon } from '@phosphor-icons/react/DotsThree';
import { FunnelIcon } from '@phosphor-icons/react/Funnel';
import { GitPullRequestIcon } from '@phosphor-icons/react/GitPullRequest';
import { InfoIcon } from '@phosphor-icons/react/Info';
import { LaptopIcon } from '@phosphor-icons/react/Laptop';
import { MinusCircleIcon } from '@phosphor-icons/react/MinusCircle';
import { NotePencilIcon } from '@phosphor-icons/react/NotePencil';
import { ShieldWarningIcon } from '@phosphor-icons/react/ShieldWarning';
import { WarningCircleIcon } from '@phosphor-icons/react/WarningCircle';
import { XIcon } from '@phosphor-icons/react/X';
import {
  memo,
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useMemo,
  type Dispatch,
  type SetStateAction,
} from 'react';
import {
  ignoreReasons,
  type InboxItem,
  type InboxSettings,
  type InboxNotification as Thread,
  type NotificationAction,
  type NotificationMessage,
} from '../../../inbox.ts';
import {
  useAllNotifications,
  useInboxActions,
  useComposerDraft,
  useInboxSettings,
  useInboxJobs,
} from '../../data/inbox.ts';
import { Avatar } from '../Avatar.tsx';
import { Button } from '../Button.tsx';
import { InboxEntry, InboxFolderHeading, InboxSearch, InboxSection } from '../InboxListParts.tsx';
import { MarkdownEditor, preloadMarkdownEditor, CommentMarkdown } from '../LazyMarkdownEditor.tsx';
import { Select } from '../Select.tsx';
import { type Actions, elapsed, labels, message, sectionFor } from './model.ts';
import { RightPanel, Sheet, useOperation } from './Parts.tsx';

const folders = {
  Ignored: BellSlashIcon,
  Mentions: AtIcon,
  Notifications: BellIcon,
  Other: ChatCircleIcon,
  Replies: ArrowBendUpLeftIcon,
  'Review requests': GitPullRequestIcon,
  Security: ShieldWarningIcon,
  Snoozed: ClockIcon,
};
export type NoticeFolder = keyof typeof folders;
type Threads = ReadonlyArray<Thread>;
export function contains(n: Thread, folder: NoticeFolder) {
  if (folder === 'Ignored') {
    return n.state === 'ignored';
  }
  if (folder === 'Snoozed') {
    return n.state === 'snoozed';
  }
  return n.state === 'inbox' && (folder === 'Notifications' || folder === n.kind);
}
export const notificationKey = ({ hiddenBy, id, version }: Thread) => ({
  ...(hiddenBy ? { hiddenBy } : {}),
  id,
  version,
});
export function NotificationFolders({
  choose,
  foldNotices,
  noticeFolder,
  notifications,
  settings,
  show,
  toggleNotices,
}: Pick<Actions, 'show'> & {
  choose: (f: NoticeFolder) => void;
  foldNotices: boolean;
  noticeFolder?: NoticeFolder;
  notifications: Threads;
  settings: InboxSettings;
  toggleNotices: (b: boolean) => void;
}) {
  const syncError = useInboxJobs().find((j) => j.id === 'notifications' && j.status === 'error');
  if (!settings.notificationScope) {
    return (
      <button className="ib-nav" onClick={() => show({ page: 'notifications' })} type="button">
        <BellIcon />
        Notifications
        <span className="ib-sp" />
        <CaretRightIcon />
      </button>
    );
  }
  return (
    <>
      {(
        [
          'Notifications',
          'Security',
          'Review requests',
          'Mentions',
          'Replies',
          'Other',
          'Ignored',
          'Snoozed',
        ] as const
      ).map((f) => {
        const main = f === 'Notifications';
        if (!main && foldNotices) {
          return null;
        }
        const Icon = folders[f];
        const count = notifications.filter((n) => contains(n, f)).length;
        if (!count && (f === 'Snoozed' || f === 'Security') && f !== noticeFolder) {
          return null;
        }
        const button = (
          <button
            aria-current={noticeFolder === f}
            className={'ib-nav' + (main ? '' : ' ib-notice-folder')}
            key={f}
            onClick={() => choose(f)}
            type="button"
          >
            <Icon className={'ib-n-' + f.replaceAll(' ', '-')} />
            {f}
            {main && syncError && (
              <span className="ib-error" title={syncError.error}>
                <WarningCircleIcon aria-label="Notification sync failed" />
              </span>
            )}
            <span className="ib-sp" />
            {f !== 'Ignored' && !(foldNotices && settings.hideCollapsedCounts) && count}
          </button>
        );
        return main ? (
          <InboxFolderHeading
            folded={foldNotices}
            key={f}
            label="notifications"
            toggle={toggleNotices}
          >
            {button}
          </InboxFolderHeading>
        ) : (
          button
        );
      })}
    </>
  );
}
const fields = { author: 'Author', kind: 'Type', reason: 'GitHub reason', repo: 'Repository' };
type Field = keyof typeof fields;
const initial = { author: '', kind: '', query: '', reason: '', repo: '' };
type Filter = typeof initial;
export function matches(n: Thread, f: Filter) {
  return (
    (Object.keys(fields) as Array<Field>).every((k) => !f[k] || n[k] === f[k]) &&
    [n.repo, n.author, n.title, n.summary, n.explanation, n.number ? '#' + n.number : ''].some(
      (t) => t.toLowerCase().includes(f.query.trim().toLowerCase()),
    )
  );
}
function Filters({
  apply,
  close,
  threads,
  value,
}: {
  apply: (f: Filter) => void;
  close: () => void;
  threads: Threads;
  value: Filter;
}) {
  const [draft, edit] = useState(value);
  const [key, pick] = useState<Field>();
  const { entries, source } = useMemo(() => {
    const source = new TypeaheadDataSource<string>(null, 100);
    const entries = [
      '',
      ...new Set(
        key
          ? threads
              .map((n) => n[key])
              .filter(Boolean)
              .sort()
          : [],
      ),
    ].map(
      (x) =>
        new TypeaheadDataSourceEntry(x.replaceAll('_', ' ') || 'All', x || 'all', x, ['@' + x]),
    );
    source.addEntries(entries);
    return { entries, source };
  }, [key, threads]);
  return (
    <Sheet
      close={() => (key ? pick(undefined) : close())}
      footer={
        !key && (
          <>
            <Button onClick={() => edit(initial)} variant="ghost">
              Reset all
            </Button>
            <Button onClick={() => apply(draft)}>
              Show {threads.filter((n) => matches(n, draft)).length}
            </Button>
          </>
        )
      }
      title="Filters"
    >
      <div className="ib-pad ib-filters">
        {key ? (
          <>
            <Button onClick={() => pick(undefined)} size="sm" variant="ghost">
              <ArrowLeftIcon />
              {fields[key]}
            </Button>
            <Typeahead
              autoFocus
              autoHide={false}
              dataSource={source}
              emptyResult="No matches"
              emptySuggestions={entries}
              inputProps={{ 'aria-label': fields[key] }}
              onSelect={(entry) => {
                edit({ ...draft, [key]: entry.data || '' });
                pick(undefined);
              }}
              placeholder="Search"
            />
          </>
        ) : (
          <>
            <input
              aria-label="Search notifications"
              autoFocus
              onChange={(e) => edit({ ...draft, query: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  apply(draft);
                }
              }}
              placeholder="Search notifications"
              value={draft.query}
            />
            {(Object.keys(fields) as Array<Field>).map((field) => (
              <button className="ib-nav" key={field} onClick={() => pick(field)} type="button">
                {fields[field]}
                <span className="ib-sp" />
                <small>{draft[field] || 'All'}</small>
                <CaretRightIcon />
              </button>
            ))}
          </>
        )}
      </div>
    </Sheet>
  );
}
export function Description({ text }: { text: string }) {
  return (
    <>
      {text.split(/(?<![\w@])(@[\w-]+(?:\[bot\])?)/g).map((part, i) =>
        i % 2 ? (
          <span className="ib-mention" key={i}>
            <Avatar name={part.slice(1)} size="small" />
            <strong>{part}</strong>
          </span>
        ) : (
          part
        ),
      )}
    </>
  );
}
function Title({ n }: { n: Thread }) {
  return (
    <span className="ib-title">
      {n.number && <span className="ib-number">#{n.number}: </span>}
      {n.title}
    </span>
  );
}
type More = (thread: Thread, box: DOMRect) => void;
function MoreButton({ more, n }: { more: More; n: Thread }) {
  return (
    <Button
      aria-label={'More actions for ' + n.title}
      className="ib-notice-more"
      onClick={(e) => more(n, e.currentTarget.getBoundingClientRect())}
      size="icon"
      variant="ghost"
    >
      <DotsThreeIcon weight="bold" />
    </Button>
  );
}
type Act = (thread: Thread, action: NotificationAction, minutes?: number) => void;
function Menu({
  act,
  anchor,
  busy,
  close,
  n,
  show,
  why,
}: { act: Act; anchor: DOMRect; busy: boolean; n: Thread; why?: () => void } & Pick<
  Actions,
  'close' | 'show'
>) {
  const ref = useRef<HTMLDivElement>(null);
  const [page, set] = useState<'snooze' | 'unsubscribe'>();
  useLayoutEffect(() => {
    const menu = ref.current!;
    const position = () => {
      menu.style.left =
        Math.max(6, Math.min(anchor.right, window.innerWidth) - menu.offsetWidth - 6) + 'px';
      menu.style.top =
        Math.max(42, Math.min(anchor.bottom + 4, window.innerHeight - menu.offsetHeight - 6)) +
        'px';
    };
    position();
    window.addEventListener('resize', position);
    return () => window.removeEventListener('resize', position);
  }, [anchor, page]);
  useEffect(() => {
    const outside = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) {
        close();
      }
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        close();
      }
    };
    window.addEventListener('pointerdown', outside);
    window.addEventListener('keydown', esc);
    return () => {
      window.removeEventListener('pointerdown', outside);
      window.removeEventListener('keydown', esc);
    };
  }, [close]);
  return (
    <div className="ib ib-menu ib-notice-menu" inert={busy} ref={ref}>
      {page === 'snooze' ? (
        (
          [
            ['One hour', 60],
            ['One day', 1440],
            ['One week', 10_080],
          ] as const
        ).map(([label, t]) => (
          <button className="ib-nav" key={label} onClick={() => act(n, 'snooze', t)} type="button">
            {label}
          </button>
        ))
      ) : page === 'unsubscribe' ? (
        <>
          <p>Stop GitHub notifications for this conversation?</p>
          <Button onClick={close} variant="ghost">
            Cancel
          </Button>
          <Button onClick={() => act(n, 'unsubscribe')}>Unsubscribe</Button>
        </>
      ) : (
        <>
          <button className="ib-nav" onClick={() => act(n, 'done')} type="button">
            <CheckIcon />
            Done
          </button>
          {n.state === 'ignored' || n.state === 'snoozed' ? (
            <button className="ib-nav" onClick={() => act(n, 'restore')} type="button">
              Restore
            </button>
          ) : (
            <>
              <button className="ib-nav" onClick={() => set('snooze')} type="button">
                <ClockIcon />
                Snooze
              </button>
              <button className="ib-nav" onClick={() => act(n, 'ignore')} type="button">
                <BellSlashIcon />
                Ignore conversation
              </button>
              {!n.hiddenBy && (
                <button
                  className="ib-nav"
                  onClick={() => {
                    close();
                    show({ page: 'notifications', teach: 'repo:' + n.id });
                  }}
                  type="button"
                >
                  <BellSlashIcon />
                  <span>Ignore {n.repo}…</span>
                </button>
              )}
            </>
          )}
          <button className="ib-nav" onClick={() => set('unsubscribe')} type="button">
            <MinusCircleIcon />
            Unsubscribe on GitHub
          </button>
          <hr />
          {!n.hiddenBy && (
            <button
              className="ib-nav"
              onClick={() => {
                close();
                show({ page: 'notifications', teach: n.id });
              }}
              type="button"
            >
              <NotePencilIcon />
              Teach Codiff
            </button>
          )}
          {why && (
            <button className="ib-nav" onClick={why} type="button">
              <InfoIcon />
              Why am I seeing this?
            </button>
          )}
          <a className="ib-nav" href={n.url} onClick={close} rel="noreferrer" target="_blank">
            Open on GitHub
            <ArrowUpRightIcon />
          </a>
        </>
      )}
    </div>
  );
}

function Comment({
  entry,
}: {
  entry: Pick<NotificationMessage, 'author' | 'body' | 'time' | 'path' | 'state'> & {
    bot?: boolean;
  };
}) {
  const [expanded, expand] = useState(false);
  const header = (
    <span className="ib-row">
      <Avatar name={entry.author} size="small" />
      <strong>{entry.author}</strong>
      <small>{elapsed(Date.parse(entry.time) / 1000)}</small>
    </span>
  );
  const body = (
    <>
      {entry.path && <code>{entry.path}</code>}
      {entry.state === 'APPROVED' && <strong>Approved</strong>}
      {entry.state === 'CHANGES_REQUESTED' && <strong>Requested changes</strong>}
      {entry.body && (
        <CommentMarkdown ariaLabel={'Comment by ' + entry.author} value={entry.body} />
      )}
    </>
  );
  return entry.bot || entry.author.endsWith('[bot]') ? (
    <details
      className="ib-notice-comment"
      onToggle={(event) => {
        if (event.target === event.currentTarget) {
          expand(event.currentTarget.open);
        }
      }}
    >
      <summary>{header}</summary>
      {expanded && body}
    </details>
  ) : (
    <article className="ib-notice-comment">
      {header}
      {body}
    </article>
  );
}

const Timeline = memo(function Timeline({
  account,
  n,
  reload,
}: {
  account?: string;
  n: Thread;
  reload: number;
}) {
  const { threads } = useInboxActions();
  const { hiddenBy, id, number, version } = n;
  const [messages, save] = useState(() => threads.peek(account, n));
  const [error, fail] = useState('');
  const [limit, expand] = useState(25);
  useEffect(() => {
    if (!number) {
      return;
    }
    let live = true;
    void threads.load(account, { hiddenBy, id, version }).then(
      (rows) => {
        if (live) {
          save(rows);
          fail('');
        }
      },
      (error_) => {
        if (live) {
          fail(message(error_));
        }
      },
    );
    return () => {
      live = false;
    };
  }, [account, hiddenBy, id, number, reload, threads, version]);
  return (
    <>
      {!messages && n.excerpt && (
        <Comment entry={{ author: n.author, body: n.excerpt, bot: n.bot, time: version }} />
      )}
      {error && <p className="ib-error">{error}</p>}
      {messages && messages.length > limit && (
        <Button onClick={() => expand(limit + 50)} variant="ghost">
          Earlier comments
        </Button>
      )}
      {messages?.slice(-limit).map((entry) => (
        <Comment entry={entry} key={entry.id} />
      ))}
    </>
  );
});

function Conversation({
  act,
  busy,
  explain,
  hide,
  items,
  loading,
  more,
  n,
  notify,
  open,
  show,
  toggle,
}: Pick<Actions, 'show' | 'open' | 'notify'> & {
  act: Act;
  busy: boolean;
  explain: boolean;
  hide: () => void;
  items: ReadonlyArray<InboxItem>;
  loading?: string;
  more: More;
  n: Thread;
  toggle: () => void;
}) {
  const { invoke, threads } = useInboxActions();
  const settings = useInboxSettings();
  const [draft, edit] = useComposerDraft({
    headSha: 'reply',
    id: 'notification:' + settings.notificationAccount + ':' + n.id,
  });
  const [reload, refresh] = useState(0);
  const [pending, wait] = useState(false);

  const prId = n.repo + '#' + n.number;
  const pr = n.pr ? items.find((i) => i.id.toLowerCase() === prId.toLowerCase()) : undefined;
  const text = draft?.body ?? '';
  const send = async () => {
    if (!text.trim() || pending) {
      return;
    }
    wait(true);
    try {
      await invoke({
        action: 'reply',
        verb: 'notification-action',
        ...notificationKey(n),
        body: text,
      });
      threads.invalidate(settings.notificationAccount, n);
      edit(undefined);
      refresh((v) => v + 1);
      notify('Reply sent');
    } catch (error) {
      notify(message(error));
    } finally {
      wait(false);
    }
  };
  const openDiff = async () => {
    wait(true);
    try {
      await open(pr ?? { id: prId, repo: n.repo });
    } catch (error) {
      notify(message(error));
    } finally {
      wait(false);
    }
  };
  const restore = n.state === 'ignored' || n.state === 'snoozed';
  return (
    <RightPanel className="ib-details" title="Conversation">
      <header className="ib-row">
        <strong>Conversation</strong>
        <span className="ib-sp" />
        <MoreButton more={more} n={n} />
        <Button aria-label="Close conversation" onClick={hide} size="icon" variant="ghost">
          <XIcon />
        </Button>
      </header>
      <div className="ib-pad ib-notice-timeline">
        <div>
          <Title n={n} />
          <div className="ib-meta">
            <code>{n.repo}</code>
          </div>
        </div>
        {pr && n.kind === 'Review requests' && (
          <div className="ib-triage-card">
            <button
              className="ib-nav"
              onClick={() => show({ item: pr, page: 'summary' })}
              type="button"
            >
              <GitPullRequestIcon />
              {labels[sectionFor(pr)]}
              <span className="ib-sp" />
              <CaretRightIcon />
            </button>
            {pr.agentSummary && <Description text={pr.agentSummary} />}
          </div>
        )}
        <button aria-expanded={explain} className="ib-row ib-sub" onClick={toggle} type="button">
          <InfoIcon />
          Why am I seeing this?
        </button>
        {explain && (
          <div className="ib-notice-reason">
            <Description
              text={
                n.hiddenBy
                  ? 'This temporary view includes threads outside your device settings. They skip triage.'
                  : n.explanation
              }
            />
            {!n.hiddenBy && (
              <Button
                onClick={() => show({ page: 'notifications', teach: n.id })}
                size="sm"
                variant="ghost"
              >
                Teach Codiff
              </Button>
            )}
          </div>
        )}
        {n.state === 'decision' && <strong>Moved to Your decision</strong>}
        <Timeline account={settings.notificationAccount} key={n.version} n={n} reload={reload} />
        {!n.number && (
          <a href={n.url} rel="noreferrer" target="_blank">
            Open on GitHub
          </a>
        )}
      </div>
      {n.number && !restore && (
        <div className="ib-notice-reply">
          <MarkdownEditor
            ariaLabel="Reply"
            className="ib-notice-editor"
            contentClassName="ib-editor"
            emojiShortcodes
            onChange={(value) => edit(value)}
            onKeyDown={(event) => {
              if (
                (event.metaKey || event.ctrlKey) &&
                event.key === 'Enter' &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                void send();
              }
            }}
            placeholder="Write a reply…"
            readOnly={pending}
            value={text}
          />
          <Button disabled={pending || !text.trim()} onClick={() => void send()} size="sm">
            Reply
          </Button>
        </div>
      )}
      <footer className="ib-row">
        {pr && (
          <Button onClick={() => show({ item: pr, page: 'agent' })} variant="ghost">
            Discuss
          </Button>
        )}
        <span className="ib-sp" />
        {n.pr && n.number && (
          <button
            className="ib-open-diff"
            disabled={pending || !!loading}
            onClick={() => void openDiff()}
            type="button"
          >
            Open diff
          </button>
        )}
        <Button disabled={busy || pending} onClick={() => act(n, restore ? 'restore' : 'done')}>
          <CheckIcon />
          {restore ? 'Restore' : 'Done'}
        </Button>
      </footer>
    </RightPanel>
  );
}

export function NotificationList({
  filtersOpen,
  folder,
  hidden,
  items,
  loading,
  noticeId,
  notifications,
  selectNotice,
  ...props
}: Actions & {
  filtersOpen: boolean;
  folder: NoticeFolder;
  hidden: boolean;
  items: ReadonlyArray<InboxItem>;
  loading?: string;
  noticeId?: string;
  notifications: Threads;
  selectNotice: Dispatch<SetStateAction<string | undefined>>;
}) {
  const { close, notify, show } = props;
  const { invoke, refresh, threads } = useInboxActions();
  const { notificationAccount, notificationDone } = useInboxSettings();
  const timer = useRef<number | undefined>(undefined);
  const cancel = () => window.clearTimeout(timer.current);
  useEffect(() => cancel, [hidden, folder, notificationAccount, noticeId]);
  useEffect(() => {
    if (!hidden && notifications.length) {
      void preloadMarkdownEditor().catch(() => {});
    }
  }, [hidden, notifications.length]);
  const preload = (n: Thread) => {
    cancel();
    if (!hidden && n.number && n.id !== noticeId) {
      timer.current = window.setTimeout(() => {
        void threads.preload(notificationAccount, n);
      }, 200);
    }
  };
  const job = useInboxJobs().find((j) => j.id === 'notifications');
  const [filter, edit] = useState(initial),
    [ascending, sort] = useState(false),
    [folded, fold] = useState<Array<string>>([]);
  const [menu, anchor] = useState<{ box: DOMRect; fromSidebar?: boolean; n: Thread }>();
  const [why, explain] = useState(false);
  const [busy, wait] = useState(false);
  const all = useAllNotifications();
  const [view, switchView] = useState('');
  const owners = useMemo(
    () => [...new Set(all.map((n) => n.repo.split('/')[0].toLowerCase()))].sort(),
    [all],
  );
  const scoped = !view
    ? notifications
    : view === '*'
      ? all
      : all.filter((n) => n.repo.split('/')[0].toLowerCase() === view);
  const pool = scoped.filter((n) => contains(n, folder));
  const selection = scoped.find((n) => n.id === noticeId);
  const changeView = (next: string) => {
    cancel();
    switchView(next);
    selectNotice(undefined);
    edit(initial);
    fold([]);
    anchor(undefined);
  };
  const filtered = pool.filter((n) => matches(n, filter));
  if (ascending) {
    filtered.reverse();
  }
  const groups = Map.groupBy(filtered, (n) =>
    folder === 'Ignored' ? (n.category ?? 'Irrelevant') : n.repo,
  );
  const titles =
    folder === 'Ignored' ? ignoreReasons.filter((t) => groups.has(t)) : [...groups.keys()];
  const detail =
    selection && (filtered.includes(selection) || selection.state === 'decision')
      ? selection
      : undefined;
  const choose = (n: Thread, reason = false) => {
    cancel();
    selectNotice(n.id);
    explain(reason);
    anchor(undefined);
    if (n.unread) {
      void invoke({ action: 'read', verb: 'notification-action', ...notificationKey(n) }).catch(
        (error) => notify(message(error)),
      );
    }
  };
  const active = folder !== 'Ignored' && folder !== 'Snoozed';
  const visible = folded.length ? filtered.filter((n) => !folded.includes(n.repo)) : filtered;
  const done = async (targets: Threads) => {
    if (busy || !targets.length || !notificationAccount) {
      return;
    }
    cancel();
    wait(true);
    const request = {
      account: notificationAccount,
      items: targets.map(notificationKey),
      sync: !!notificationDone,
      verb: 'notification-action',
    } as const;
    try {
      await invoke({ ...request, action: 'done' });
      anchor(undefined);
      notify(targets.length === 1 ? 'Done' : targets.length + ' notifications marked done', {
        undo: request.sync ? undefined : () => invoke({ ...request, action: 'undo-done' }),
      });
      selectNotice((current) => (targets.some((n) => n.id === current) ? undefined : current));
    } catch (error) {
      // A GitHub batch may have completed some threads before a failure.
      void refresh();
      notify(message(error));
    } finally {
      wait(false);
    }
  };
  const bulk = (targets: Threads, scope: string) => {
    const count = targets.length;
    const title =
      'Mark ' +
      count +
      (count === 1 ? ' notification' : ' notifications') +
      ' in ' +
      scope +
      ' done' +
      (notificationDone ? ' on GitHub' : '');
    return (
      <Button
        aria-label={title}
        className="ib-notice-done"
        disabled={busy || !count || !notificationAccount}
        onClick={() => void done(targets)}
        size="icon"
        title={title}
        variant="ghost"
      >
        <ChecksIcon weight="bold" />
      </Button>
    );
  };
  const act: Act = async (n, action, minutes) => {
    if (action === 'done' && n.state === 'inbox') {
      return done([n]);
    }
    wait(true);
    try {
      await invoke({ verb: 'notification-action', ...notificationKey(n), action, minutes });
      anchor(undefined);
      notify(
        action === 'ignore'
          ? 'Conversation ignored'
          : action === 'restore'
            ? 'Restored'
            : action === 'snooze'
              ? 'Snoozed'
              : action === 'unsubscribe'
                ? 'Unsubscribed'
                : 'Done',
      );
      selectNotice((current) => (current === n.id ? undefined : current));
    } catch (error) {
      notify(message(error));
    } finally {
      wait(false);
    }
  };
  if (hidden && view) {
    switchView('');
  }
  if (hidden && filter.query) {
    edit({ ...filter, query: '' });
  }
  const more: More = (n, box) => anchor({ box, n });
  const label = [filter.author, filter.repo, filter.kind, filter.reason]
    .filter(Boolean)
    .join(' · ');
  return (
    <div className="ib-split">
      <main className="ib-results">
        <div className="ib-row ib-search-row">
          <InboxSearch
            aria-label="Search notifications"
            onChange={(e) => edit({ ...filter, query: e.target.value })}
            placeholder="Search notifications"
            value={filter.query}
          />
          {(all.some((n) => n.hiddenBy) || owners.length > 1 || view) && (
            <label
              className="ib-row ib-notice-view"
              title="Temporary view. Device settings stay unchanged."
            >
              <LaptopIcon />
              <Select label="Temporary notification view" onChange={changeView} value={view}>
                <option value="">This device</option>
                <option value="*">All organizations</option>
                {[...new Set([...owners, ...(view && view !== '*' ? [view] : [])])].map((owner) => (
                  <option key={owner} value={owner}>
                    {owner}
                  </option>
                ))}
              </Select>
            </label>
          )}
          <Button onClick={() => show({ page: 'filters' })} size="sm" variant="ghost">
            <FunnelIcon />
            Filter
          </Button>
          <Button onClick={() => sort(!ascending)} size="sm" variant="ghost">
            {ascending ? 'Oldest' : 'Newest'}
            <CaretDownIcon />
          </Button>
          {active && bulk(visible, view === '*' ? 'all organizations' : view || folder)}
        </div>
        {view && (
          <div className="ib-row ib-sub">
            <span className="ib-sp">Temporary view</span>
            <Button onClick={() => changeView('')} size="sm" variant="ghost">
              Back to device view
            </Button>
          </div>
        )}
        {label && (
          <div className="ib-row ib-sub">
            <span className="ib-ellipsis">{label}</span>
            <Button onClick={() => edit(initial)} size="sm" variant="ghost">
              Reset all
            </Button>
          </div>
        )}
        {job?.status === 'error' && (
          <div className="ib-row ib-error" role="alert">
            <span className="ib-sp" title={job.error}>
              Notification sync failed
            </span>
            <Button
              onClick={() =>
                void invoke({ verb: 'notification-sync' }).catch((error) => notify(message(error)))
              }
              size="sm"
              variant="ghost"
            >
              Retry
            </Button>
          </div>
        )}
        <div className="ib-scroller">
          {!titles.length && job?.status !== 'error' && (
            <div className="ib-empty">
              {job?.status === 'running' ? 'Syncing notifications…' : 'No notifications'}
            </div>
          )}
          {titles.map((title) => {
            const group = groups.get(title)!;
            return (
              <InboxSection
                action={active && groups.size > 1 && bulk(group, title)}
                count={group.length}
                expanded={!folded.includes(title)}
                key={title}
                onToggle={() =>
                  fold(
                    folded.includes(title) ? folded.filter((t) => t !== title) : [...folded, title],
                  )
                }
                title={title}
              >
                {group.map((n) => {
                  const Icon = folders[n.kind];
                  return (
                    <InboxEntry
                      key={n.id}
                      leading={
                        <Icon
                          aria-label={n.unread ? 'Unread' : 'Read'}
                          className={'ib-n-' + n.kind.replaceAll(' ', '-')}
                          weight={n.unread ? 'fill' : 'regular'}
                        />
                      }
                      metadata={
                        <span className="ib-row ib-meta">
                          {folder === 'Ignored' && <code>{n.repo}</code>}
                          {n.author && (
                            <>
                              <Avatar name={n.author} size="small" />
                              {n.author} ·{' '}
                            </>
                          )}
                          {n.kind === 'Review requests' && 'Review requested · '}
                          {n.kind === 'Security' && 'Security alert · '}
                          {elapsed(Date.parse(n.version) / 1000)}
                        </span>
                      }
                      onBlur={cancel}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        more(n, new DOMRect(e.clientX, e.clientY));
                      }}
                      onPointerEnter={(e) => {
                        if (e.pointerType !== 'touch') {
                          preload(n);
                        }
                      }}
                      onPointerLeave={cancel}
                      summary={
                        <span className="ib-summary ib-ellipsis">
                          <Description text={n.summary || n.explanation} />
                        </span>
                      }
                      title={
                        <div className="ib-row">
                          <button
                            aria-current={detail?.id === n.id}
                            className="ib-item ib-sp"
                            onClick={() => choose(n)}
                            onFocus={() => preload(n)}
                            type="button"
                          >
                            <Title n={n} />
                          </button>
                          {active && (
                            <Button
                              aria-label={'Mark ' + n.title + ' done'}
                              className="ib-notice-done"
                              disabled={busy || !notificationAccount}
                              onClick={() => void done([n])}
                              onPointerEnter={cancel}
                              size="icon"
                              title={notificationDone ? 'Done on GitHub' : 'Done'}
                              variant="ghost"
                            >
                              <CheckIcon weight="bold" />
                            </Button>
                          )}
                          <MoreButton more={more} n={n} />
                        </div>
                      }
                    />
                  );
                })}
              </InboxSection>
            );
          })}
        </div>
      </main>
      {detail && (
        <Conversation
          key={notificationAccount + ':' + detail.id}
          {...props}
          {...{ act, busy, items, loading }}
          explain={why}
          hide={() => selectNotice(undefined)}
          more={(n, box) => anchor({ box, fromSidebar: true, n })}
          n={detail}
          toggle={() => explain(!why)}
        />
      )}
      {menu && !hidden && (
        <Menu
          act={act}
          anchor={menu.box}
          busy={busy}
          close={() => anchor(undefined)}
          n={menu.n}
          show={show}
          why={menu.fromSidebar ? undefined : () => choose(menu.n, true)}
        />
      )}
      {filtersOpen && !hidden && (
        <Filters
          apply={(f) => {
            edit(f);
            close();
          }}
          close={close}
          threads={pool}
          value={filter}
        />
      )}
    </div>
  );
}

export function NotificationDecision({
  item,
  loading,
  n,
  notify,
  open,
  reply,
  show,
}: Pick<Actions, 'open' | 'notify' | 'show'> & {
  item: InboxItem;
  loading: boolean;
  n: Thread;
  reply: () => void;
}) {
  const { invoke } = useInboxActions();
  const { busy, error, run } = useOperation();
  const prior = item.agentSummary || item.reviewHistory?.at(-1)?.summary;
  return (
    <RightPanel className="ib-details" title="Your decision">
      <header className="ib-row">
        <strong>Your decision</strong>
        <span className="ib-sp" />
        <Button
          aria-label="More actions"
          onClick={(event) =>
            show({ anchor: event.currentTarget.getBoundingClientRect(), item, page: 'menu' })
          }
          size="icon"
          variant="ghost"
        >
          <DotsThreeIcon weight="bold" />
        </Button>
      </header>
      <div className="ib-pad">
        <div>
          <Title n={n} />
          <div className="ib-meta">
            <code>{n.repo}</code>
          </div>
        </div>
        <hr />
        <div className="ib-row">
          <Avatar name={n.author} size="small" />
          <strong>{n.author}</strong>
          <small>{elapsed(Date.parse(n.version) / 1000)}</small>
        </div>
        <CommentMarkdown ariaLabel="Latest comment" value={n.excerpt || n.summary} />
        <div className="ib-notice-reason">
          <strong>Hold the merge for this comment?</strong>
          <p>
            <Description text={n.explanation} />
          </p>
        </div>
        {prior && (
          <details>
            <summary>Previous review · Ready to merge</summary>
            <p>{prior}</p>
          </details>
        )}
        {error}
      </div>
      <footer className="ib-row">
        <button
          className="ib-open-diff"
          disabled={loading}
          onClick={() => void open(item)}
          type="button"
        >
          Open diff
        </button>
        <span className="ib-sp" />
        <Button
          disabled={busy}
          onClick={() =>
            void run(async () => {
              await invoke({
                action: 'release',
                verb: 'notification-action',
                ...notificationKey(n),
              });
              notify('Comment dismissed');
            })
          }
        >
          {n.canRelease ? 'Keep ready' : 'Dismiss'}
        </Button>
        <Button onClick={reply}>Reply</Button>
      </footer>
    </RightPanel>
  );
}
