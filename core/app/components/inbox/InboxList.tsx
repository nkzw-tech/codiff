import { Typeahead, TypeaheadDataSource, TypeaheadDataSourceEntry } from '@nkzw/typeahead';
import { ArchiveIcon } from '@phosphor-icons/react/Archive';
import { ArrowLeftIcon } from '@phosphor-icons/react/ArrowLeft';
import { CaretDownIcon } from '@phosphor-icons/react/CaretDown';
import { CaretRightIcon } from '@phosphor-icons/react/CaretRight';
import { CheckCircleIcon } from '@phosphor-icons/react/CheckCircle';
import { ClockIcon } from '@phosphor-icons/react/Clock';
import { FunnelIcon } from '@phosphor-icons/react/Funnel';
import { GitDiffIcon } from '@phosphor-icons/react/GitDiff';
import { GithubLogoIcon } from '@phosphor-icons/react/GithubLogo';
import { PulseIcon } from '@phosphor-icons/react/Pulse';
import { TrayIcon } from '@phosphor-icons/react/Tray';
import { useEffect, useMemo, useRef, useState, type PointerEventHandler } from 'react';
import type { InboxNotification, InboxItem } from '../../../inbox.ts';
import { getAgentLabel } from '../../../lib/app-constants.ts';
import {
  useInboxActions,
  useInboxItems,
  useNotifications,
  useActiveReviews,
  useInboxSettings,
  useInboxSubscriptions,
  usePullRequest,
} from '../../data/inbox.ts';
import { Button } from '../Button.tsx';
import { ChangeSize } from '../ChangeSize.tsx';
import { InboxEntry, InboxSearch, InboxSection } from '../InboxListParts.tsx';
import { Details } from './Activity.tsx';
import {
  commentSnoozes,
  filterItems,
  matchesFilter,
  inFolder,
  itemFolder,
  folders,
  initialFilter,
  labels,
  message,
  needsAgentReview,
  reviewSummary,
  sections,
  sectionFor,
  type Filter,
  type Folder,
  type ListItem,
  type Actions,
} from './model.ts';
import {
  NotificationDecision,
  NotificationFolders,
  NotificationList,
  type NoticeFolder,
} from './Notifications.tsx';
import { Meta, OpenDiffLink, Sheet, Status, StatusLabel } from './Parts.tsx';
const folderTitle = (folder: Folder) => (folder === 'inbox' ? 'Inbox' : labels[folder]);
const filterNames = { author: 'Author', folder: 'Status', repo: 'Repository' };
type FilterField = keyof typeof filterNames;
function Filters({
  apply,
  close,
  initial,
  items,
}: {
  apply: (value: Filter) => void;
  close: () => void;
  initial: Filter;
  items: ReadonlyArray<ListItem>;
}) {
  const subscriptions = useInboxSubscriptions();
  const [value, edit] = useState(initial),
    [field, select] = useState<FilterField | null>(null);
  const { entries, source } = useMemo(() => {
    const options =
      field === 'repo'
        ? subscriptions.map((r) => r.repo)
        : field === 'author'
          ? [...new Set(items.map((i) => i.author).filter(Boolean))].sort()
          : folders;
    const entries = ['', ...options].map(
      (o) =>
        new TypeaheadDataSourceEntry(
          o ? (field === 'folder' ? folderTitle(o as Folder) : o) : 'All',
          o || 'all',
          o,
          ['@' + o],
        ),
    );
    const source = new TypeaheadDataSource<string>(null, 100);
    source.addEntries(entries);
    return { entries, source };
  }, [field, items, subscriptions]);
  const show = () => apply(value);
  return (
    <Sheet
      close={() => (field ? select(null) : close())}
      footer={
        !field && (
          <>
            <Button onClick={() => edit(initialFilter)} variant="ghost">
              Clear
            </Button>
            <Button onClick={show}>Show {filterItems(items, value).length}</Button>
          </>
        )
      }
      title="Filters"
    >
      <div className="ib-pad ib-filters">
        {field ? (
          <>
            <Button onClick={() => select(null)} size="sm" variant="ghost">
              <ArrowLeftIcon />
              {filterNames[field]}
            </Button>
            <Typeahead
              autoFocus
              autoHide={false}
              dataSource={source}
              emptyResult="No matches"
              emptySuggestions={entries}
              inputProps={{ 'aria-label': filterNames[field] }}
              onSelect={(entry) => {
                edit({ ...value, [field]: entry.data || (field === 'folder' ? 'inbox' : '') });
                select(null);
              }}
              placeholder={field === 'author' ? 'Name or @handle' : 'Search'}
            />
          </>
        ) : (
          <>
            <input
              aria-label="Search pull requests"
              autoFocus
              onChange={(e) => edit({ ...value, query: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  show();
                }
              }}
              placeholder="Search pull requests"
              value={value.query}
            />
            {(Object.keys(filterNames) as Array<FilterField>).map((key) => (
              <button className="ib-nav" key={key} onClick={() => select(key)} type="button">
                {filterNames[key]}
                <span className="ib-sp" />
                <span className="ib-sub">
                  {key === 'folder' ? folderTitle(value.folder) : value[key] || 'All'}
                </span>
                <CaretRightIcon />
              </button>
            ))}
          </>
        )}
      </div>
    </Sheet>
  );
}

function FolderIcon({ folder }: { folder: Folder }) {
  return folder === 'inbox' ? (
    <TrayIcon />
  ) : folder === 'unreviewed' ? (
    <GitDiffIcon />
  ) : folder === 'reviewing' ? (
    <PulseIcon />
  ) : folder === 'snoozed' ? (
    <ClockIcon />
  ) : folder === 'removed' ? (
    <ArchiveIcon />
  ) : (
    <Status status={folder} />
  );
}

type ListProps = Actions & {
  clearNotificationFocus: () => void;
  collapsed: boolean;
  filtersOpen: boolean;
  focusId?: string;
  hidden: boolean;
  loading?: string;
  notificationFocus?: string;
  onNavigate: () => void;
  onResizeSidebar: PointerEventHandler<HTMLDivElement>;
  sidebarColumns: string;
};
function InboxRow({
  item,
  loading,
  notice,
  open,
  select,
  selected,
  sharedRepo,
  show,
}: Pick<ListProps, 'loading' | 'open' | 'show'> & {
  item: ListItem;
  notice?: InboxNotification;
  select: (id: string) => void;
  selected: boolean;
  sharedRepo: boolean;
}) {
  const { id, reviewJob } = item;
  const { invoke } = useInboxActions();
  const timer = useRef<number | undefined>(undefined);
  const cancel = () => window.clearTimeout(timer.current);
  useEffect(() => cancel, [id, item.headSha, loading]);
  const preload = () => {
    cancel();
    if (!loading) {
      timer.current = window.setTimeout(() => {
        void invoke({ id, verb: 'preload' }).catch(() => {});
      }, 160);
    }
  };
  const summary = notice
    ? '“' + (notice.excerpt || notice.summary) + '”'
    : item.nextComment
      ? commentSnoozes[item.nextComment]
      : reviewSummary(item);
  return (
    <InboxEntry
      leading={<Status status={item.status} />}
      metadata={
        <>
          <button
            aria-current={selected}
            aria-label={'Show details for #' + item.number}
            className="ib-item"
            disabled={!!loading}
            onClick={() => select(id)}
            type="button"
          >
            {notice ? (
              <span className="ib-meta">
                {item.repo} · {notice.author} · Previously ready to merge
              </span>
            ) : (
              <Meta item={item} sharedRepo={sharedRepo} />
            )}
          </button>
          {reviewJob && (
            <span className="ib-sub">
              <StatusLabel reserve="Waiting for thread">
                {reviewJob.status === 'running'
                  ? 'Reviewing…'
                  : reviewJob.waitingForThread
                    ? 'Waiting for thread'
                    : reviewJob.inThread
                      ? 'Queued in thread'
                      : 'Queued'}
              </StatusLabel>
            </span>
          )}
          {item.additions != null && item.deletions != null && (
            <ChangeSize
              compact
              production={item.production}
              total={{ additions: item.additions, deletions: item.deletions }}
            />
          )}
        </>
      }
      onBlur={cancel}
      onContextMenu={(event) => {
        event.preventDefault();
        if (!loading) {
          select(id);
          show({ anchor: new DOMRect(event.clientX, event.clientY), item, page: 'menu' });
        }
      }}
      onFocus={preload}
      onPointerEnter={(event) => {
        if (event.pointerType !== 'touch') {
          preload();
        }
      }}
      onPointerLeave={cancel}
      summary={
        summary && (
          <span className="ib-summary ib-ellipsis" title={summary}>
            {summary}
          </span>
        )
      }
      title={
        <OpenDiffLink
          disabled={!!loading}
          item={item}
          onOpen={() => {
            select(id);
            void open(item);
          }}
          opening={loading === id}
          withTitle
        />
      }
    />
  );
}

export function InboxList({
  clearNotificationFocus,
  close,
  collapsed,
  filtersOpen,
  focusId,
  hidden,
  loading,
  notificationFocus,
  notify,
  onNavigate,
  onResizeSidebar,
  open,
  show,
  sidebarColumns,
}: ListProps) {
  const [filter, setFilter] = useState(initialFilter),
    [folded, fold] = useState<Array<Folder>>([]),
    [ascending, sort] = useState(false);
  const inboxItems = useInboxItems();
  const subscriptions = useInboxSubscriptions();
  const { invoke } = useInboxActions();
  const settings = useInboxSettings();
  const agent = getAgentLabel(settings.agent ?? 'codex');
  const notifications = useNotifications();
  const [noticeFolder, chooseFolder] = useState<NoticeFolder | undefined>(
    settings.notificationScope && !subscriptions.length && !inboxItems.length
      ? 'Notifications'
      : undefined,
  );
  const [noticeId, selectNotice] = useState<string>();
  const [foldPR, togglePR] = useState(false);
  const [foldNotices, toggleNotices] = useState(false);
  const chooseNotification = (id: string) => {
    chooseFolder('Notifications');
    selectNotice(id);
    toggleNotices(false);
  };
  if (notificationFocus && noticeId !== notificationFocus) {
    chooseNotification(notificationFocus);
  }
  if ((focusId || !settings.notificationScope) && noticeFolder) {
    chooseFolder(undefined);
    togglePR(false);
  }
  useEffect(() => {
    if (notificationFocus) {
      clearNotificationFocus();
    }
  }, [notificationFocus, clearNotificationFocus]);
  const getActiveReview = useActiveReviews();
  const items = useMemo(
    () =>
      inboxItems.map((item) => {
        const reviewJob = getActiveReview(item.id);
        return reviewJob ? { ...item, reviewJob } : item;
      }),
    [getActiveReview, inboxItems],
  );
  const queue = async (items: ReadonlyArray<InboxItem>) => {
    try {
      await invoke({
        items: items.map(({ headSha, id }) => ({ headSha, id })),
        verb: 'queue-reviews',
      });
    } catch (error) {
      notify(message(error));
    }
  };

  const active =
    filter.repo && !subscriptions.some((r) => r.repo === filter.repo)
      ? { ...filter, repo: '' }
      : filter;
  const counts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of items) {
      if (inFolder(item, 'inbox')) {
        counts.set(item.repo, (counts.get(item.repo) ?? 0) + 1);
      }
    }
    return counts;
  }, [items]);
  const { author, folder, query, repo } = active;
  const byFolder = useMemo(() => {
    const buckets = new Map<Folder, Array<ListItem>>();
    const add = (folder: Folder, item: ListItem) => {
      const group = buckets.get(folder);
      if (group) {
        group.push(item);
      } else {
        buckets.set(folder, [item]);
      }
    };
    const term = query.trim().toLowerCase();
    for (const item of items) {
      if (!matchesFilter(item, author, repo, term)) {
        continue;
      }
      if (inFolder(item, 'inbox')) {
        add('inbox', item);
      }
      add(itemFolder(item), item);
    }
    return buckets;
  }, [items, author, repo, query]);
  const { filtered, waiting } = useMemo(() => {
    const sorted = (folder: Folder) =>
      [...(byFolder.get(folder) ?? [])].sort(
        (a, b) => (ascending ? 1 : -1) * (a.updatedAt - b.updatedAt),
      );
    return { filtered: sorted(folder), waiting: folder === 'inbox' ? sorted('waiting') : [] };
  }, [ascending, byFolder, folder]);
  // Searching includes all matching waiting PRs. An otherwise empty Inbox
  // previews the first five using the same collapsible section.
  const searching = !!active.query.trim();
  const preview = !filtered.length && !searching;
  const results = searching ? [...filtered, ...waiting] : preview ? waiting.slice(0, 5) : filtered;
  const [selection, select] = useState<string>();
  const scroller = useRef<HTMLDivElement>(null);
  const groups = sections.map((status) => ({
    expanded: !folded.includes(status),
    group: results.filter((item) => sectionFor(item) === status),
    status,
  }));
  const rows = groups.flatMap(({ expanded, group }) => (expanded ? group : []));
  const sharedRepo =
    results.length && results.every((row) => row.repo === results[0].repo)
      ? results[0].repo
      : undefined;
  const focus = items.find((item) => item.id === focusId);
  const selected = rows.find((item) => item.id === (focus?.id ?? selection)) ?? rows[0];
  const detail = usePullRequest(selected?.id);
  // Inbox stays mounted in Review. Keep the chosen filters, but drop the search.
  if (hidden && filter.query) {
    setFilter({ ...filter, query: '' });
  } else if (focus && selected?.id !== focus.id) {
    // A notification or Activity can point outside the current filter.
    const folder = folders.find((folder) => inFolder(focus, folder)) ?? 'inbox';
    setFilter({ ...initialFilter, folder });
    fold([]);
  } else if (selection !== selected?.id) {
    select(selected?.id);
  }
  useEffect(() => {
    if (focusId) {
      close();
    }
  }, [close, focusId]);
  useEffect(() => {
    if (selection) {
      scroller.current
        ?.querySelector('.ib-entry:has(.ib-item[aria-current="true"])')
        ?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [selection]);
  const handoff = detail?.notificationId
    ? notifications.find((n) => n.id === detail.notificationId)
    : undefined;
  const row = (item: ListItem) => (
    <InboxRow
      item={item}
      key={item.id}
      loading={loading}
      notice={
        item.notificationId ? notifications.find((n) => n.id === item.notificationId) : undefined
      }
      open={open}
      select={select}
      selected={item.id === selected?.id}
      sharedRepo={!!sharedRepo}
      show={show}
    />
  );
  const filterLabel = [
    active.repo,
    active.author && '@' + active.author,
    active.folder !== 'inbox' && folderTitle(active.folder),
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <>
      <div
        className="ib-list"
        style={{ gridTemplateColumns: collapsed ? undefined : sidebarColumns }}
      >
        {!collapsed && (
          <aside className="ib-sidebar" onClick={onNavigate}>
            <div className="ib-row ib-folder-heading">
              <button
                aria-current={!noticeFolder && active.folder === 'inbox'}
                className="ib-nav"
                onClick={() => {
                  chooseFolder(undefined);
                  setFilter(initialFilter);
                  togglePR(false);
                }}
                type="button"
              >
                <TrayIcon />
                Pull requests
                <span className="ib-sp" />
                {(!foldPR || !settings.hideCollapsedCounts) && (byFolder.get('inbox')?.length ?? 0)}
              </button>
              <Button
                aria-expanded={!foldPR}
                aria-label="Toggle pull requests"
                onClick={(e) => {
                  e.stopPropagation();
                  togglePR(!foldPR);
                }}
                size="icon"
                variant="ghost"
              >
                {foldPR ? <CaretRightIcon /> : <CaretDownIcon />}
              </Button>
            </div>
            {!foldPR &&
              folders.slice(1).map((folder) => {
                const count = byFolder.get(folder)?.length ?? 0;
                if (
                  !count &&
                  folder !== active.folder &&
                  ['unreviewed', 'reviewing', 'snoozed', 'removed'].includes(folder)
                ) {
                  return null;
                }
                return (
                  <button
                    aria-current={!noticeFolder && active.folder === folder}
                    className="ib-nav"
                    key={folder}
                    onClick={() => {
                      chooseFolder(undefined);
                      setFilter({ ...active, folder });
                    }}
                    type="button"
                  >
                    <FolderIcon folder={folder} />
                    {folderTitle(folder)}
                    <span className="ib-sp" />
                    {count}
                  </button>
                );
              })}
            <hr />
            <NotificationFolders
              {...{ foldNotices, noticeFolder, notifications, settings, show, toggleNotices }}
              choose={(folder) => {
                chooseFolder(folder);
                selectNotice(undefined);
                toggleNotices(false);
              }}
            />
            <hr />
            <button className="ib-nav ib-sub" onClick={() => show({ page: 'inbox' })} type="button">
              Repositories
              <span className="ib-sp" />
              <CaretRightIcon />
            </button>
            {subscriptions.map(({ path, repo }) => (
              <button
                aria-current={!noticeFolder && active.repo === repo}
                aria-haspopup="menu"
                className="ib-nav"
                key={repo}
                onClick={() => {
                  chooseFolder(undefined);
                  setFilter({ ...active, repo: active.repo === repo ? '' : repo });
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  show({
                    anchor: new DOMRect(event.clientX, event.clientY),
                    page: 'repository',
                    repository: { path, repo },
                  });
                }}
                type="button"
              >
                <GithubLogoIcon />
                <span className="ib-sp ib-ellipsis" title={repo}>
                  {repo}
                </span>
                {counts.get(repo) ?? 0}
              </button>
            ))}
          </aside>
        )}
        {!collapsed && (
          <div aria-hidden className="sidebar-resizer" onPointerDown={onResizeSidebar} />
        )}
        <div className="ib-stage">
          {noticeFolder ? (
            <NotificationList
              {...{
                close,
                filtersOpen,
                hidden,
                items,
                loading,
                noticeId,
                notifications,
                notify,
                open,
                selectNotice,
                show,
              }}
              folder={noticeFolder}
              key={noticeFolder}
            />
          ) : (
            <div className="ib-split">
              <main className="ib-results">
                <div className="ib-row ib-search-row">
                  <InboxSearch
                    aria-label="Search pull requests"
                    onChange={(e) => setFilter({ ...active, query: e.target.value })}
                    placeholder="Search pull requests"
                    value={filter.query}
                  />
                  {sharedRepo && !active.repo && (
                    <code className="ib-ellipsis ib-context-repo" title={sharedRepo}>
                      {sharedRepo}
                    </code>
                  )}
                  <Button onClick={() => show({ page: 'filters' })} size="sm" variant="ghost">
                    <FunnelIcon />
                    Filter
                  </Button>
                  <Button onClick={() => sort(!ascending)} size="sm" variant="ghost">
                    {ascending ? 'Oldest' : 'Newest'}
                    <CaretDownIcon />
                  </Button>
                </div>
                {filterLabel && (
                  <div className="ib-row ib-sub">
                    <span className="ib-ellipsis">{filterLabel}</span>
                    <Button onClick={() => setFilter(initialFilter)} size="sm" variant="ghost">
                      Clear
                    </Button>
                  </div>
                )}
                <div
                  className="ib-scroller"
                  onKeyDown={(event) => {
                    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') {
                      return;
                    }
                    const buttons = [
                      ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
                        '.ib-item:enabled',
                      ),
                    ];
                    const entry = (event.target as HTMLElement).closest('.ib-entry');
                    const index = buttons.findIndex((button) => entry?.contains(button));
                    if (index < 0) {
                      return;
                    }
                    event.preventDefault();
                    const next = buttons[index + (event.key === 'ArrowDown' ? 1 : -1)];
                    next?.focus();
                    next?.click();
                  }}
                  ref={scroller}
                >
                  {!results.length ? (
                    <div className="ib-empty">
                      <CheckCircleIcon className="ib-ready" size={32} />
                      <strong>
                        {filterLabel || active.query ? 'No matches' : 'No pending reviews'}
                      </strong>
                      {(filterLabel || active.query) && (
                        <Button onClick={() => setFilter(initialFilter)} variant="ghost">
                          Clear filters
                        </Button>
                      )}
                    </div>
                  ) : (
                    groups.map(({ expanded, group, status }) => {
                      const pending =
                        status === 'unreviewed'
                          ? group
                          : status === 'waiting'
                            ? group.filter((item) => needsAgentReview(item) && !item.reviewJob)
                            : [];
                      return (
                        group.length > 0 && (
                          <InboxSection
                            action={
                              pending.length > 1 && (
                                <Button
                                  action={() => queue(pending)}
                                  className="ib-batch"
                                  size="sm"
                                >
                                  Review {pending.length} with {agent}
                                </Button>
                              )
                            }
                            count={group.length}
                            expanded={expanded}
                            footer={
                              preview &&
                              waiting.length > 5 && (
                                <Button
                                  onClick={() => setFilter({ ...active, folder: 'waiting' })}
                                  variant="ghost"
                                >
                                  Show all {waiting.length}
                                </Button>
                              )
                            }
                            key={status}
                            onToggle={() =>
                              fold(
                                expanded ? [...folded, status] : folded.filter((s) => s !== status),
                              )
                            }
                            title={labels[status]}
                          >
                            {group.map(row)}
                          </InboxSection>
                        )
                      );
                    })
                  )}
                </div>
              </main>
              {handoff && detail ? (
                <NotificationDecision
                  item={detail}
                  loading={!!loading}
                  n={handoff}
                  notify={notify}
                  open={open}
                  reply={() => chooseNotification(handoff.id)}
                  show={show}
                />
              ) : (
                detail &&
                selected &&
                detail.id === selected.id && (
                  <Details
                    close={close}
                    embedded
                    item={detail}
                    key={detail.id}
                    loading={!!loading}
                    notify={notify}
                    open={open}
                    queue={queue}
                    show={show}
                  />
                )
              )}
            </div>
          )}
        </div>
      </div>
      {!noticeFolder && filtersOpen && !hidden && (
        <Filters
          apply={(v) => {
            setFilter(v);
            close();
          }}
          close={close}
          initial={active}
          items={items}
        />
      )}
    </>
  );
}
