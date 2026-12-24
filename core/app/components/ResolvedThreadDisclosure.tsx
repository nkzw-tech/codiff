import { Button } from '@nkzw/design';
import { CaretDownIcon as CaretDown } from '@phosphor-icons/react/CaretDown';
import { useState, type ReactNode } from 'react';

export function ThreadResolutionButton({
  onClick,
  resolved,
  resolving,
}: {
  onClick: () => void;
  resolved: boolean;
  resolving: boolean;
}) {
  // The thread toggles optimistically. Keep the action that was clicked until it succeeds.
  const wasResolved = resolving ? !resolved : resolved;
  return (
    <Button
      className="review-comment-action"
      disabled={resolving}
      onClick={onClick}
      size="small"
      type="button"
    >
      {wasResolved ? 'Reopen' : 'Resolve'}
    </Button>
  );
}

export function ResolvedThreadDisclosure({
  children,
  commentCount,
  focused = false,
  focusRequest = 0,
  initialExpanded = focused,
  saving = false,
}: {
  children: ReactNode;
  commentCount: number;
  focused?: boolean;
  focusRequest?: number;
  initialExpanded?: boolean;
  saving?: boolean;
}) {
  const [expansion, setExpansion] = useState({
    expanded: initialExpanded,
    focusRequest,
  });
  const expanded = focused && expansion.focusRequest !== focusRequest ? true : expansion.expanded;
  const countLabel = `${commentCount} ${commentCount === 1 ? 'comment' : 'comments'}`;

  return (
    <div className={`resolved-thread-disclosure${expanded ? ' expanded' : ''}`}>
      <button
        aria-busy={saving || undefined}
        aria-expanded={expanded}
        className="resolved-thread-toggle"
        disabled={saving}
        onClick={() =>
          setExpansion({
            expanded: !expanded,
            focusRequest,
          })
        }
        type="button"
      >
        <span className="resolved-thread-label">Resolved conversation</span>
        <span className="resolved-thread-count">{countLabel}</span>
        <CaretDown aria-hidden className="resolved-thread-caret" size={14} weight="bold" />
      </button>
      {expanded ? <div className="resolved-thread-content">{children}</div> : null}
    </div>
  );
}
