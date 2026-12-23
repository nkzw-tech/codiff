import { BackspaceIcon } from '@phosphor-icons/react/Backspace';
import { CheckIcon } from '@phosphor-icons/react/Check';
import { PencilSimpleIcon } from '@phosphor-icons/react/PencilSimple';
import { XIcon } from '@phosphor-icons/react/X';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { formatActiveModifiers, formatShortcut, recordKeyCombo } from '../../config/keymap.ts';
import type { KeyComboBinding } from '../../config/types.ts';
import { Button } from './Button.tsx';

function Keycaps({ value }: { value: KeyComboBinding }) {
  const combos = [value].flat().filter(Boolean);
  if (!combos.length) {
    return <span className="ib-sub">Unassigned</span>;
  }
  return (
    <>
      {combos.map((combo, index) => (
        <span className="ib-key-combo" key={index}>
          {index > 0 && <span className="ib-sub">or</span>}
          {combo.split('+').map((part, position) => (
            <kbd key={position}>{formatShortcut(part)}</kbd>
          ))}
        </span>
      ))}
    </>
  );
}

export function ShortcutRecorder({
  label,
  onCommit,
  value,
}: {
  label: string;
  onCommit: (value: string) => void;
  value: KeyComboBinding;
}) {
  const id = useId();
  const [mode, setMode] = useState<'record' | 'type' | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [modifiers, setModifiers] = useState('');
  const previewValue = modifiers || draft;
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const preview = useRef<HTMLSpanElement>(null);
  const restoreFocus = useRef(false);

  useLayoutEffect(() => {
    if (mode === 'record') {
      preview.current?.focus();
    } else if (mode === 'type') {
      input.current?.focus();
      input.current?.select();
    } else if (restoreFocus.current) {
      restoreFocus.current = false;
      trigger.current?.focus({ preventScroll: true });
    }
  }, [mode]);

  const start = (next: 'record' | 'type') => {
    setDraft(next === 'type' ? [value].flat().join(', ') : null);
    setModifiers('');
    setMode(next);
  };

  const finish = (apply: boolean) => {
    restoreFocus.current = true;
    setMode(null);
    if (apply && draft != null) {
      onCommit(draft);
    }
  };

  return (
    <div className="ib-row ib-setting ib-shortcut-row">
      <label htmlFor={id}>{label}</label>
      {mode ? (
        <div
          className="ib-shortcut-field"
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) {
              setMode(null);
            }
          }}
          onKeyDown={(event) => {
            const unmodified = !event.altKey && !event.ctrlKey && !event.metaKey;
            if (unmodified && !event.shiftKey && event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              finish(false);
              return;
            }
            if (
              event.target === input.current &&
              event.key === 'Enter' &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              finish(true);
              return;
            }
            if (event.target !== preview.current || (unmodified && event.key === 'Tab')) {
              return;
            }
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) {
              const combo = recordKeyCombo(event);
              if (combo) {
                setDraft(combo);
              }
              setModifiers(combo ? '' : formatActiveModifiers(event));
            }
          }}
        >
          {mode === 'type' ? (
            <input
              id={id}
              onChange={(event) => setDraft(event.target.value)}
              ref={input}
              spellCheck={false}
              value={draft ?? ''}
            />
          ) : (
            <span
              aria-label={`Recording shortcut for ${label}`}
              aria-live="polite"
              className="ib-shortcut-preview"
              id={id}
              onBlur={() => setModifiers('')}
              onKeyUp={(event) => {
                // Once a chord is complete, releasing its keys must not restart the preview.
                if (modifiers) {
                  setModifiers(formatActiveModifiers(event));
                }
              }}
              ref={preview}
              role="status"
              tabIndex={0}
            >
              {previewValue == null ? 'Press keys…' : <Keycaps value={previewValue} />}
            </span>
          )}
          <span className="ib-shortcut-actions" onMouseDown={(event) => event.preventDefault()}>
            <Button
              aria-label="Clear shortcut"
              onClick={() => {
                setDraft('');
                setModifiers('');
                (preview.current ?? input.current)?.focus();
              }}
              size="icon"
              title="Clear shortcut"
              variant="ghost"
            >
              <BackspaceIcon size={15} weight="bold" />
            </Button>
            <Button
              aria-label="Cancel recording"
              onClick={() => finish(false)}
              size="icon"
              title="Cancel"
              variant="ghost"
            >
              <XIcon size={15} weight="bold" />
            </Button>
            <Button
              aria-label="Confirm shortcut"
              className="ib-shortcut-apply"
              disabled={draft == null}
              onClick={() => finish(true)}
              size="icon"
              title="Apply"
              variant="ghost"
            >
              <CheckIcon size={15} weight="bold" />
            </Button>
          </span>
        </div>
      ) : (
        <div className="ib-shortcut-display">
          <Button
            aria-label={`Type shortcut for ${label}`}
            className="ib-shortcut-type"
            onClick={() => start('type')}
            size="icon"
            title="Type shortcut"
            variant="ghost"
          >
            <PencilSimpleIcon size={15} weight="bold" />
          </Button>
          <button
            aria-describedby={id + '-keys'}
            aria-label={`Record shortcut for ${label}`}
            className="ib-shortcut-binding"
            id={id}
            onClick={() => start('record')}
            ref={trigger}
            title="Record shortcut"
            type="button"
          >
            <span id={id + '-keys'}>
              <Keycaps value={value} />
            </span>
          </button>
        </div>
      )}
    </div>
  );
}
