import { BackspaceIcon } from '@phosphor-icons/react/Backspace';
import { PlayIcon } from '@phosphor-icons/react/Play';
import { StopIcon } from '@phosphor-icons/react/Stop';
import { XIcon } from '@phosphor-icons/react/X';
import { useEffect, useId, useState } from 'react';
import { formatActiveModifiers, recordKeyCombo } from '../../config/keymap.ts';

export function ShortcutRecorder({
  label,
  onChange,
  onCommit,
  onRecordingChange,
  recording,
  value,
}: {
  label: string;
  onChange: (value: string) => void;
  onCommit: (value: string) => void;
  onRecordingChange: (recording: boolean) => void;
  recording: boolean;
  value: string;
}) {
  const inputId = useId();
  const [focused, setFocused] = useState(false);
  const [draft, setDraft] = useState(value);
  const [heldModifiers, setHeldModifiers] = useState('');

  useEffect(() => {
    if (!recording) {
      return;
    }

    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (event.repeat) {
        return;
      }

      const combo = recordKeyCombo(event);
      if (combo) {
        setDraft(combo);
        setHeldModifiers('');
      } else {
        setHeldModifiers(formatActiveModifiers(event));
      }
    };

    const onKeyUp = (event: KeyboardEvent) => {
      setHeldModifiers(formatActiveModifiers(event));
    };

    const onBlur = () => {
      setHeldModifiers('');
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [recording]);

  const startRecording = () => {
    setDraft(value);
    setHeldModifiers('');
    setFocused(false);
    onRecordingChange(true);
  };

  const confirmRecording = () => {
    setHeldModifiers('');
    onRecordingChange(false);
    onCommit(draft);
  };

  const clearRecording = () => {
    setDraft('');
    setHeldModifiers('');
  };

  const cancelRecording = () => {
    setHeldModifiers('');
    onRecordingChange(false);
  };

  const previewText = heldModifiers ? `${heldModifiers}+…` : draft;

  return (
    <div className="ib-row ib-setting">
      <label htmlFor={inputId}>{label}</label>
      <div
        className={recording ? 'ib-shortcut-field recording' : 'ib-shortcut-field'}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) {
            setFocused(false);
          }
        }}
      >
        {recording ? (
          <>
            <span aria-hidden className="ib-rec-badge">
              <i />
              REC
            </span>
            <span
              aria-label={`Recording shortcut for ${label}`}
              aria-live="polite"
              className={previewText ? 'ib-shortcut-preview' : 'ib-shortcut-preview empty'}
              role="status"
            >
              {previewText || 'Press keys…'}
            </span>
            <span className="ib-shortcut-actions">
              <button
                aria-label="Confirm shortcut"
                className="ib-shortcut-action stop"
                onClick={confirmRecording}
                title="Stop and confirm shortcut"
                type="button"
              >
                <StopIcon aria-hidden size={12} weight="fill" />
              </button>
              <button
                aria-label="Clear shortcut"
                className="ib-shortcut-action"
                onClick={clearRecording}
                title="Clear shortcut"
                type="button"
              >
                <BackspaceIcon aria-hidden size={15} />
              </button>
              <button
                aria-label="Cancel recording"
                className="ib-shortcut-action"
                onClick={cancelRecording}
                title="Cancel recording"
                type="button"
              >
                <XIcon aria-hidden size={14} />
              </button>
            </span>
          </>
        ) : (
          <>
            <input
              id={inputId}
              onChange={(event) => onChange(event.target.value)}
              onFocus={() => setFocused(true)}
              spellCheck={false}
              value={value}
            />
            {focused && (
              <button
                aria-label={`Record shortcut for ${label}`}
                className="ib-shortcut-action"
                onClick={startRecording}
                onMouseDown={(event) => event.preventDefault()}
                title="Record shortcut"
                type="button"
              >
                <PlayIcon aria-hidden size={12} weight="fill" />
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
