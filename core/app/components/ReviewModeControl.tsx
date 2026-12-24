import { TabList } from '@nkzw/design';
import type { ReactNode } from 'react';

export type ReviewModeItem<Mode extends string> = {
  ariaLabel?: string;
  icon: ReactNode;
  indicator?: ReactNode;
  label: string;
  title?: string;
  value: Mode;
};

export function ReviewModeControl<Mode extends string>({
  mode,
  modes,
  onModeChange,
}: {
  mode: Mode;
  modes: ReadonlyArray<ReviewModeItem<Mode>>;
  onModeChange: (mode: Mode) => void;
}) {
  return (
    <TabList
      className="review-mode-control"
      items={modes.map(({ ariaLabel, icon, indicator, label, title, value }) => ({
        ariaLabel: ariaLabel ?? label,
        label: (
          <>
            {icon}
            <span className="review-mode-label">{label}</span>
            {indicator}
          </>
        ),
        title: title ?? label,
        value,
      }))}
      label="Review mode"
      narrow
      onChange={onModeChange}
      onReselect={onModeChange}
      value={mode}
    />
  );
}
