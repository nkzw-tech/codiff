import { ArrowUpRightIcon } from '@phosphor-icons/react/ArrowUpRight';
import { ClockCounterClockwiseIcon } from '@phosphor-icons/react/ClockCounterClockwise';
import { GitCommitIcon } from '@phosphor-icons/react/GitCommit';
import { RobotIcon } from '@phosphor-icons/react/Robot';
import { useSyncExternalStore } from 'react';
import type { InboxItem } from '../../../inbox.ts';
import { getAgentLabel } from '../../../lib/app-constants.ts';
import { useInboxActions } from '../../data/inbox.ts';
import { Avatar } from '../Avatar.tsx';
import { Button } from '../Button.tsx';
import { MergeChecks } from '../review/MergeChecks.tsx';
import { RequestTitle as Title } from '../review/RequestHeading.tsx';
import { type Actions, elapsed, message } from './model.ts';

export { submitShortcut, useOperation } from '../review/useOperation.tsx';

export { DisclosureSummary, Status } from '../review/MergeChecks.tsx';

export function GitHubLink({ item }: { item: InboxItem }) {
  return (
    <Button asChild size="sm">
      <a href={item.url} rel="noreferrer" target="_blank">
        GitHub
        <ArrowUpRightIcon aria-hidden />
      </a>
    </Button>
  );
}

export { Sheet, RightPanelProvider, RightPanel, StatusLabel } from '../Sheet.tsx';

export function OpenDiffLink({
  disabled = false,
  item,
  onOpen,
  opening = false,
  withTitle = false,
}: {
  disabled?: boolean;
  item: InboxItem;
  onOpen: () => void;
  opening?: boolean;
  withTitle?: boolean;
}) {
  return (
    <a
      aria-busy={opening || undefined}
      aria-disabled={disabled || undefined}
      aria-label={withTitle ? undefined : 'Open diff for #' + item.number}
      className={withTitle ? 'ib-entry-link' : 'ib-open-diff'}
      href={disabled ? undefined : item.url + '/files'}
      onClick={(event) => {
        event.preventDefault();
        if (!disabled) {
          onOpen();
        }
      }}
    >
      {withTitle && (
        <span className="ib-title">
          <Title item={item} />
        </span>
      )}
      <span className={withTitle ? 'ib-open-diff' : undefined}>Open diff</span>
    </a>
  );
}

export { Title };

// Share a single timer across visible rows, even while the Inbox is idle.
const listeners = new Set<() => void>();
let timer: number;
function subscribeToMinute(refresh: () => void) {
  if (!listeners.size) {
    timer = window.setInterval(() => listeners.forEach((notify) => notify()), 60_000);
  }
  listeners.add(refresh);
  return () => {
    listeners.delete(refresh);
    if (!listeners.size) {
      window.clearInterval(timer);
    }
  };
}

function Age({ at }: { at: number }) {
  const snapshot = () => elapsed(at, true);
  return useSyncExternalStore(subscribeToMinute, snapshot, snapshot);
}

const clock = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  hourCycle: 'h23',
  minute: '2-digit',
});
const exact = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'long' });

function reviewLabel(item: InboxItem) {
  return item.reviewAgent ? getAgentLabel(item.reviewAgent) + ' reviewed' : 'Reviewed';
}

function Timestamp({ at, label }: { at: number; label: string }) {
  const date = new Date(at * 1000);
  return (
    <time dateTime={date.toISOString()} title={label + ' · ' + exact.format(date)}>
      {label} <Age at={at} />
    </time>
  );
}

export function ReviewTimeline({ item }: { item: InboxItem }) {
  const events = [
    { at: item.committedAt, Icon: GitCommitIcon, label: 'Last commit' },
    { at: item.updatedAt, Icon: ClockCounterClockwiseIcon, label: 'PR updated' },
    { at: item.reviewedAt, Icon: RobotIcon, label: reviewLabel(item) },
  ]
    .flatMap(({ at, ...event }) => (at ? [{ ...event, at }] : []))
    .sort((a, b) => a.at - b.at);
  if (!events.length) {
    return null;
  }
  return (
    <div className="ib-review-timeline">
      {events.map(({ at, Icon, label }) => {
        const date = new Date(at * 1000);
        return (
          <div key={label} title={exact.format(date)}>
            <Icon aria-hidden size={16} />
            <span>{label}</span>
            <time dateTime={date.toISOString()}>{clock.format(date)}</time>
            <b>
              <Age at={at} />
            </b>
          </div>
        );
      })}
    </div>
  );
}

export function Meta({ item, sharedRepo }: { item: InboxItem; sharedRepo?: boolean }) {
  const at = item.committedAt || item.updatedAt;
  return (
    <span className="ib-row ib-meta">
      {item.author && (
        <span className="ib-row">
          <Avatar name={item.author} size="small" />
          {item.author}
        </span>
      )}
      {sharedRepo !== undefined && (
        <>
          {!!at && <Timestamp at={at} label={item.committedAt ? 'Commit' : 'Updated'} />}
          {!!item.reviewedAt && <Timestamp at={item.reviewedAt} label={reviewLabel(item)} />}
          {!!item.changedFiles && (
            <span>
              {item.changedFiles} {item.changedFiles === 1 ? 'file' : 'files'}
            </span>
          )}
        </>
      )}
      {!sharedRepo && <code>{item.repo}</code>}
    </span>
  );
}

export function CheckList({
  checks,
  disabled,
  expanded,
  item,
  notify,
  summary,
}: Pick<Actions, 'notify'> & {
  checks: NonNullable<InboxItem['checks']>;
  disabled?: boolean;
  expanded?: boolean;
  item: InboxItem;
  summary: string;
}) {
  const { invoke } = useInboxActions();
  // Older snapshots and unreviewed PRs can have job links without an Actions rollup.
  const retryable =
    item.canRetryChecks ??
    checks.some(
      (check) =>
        check.status === 'failure' &&
        check.url
          ?.toLowerCase()
          .startsWith('https://github.com/' + item.repo.toLowerCase() + '/actions/runs/'),
    );
  const retry = async () => {
    try {
      const { errors, retried } = await invoke({
        headSha: item.headSha,
        id: item.id,
        verb: 'retry-failed',
      });
      notify(
        errors.length
          ? `Retried ${retried} of ${retried + errors.length} workflows · ${errors[0]}`
          : 'Retry queued · #' + item.number,
      );
    } catch (error) {
      notify(message(error));
    } finally {
      // Refresh even after a stale head or a partial success. Never replay the write.
      await invoke({ id: item.id, verb: 'checks' }).catch(() => {});
    }
  };
  const header =
    retryable && !item.closed && item.status !== 'merged' ? (
      <span className="ib-row">
        <span className="ib-sp">{summary}</span>
        <Button
          action={retry}
          disabled={disabled}
          size="sm"
          title="Retry failed GitHub Actions jobs and their dependents"
          variant="link"
        >
          Retry failed
        </Button>
      </span>
    ) : (
      summary
    );
  return (
    <MergeChecks
      checks={checks.map(({ name, status, url }) => ({
        label: name,
        status: status === 'failure' ? 'failed' : status,
        url,
      }))}
      expanded={expanded}
      header={header}
    />
  );
}
