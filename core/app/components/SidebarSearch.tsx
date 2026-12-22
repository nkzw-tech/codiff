import { SortAscendingIcon } from '@phosphor-icons/react/SortAscending';
import { useId, useRef, type ComponentProps } from 'react';
import { getShortcutLabel } from '../../config/keymap.ts';
import type { CodiffKeymap } from '../../config/types.ts';
import { Button } from './Button.tsx';

export function SidebarSearch({
  keymap,
  onSort,
  productionFirst,
  ...props
}: ComponentProps<'input'> & {
  keymap: CodiffKeymap;
  onSort?: (productionFirst: boolean) => void;
  productionFirst?: boolean;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  return (
    <div className="sidebar-search-row">
      <div className="sidebar-search-field">
        <input {...props} className="sidebar-search" spellCheck={false} type="search" />
        <kbd>{getShortcutLabel(keymap, 'fileFilter').replaceAll('+', '')}</kbd>
      </div>
      {onSort && (
        <>
          <Button
            aria-label="File order"
            className="file-order-toggle"
            popoverTarget={id}
            size="icon"
            title="File order"
          >
            <SortAscendingIcon size={16} />
          </Button>
          <div className="ib file-order-menu" id={id} popover="auto" ref={menu}>
            {[true, false].map((value) => (
              <button
                aria-pressed={productionFirst === value}
                className="ib-nav"
                key={String(value)}
                onClick={() => {
                  menu.current?.hidePopover();
                  if (productionFirst !== value) {
                    onSort(value);
                  }
                }}
                type="button"
              >
                {value ? 'Production first' : 'Path'}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
