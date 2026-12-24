import { Field, Select, Switch, TextField } from '@nkzw/design';
import { CommandIcon } from '@phosphor-icons/react/Command';
import { GitDiffIcon } from '@phosphor-icons/react/GitDiff';
import { MoonIcon } from '@phosphor-icons/react/Moon';
import { useState, type ReactNode } from 'react';
import type { CodiffSettings } from '../../config/types.ts';
import type { ReviewPreferences } from '../../types.ts';
import { CODE_FONT_SIZE_MAX, CODE_FONT_SIZE_MIN } from '../hooks/useDocumentAppearance.ts';
export const appearanceCategory = {
  icon: <MoonIcon />,
  label: 'Appearance',
  value: 'appearance',
} as const;
export const diffsCategory = { icon: <GitDiffIcon />, label: 'Diffs', value: 'diffs' } as const;
export const shortcutsCategory = {
  icon: <CommandIcon />,
  label: 'Shortcuts',
  value: 'shortcuts',
} as const;

export function SettingChoice<T extends string>({
  label,
  options,
  set,
  value,
}: {
  label: string;
  options: ReadonlyArray<T>;
  set: (value: T) => void;
  value: T;
}) {
  return (
    <Field label={label} layout="inline">
      {(control) => (
        <Select {...control} onChange={(value) => set(value as T)} value={value}>
          {options.map((o) => (
            <option key={o} value={o}>
              {o === 'app'
                ? 'Desktop app'
                : o === 'tui'
                  ? 'Terminal'
                  : o
                    ? o[0].toUpperCase() + o.slice(1)
                    : 'Ask on first launch'}
            </option>
          ))}
        </Select>
      )}
    </Field>
  );
}

type SettingsProps = {
  children?: ReactNode;
  preferences: ReviewPreferences;
  set: <K extends keyof ReviewPreferences>(key: K, value: CodiffSettings[K]) => void;
};

export function AppearanceSettings({
  children,
  set,
  input = set,
  preferences,
}: SettingsProps & {
  input?: SettingsProps['set'];
}) {
  const [editingSize, setEditingSize] = useState<string | null>(null);
  return (
    <>
      <SettingChoice
        label="Theme"
        options={['system', 'light', 'dark'] as const}
        set={(theme) => set('theme', theme)}
        value={preferences.theme}
      />
      <hr />
      {children}
      <Field label="Code font" layout="inline">
        {(control) => (
          <TextField
            {...control}
            onChange={(e) => input('codeFontFamily', e.target.value)}
            placeholder="Fira Code"
            spellCheck={false}
            value={preferences.codeFontFamily}
          />
        )}
      </Field>
      <Field label="Font size" layout="inline">
        {(control) => (
          <TextField
            {...control}
            max={CODE_FONT_SIZE_MAX}
            min={CODE_FONT_SIZE_MIN}
            onBlur={() => setEditingSize(null)}
            onChange={(e) => {
              if (e.target.value && e.target.validity.valid) {
                setEditingSize(null);
                input('codeFontSize', e.target.valueAsNumber);
              } else {
                setEditingSize(e.target.value);
              }
            }}
            type="number"
            value={editingSize ?? preferences.codeFontSize}
          />
        )}
      </Field>
    </>
  );
}

export function DiffSettings({ children, preferences, set }: SettingsProps) {
  return (
    <>
      <SettingChoice
        label="Diff layout"
        options={['split', 'unified'] as const}
        set={(style) => set('diffStyle', style)}
        value={preferences.diffStyle}
      />
      <SettingChoice
        label="Markdown"
        options={['preview', 'source'] as const}
        set={(mode) => set('renderMarkdownAs', mode)}
        value={preferences.renderMarkdownAs ?? 'preview'}
      />
      <hr />
      <Switch
        checked={preferences.wordWrap}
        label="Wrap long lines"
        onChange={(value) => set('wordWrap', value)}
      />
      <Switch
        checked={preferences.productionFirst ?? true}
        label="Production first"
        onChange={(value) => set('productionFirst', value)}
      />
      <Switch
        checked={preferences.showWhitespace}
        label="Show whitespace"
        onChange={(value) => set('showWhitespace', value)}
      />
      {children}
    </>
  );
}
