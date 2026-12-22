import { ArrowSquareOutIcon as ArrowSquareOut } from '@phosphor-icons/react/ArrowSquareOut';
import { SidebarSimpleIcon as SidebarSimple } from '@phosphor-icons/react/SidebarSimple';
import type { ReactNode } from 'react';
import { ReviewModeControl, type ReviewModeItem } from './ReviewModeControl.tsx';

export function ReviewSourceLink({
  ariaLabel,
  label,
  url,
}: {
  ariaLabel?: string;
  label: string;
  url: string;
}) {
  return (
    <a
      aria-label={ariaLabel}
      className="review-top-bar-source"
      href={url}
      rel="noreferrer"
      target="_blank"
    >
      <span className="review-top-bar-source-label">{label}</span>
      <ArrowSquareOut aria-hidden size={14} weight="bold" />
    </a>
  );
}

export function ReviewTopBar<Mode extends string>({
  actions,
  center,
  context,
  leading,
  mode,
  modes,
  onModeChange,
  onToggleSidebar,
  repository,
  repositoryTooltip,
  sidebarCollapsed,
  sidebarPending,
  sourceMenu,
  toggleTitle,
  workspaceControls,
}: {
  actions?: ReactNode;
  center?: ReactNode;
  context?: ReactNode;
  leading?: ReactNode;
  onToggleSidebar?: () => void;
  repository?: ReactNode;
  repositoryTooltip?: string;
  sidebarCollapsed?: boolean;
  sidebarPending?: boolean;
  sourceMenu?: ReactNode;
  toggleTitle?: string;
  workspaceControls?: ReactNode;
} & (
  | {
      mode: Mode;
      modes?: ReadonlyArray<ReviewModeItem<Mode>>;
      onModeChange: (mode: Mode) => void;
    }
  | { mode?: undefined; modes?: undefined; onModeChange?: undefined }
)) {
  const sidebarToggle =
    onToggleSidebar || sidebarPending ? (
      <button
        aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
        className="review-top-bar-icon-button sidebar-toggle-button"
        disabled={sidebarPending}
        onClick={onToggleSidebar}
        title={toggleTitle}
        type="button"
      >
        <SidebarSimple aria-hidden size={18} weight="bold" />
      </button>
    ) : workspaceControls ? (
      // Reserve the same space while setting up Inbox or opening a repository.
      <span aria-hidden className="review-top-bar-icon-button" style={{ visibility: 'hidden' }} />
    ) : null;

  return (
    <header className="review-top-bar workspace-top-bar">
      <div className="review-top-bar-left">
        {leading}
        {sidebarToggle}
        {workspaceControls}
        {sourceMenu}
        {repository != null && (
          <div className="review-top-bar-repository-slot" title={repositoryTooltip}>
            {repository}
          </div>
        )}
      </div>
      {modes ? (
        <ReviewModeControl mode={mode} modes={modes} onModeChange={onModeChange} />
      ) : (
        <div className="review-top-bar-center">{center}</div>
      )}
      <div className="review-top-bar-right">
        {context ? <div className="review-top-bar-context">{context}</div> : null}
        {actions ? <div className="review-top-bar-actions">{actions}</div> : null}
      </div>
    </header>
  );
}
