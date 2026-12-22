import { ArrowUpRightIcon } from '@phosphor-icons/react/ArrowUpRight';
import type { InboxItem } from '../../../inbox.ts';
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

export function Meta({ item, sharedRepo }: { item: InboxItem; sharedRepo?: boolean }) {
  const stats = [
    item.updatedAt && elapsed(item.updatedAt),
    item.changedFiles && item.changedFiles + (item.changedFiles === 1 ? ' file' : ' files'),
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <span className="ib-row ib-meta">
      {item.author && (
        <span className="ib-row">
          <Avatar name={item.author} size="small" />
          {item.author}
        </span>
      )}
      {sharedRepo === undefined && <code>{item.repo}</code>}
      {sharedRepo !== undefined && item.author && stats && <span>·</span>}
      {stats && <span>{stats}</span>}
      {sharedRepo === false && <code>{item.repo}</code>}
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
