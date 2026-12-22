import { ArrowsClockwiseIcon } from '@phosphor-icons/react/ArrowsClockwise';
import type { PullRequestSource } from '../../../lib/app-types.ts';
import { Button } from '../Button.tsx';

export type RequestIdentity = Pick<
  PullRequestSource,
  'headSha' | 'number' | 'owner' | 'projectPath' | 'provider' | 'repo' | 'title'
>;

export function RequestTitle({ item }: { item: RequestIdentity }) {
  return (
    <strong>
      {item.number != null && (
        <>
          <span className="ib-pr-number">
            {item.provider === 'gitlab' ? '!' : '#'}
            {item.number}:
          </span>{' '}
        </>
      )}
      {item.title}
    </strong>
  );
}

function requestRevision({ headSha, owner, projectPath, repo }: RequestIdentity) {
  return [projectPath ?? [owner, repo].filter(Boolean).join('/'), headSha?.slice(0, 8)]
    .filter(Boolean)
    .join(' · ');
}

export function RequestHeading({ item }: { item: RequestIdentity }) {
  return (
    <>
      <div className="ib-title">
        <RequestTitle item={item} />
      </div>
      <code className="ib-sub ib-request-revision">{requestRevision(item)}</code>
    </>
  );
}

export function RequestRefresh({
  disabled,
  label,
  onClick,
}: {
  disabled?: boolean;
  label: string;
  onClick: () => void;
}) {
  return (
    <Button
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      size="icon"
      title={label}
      variant="ghost"
    >
      <ArrowsClockwiseIcon />
    </Button>
  );
}
