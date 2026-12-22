import { CaretDownIcon } from '@phosphor-icons/react/CaretDown';
import type { ReactNode } from 'react';

export function Select({
  children,
  className,
  label,
  onChange,
  value,
}: {
  children: ReactNode;
  className?: string;
  label?: string;
  onChange: (value: string) => void;
  value: string;
}) {
  return (
    <span className={className ? 'codiff-select ' + className : 'codiff-select'}>
      <select
        aria-label={label}
        onChange={(event) => onChange(event.currentTarget.value)}
        value={value}
      >
        {children}
      </select>
      <CaretDownIcon aria-hidden size={12} weight="bold" />
    </span>
  );
}
