import { Button, Dialog, Settings } from '@nkzw/design';
import { GearIcon } from '@phosphor-icons/react/Gear';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { defaultKeymap } from '../../config/defaults.ts';
import { matchesShortcut } from '../../config/keymap.ts';
import type { CodiffSettings } from '../../config/types.ts';
import { defaultReviewPreferences } from '../../defaults.ts';
import { isNativeInputTarget, isPrimaryModifier } from '../../lib/keyboard.ts';
import type { ReviewPreferences } from '../../types.ts';
import {
  CODE_FONT_SIZE_DEFAULT,
  normalizeCodeFontSizePreference,
} from '../hooks/useDocumentAppearance.ts';
import { ShortcutList } from './KeyboardShortcutsHelp.tsx';
import {
  AppearanceSettings,
  DiffSettings,
  appearanceCategory,
  diffsCategory,
  shortcutsCategory,
} from './ReviewPreferences.tsx';

const mobileReviewMediaQuery = '(max-width: 720px)';
export const onlineCodiffPreferencesKey = 'codiff:web-review-preferences:v1';

const legacyGitLabCodiffPreferencesKey = 'codiff:gitlab-review-preferences:v1';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isSafeCodeFontFamily = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '' && /^[\w\s,'"-]+$/.test(value);

const sanitizeReviewPreferences = (preferences: ReviewPreferences): ReviewPreferences => ({
  ...preferences,
  codeFontFamily: isSafeCodeFontFamily(preferences.codeFontFamily)
    ? preferences.codeFontFamily
    : defaultReviewPreferences.codeFontFamily,
});

const getInitialReviewPreferences = (
  snapshotPreferences: Partial<ReviewPreferences>,
): ReviewPreferences => ({
  ...defaultReviewPreferences,
  diffView: 'new',
  productionFirst: true,
  renderMarkdownAs: 'preview',
  ...snapshotPreferences,
  ...(typeof window !== 'undefined' && window.matchMedia(mobileReviewMediaQuery).matches
    ? { diffStyle: 'unified' as const }
    : {}),
});

const parseReviewPreferences = (
  rawPreferences: string,
  fallback: ReviewPreferences,
): ReviewPreferences => {
  try {
    const parsedPreferences = JSON.parse(rawPreferences) as unknown;
    if (!isRecord(parsedPreferences)) {
      return fallback;
    }
    return {
      codeFontFamily: isSafeCodeFontFamily(parsedPreferences.codeFontFamily)
        ? parsedPreferences.codeFontFamily
        : fallback.codeFontFamily,
      codeFontSize:
        typeof parsedPreferences.codeFontSize === 'number' ||
        (typeof parsedPreferences.codeFontSize === 'string' &&
          /^\d+$/.test(parsedPreferences.codeFontSize))
          ? normalizeCodeFontSizePreference(Number(parsedPreferences.codeFontSize))
          : fallback.codeFontSize,
      diffStyle:
        parsedPreferences.diffStyle === 'split' || parsedPreferences.diffStyle === 'unified'
          ? parsedPreferences.diffStyle
          : fallback.diffStyle,
      diffView:
        parsedPreferences.diffView === 'new' || parsedPreferences.diffView === 'classic'
          ? parsedPreferences.diffView
          : fallback.diffView,
      productionFirst:
        typeof parsedPreferences.productionFirst === 'boolean'
          ? parsedPreferences.productionFirst
          : fallback.productionFirst,
      renderMarkdownAs:
        parsedPreferences.renderMarkdownAs === 'preview' ||
        parsedPreferences.renderMarkdownAs === 'source'
          ? parsedPreferences.renderMarkdownAs
          : fallback.renderMarkdownAs,
      showWhitespace:
        typeof parsedPreferences.showWhitespace === 'boolean'
          ? parsedPreferences.showWhitespace
          : fallback.showWhitespace,
      theme:
        parsedPreferences.theme === 'dark' ||
        parsedPreferences.theme === 'light' ||
        parsedPreferences.theme === 'system'
          ? parsedPreferences.theme
          : fallback.theme,
      wordWrap:
        typeof parsedPreferences.wordWrap === 'boolean'
          ? parsedPreferences.wordWrap
          : fallback.wordWrap,
    };
  } catch {
    return fallback;
  }
};

const readReviewPreferences = (
  snapshotPreferences: Partial<ReviewPreferences>,
): ReviewPreferences => {
  const fallback = getInitialReviewPreferences(snapshotPreferences);
  try {
    const storedPreferences =
      localStorage.getItem(onlineCodiffPreferencesKey) ??
      localStorage.getItem(legacyGitLabCodiffPreferencesKey);
    return storedPreferences ? parseReviewPreferences(storedPreferences, fallback) : fallback;
  } catch {
    return fallback;
  }
};

const writeReviewPreferences = (preferences: ReviewPreferences) => {
  try {
    localStorage.setItem(
      onlineCodiffPreferencesKey,
      JSON.stringify(sanitizeReviewPreferences(preferences)),
    );
  } catch {
    // Ignore unavailable or full browser storage; preferences remain in memory.
  }
};

export const useOnlineCodiffPreferences = (
  snapshotPreferences: Partial<ReviewPreferences> = {},
) => {
  const [preferences, setPreferencesState] = useState(() =>
    readReviewPreferences(snapshotPreferences),
  );
  const preferencesRef = useRef(preferences);
  const setPreferences = useCallback<Dispatch<SetStateAction<ReviewPreferences>>>((update) => {
    const nextPreferences = typeof update === 'function' ? update(preferencesRef.current) : update;
    preferencesRef.current = nextPreferences;
    writeReviewPreferences(nextPreferences);
    setPreferencesState(nextPreferences);
  }, []);

  useEffect(() => {
    writeReviewPreferences(preferencesRef.current);
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        isNativeInputTarget(event.target) ||
        isNativeInputTarget(document.activeElement) ||
        document.querySelector('[aria-modal="true"],dialog[open]')
      ) {
        return;
      }
      if (matchesShortcut(event, defaultKeymap, 'toggleWordWrap')) {
        event.preventDefault();
        setPreferences((current) => ({ ...current, wordWrap: !current.wordWrap }));
        return;
      }
      if ((!event.metaKey && !event.ctrlKey) || event.altKey) {
        return;
      }

      const isIncrease =
        event.key === '+' ||
        event.key === '=' ||
        event.code === 'Equal' ||
        event.code === 'NumpadAdd';
      const isDecrease =
        event.key === '-' ||
        event.key === '_' ||
        event.code === 'Minus' ||
        event.code === 'NumpadSubtract';
      const isReset = event.key === '0' || event.code === 'Digit0' || event.code === 'Numpad0';

      if (!isIncrease && !isDecrease && !isReset) {
        return;
      }

      event.preventDefault();
      setPreferences((current) => ({
        ...current,
        codeFontSize: isReset
          ? CODE_FONT_SIZE_DEFAULT
          : normalizeCodeFontSizePreference(current.codeFontSize + (isIncrease ? 1 : -1)),
      }));
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [setPreferences]);

  return [preferences, setPreferences] as const;
};

const categories = [appearanceCategory, diffsCategory, shortcutsCategory] as const;
type Section = (typeof categories)[number]['value'];

export function SettingsButton({
  expanded = false,
  open,
}: {
  expanded?: boolean;
  open?: () => void;
}) {
  return (
    <Button
      aria-expanded={expanded}
      aria-haspopup="dialog"
      aria-label="Settings"
      disabled={!open}
      icon={<GearIcon aria-hidden size={17} />}
      iconOnly
      onClick={open}
      title="Settings"
      variant="quiet"
    />
  );
}

export function CodiffSettingsBar({
  preferences,
  setPreferences,
}: {
  preferences: ReviewPreferences;
  setPreferences: Dispatch<SetStateAction<ReviewPreferences>>;
}) {
  const [section, select] = useState<Section | null>(null);
  const set = <K extends keyof ReviewPreferences>(key: K, value: CodiffSettings[K]) =>
    setPreferences((current) => ({ ...current, [key]: value }));

  useEffect(() => {
    const openSettings = (event: KeyboardEvent) => {
      if (
        event.key !== ',' ||
        !isPrimaryModifier(event) ||
        event.altKey ||
        event.shiftKey ||
        event.defaultPrevented ||
        event.isComposing ||
        isNativeInputTarget(event.target) ||
        document.querySelector('[aria-modal="true"],dialog[open]')
      ) {
        return;
      }
      event.preventDefault();
      select('appearance');
    };
    window.addEventListener('keydown', openSettings);
    return () => window.removeEventListener('keydown', openSettings);
  }, []);

  return (
    <>
      <SettingsButton expanded={section !== null} open={() => select('appearance')} />
      {section && (
        <Dialog
          className="ib ib-sheet ib-settings"
          onOpenChange={(open) => {
            if (!open) {
              select(null);
            }
          }}
          open
          title="Settings"
        >
          <Settings<Section> onChange={select} sections={categories} value={section}>
            {section === 'appearance' && <AppearanceSettings preferences={preferences} set={set} />}
            {section === 'diffs' && <DiffSettings preferences={preferences} set={set} />}
            {section === 'shortcuts' && <ShortcutList keymap={defaultKeymap} web />}
          </Settings>
        </Dialog>
      )}
    </>
  );
}
