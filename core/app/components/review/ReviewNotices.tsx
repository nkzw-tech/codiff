import { Button } from '@nkzw/design';
import { ArrowsClockwiseIcon } from '@phosphor-icons/react/ArrowsClockwise';
import { WarningIcon } from '@phosphor-icons/react/Warning';

type MergeTarget = { baseRef?: string; closed?: boolean; defaultBranch?: string };

export function nonDefaultTarget({ baseRef, defaultBranch }: MergeTarget) {
  return baseRef && defaultBranch && baseRef !== defaultBranch ? baseRef : undefined;
}

export function MergeTargetWarning({ baseRef, closed, defaultBranch }: MergeTarget) {
  const target = nonDefaultTarget({ baseRef, defaultBranch });
  if (!target || closed) {
    return null;
  }
  return (
    <div className="ib-row ib-target-warning" role="status">
      <WarningIcon aria-hidden size={17} weight="fill" />
      <span>
        Merges into <code>{target}</code> (default <code>{defaultBranch}</code>)
      </span>
    </div>
  );
}

export function RevisionNotice({
  disabled,
  refresh,
}: {
  disabled: boolean;
  refresh?: () => Promise<void>;
}) {
  return (
    <div className="ib-row ib-revision-notice" role="status">
      <span className="ib-sp ib-error">A newer revision is available.</span>
      {refresh && (
        <Button action={refresh} disabled={disabled} size="small">
          <ArrowsClockwiseIcon />
          Refresh
        </Button>
      )}
    </div>
  );
}
