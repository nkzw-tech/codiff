import { Button, DropdownMenu, type DropdownMenuProps } from '@nkzw/design';
import { CaretDownIcon } from '@phosphor-icons/react/CaretDown';
import { useLayoutEffect, useRef, type ReactNode } from 'react';

type ChoiceMenuProps<T extends string> = Pick<
  DropdownMenuProps<T>,
  'action' | 'align' | 'items' | 'label' | 'side'
> & {
  className?: string;
  icon?: ReactNode;
  title?: string;
  value: T;
};

export function ChoiceMenu<T extends string>({
  className,
  icon,
  title,
  ...menu
}: ChoiceMenuProps<T>) {
  const trigger = useRef<HTMLButtonElement>(null);
  const selecting = useRef(false);
  // Apollo can temporarily disable the trigger while committing a menu action.
  useLayoutEffect(() => {
    if (selecting.current && document.activeElement === document.body) {
      trigger.current?.focus({ preventScroll: true });
    }
    selecting.current = false;
  }, [menu.value]);

  const current = menu.items.find((item) => item.value === menu.value);
  const text = current?.label ?? menu.label;
  return (
    <DropdownMenu
      {...menu}
      action={(value) => {
        selecting.current = true;
        return menu.action(value);
      }}
      trigger={
        <Button
          aria-label={`${menu.label}: ${text}`}
          className={className ? 'choice-menu ' + className : 'choice-menu'}
          ref={trigger}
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
