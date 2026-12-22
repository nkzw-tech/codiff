import { ChatsIcon } from '@phosphor-icons/react/Chats';
import { ClockIcon } from '@phosphor-icons/react/Clock';
import { GitBranchIcon } from '@phosphor-icons/react/GitBranch';
import { GitDiffIcon } from '@phosphor-icons/react/GitDiff';
import { GitMergeIcon } from '@phosphor-icons/react/GitMerge';
import { TrayIcon } from '@phosphor-icons/react/Tray';
import { getShortcutLabel } from '../../config/keymap.ts';
import type { CodiffKeymap } from '../../config/types.ts';
import { splitRepositoryPath } from '../../lib/files.ts';
import { Button } from './Button.tsx';
import { PullRequestMergeStatusBadge } from './Panels.tsx';
import { ReviewModeControl, type ReviewModeItem } from './ReviewModeControl.tsx';
import { StatusLabel } from './Sheet.tsx';

type WorkspaceMode = 'inbox' | 'review';

function CountBadge({ count }: { count: number }) {
  return (
    <span
      aria-hidden
      className="review-mode-count ib-count"
      title={count > 99 ? String(count) : undefined}
    >
      {count ? (count > 99 ? '99+' : count) : null}
    </span>
  );
}

export function WorkspaceControls({
  count,
  keymap,
  mode,
  onModeChange,
}: {
  count?: number;
  keymap?: CodiffKeymap;
  mode: WorkspaceMode;
  onModeChange: (mode: WorkspaceMode) => void;
}) {
  return (
    <ReviewModeControl
      mode={mode}
      modes={[
        {
          ariaLabel: 'Inbox',
          icon: <TrayIcon size={14} weight="bold" />,
          indicator: count == null ? undefined : <CountBadge count={count} />,
          label: 'Inbox',
          title: keymap ? `Inbox (${getShortcutLabel(keymap, 'switchToInbox')})` : undefined,
          value: 'inbox',
        },
        {
          ariaLabel: 'Review',
          icon: <GitDiffIcon size={14} weight="bold" />,
          label: 'Review',
          title: keymap ? `Review (${getShortcutLabel(keymap, 'switchToReview')})` : undefined,
          value: 'review',
        },
      ]}
      onModeChange={onModeChange}
    />
  );
}

export function ReviewActions({
  commentCount,
  disabled,
  onMerge,
  onReview,
  queued,
  terminal,
}: {
  commentCount: number;
  disabled?: boolean;
  onMerge?: () => void;
  onReview: () => void;
  queued?: boolean;
  terminal?: 'merged' | 'closed';
}) {
  const discussionLabel = terminal ? 'Discussion' : 'Review & discuss';
  const description = commentCount
    ? `${commentCount} ${commentCount === 1 ? 'comment' : 'comments'}`
    : undefined;
  const mergeLabel = queued ? 'Queued' : 'Merge';
  return (
    <div className="ib ib-row ib-pr-head">
      <Button
        aria-description={description}
        aria-label={discussionLabel}
        disabled={disabled}
        onClick={onReview}
        title={description ? discussionLabel + ' · ' + description : discussionLabel}
      >
        <ChatsIcon />
        <span className="ib-discussion-label">{discussionLabel}</span>
        <CountBadge count={commentCount} />
      </Button>
      {terminal ? (
        <PullRequestMergeStatusBadge
          mergeState={{
            status: terminal,
            statusLabel: terminal === 'merged' ? 'Merged' : 'Closed',
          }}
        />
      ) : onMerge ? (
        <Button aria-label={mergeLabel} disabled={disabled} onClick={onMerge} title={mergeLabel}>
          {queued ? <ClockIcon /> : <GitMergeIcon />}
          <StatusLabel reserve="Queued">{mergeLabel}</StatusLabel>
        </Button>
      ) : null}
    </div>
  );
}

export function ReviewNavigation<Mode extends string>({
  baseRef,
  branch,
  mode,
  modes,
  onModeChange,
  repository,
  repositoryUrl,
}: {
  baseRef?: string;
  branch?: string | null;
  mode: Mode;
  modes: ReadonlyArray<ReviewModeItem<Mode>>;
  onModeChange: (mode: Mode) => void;
  repository: string;
  repositoryUrl?: string;
}) {
  const parts = splitRepositoryPath(repository);
  const Repository = repositoryUrl ? 'a' : 'span';
  return (
    <div className="review-navigation">
      <ReviewModeControl mode={mode} modes={modes} onModeChange={onModeChange} />
      <div className="ib ib-row review-repository">
        <Repository className="review-repository-path" href={repositoryUrl} title={repository}>
          <span className="ib-ellipsis">{parts.head}</span>
          <b className="ib-ellipsis">{parts.tail}</b>
        </Repository>
        {branch && (
          <span className="ib-row" title={baseRef ? `Merge into ${baseRef}` : branch}>
            <GitBranchIcon aria-hidden size={13} />
            <span className="ib-ellipsis">{branch}</span>
          </span>
        )}
      </div>
    </div>
  );
}
