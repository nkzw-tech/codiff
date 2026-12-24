import { Button, DropdownMenu, SearchField, type SearchFieldProps } from '@nkzw/design';
import { SortAscendingIcon } from '@phosphor-icons/react/SortAscending';
import { getShortcutLabel } from '../../config/keymap.ts';
import type { CodiffKeymap } from '../../config/types.ts';

export function SidebarSearch({
  keymap,
  onSort,
  productionFirst,
  ...props
}: SearchFieldProps & {
  keymap: CodiffKeymap;
  onSort?: (productionFirst: boolean) => void;
  productionFirst?: boolean;
}) {
  return (
    <div className="sidebar-search-row">
      <div className="sidebar-search-field">
        <SearchField {...props} className="sidebar-search" icon={false} />
        <kbd>{getShortcutLabel(keymap, 'fileFilter', '')}</kbd>
      </div>
      {onSort && (
        <DropdownMenu
          action={(value) => onSort(value === 'production')}
          align="end"
          className="file-order-menu"
          items={[
            { label: 'Production first', value: 'production' },
            { label: 'Path', value: 'path' },
          ]}
          label="File order"
          trigger={
            <Button
              aria-label="File order"
              className="file-order-toggle"
              icon={<SortAscendingIcon size={16} />}
              iconOnly
              title="File order"
            />
          }
          value={productionFirst ? 'production' : 'path'}
        />
      )}
    </div>
  );
}
