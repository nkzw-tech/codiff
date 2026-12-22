import { useCallback, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { clampSidebarWidth } from '../../lib/sidebar-width.ts';

type UseResizableSidebarOptions = {
  collapseThreshold?: number;
  maxWidth?: number;
  minContentWidth?: number;
  minWidth?: number;
  onCollapse?: () => void;
  onWidthCommit: (width: number) => void;
  position?: 'left' | 'right';
  readWidth: () => number;
};

export function useResizableSidebar({
  collapseThreshold,
  maxWidth: limit,
  minContentWidth = 0,
  minWidth,
  onCollapse,
  onWidthCommit,
  position = 'left',
  readWidth,
}: UseResizableSidebarOptions) {
  const [sidebarWidth, setSidebarWidth] = useState(readWidth);

  const resizeSidebar = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>, collapse = onCollapse) => {
      if (event.button !== 0) {
        return;
      }

      event.preventDefault();

      const handle = event.currentTarget;
      const shell = handle.parentElement;
      if (!shell) {
        return;
      }

      const shellRect = shell.getBoundingClientRect();
      const maxWidth =
        minContentWidth && shellRect.width
          ? Math.max(shellRect.width / 2, shellRect.width - minContentWidth)
          : Infinity;
      handle.setPointerCapture(event.pointerId);
      handle.classList.add('dragging');
      document.body.style.cursor = 'col-resize';
      let width = sidebarWidth;

      const cleanup = () => {
        handle.releasePointerCapture(event.pointerId);
        handle.removeEventListener('pointermove', handleMove);
        handle.removeEventListener('pointerup', handleEnd);
        handle.removeEventListener('pointercancel', handleEnd);
        handle.classList.remove('dragging');
        document.body.style.cursor = '';
      };

      const handleMove = (moveEvent: PointerEvent) => {
        const rawWidth =
          position === 'right'
            ? shellRect.right - moveEvent.clientX
            : moveEvent.clientX - shellRect.left;
        if (collapseThreshold != null && rawWidth < collapseThreshold) {
          cleanup();
          // Dragging through the minimum to collapse must not shrink the other pane.
          setSidebarWidth(sidebarWidth);
          collapse?.();
          return;
        }
        width = clampSidebarWidth(Math.min(rawWidth, maxWidth), minWidth, limit);
        setSidebarWidth(width);
      };

      const handleEnd = () => {
        cleanup();
        onWidthCommit(width);
      };

      handle.addEventListener('pointermove', handleMove);
      handle.addEventListener('pointerup', handleEnd);
      handle.addEventListener('pointercancel', handleEnd);
    },
    [
      collapseThreshold,
      minContentWidth,
      minWidth,
      limit,
      onCollapse,
      onWidthCommit,
      position,
      sidebarWidth,
    ],
  );

  // A narrow window can temporarily constrain the divider without overwriting the saved width.
  const track = minContentWidth
    ? `min(${sidebarWidth}px, max(50%, 100% - ${minContentWidth}px))`
    : `${sidebarWidth}px`;
  return { gridTemplateColumns: `${track} 0 minmax(0, 1fr)`, resizeSidebar, sidebarWidth };
}

export type ResizableSidebar = ReturnType<typeof useResizableSidebar>;
