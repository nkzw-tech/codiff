import { Button, CopyButton, Notification, TextField } from '@nkzw/design';
import { CaretDownIcon } from '@phosphor-icons/react/CaretDown';
import { CaretRightIcon } from '@phosphor-icons/react/CaretRight';
import { DotsThreeIcon } from '@phosphor-icons/react/DotsThree';
import { FolderOpenIcon } from '@phosphor-icons/react/FolderOpen';
import { GearIcon } from '@phosphor-icons/react/Gear';
import { PauseIcon } from '@phosphor-icons/react/Pause';
import { PulseIcon } from '@phosphor-icons/react/Pulse';
import { WarningCircleIcon } from '@phosphor-icons/react/WarningCircle';
import { useCallback, useEffect, useEffectEvent, useState } from 'react';
import { matchesShortcut } from '../../../config/keymap.ts';
import type { CodiffConfig } from '../../../config/types.ts';
import type { InboxFinding, InboxItem } from '../../../inbox.ts';
import type { ReviewSource } from '../../../types.ts';
import {
  useInboxActions,
  useInboxStatus,
  useInboxSubscriptions,
  useInboxSummary,
  useInboxRow,
  useMergedPullRequests,
  usePullRequest,
  useRevision,
  usePendingAction,
} from '../../data/inbox.ts';
import type { ResizableSidebar } from '../../hooks/useResizableSidebar.ts';
import { ReviewSourceLink, ReviewTopBar } from '../ReviewTopBar.tsx';
import { ReviewActions, WorkspaceControls } from '../ReviewWorkspace.tsx';
import { Activity, Details, Discussion, ItemMenu, RepositoryMenu } from './Activity.tsx';
import { MergePanel, ReviewComposer, type ReviewContext } from './Decisions.tsx';
import { InboxList } from './InboxList.tsx';
import { InboxPreferences } from './InboxPreferences.tsx';
import {
  currentPR,
  reviewedPR,
  reviewMarkdown,
  message,
  selectScreen,
  type Screen,
  type Actions,
  type NoticeOptions,
  type OpenTarget,
  type Target,
} from './model.ts';
import { RightPanelProvider, Sheet, useOperation } from './Parts.tsx';
import { useDiscussion } from './useDiscussion.ts';

type WorkspaceOptions = {
  commitPanel?: (active: boolean, notify: Actions['notify']) => import('react').ReactNode;
  config: CodiffConfig;
  fullscreen: boolean;
  launch: boolean;
  launchPath?: string;
  onLocate: (item: InboxItem, finding: InboxFinding) => boolean;
  onOpen: (url: string) => Promise<void>;
  onRefresh: () => Promise<ReviewSource | undefined> | undefined;
  review: ReviewContext;
  sidebar: ResizableSidebar;
  source?: ReviewSource;
};

function Clone({
  close,
  finding,
  item,
  loading,
  open,
  reason,
}: { finding?: InboxFinding; item: OpenTarget; loading: boolean; reason: string } & Actions) {
  const [path, edit] = useState('');
  const { busy: pending, clearError, error, run } = useOperation();
  const busy = loading || pending;
  const checkout = path.trim();
  const submit = () =>
    run(() => open(item, { clone: !checkout, finding, path: checkout || undefined }));
  const chooseFolder = () =>
    run(async () => {
      const folder = await window.codiff.selectRepositoryFolder();
      if (folder) {
        edit(folder);
      }
    });
  return (
    <Sheet
      busy={busy}
      close={close}
      footer={
        <>
          <Button disabled={busy} onClick={close} variant="quiet">
            Cancel
          </Button>
          <Button disabled={busy} onClick={submit}>
            {checkout ? 'Open' : 'Clone repository'}
          </Button>
        </>
      }
      title={'Open ' + item.repo}
    >
      <div className="ib-pad">
        <p>{reason}</p>
        <div className="ib-row">
          <TextField
            aria-label="Local checkout"
            className="ib-sp"
            disabled={busy}
            onChange={(e) => {
              clearError();
              edit(e.target.value);
            }}
            placeholder="Path to an existing checkout"
            value={path}
          />
          <Button disabled={busy} onClick={chooseFolder}>
            <FolderOpenIcon aria-hidden size={16} />
            Choose folder…
          </Button>
        </div>
        {error}
      </div>
    </Sheet>
  );
}

function Findings({ item, locate }: { item: InboxItem; locate: (finding: InboxFinding) => void }) {
  const [open, toggle] = useState(true);
  if (!item.findings?.length) {
    return null;
  }
  return (
    <section className="ib ib-findings">
      <header>
        <button aria-expanded={open} className="ib-nav" onClick={() => toggle(!open)} type="button">
          {open ? <CaretDownIcon /> : <CaretRightIcon />} Findings
          <span className="ib-sp" />
          {item.findings.length}
        </button>
        <CopyButton
          copiedLabel="Review copied"
          iconOnly
          inline
          size="small"
          text={reviewMarkdown(item)}
          variant="quiet"
        >
          Copy review as Markdown
        </CopyButton>
      </header>
      {open &&
        item.findings.map((f, i) => {
          const priority = /^\s*(?:\*\*)?\[(P\d+)\](?:\*\*)?\s*/i.exec(f.title);
          const parts = f.path?.split('/') ?? [];
          let depth = 1;
          while (
            depth < parts.length &&
            item.findings?.some(
              (other) =>
                other.path !== f.path &&
                other.path?.split('/').slice(-depth).join('/') === parts.slice(-depth).join('/'),
            )
          ) {
            depth++;
          }
          const location = f.path + (f.line ? ':' + f.line : '');
          return (
            <button
              className="ib-nav"
              key={i}
              onClick={() => locate(f)}
              title={f.path ? location + ' · ' + f.body : f.body}
              type="button"
            >
              {priority ? (
                <b className="ib-feedback">{priority[1]}</b>
              ) : (
                <WarningCircleIcon className="ib-feedback" weight="fill" />
              )}
              <span>
                {f.title.slice(priority?.[0].length ?? 0)}
                {f.path && (
                  <code>
                    {parts.slice(-depth).join('/')}
                    {f.line && ':' + f.line}
                  </code>
                )}
              </span>
            </button>
          );
        })}
    </section>
  );
}

function Surfaces({
  config,
  ctx,
  discussion,
  inInbox,
  loading,
  locate,
  pr,
  reason,
  refreshRevision,
  screen,
  ...props
}: Actions & {
  config: CodiffConfig;
  ctx?: ReviewContext;
  discussion: ReturnType<typeof useDiscussion>;
  inInbox: boolean;
  loading: boolean;
  locate: (item: InboxItem, path: string, line?: number) => void;
  pr: InboxItem | null;
  reason: string;
  refreshRevision: (item: InboxItem, previousDraft?: string) => Promise<void>;
  screen: Screen;
}) {
  const id = 'id' in screen ? screen.id : undefined;
  const pin = 'headSha' in screen ? screen.headSha : undefined;
  const latest = usePullRequest(id);
  const revision = useRevision(id, pin);
  if (!('id' in screen)) {
    switch (screen.page) {
      case 'clone':
        return <Clone {...props} item={screen.checkout} loading={loading} reason={reason} />;
      case 'notifications':
        return (
          <InboxPreferences
            {...props}
            config={config}
            initial="notifications"
            teach={screen.teach}
          />
        );
      case 'settings':
      case 'inbox':
        return <InboxPreferences {...props} config={config} initial={screen.page} />;
      case 'activity':
        return <Activity {...props} />;
      case 'repository':
        return <RepositoryMenu {...props} anchor={screen.anchor} repository={screen.repository} />;
    }
  }
  const native =
    pr && pr.id.toLowerCase() === screen.id.toLowerCase() && pr.headSha === pin ? pr : undefined;
  const pinned =
    screen.page === 'review' || screen.page === 'merge' || (native && screen.page === 'summary');
  const item =
    native?.status === 'merged'
      ? native
      : latest && pinned && pin && latest.headSha !== pin
        ? (revision ?? native)
        : (latest ?? native);
  if (!item && screen.pending) {
    return null;
  }
  if (!item) {
    return (
      <Sheet close={props.close} title="Pull request unavailable">
        <div className="ib-pad">{id}</div>
      </Sheet>
    );
  }
  switch (screen.page) {
    case 'review':
      return (
        <ReviewComposer
          {...props}
          context={native ? ctx : undefined}
          data={discussion}
          discussion={screen.discussion}
          item={item}
          key={native ? ctx?.draftScope : undefined}
          keymap={config.keymap}
          latest={latest}
          locate={locate}
          previousDraft={screen.previousDraft}
          refreshRevision={refreshRevision}
          replyId={screen.replyId}
          reviewAction={screen.reviewAction}
          side={!inInbox}
        />
      );
    case 'summary':
      return <Details {...props} item={item} loading={loading} />;
    case 'agent':
      return <Discussion {...props} item={item} keymap={config.keymap} loading={loading} />;
    case 'merge':
      return (
        <MergePanel {...props} item={item} latest={latest} refreshRevision={refreshRevision} />
      );
    case 'menu':
      return <ItemMenu {...props} anchor={screen.anchor} inInbox={inInbox} item={item} />;
    case 'clone':
      return (
        <Clone
          {...props}
          finding={pin === item.headSha ? screen.finding : undefined}
          item={item}
          loading={loading}
          reason={reason}
        />
      );
  }
}

export function useInboxWorkspace({
  commitPanel,
  config,
  fullscreen,
  launch,
  launchPath,
  onLocate,
  onOpen,
  onRefresh,
  review,
  sidebar,
  source,
}: WorkspaceOptions) {
  const supported = !!window.codiff.inbox;
  const [mode, setMode] = useState<'inbox' | 'review'>();
  const visible = supported && (mode ? mode === 'inbox' : launch);
  const { invoke, isSubmitting, refresh } = useInboxActions();
  const subscriptions = useInboxSubscriptions();
  const { error, loaded } = useInboxStatus();
  const { count, enabled, paused, queued, running } = useInboxSummary();
  const [screen, navigate] = useState<Screen | null>(null);
  const [notificationFocus, focusNotification] = useState<string>();
  const [loading, setLoading] = useState<string>();
  const [collapsed, collapse] = useState(() => window.innerWidth <= 620);
  const [reason, explain] = useState('');
  const [notices, setNotices] = useState<Array<{ text: string } & NoticeOptions>>([]);
  const notice = notices[0];
  const dismiss = useCallback(() => {
    setNotices((current) => current.filter((entry) => entry !== notice));
  }, [notice]);
  const show = useCallback(
    (target: Target) => {
      if ((target.page === 'review' || target.page === 'merge') && isSubmitting(target.item.id)) {
        return;
      }
      navigate(selectScreen(target));
    },
    [isSubmitting],
  );
  const close = useCallback(() => navigate(null), []);
  const switchMode = useCallback((mode: 'review' | 'inbox') => {
    navigate(null);
    setMode(mode);
    window.codiff.setInboxVisible?.(mode === 'inbox');
  }, []);
  useEffect(() => {
    if (supported) {
      return window.codiff.onInboxOpen?.((id) => {
        switchMode('inbox');
        if (id?.startsWith('notification:')) {
          focusNotification(id.slice(13));
          void refresh();
          return;
        }
        // Hidden windows skip change events. The notification may point to a
        // PR that hasn't reached this renderer yet.
        const pending: Screen | null = id ? { id, page: 'summary', pending: true } : null;
        navigate(pending);
        void refresh().then(() => {
          if (id) {
            navigate((current) => (current === pending ? { id, page: 'summary' } : current));
          }
        });
      });
    }
  }, [refresh, supported, switchMode]);
  useEffect(() => {
    if (!notice || notice.failed) {
      return;
    }
    const timer = window.setTimeout(dismiss, notice.undo ? 7500 : 3800);
    return () => window.clearTimeout(timer);
  }, [dismiss, notice]);
  // Concurrent submissions can complete in any order. Keep failures visible
  // until dismissed, even when a different PR succeeds a moment later.
  const notify: Actions['notify'] = (text, options) =>
    setNotices((current) => [...current.filter((entry) => entry.failed), { text, ...options }]);
  const sourcePR = supported && (loaded || !error) ? currentPR(source) : null;
  // Only an explicit Refresh can carry an open review to a new revision of the same PR.
  const sourceRevision = sourcePR && sourcePR.id.toLowerCase() + '@' + sourcePR.headSha;
  const [previousRevision, setPreviousRevision] = useState(sourceRevision);
  if (previousRevision !== sourceRevision) {
    setPreviousRevision(sourceRevision);
    if (!visible && screen?.page === 'review') {
      if (screen.pending && sourcePR && screen.id.toLowerCase() === sourcePR.id.toLowerCase()) {
        show({ item: sourcePR, page: 'review', previousDraft: screen.previousDraft });
      } else {
        close();
      }
    }
  }
  const tracked = useInboxRow(sourcePR?.id);
  const summaryId = visible && enabled && screen?.page === 'summary' ? screen.id : undefined;
  const focus = useInboxRow(summaryId);
  const revision = useRevision(sourcePR?.id, sourcePR?.headSha);
  const merged = useMergedPullRequests();
  const pr = reviewedPR(sourcePR, revision, merged);
  const discussion = useDiscussion(
    visible ? undefined : pr?.url,
    review.discussionKey,
    screen?.page === 'review',
  );
  const locate = (item: InboxItem, finding: InboxFinding) => {
    if (!onLocate(item, finding)) {
      notify('Could not find ' + finding.path + ' in this diff.');
    }
  };
  const open: Actions['open'] = async (item, { clone = false, finding, path } = {}) => {
    if (loading) {
      return;
    }
    setLoading(item.id);
    try {
      const checkout = subscriptions.find(
        (entry) => entry.repo.toLowerCase() === item.repo.toLowerCase(),
      )?.path;
      const same =
        'headSha' in item &&
        pr?.id.toLowerCase() === item.id.toLowerCase() &&
        pr.headSha === item.headSha &&
        (!checkout || checkout === launchPath);
      let url;
      if (!same) {
        try {
          const result = await invoke({ clone, id: item.id, path, verb: 'open' });
          url = result.url;
        } catch (error_) {
          const reason = message(error_).replace(/^codiff: /, '');
          if (path || clone) {
            throw new Error(reason, { cause: error_ });
          }
          explain(reason);
          show(
            'headSha' in item
              ? { finding, item, page: 'clone' }
              : { checkout: item, page: 'clone' },
          );
          return;
        }
      }
      try {
        if (url) {
          await onOpen(url);
        }
        switchMode('review');
        if (finding?.path && 'headSha' in item) {
          locate(item, finding);
        }
      } catch (error_) {
        close();
        notify(message(error_));
      }
    } finally {
      setLoading(undefined);
    }
  };
  // Links can target repositories outside Inbox. Resolve the checkout through
  // the same path as Open diff, without subscribing or cloning on a click.
  const openLinkedPR = useEffectEvent(({ number, repo }: { number: number; repo: string }) => {
    close();
    void open({ id: repo + '#' + number, repo });
  });
  useEffect(() => {
    if (supported && !loading) {
      return window.codiff.onReviewLink?.(openLinkedPR);
    }
  }, [supported, loading]);
  const refreshRevision = async (latest: InboxItem, previousDraft?: string) => {
    if (screen?.page !== 'review' && screen?.page !== 'merge') {
      return;
    }
    if (visible || pr?.id.toLowerCase() !== latest.id.toLowerCase()) {
      if (screen.page === 'review') {
        show({ item: latest, page: 'review', previousDraft });
      } else {
        await open(latest);
      }
      return;
    }
    // Refresh the current diff in place, including PRs opened directly from the CLI.
    const pending = { ...screen, pending: true, previousDraft };
    navigate(pending);
    const updated = currentPR(await onRefresh());
    const moved =
      updated &&
      updated.id.toLowerCase() === latest.id.toLowerCase() &&
      updated.headSha !== screen.headSha;
    if (!moved || screen.page === 'merge') {
      const next = moved ? null : screen;
      navigate((current) => (current === pending ? next : current));
    }
  };
  const controls = supported ? (
    <WorkspaceControls
      count={count}
      keymap={config.keymap}
      mode={visible ? 'inbox' : 'review'}
      onModeChange={switchMode}
    />
  ) : null;
  const activity = [
    paused && 'Paused',
    running > 0 && running + ' running',
    queued > 0 && queued + ' queued',
  ]
    .filter(Boolean)
    .join(', ');
  const pending = running + queued;
  const activityOpen = screen?.page === 'activity';
  const toolbar = supported ? (
    <div className="ib ib-row ib-toolbar">
      {enabled && (
        <Button
          aria-description={activity || undefined}
          aria-expanded={activityOpen}
          aria-label="Activity"
          className="ib-activity"
          icon={
            <>
              {paused ? (
                <PauseIcon size={17} />
              ) : (
                <PulseIcon className={running ? 'ib-ready' : ''} size={17} weight="bold" />
              )}
              {pending > 0 && !paused && (
                <span aria-hidden className="ib-activity-count">
                  {pending > 99 ? '99+' : pending}
                </span>
              )}
            </>
          }
          iconOnly
          onClick={() => (activityOpen ? close() : show({ page: 'activity' }))}
          title={activity ? 'Activity · ' + activity : 'Activity'}
          variant="quiet"
        />
      )}
      <Button
        aria-label="Settings"
        icon={<GearIcon size={17} />}
        iconOnly
        onClick={() => {
          show({ page: 'settings' });
          if (!loaded) {
            void refresh();
          }
        }}
        title="Settings"
        variant="quiet"
      />
    </div>
  ) : null;
  const submission = usePendingAction(pr?.id);
  const discussionOnly = pr?.status === 'merged' || !!pr?.closed;
  const reviewHeader = pr && {
    actions: (
      <ReviewActions
        commentCount={discussion.count}
        disabled={review.submitting || !!submission}
        onMerge={() => show({ item: pr, page: 'merge' })}
        onReview={() => show({ discussion: discussionOnly, item: pr, page: 'review' })}
        pending={submission}
        queued={pr.queued}
        terminal={pr.status === 'merged' ? 'merged' : pr.closed ? 'closed' : undefined}
      />
    ),
    baseRef: pr.baseRef ?? sourcePR?.baseRef,
    repository: pr.repo,
    title: (
      <>
        <ReviewSourceLink label={`#${pr.number}`} url={pr.url} />
        <button
          className="ib-title ib-ellipsis"
          onClick={() => show({ item: pr, page: 'summary' })}
          title={pr.title}
          type="button"
        >
          {pr.title}
        </button>
        {tracked && (
          <Button
            aria-label="More actions"
            icon={<DotsThreeIcon />}
            iconOnly
            onClick={(e) =>
              show({ anchor: e.currentTarget.getBoundingClientRect(), item: pr, page: 'menu' })
            }
            title="More actions"
            variant="quiet"
          />
        )}
      </>
    ),
  };
  const props = { close, notify, open, show };
  const onBoard = loaded && !enabled;
  useEffect(() => {
    if (!supported) {
      return;
    }
    // Review stays mounted to preserve its scroll position and drafts. Its
    // window shortcuts must not act on input intended for Inbox or a dialog.
    const route = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        return;
      }
      if (!event.defaultPrevented && !event.isComposing) {
        const target = matchesShortcut(event, config.keymap, 'switchToInbox')
          ? 'inbox'
          : matchesShortcut(event, config.keymap, 'switchToReview')
            ? 'review'
            : null;
        if (target && !document.querySelector('[aria-modal="true"],dialog[open]')) {
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat && visible !== (target === 'inbox')) {
            switchMode(target);
          }
          return;
        }
      }
      if (!visible && !screen) {
        return;
      }
      if (visible && !screen && !onBoard) {
        if (matchesShortcut(event, config.keymap, 'commandBar')) {
          event.preventDefault();
          document
            .querySelector<HTMLInputElement>('.ib-results .ib-search-row input[role="combobox"]')
            ?.focus();
        } else if (matchesShortcut(event, config.keymap, 'toggleSidebar')) {
          event.preventDefault();
          collapse((current) => !current);
        }
      }
      event.stopPropagation();
    };
    document.addEventListener('keydown', route);
    return () => document.removeEventListener('keydown', route);
  }, [config.keymap, visible, screen, onBoard, show, supported, switchMode]);
  const inboxReview =
    visible && enabled && screen?.page === 'review' && window.codiff.readPullRequestDiscussion
      ? screen
      : undefined;
  const renderSurface = (data: ReturnType<typeof useDiscussion>) =>
    screen &&
    loaded &&
    !focus && (
      <Surfaces
        {...props}
        config={config}
        ctx={review}
        discussion={data}
        inInbox={visible}
        key={'id' in screen ? [screen.page, screen.id, screen.headSha].join(':') : screen.page}
        loading={!!loading}
        locate={(item, path, line) => locate(item, { body: '', line, path, title: path })}
        pr={pr}
        reason={reason}
        refreshRevision={refreshRevision}
        screen={screen}
      />
    );
  // Loading, error and loaded Review layouts have different sibling counts.
  // Keep the Inbox mounted (including its scroll position) across them.
  const view =
    supported || commitPanel ? (
      <RightPanelProvider key="workspace">
        {commitPanel?.(!visible && !screen, notify)}
        {(mode || visible) && (
          <section
            className={'ib-workspace app-shell' + (fullscreen ? ' window-fullscreen' : '')}
            hidden={!visible}
          >
            <div aria-hidden className="window-drag-region" />
            <ReviewTopBar
              actions={toolbar}
              onToggleSidebar={enabled ? () => collapse(!collapsed) : undefined}
              sidebarCollapsed={collapsed}
              toggleTitle="Toggle sidebar"
              workspaceControls={controls}
            />
            <div className="ib ib-content">
              {loaded ? (
                onBoard ? (
                  <InboxPreferences {...props} config={config} initial="inbox" onboarding />
                ) : (
                  <InboxList
                    {...props}
                    clearNotificationFocus={() => focusNotification(undefined)}
                    collapsed={collapsed}
                    focusId={focus?.id}
                    hidden={!visible}
                    loading={loading}
                    notificationFocus={notificationFocus}
                    onNavigate={() => {
                      if (window.innerWidth <= 620) {
                        collapse(true);
                      }
                    }}
                    onResizeSidebar={(event) => sidebar.resizeSidebar(event, () => collapse(true))}
                    review={inboxReview ? { id: inboxReview.id, render: renderSurface } : undefined}
                    sidebarColumns={sidebar.gridTemplateColumns}
                  />
                )
              ) : (
                !error && <div className="ib-empty">Loading inbox…</div>
              )}
            </div>
          </section>
        )}
        {!inboxReview && renderSurface(discussion)}
        {screen && !loaded && error && !visible && (
          <Sheet close={close} title="Inbox unavailable">
            <div className="ib-pad">
              {error}
              <Button action={refresh}>Retry</Button>
            </div>
          </Sheet>
        )}
        {notice ? (
          <Notification
            className="ib-change-banner"
            onDismiss={dismiss}
            role={notice.failed ? 'alert' : 'status'}
            tone={notice.merged ? 'success' : 'neutral'}
            {...(notice.review
              ? {
                  action: () => {
                    const target = notice.review!;
                    dismiss();
                    if (notice.native && pr?.id.toLowerCase() !== target.item.id.toLowerCase()) {
                      // Inline drafts belong to the original checkout.
                      return open(target.item);
                    }
                    if (!notice.native) {
                      switchMode('inbox');
                    }
                    show(target);
                  },
                  actionLabel:
                    notice.native && pr?.id.toLowerCase() !== notice.review.item.id.toLowerCase()
                      ? 'Open diff'
                      : 'Review',
                }
              : notice.undo
                ? {
                    action: async () => {
                      try {
                        await notice.undo?.();
                        dismiss();
                      } catch (error_) {
                        notify(message(error_));
                      }
                    },
                    actionLabel: 'Undo',
                  }
                : { action: undefined, actionLabel: undefined })}
          >
            {notice.text}
          </Notification>
        ) : visible && error ? (
          <Notification
            action={refresh}
            actionLabel="Retry"
            className="ib-change-banner"
            role="alert"
          >
            {error}
          </Notification>
        ) : null}
      </RightPanelProvider>
    ) : null;
  return {
    controls,
    findings: pr ? (
      <Findings
        item={pr}
        locate={(f) => (f.path ? locate(pr, f) : show({ item: pr, page: 'summary' }))}
      />
    ) : null,
    refresh,
    reviewHeader,
    setProductionFirst: (productionFirst: boolean) => {
      void invoke({ settings: { productionFirst }, verb: 'preferences' }).catch((error) =>
        notify(message(error)),
      );
    },
    toolbar,
    view,
    visible,
  };
}
