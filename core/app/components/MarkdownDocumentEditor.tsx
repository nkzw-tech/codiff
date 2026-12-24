import { Button } from '@nkzw/design';
import {
  forwardRef,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import type { CodiffMarkdownDocument } from '../../types.ts';
import { MarkdownEditor, type MarkdownEditorProps } from './MarkdownEditor.tsx';

export type MarkdownDocumentEditorHandle = { flush: () => Promise<boolean> };

const editorText = (content: string) => content.replace(/\r?\n$/, '');

class MarkdownSaveSession {
  document: CodiffMarkdownDocument;
  latest: string;
  conflict: CodiffMarkdownDocument | null = null;
  inFlight: Promise<boolean> | null = null;
  saving: string | null = null;
  timer: ReturnType<typeof setTimeout> | undefined;
  deadline: ReturnType<typeof setTimeout> | undefined;

  constructor(document: CodiffMarkdownDocument) {
    this.document = document;
    this.latest = editorText(document.content);
  }

  clearTimers() {
    clearTimeout(this.timer);
    clearTimeout(this.deadline);
    this.timer = undefined;
    this.deadline = undefined;
  }

  isKnown(content: string) {
    return (
      content === this.latest ||
      content === this.saving ||
      content === editorText(this.document.content)
    );
  }

  isDirty() {
    return this.inFlight || this.latest !== editorText(this.document.content);
  }
}

type Props = Pick<
  MarkdownEditorProps,
  'autoFocus' | 'className' | 'onHeightChange' | 'readOnly'
> & {
  document: CodiffMarkdownDocument;
};

export const MarkdownDocumentEditor = forwardRef<MarkdownDocumentEditorHandle, Props>(
  function MarkdownDocumentEditor({ document: initialDocument, ...editorProps }, forwardedRef) {
    const sessionRef = useRef(new MarkdownSaveSession(initialDocument));
    const [value, setValue] = useState(() => editorText(initialDocument.content));
    const [conflict, setConflict] = useState<CodiffMarkdownDocument | null>(null);
    const [error, setError] = useState<string | null>(null);

    const showConflict = (document: CodiffMarkdownDocument) => {
      const session = sessionRef.current;
      session.clearTimers();
      session.conflict = document;
      setConflict(document);
    };
    const accept = (document: CodiffMarkdownDocument) => {
      sessionRef.current.document = document;
    };

    const flush = async () => {
      const session = sessionRef.current;
      session.clearTimers();
      while (!session.conflict && session.isDirty()) {
        if (!session.inFlight) {
          const base = session.document;
          const pending = session.latest;
          session.saving = pending;
          setError(null);
          session.inFlight = window.codiff
            .saveMarkdownDocument({
              baseVersion: base.version,
              content: `${pending}\n`,
              kind: base.kind,
              path: base.path,
            })
            .then(({ document, status }) => {
              if (session.conflict) {
                return false;
              }
              if (status === 'conflict' && !session.isKnown(editorText(document.content))) {
                showConflict(document);
                return false;
              }
              if (base.version === session.document.version) {
                accept(document);
              }
              return true;
            })
            .catch((error_: unknown) => {
              setError(error_ instanceof Error ? error_.message : 'Could not save Markdown.');
              return false;
            })
            .finally(() => {
              session.inFlight = null;
              session.saving = null;
            });
        }
        if (!(await session.inFlight)) {
          return false;
        }
      }
      return session.conflict === null;
    };
    const onExternalChange = useEffectEvent((document: CodiffMarkdownDocument) => {
      const session = sessionRef.current;
      if (document.version === session.document.version && !session.conflict) {
        return;
      }
      const content = editorText(document.content);
      if (session.isKnown(content)) {
        session.conflict = null;
        setConflict(null);
        accept(document);
        if (session.isDirty()) {
          void flush();
        }
      } else if (session.isDirty() || session.conflict) {
        showConflict(document);
      } else {
        session.latest = content;
        setValue(content);
        accept(document);
      }
    });
    const flushLifecycle = useEffectEvent(() => {
      if (sessionRef.current.isDirty()) {
        void flush();
      }
    });

    useImperativeHandle(forwardedRef, () => ({
      flush,
    }));

    useEffect(() => {
      const unsubscribe = window.codiff.onMarkdownDocumentChanged((change) => {
        if (change.id === initialDocument.id && !change.deleted) {
          onExternalChange(change.document);
        }
      });
      const onPageHide = () => flushLifecycle();
      const onVisibilityChange = () => {
        if (document.visibilityState === 'hidden') {
          flushLifecycle();
        }
      };
      const onBeforeUnload = (event: BeforeUnloadEvent) => {
        if (sessionRef.current.isDirty()) {
          flushLifecycle();
          event.preventDefault();
          event.returnValue = '';
        }
      };
      document.addEventListener('visibilitychange', onVisibilityChange);
      window.addEventListener('pagehide', onPageHide);
      window.addEventListener('beforeunload', onBeforeUnload);
      return () => {
        unsubscribe();
        document.removeEventListener('visibilitychange', onVisibilityChange);
        window.removeEventListener('pagehide', onPageHide);
        window.removeEventListener('beforeunload', onBeforeUnload);
        flushLifecycle();
      };
    }, [initialDocument.id]);

    return (
      <>
        {conflict ? (
          <div className="codiff-markdown-editor-message error" role="alert">
            The file on disk changed while you were editing.
            <Button
              onClick={() => {
                const session = sessionRef.current;
                session.conflict = null;
                setConflict(null);
                session.latest = editorText(conflict.content);
                setValue(session.latest);
                accept(conflict);
              }}
              size="small"
              type="button"
            >
              Use disk version
            </Button>
            <Button
              onClick={() => {
                sessionRef.current.conflict = null;
                setConflict(null);
                accept(conflict);
                void flush();
              }}
              size="small"
              type="button"
            >
              Keep my version
            </Button>
          </div>
        ) : null}
        {error ? (
          <div className="codiff-markdown-editor-message error" role="alert">
            {error}{' '}
            <Button onClick={() => void flush()} size="small" type="button">
              Retry
            </Button>
          </div>
        ) : null}
        <MarkdownEditor
          {...editorProps}
          ariaLabel={`Edit ${initialDocument.path}`}
          onBlur={() => void flush()}
          onChange={(content) => {
            const session = sessionRef.current;
            session.latest = content;
            setValue(content);
            if (!session.conflict) {
              clearTimeout(session.timer);
              const save = () => void flush();
              session.timer = setTimeout(save, 50);
              session.deadline ??= setTimeout(save, 250);
            }
          }}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
              event.preventDefault();
              event.stopPropagation();
              void flush();
            }
          }}
          value={value}
        />
      </>
    );
  },
);

export const RepositoryMarkdownEditor = forwardRef<
  MarkdownDocumentEditorHandle,
  {
    onHeightChange?: (height: number) => void;
    path: string;
  }
>(function RepositoryMarkdownEditor({ onHeightChange, path }, forwardedRef) {
  const [loadState, setLoadState] = useState<{
    document?: CodiffMarkdownDocument;
    error?: string;
    path: string;
  } | null>(null);

  useEffect(() => {
    let canceled = false;
    void window.codiff
      .getMarkdownDocument({ kind: 'repository', path })
      .then((nextDocument) => {
        if (!canceled) {
          setLoadState({ document: nextDocument, path });
        }
      })
      .catch((loadError: unknown) => {
        if (!canceled) {
          setLoadState({
            error: loadError instanceof Error ? loadError.message : String(loadError),
            path,
          });
        }
      });
    return () => {
      canceled = true;
    };
  }, [path]);

  const currentLoadState = loadState?.path === path ? loadState : null;
  if (currentLoadState?.error) {
    return (
      <div className="codiff-markdown-editor-message error" role="alert">
        {currentLoadState.error}
      </div>
    );
  }

  return currentLoadState?.document ? (
    <MarkdownDocumentEditor
      className="codiff-markdown-document-editor"
      document={currentLoadState.document}
      key={currentLoadState.document.id}
      onHeightChange={onHeightChange}
      ref={forwardedRef}
    />
  ) : (
    <div className="codiff-markdown-editor-message">Loading…</div>
  );
});
