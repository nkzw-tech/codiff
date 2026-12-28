import { Button, Search } from '@nkzw/design';
import { ArchiveIcon } from '@phosphor-icons/react/Archive';
import { CaretRightIcon } from '@phosphor-icons/react/CaretRight';
import { CheckCircleIcon } from '@phosphor-icons/react/CheckCircle';
import { ClockIcon } from '@phosphor-icons/react/Clock';
import { GitDiffIcon } from '@phosphor-icons/react/GitDiff';
import { GithubLogoIcon } from '@phosphor-icons/react/GithubLogo';
import { PulseIcon } from '@phosphor-icons/react/Pulse';
import { TrayIcon } from '@phosphor-icons/react/Tray';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type PointerEventHandler,
} from 'react';
import type { InboxNotification, InboxItem } from '../../../inbox.ts';
import { getAgentLabel } from '../../../lib/app-constants.ts';
import {
  useInboxActions,
  useInboxItems,
  useNotifications,
  useActiveReviews,
  useInboxSettings,
  useInboxSubscriptions,
  usePendingAction,
  usePullRequest,
} from '../../data/inbox.ts';
import { ChangeSize } from '../ChangeSize.tsx';
import { InboxEntry, InboxFolderHeading, InboxSection } from '../InboxListParts.tsx';
import { Details } from './Activity.tsx';
import {
  commentSnoozes,
  setToken,
  selectedValue,
  matchesFilter,
  previewSearch,
  inFolder,
  itemFolder,
  folders,
  emptySearch,
  labels,
  message,
  needsAgentReview,
  reviewSummary,
  sections,
  sectionFor,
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
import { Meta, OpenDiffLink, Status, StatusLabel } from './Parts.tsx';
import { SortMenu } from './SortMenu.tsx';
import { useDiscussion } from './useDiscussion.ts';
const sidebarFolders = folders.filter((folder) => folder !== 'inbox' && folder !== 'merged');
const folderTitle = (folder: Folder) => (folder === 'inbox' ? 'Inbox' : labels[folder]);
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
  focusId?: string;
  hidden: boolean;
  loading?: string;
  notificationFocus?: string;
  onNavigate: () => void;
  onResizeSidebar: PointerEventHandler<HTMLDivElement>;
  review?: { id: string; render: (data: ReturnType<typeof useDiscussion>) => ReactNode };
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
  const submission = usePendingAction(id);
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
      leading={<Status pending={!!submission} status={item.status} />}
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
  focusId,
  hidden,
  loading,
  notificationFocus,
  notify,
  onNavigate,
  onResizeSidebar,
  open,
  review,
  show,
  sidebarColumns,
}: ListProps) {
  const [filter, setFilter] = useState(emptySearch),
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

  const fields = useMemo(
    () => [
      {
        key: 'author',
        label: 'Author',
        options: [...new Set(items.map((item) => item.author).filter(Boolean))]
          .sort()
          .map((author) => '@' + author),
      },
      { key: 'repo', label: 'Repository', options: subscriptions.map((r) => r.repo) },
      {
        key: 'status',
        label: 'Status',
        options: folders.filter((f) => f !== 'inbox').map(folderTitle),
      },
      { key: 'lines', label: 'Lines', thresholds: [50, 100, 200] },
    ],
    [items, subscriptions],
  );
  const selectedRepo = selectedValue(filter, 'repo');
  if (selectedRepo && !subscriptions.some((r) => r.repo === selectedRepo)) {
    setFilter(setToken(filter, 'repo'));
  }
  const status = selectedValue(filter, 'status');
  const currentFolder = folders.find((f) => folderTitle(f) === status) ?? 'inbox';
  const counts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of items) {
      if (inFolder(item, 'inbox')) {
        counts.set(item.repo, (counts.get(item.repo) ?? 0) + 1);
      }
    }
    return counts;
  }, [items]);
  const { filters, query } = filter;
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
    const { filters: tokens, term } = previewSearch({ filters, query });
    for (const item of items) {
      if (!matchesFilter(item, tokens, term)) {
        continue;
      }
      if (inFolder(item, 'inbox')) {
        add('inbox', item);
      }
      add(itemFolder(item), item);
    }
    return buckets;
  }, [items, filters, query]);
  const { filtered, waiting } = useMemo(() => {
    const sorted = (folder: Folder) =>
      [...(byFolder.get(folder) ?? [])].sort(
        (a, b) => (ascending ? 1 : -1) * (a.updatedAt - b.updatedAt),
      );
    return {
      filtered: sorted(currentFolder),
      waiting: currentFolder === 'inbox' ? sorted('waiting') : [],
    };
  }, [ascending, byFolder, currentFolder]);
  // Searching includes all matching waiting PRs. An otherwise empty Inbox
  // previews the first five using the same collapsible section.
  const searching = !!query.trim() || filters.some((token) => token.field !== 'repo');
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
  const detail = usePullRequest(review?.id ?? selected?.id);
  // Inbox stays mounted in Review. Keep the chosen filters, but drop the search.
  if (hidden && filter.query) {
    setFilter({ ...filter, query: '' });
  } else if (focus && selected?.id !== focus.id) {
    // A notification or Activity can point outside the current filter.
    const folder = folders.find((folder) => inFolder(focus, folder)) ?? 'inbox';
    setFilter(
      setToken(emptySearch, 'status', folder === 'inbox' ? undefined : folderTitle(folder)),
    );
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
  const discussion = useDiscussion(
    !hidden && (review || (!handoff && !noticeFolder)) ? detail?.url : undefined,
    detail?.headSha + ':' + detail?.updatedAt,
    !!review,
    !review,
  );
  const row = (item: ListItem) => (
    <InboxRow
      item={item}
      key={item.id}
      loading={loading}
      notice={
        item.notificationId ? notifications.find((n) => n.id === item.notificationId) : undefined
      }
      open={open}
      select={(id) => {
        if (review) {
          close();
        }
        select(id);
      }}
      selected={item.id === selected?.id}
      sharedRepo={!!sharedRepo}
      show={show}
    />
  );
  const hasFilter = !!(filters.length || query.trim());
  return (
    <>
      <div
        className="ib-list"
        style={{ gridTemplateColumns: collapsed ? undefined : sidebarColumns }}
      >
        {!collapsed && (
          <aside
            className="ib-sidebar"
            onClick={onNavigate}
            onClickCapture={() => {
              if (review) {
                close();
              }
            }}
          >
            <InboxFolderHeading folded={foldPR} label="pull requests" toggle={togglePR}>
              <button
                aria-current={!noticeFolder && currentFolder === 'inbox'}
                className="ib-nav"
                onClick={() => {
                  chooseFolder(undefined);
                  setFilter(emptySearch);
                  togglePR(false);
                }}
                type="button"
              >
                <TrayIcon />
                Pull requests
                <span className="ib-sp" />
                {(!foldPR || !settings.hideCollapsedCounts) && (byFolder.get('inbox')?.length ?? 0)}
              </button>
            </InboxFolderHeading>
            {!foldPR &&
              sidebarFolders.map((folder) => {
                const count = byFolder.get(folder)?.length ?? 0;
                if (
                  !count &&
                  folder !== currentFolder &&
                  ['unreviewed', 'reviewing', 'snoozed', 'removed'].includes(folder)
                ) {
                  return null;
                }
                return (
                  <button
                    aria-current={!noticeFolder && currentFolder === folder}
                    className="ib-nav"
                    key={folder}
                    onClick={() => {
                      chooseFolder(undefined);
                      setFilter(setToken(filter, 'status', folderTitle(folder)));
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
                aria-current={!noticeFolder && selectedRepo === repo}
                aria-haspopup="menu"
                className="ib-nav"
                key={repo}
                onClick={() => {
                  chooseFolder(undefined);
                  setFilter(setToken(filter, 'repo', selectedRepo === repo ? undefined : repo));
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
          {noticeFolder && !review ? (
            <NotificationList
              {...{
                close,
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
                  <Search
                    fields={fields}
                    label="Search pull requests"
                    onChange={setFilter}
                    placeholder={
                      filters.length ? 'Add a filter' : 'Search pull requests, @author or lines'
                    }
                    value={filter}
                  />
                  {sharedRepo && !selectedRepo && (
                    <code className="ib-ellipsis ib-context-repo" title={sharedRepo}>
                      {sharedRepo}
                    </code>
                  )}
                  <SortMenu ascending={ascending} onChange={sort} />
                </div>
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
                      <strong>{hasFilter ? 'No matches' : 'No pending reviews'}</strong>
                      {hasFilter && (
                        <Button onClick={() => setFilter(emptySearch)} variant="quiet">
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
                                  size="small"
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
                                  onClick={() =>
                                    setFilter(setToken(filter, 'status', labels.waiting))
                                  }
                                  variant="quiet"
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
              {review ? (
                review.render(discussion)
              ) : handoff && detail ? (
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
                    discussion={window.codiff.readPullRequestDiscussion ? discussion : undefined}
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
    </>
  );
}
