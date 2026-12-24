import { TextField } from '@nkzw/design';
import { CaretDownIcon } from '@phosphor-icons/react/CaretDown';
import { CaretRightIcon } from '@phosphor-icons/react/CaretRight';
import { MagnifyingGlassIcon } from '@phosphor-icons/react/MagnifyingGlass';
import type { ComponentProps, ReactNode } from 'react';

// Presentation only. The host owns navigation, filtering, and any row or section actions.
export function InboxSearch(props: Omit<ComponentProps<'input'>, 'type'>) {
  return (
    <label className="nkzw-search-input ib-sp">
      <MagnifyingGlassIcon aria-hidden size={17} />
      <TextField {...props} type="search" />
    </label>
  );
}

export function InboxFolderHeading({
  children,
  folded,
  label,
  toggle,
}: {
  children: ReactNode;
  folded: boolean;
  label: string;
  toggle: (folded: boolean) => void;
}) {
  const Caret = folded ? CaretRightIcon : CaretDownIcon;
  return (
    <div className="ib-row ib-folder-heading">
      <button
        aria-expanded={!folded}
        aria-label={'Toggle ' + label}
        className="ib-folder-toggle"
        onClick={(event) => {
          event.stopPropagation();
          toggle(!folded);
        }}
        type="button"
      >
        <Caret weight="bold" />
      </button>
      {children}
    </div>
  );
}

export function InboxSection({
  action,
  children,
  count,
  expanded = true,
  footer,
  onToggle,
  title,
}: {
  action?: ReactNode;
  children: ReactNode;
  count?: number | null;
  expanded?: boolean;
  footer?: ReactNode;
  onToggle?: () => void;
  title: ReactNode;
}) {
  const label = (
    <>
      {title} {count != null && <span className="ib-sub">{count}</span>}
    </>
  );
  return (
    <section>
      <div className="ib-row ib-section-header">
        <h2>
          {onToggle ? (
            <button
              aria-expanded={expanded}
              className="ib-row ib-heading"
              onClick={onToggle}
              type="button"
            >
              {expanded ? <CaretDownIcon /> : <CaretRightIcon />}
              {label}
            </button>
          ) : (
            <span className="ib-row ib-heading">{label}</span>
          )}
        </h2>
        {expanded && action}
      </div>
      {expanded && <div className="ib-group">{children}</div>}
      {expanded && footer}
    </section>
  );
}

export function InboxEntry({
  children,
  className,
  leading,
  metadata,
  summary,
  title,
  ...props
}: Omit<ComponentProps<'div'>, 'title'> & {
  leading?: ReactNode;
  metadata?: ReactNode;
  summary?: ReactNode;
  title: ReactNode;
}) {
  return (
    <div {...props} className={className ? 'ib-entry ' + className : 'ib-entry'}>
      {leading}
      <div className="ib-sp">
        {title} {summary}
        {metadata && <div className="ib-entry-meta">{metadata}</div>}
        {children}
      </div>
    </div>
  );
}
