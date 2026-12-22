import { CaretUpIcon } from '@phosphor-icons/react/CaretUp';
import { ClockIcon } from '@phosphor-icons/react/Clock';
import { GitMergeIcon } from '@phosphor-icons/react/GitMerge';
import { useState, type ReactNode } from 'react';
import type { PullRequestSource } from '../../lib/app-types.ts';
import type { PullRequestMergeOptions, PullRequestMergeState } from '../../types.ts';
import { Button } from './Button.tsx';
import { MergeChecks } from './review/MergeChecks.tsx';
import { RequestHeading, RequestRefresh, type RequestIdentity } from './review/RequestHeading.tsx';
import { MergeTargetWarning, RevisionNotice } from './review/ReviewNotices.tsx';
import { useFooterPopover } from './review/useFooterPopover.ts';
import { useOperation, usePanelClose } from './review/useOperation.tsx';
import { Sheet, StatusLabel } from './Sheet.tsx';

function MergeOptions({ children }: { children: ReactNode }) {
  const { id, open, root, setOpen } = useFooterPopover();
  return (
    <div ref={root}>
      <Button
        aria-controls={open ? id : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen(!open)}
        variant="ghost"
      >
        Options
        <CaretUpIcon />
      </Button>
      {open && (
        <div aria-label="Merge options" className="ib-stack ib-merge-options" id={id} role="dialog">
          {children}
        </div>
      )}
    </div>
  );
}

type MergeAction = () => void;

type MergePanelViewProps = {
  busy: boolean;
  checking?: boolean;
  children: ReactNode;
  close: () => void;
  deleteBranch: boolean;
  deleteBranchLabel?: string;
  forceDeleteBranch?: boolean;
  inQueue?: boolean;
  item: RequestIdentity;
  method?: ReactNode;
  onDeleteBranchChange: (value: boolean) => void;
  onMerge?: MergeAction;
  onQueue?: MergeAction;
  onRefresh?: MergeAction;
  options?: ReactNode;
  override?: boolean;
  queued?: boolean;
  revision?: ReactNode;
  target: { baseRef?: string; closed?: boolean; defaultBranch?: string };
  title?: string;
};

// The provider decides which operations are permitted and how they are submitted.
// An absent action keeps its control visible but disabled while status changes.
export function MergePanelView({
  busy,
  checking,
  children,
  close,
  deleteBranch,
  deleteBranchLabel = 'Delete branch',
  forceDeleteBranch,
  inQueue,
  item,
  method,
  onDeleteBranchChange,
  onMerge,
  onQueue,
  onRefresh,
  options,
  override,
  queued,
  revision,
  target,
  title = 'Merge queue',
}: MergePanelViewProps) {
  return (
    <Sheet
      busy={busy && !checking}
      close={close}
      footer={
        <>
          <Button disabled={busy || !onQueue} onClick={onQueue}>
            <ClockIcon />
            <StatusLabel reserve="Cancel queue">
              {queued ? 'Cancel queue' : 'Queue merge'}
            </StatusLabel>
          </Button>
          <span className="ib-sp" />
          {override ? (
            <Button
              aria-busy={busy || undefined}
              disabled={busy || !onMerge}
              onClick={onMerge}
              variant="destructive"
            >
              Override and merge
            </Button>
          ) : (
            <Button disabled={busy || !onMerge} onClick={onMerge} variant="positive">
              <GitMergeIcon />
              Merge now
            </Button>
          )}
        </>
      }
      headerActions={
        onRefresh && (
          <RequestRefresh disabled={busy || checking} label="Refresh checks" onClick={onRefresh} />
        )
      }
      kind="ib-merge"
      side
      title={title}
    >
      {revision}
      <div className="ib-pad">
        <RequestHeading item={item} />
        <div className="ib-stack ib-merge-content">{children}</div>
      </div>
      <div className="ib-row ib-merge-controls" inert={busy}>
        {queued ? (
          <>
            <ClockIcon />
            {inQueue ? 'In merge queue' : 'Auto-merge enabled'}
          </>
        ) : (
          <>
            {method}
            <MergeOptions>
              {options}
              <label className="ib-row">
                <input
                  checked={deleteBranch}
                  disabled={forceDeleteBranch}
                  onChange={(e) => onDeleteBranchChange(e.target.checked)}
                  type="checkbox"
                />
                {deleteBranchLabel}
              </label>
            </MergeOptions>
          </>
        )}
      </div>
      <MergeTargetWarning {...target} />
    </Sheet>
  );
}

type PullRequestMergePanelProps = {
  close: () => void;
  disabled?: boolean;
  onCancelAutoMerge?: () => Promise<void> | void;
  onClosePullRequest?: () => Promise<void> | void;
  onMarkPullRequestReady?: () => Promise<void> | void;
  onMergePullRequest?: (
    options: PullRequestMergeOptions & { autoMerge: boolean },
  ) => Promise<void> | void;
  onRefresh?: () => Promise<void> | void;
  source: PullRequestSource;
};

export function PullRequestMergePanel(props: PullRequestMergePanelProps) {
  const state = props.source.mergeState;
  if (!state || state.status === 'closed' || state.status === 'merged') {
    return null;
  }
  return <PullRequestMergeController {...props} key={props.source.url} state={state} />;
}

function PullRequestMergeController({
  close: closePanel,
  disabled,
  onCancelAutoMerge,
  onClosePullRequest,
  onMarkPullRequestReady,
  onMergePullRequest,
  onRefresh,
  source,
  state,
}: PullRequestMergePanelProps & {
  state: PullRequestMergeState;
}) {
  const { busy, error, run } = useOperation();
  const close = usePanelClose(closePanel);
  // Polls for the same revision preserve user edits. A revision or default
  // change resets the form without releasing an in-flight submission lock.
  const defaults = {
    ...state.options,
    key: [state.sha, state.options.removeSourceBranch, state.options.squash].join(':'),
  };
  const [selected, select] = useState(defaults);
  const options = selected.key === defaults.key ? selected : defaults;
  const { removeSourceBranch: remove, squash } = options;
  const removeSourceBranch = state.forceRemoveSourceBranch || remove;
  const queued = state.autoMergeEnabled;
  const stale = source.headSha != null && source.headSha !== state.sha;
  const canSubmit = !stale && !queued && onMergePullRequest;
  const merge = (autoMerge: boolean) => {
    void run(async () => {
      await onMergePullRequest?.({ autoMerge, removeSourceBranch, squash });
      if (!autoMerge) {
        close();
      }
    });
  };
  const refresh = () => run(async () => onRefresh?.());
  const closeStatus = source.reviewStatus?.close;
  const readyStatus = source.reviewStatus?.markReady;
  const canClose = onClosePullRequest && closeStatus && !closeStatus.disabled;
  const canMarkReady = onMarkPullRequestReady && readyStatus && !readyStatus.disabled;
  const request = source.provider === 'gitlab' ? 'merge request' : 'pull request';
  return (
    <MergePanelView
      busy={busy || !!disabled}
      close={close}
      deleteBranch={removeSourceBranch}
      deleteBranchLabel="Delete source branch"
      forceDeleteBranch={state.forceRemoveSourceBranch}
      item={{ ...source, headSha: source.headSha ?? state.sha }}
      method={
        <label className="ib-row ib-sp">
          <input
            checked={squash}
            onChange={(event) => select({ ...options, squash: event.target.checked })}
            type="checkbox"
          />
          Squash commits
        </label>
      }
      onDeleteBranchChange={(removeSourceBranch) => select({ ...options, removeSourceBranch })}
      onMerge={canSubmit && state.canMerge ? () => merge(false) : undefined}
      onQueue={
        queued && state.canCancelAutoMerge && onCancelAutoMerge
          ? () => void run(async () => onCancelAutoMerge())
          : canSubmit && state.canSetAutoMerge
            ? () => merge(true)
            : undefined
      }
      onRefresh={onRefresh ? () => void refresh() : undefined}
      queued={queued}
      revision={
        stale &&
        (onRefresh ? (
          <RevisionNotice disabled={busy || !!disabled} refresh={refresh} />
        ) : (
          <p className="ib-row ib-revision-notice ib-error">A newer revision is available.</p>
        ))
      }
      target={source}
      title="Merge"
    >
      <MergeChecks checks={state.checks} expanded header={state.statusLabel} />
      {state.reason && state.reason !== state.statusLabel && <p>{state.reason}</p>}
      {state.mergeError && state.mergeError !== state.reason && (
        <p className="ib-error">{state.mergeError}</p>
      )}
      {(canMarkReady || canClose) && (
        <div className="ib-row">
          {canMarkReady && (
            <Button
              aria-label={'Mark ' + request + ' as ready'}
              disabled={busy || disabled || stale}
              onClick={() => void run(async () => onMarkPullRequestReady())}
              title={readyStatus.reason}
            >
              Mark ready
            </Button>
          )}
          {canClose && (
            <Button
              disabled={busy || disabled || stale}
              onClick={() =>
                void run(async () => {
                  await onClosePullRequest();
                  close();
                })
              }
              title={closeStatus.reason}
              variant="destructive"
            >
              {source.provider === 'gitlab' ? 'Close merge request' : 'Close pull request'}
            </Button>
          )}
        </div>
      )}
      {error}
    </MergePanelView>
  );
}
