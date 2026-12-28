import { Disclosure } from '@nkzw/design';
import { ChatCircleDotsIcon } from '@phosphor-icons/react/ChatCircleDots';
import { CheckCircleIcon } from '@phosphor-icons/react/CheckCircle';
import { ClockIcon } from '@phosphor-icons/react/Clock';
import { GitMergeIcon } from '@phosphor-icons/react/GitMerge';
import { SpinnerGapIcon } from '@phosphor-icons/react/SpinnerGap';
import { WarningCircleIcon } from '@phosphor-icons/react/WarningCircle';
import type { ReactNode } from 'react';
import type { PullRequestMergeCheck } from '../../../types.ts';

const icons = {
  decision: ChatCircleDotsIcon,
  feedback: WarningCircleIcon,
  merged: GitMergeIcon,
  ready: CheckCircleIcon,
  waiting: ClockIcon,
};
export function Status({ pending, status }: { pending?: boolean; status: keyof typeof icons }) {
  if (pending) {
    return <SpinnerGapIcon aria-hidden className="ib-pending-icon" size={17} weight="bold" />;
  }
  const Icon = icons[status];
  return (
    <Icon
      aria-hidden
      className={'ib-' + status}
      size={17}
      weight={status === 'ready' || status === 'feedback' ? 'fill' : 'bold'}
    />
  );
}

export function MergeChecks({
  checks,
  expanded,
  header,
}: {
  checks: ReadonlyArray<PullRequestMergeCheck>;
  expanded?: boolean;
  header: ReactNode;
}) {
  if (!checks.length) {
    return <div className="ib-checks">{header}</div>;
  }
  return (
    <Disclosure className="ib-checks" defaultOpen={expanded} title={header}>
      {checks.map((c, i) => (
        <div className="ib-row" key={i} title={c.detail}>
          <Status
            status={
              c.status === 'success' ? 'ready' : c.status === 'failed' ? 'feedback' : 'waiting'
            }
          />
          {c.url?.startsWith('https://') ? (
            <a href={c.url} rel="noreferrer" target="_blank">
              {c.label}
            </a>
          ) : (
            c.label
          )}
        </div>
      ))}
    </Disclosure>
  );
}
