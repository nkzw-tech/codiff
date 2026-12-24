import { Dialog, SideSheet } from '@nkzw/design';
import { createContext, useContext, useEffect, type CSSProperties, type ReactNode } from 'react';
import { clampSidebarWidth } from '../../lib/sidebar-width.ts';
import { useResizableSidebar } from '../hooks/useResizableSidebar.ts';

// Reserve the widest label using the same font, including the configured agent name.
export function StatusLabel({ children, reserve }: { children: string; reserve: string }) {
  return (
    <span className="ib-status-label" data-reserve={reserve}>
      <span>{children}</span>
    </span>
  );
}

function usePanelWidth(expanded: boolean) {
  const key = expanded ? 'codiff:expanded-panel-width' : 'codiff:panel-width';
  const minWidth = expanded ? 460 : 300;
  const maxWidth = expanded ? 1100 : 840;
  return useResizableSidebar({
    maxWidth,
    minWidth,
    onWidthCommit: (width) => {
      if (width) {
        localStorage.setItem(key, String(width));
      }
    },
    position: 'right',
    readWidth: () => {
      const saved = Number(localStorage.getItem(key));
      // Keep the responsive default until the first drag.
      return saved > 0 && Number.isFinite(saved) ? clampSidebarWidth(saved, minWidth, maxWidth) : 0;
    },
  });
}

type PanelWidths = {
  docked: ReturnType<typeof usePanelWidth>;
  floating: ReturnType<typeof usePanelWidth>;
};

const PanelContext = createContext<PanelWidths | null>(null);

export function RightPanelProvider({ children }: { children: ReactNode }) {
  const docked = usePanelWidth(false);
  const floating = usePanelWidth(true);
  return <PanelContext value={{ docked, floating }}>{children}</PanelContext>;
}

function usePanelLayout(expanded: boolean) {
  const widths = useContext(PanelContext);
  const { resizeSidebar, sidebarWidth } = (expanded ? widths?.floating : widths?.docked) ?? {};
  return {
    resizer: resizeSidebar && (
      <div aria-hidden className="sidebar-resizer" onPointerDown={resizeSidebar} />
    ),
    style: sidebarWidth ? ({ '--panel-width': sidebarWidth + 'px' } as CSSProperties) : undefined,
  };
}

export function RightPanel({
  children,
  className,
  title,
}: {
  children: ReactNode;
  className: string;
  title: string;
}) {
  const { resizer, style } = usePanelLayout(false);
  return (
    <aside aria-label={title} className={className} style={style}>
      {resizer}
      {children}
    </aside>
  );
}

export function Sheet({
  busy = false,
  children,
  close,
  expanded = false,
  footer,
  headerActions,
  kind = '',
  side = false,
  title,
}: {
  busy?: boolean;
  children: ReactNode;
  close: () => void;
  expanded?: boolean;
  footer?: ReactNode;
  headerActions?: ReactNode;
  kind?: string;
  side?: boolean;
  title: string;
}) {
  const { resizer, style } = usePanelLayout(expanded);
  useEffect(() => {
    if (!side || busy) {
      return;
    }

    const key = (event: KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        !event.defaultPrevented &&
        !document.querySelector('[aria-modal="true"],dialog[open]')
      ) {
        event.preventDefault();
        close();
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [side, busy, close]);

  const shared = {
    busy,
    headerActions,
    onOpenChange: (open: boolean) => {
      if (!open) {
        close();
      }
    },
    open: true,
    title,
  };
  // Both panel widths keep the review interactive while composing a response.
  return side ? (
    <SideSheet {...shared} className={'ib ib-sheet ib-side ' + kind} mode="docked" style={style}>
      {resizer}
      {children}
      {footer && <footer className="ib-row">{footer}</footer>}
    </SideSheet>
  ) : (
    <Dialog {...shared} className={'ib ib-sheet ' + kind} footer={footer}>
      {children}
    </Dialog>
  );
}
