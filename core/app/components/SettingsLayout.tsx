import { CommandIcon } from '@phosphor-icons/react/Command';
import { GitDiffIcon } from '@phosphor-icons/react/GitDiff';
import { MoonIcon } from '@phosphor-icons/react/Moon';
import { useState, type ReactNode } from 'react';
import type { CodiffSettings } from '../../config/types.ts';
import type { ReviewPreferences } from '../../types.ts';
import { CODE_FONT_SIZE_MAX, CODE_FONT_SIZE_MIN } from '../hooks/useDocumentAppearance.ts';
import { Select } from './Select.tsx';
import { Sheet } from './Sheet.tsx';

export const appearanceCategory = ['appearance', 'Appearance', MoonIcon] as const;
export const diffsCategory = ['diffs', 'Diffs', GitDiffIcon] as const;
export const shortcutsCategory = ['shortcuts', 'Shortcuts', CommandIcon] as const;

export function SettingsLayout<Section extends string>({
  actions,
  busy,
  categories,
  children,
  close,
  customPage,
  notice,
  onBlur,
  onSelect,
  pageKey,
  section,
}: {
  actions?: ReactNode;
  busy?: boolean;
  categories: ReadonlyArray<readonly [Section, string, typeof MoonIcon]>;
  children: ReactNode;
  close: () => void;
  customPage?: ReactNode;
  notice?: ReactNode;
  onBlur?: () => void;
  onSelect: (section: Section) => void;
  pageKey?: string;
  section: Section;
}) {
  return (
    <Sheet busy={busy} close={close} kind="ib-settings" title="Settings">
      <div className="ib-settings-grid" inert={busy} onBlur={onBlur}>
        <nav aria-label="Settings">
          {categories.map(([id, name, Icon]) => (
            <button
              aria-current={section === id}
              className="ib-nav"
              key={id}
              onClick={() => onSelect(id)}
              type="button"
            >
              <Icon />
              {name}
            </button>
          ))}
        </nav>
        <div className="ib-settings-page" key={pageKey ?? section}>
          {!customPage && (
            <div className="ib-row ib-settings-heading">
              <strong className="ib-sp">{categories.find(([id]) => section === id)?.[1]}</strong>
              {actions}
            </div>
          )}
          <div className="ib-pad">{customPage || children}</div>
        </div>
      </div>
      {notice}
    </Sheet>
  );
}

export function Toggle({
  label,
  set,
  value,
}: {
  label: string;
  set: (on: boolean) => void;
  value: boolean;
}) {
  return (
    <button
      aria-checked={value}
      className="ib-row ib-setting ib-switch"
      onClick={() => set(!value)}
      role="switch"
      type="button"
    >
      {label}
      <span className="ib-sp" />
      <span className="ib-knob" />
    </button>
  );
}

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
    <label className="ib-row ib-setting">
      {label}
      <Select onChange={(value) => set(value as T)} value={value}>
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
    </label>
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
      <label className="ib-row ib-setting">
        Code font
        <input
          onChange={(e) => input('codeFontFamily', e.target.value)}
          placeholder="Fira Code"
          spellCheck={false}
          value={preferences.codeFontFamily}
        />
      </label>
      <label className="ib-row ib-setting">
        Font size
        <input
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
      </label>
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
      <Toggle
        label="Wrap long lines"
        set={(value) => set('wordWrap', value)}
        value={preferences.wordWrap}
      />
      <Toggle
        label="Production first"
        set={(value) => set('productionFirst', value)}
        value={preferences.productionFirst ?? true}
      />
      <Toggle
        label="Show whitespace"
        set={(value) => set('showWhitespace', value)}
        value={preferences.showWhitespace}
      />
      {children}
    </>
  );
}
