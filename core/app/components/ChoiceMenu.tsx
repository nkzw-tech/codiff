import { Button, DropdownMenu, type DropdownMenuProps } from '@nkzw/design';
import { CaretDownIcon } from '@phosphor-icons/react/CaretDown';
import type { ReactNode } from 'react';

type ChoiceMenuProps<T extends string> = Pick<
  DropdownMenuProps<T>,
  'align' | 'items' | 'label' | 'side'
> & {
  className?: string;
  icon?: ReactNode;
  onChange: (value: T) => void;
  title?: string;
  value: T;
};

export function ChoiceMenu<T extends string>({
  className,
  icon,
  title,
  ...menu
}: ChoiceMenuProps<T>) {
  const current = menu.items.find((item) => item.value === menu.value);
  const text = current?.label ?? menu.label;
  return (
    <DropdownMenu
      {...menu}
      trigger={
        <Button
          aria-label={`${menu.label}: ${text}`}
          className={className ? 'choice-menu ' + className : 'choice-menu'}
          size="small"
          title={title ?? current?.title}
          variant="quiet"
        >
          {icon}
          <span>{text}</span>
          <CaretDownIcon aria-hidden size={12} weight="bold" />
        </Button>
      }
    />
  );
}
