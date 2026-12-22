import { XIcon } from '@phosphor-icons/react/X';
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { clampSidebarWidth } from '../../lib/sidebar-width.ts';
import { useResizableSidebar } from '../hooks/useResizableSidebar.ts';
import { Button } from './Button.tsx';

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

export function RightPanel({
  children,
  className,
  expanded = false,
  title,
}: {
  children: ReactNode;
  className: string;
  expanded?: boolean;
  title: string;
}) {
  const widths = useContext(PanelContext);
  const { resizeSidebar, sidebarWidth } = (expanded ? widths?.floating : widths?.docked) ?? {};
  return (
    <aside
      aria-label={title}
      className={className}
      style={sidebarWidth ? ({ '--panel-width': sidebarWidth + 'px' } as CSSProperties) : undefined}
    >
      {resizeSidebar && (
        <div aria-hidden className="sidebar-resizer" onPointerDown={resizeSidebar} />
      )}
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
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (side || !dialog) {
      return;
    }
    dialog.showModal();
    return () => dialog.close();
  }, [side]);
  useEffect(() => {
    if (!side || busy) {
      return;
    }
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [side, busy, close]);
  const content = (
    <>
      <header className="ib-row">
        <strong>{title}</strong>
        <span className="ib-sp" />
        {headerActions}
        <Button aria-label="Close" disabled={busy} onClick={close} size="icon" variant="ghost">
          <XIcon size={16} />
        </Button>
      </header>
      {children}
      {footer && <footer className="ib-row">{footer}</footer>}
    </>
  );
  return side ? (
    <RightPanel className={'ib ib-sheet ib-side ' + kind} expanded={expanded} title={title}>
      {content}
    </RightPanel>
  ) : (
    <dialog
      aria-label={title}
      className={'ib ib-sheet ' + kind}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) {
          close();
        }
      }}
      onClick={(e) => {
        if (!busy && e.target === e.currentTarget) {
          const r = e.currentTarget.getBoundingClientRect();
          if (
            e.clientX < r.left ||
            e.clientX > r.right ||
            e.clientY < r.top ||
            e.clientY > r.bottom
          ) {
            close();
          }
        }
      }}
      ref={ref}
    >
      {content}
    </dialog>
  );
}
