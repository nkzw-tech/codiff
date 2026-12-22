import { useCallback, useState, type FormEvent } from 'react';
import type { OpenReviewSourceKind } from '../../types.ts';
import { Button } from './Button.tsx';

const dialogCopy: Record<
  OpenReviewSourceKind,
  { label: string; placeholder: string; title: string }
> = {
  branch: {
    label: 'Branch name',
    placeholder: 'Branch name',
    title: 'Open Branch',
  },
  commit: {
    label: 'Commit',
    placeholder: 'HEAD~1 or a commit SHA',
    title: 'Open Commit',
  },
  'pull-request': {
    label: 'Pull request',
    placeholder: 'PR number or URL',
    title: 'Open PR',
  },
};

export function OpenReviewSourceDialog({
  kind,
  onClose,
  onOpen,
}: {
  kind: OpenReviewSourceKind;
  onClose: () => void;
  onOpen: (value: string) => Promise<void>;
}) {
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [value, setValue] = useState('');
  const copy = dialogCopy[kind];

  const handleSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const source = value.trim();
      if (!source) {
        setError(`Enter a ${copy.label.toLowerCase()}.`);
        return;
      }

      setError(null);
      setSubmitting(true);
      try {
        // The parent owns source loading so palette and native-menu requests use the same path.
        await onOpen(source);
        onClose();
      } catch (error) {
        setError(error instanceof Error ? error.message : `Could not open ${copy.title}.`);
      } finally {
        setSubmitting(false);
      }
    },
    [copy.label, copy.title, onClose, onOpen, value],
  );

  return (
    <div
      className="open-review-source-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !submitting) {
          onClose();
        }
      }}
    >
      <form
        aria-labelledby="open-review-source-title"
        aria-modal="true"
        className="open-review-source-dialog"
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !submitting) {
            event.preventDefault();
            onClose();
          }
        }}
        onSubmit={handleSubmit}
        role="dialog"
      >
        <div className="open-review-source-heading">
          <h2 id="open-review-source-title">{copy.title}</h2>
        </div>
        <div className="open-review-source-field">
          <input
            aria-describedby={error ? 'open-review-source-error' : undefined}
            aria-label={copy.label}
            autoFocus
            className="open-review-source-input"
            disabled={submitting}
            id="open-review-source-input"
            onChange={(event) => {
              setValue(event.currentTarget.value);
              setError(null);
            }}
            placeholder={copy.placeholder}
            spellCheck={false}
            type="text"
            value={value}
          />
          {error ? (
            <p className="open-review-source-error" id="open-review-source-error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
        <div className="open-review-source-actions">
          <Button disabled={submitting} onClick={onClose} type="button">
            Cancel
          </Button>
          <Button disabled={submitting} type="submit">
            Open
          </Button>
        </div>
      </form>
    </div>
  );
}
