import { Node } from '@tiptap/core';
import { Slice } from '@tiptap/pm/model';
import { Selection } from '@tiptap/pm/state';
import {
  EditorContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  useEditor,
  type NodeViewProps,
} from '@tiptap/react';
import {
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type Ref,
} from 'react';
import {
  MarkdownImage,
  markdownExtensions,
  parseEditorMarkdown,
  serializeEditorMarkdown,
} from '../../lib/editor-markdown.ts';
import { MarkdownImageSourceContext } from '../../lib/markdownImageSource.ts';
import { MermaidNodeView } from './MermaidCodeBlock.tsx';

type FocusOptions = { defaultSelection?: 'rootStart' | 'rootEnd'; preventScroll?: boolean };
export type MarkdownEditorHandle = {
  focus: (options?: FocusOptions) => void;
};

export type MarkdownEditorProps = {
  ariaLabel?: string;
  autoFocus?: boolean;
  className?: string;
  contentClassName?: string;
  density?: 'compact' | 'document';
  onBlur?: (event: FocusEvent<HTMLDivElement>) => void;
  onChange?: (markdown: string) => void;
  onFocus?: (event: FocusEvent<HTMLDivElement>) => void;
  onHeightChange?: (height: number) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
  onUploadAsset?: (file: File) => Promise<string> | string;
  placeholder?: string;
  readOnly?: boolean;
  ref?: Ref<MarkdownEditorHandle>;
  renderDiagrams?: boolean;
  spellCheck?: boolean;
  suppressHtmlProcessing?: boolean;
  value?: string;
  variant?: 'embedded' | 'plain';
};

const MermaidDiagram = Node.create({
  addAttributes: () => ({ code: { default: '' } }),
  addNodeView: () => ReactNodeViewRenderer(MermaidNodeView),
  atom: true,
  group: 'block',
  name: 'mermaidDiagram',
  renderHTML: ({ node }) => ['pre', {}, ['code', {}, node.attrs.code]],
});

const safeImage = (source: string) => {
  const url = URL.parse(source, 'https://example.invalid');
  return (
    url?.protocol === 'https:' ||
    url?.protocol === 'http:' ||
    url?.protocol === 'blob:' ||
    (url?.protocol === 'data:' && /^data:image\//i.test(source))
  );
};

function MarkdownImageView({ node }: NodeViewProps) {
  const resolveSource = useContext(MarkdownImageSourceContext);
  const { alt, height, src, title, width } = node.attrs;
  const source = typeof src === 'string' ? (resolveSource?.(src) ?? src) : '';
  const url = source && safeImage(source) ? source : undefined;
  const video =
    url && /\.(?:mp4|webm|mov|ogv)$/i.test(URL.parse(url, 'https://example.invalid')!.pathname);
  return (
    <NodeViewWrapper as="span">
      {video ? (
        <video
          aria-label={alt || undefined}
          controls
          height={height}
          preload="metadata"
          src={url}
          title={title}
          width={width}
        />
      ) : (
        <img alt={alt ?? ''} height={height} src={url} title={title} width={width} />
      )}
    </NodeViewWrapper>
  );
}

const ResolvedMarkdownImage = MarkdownImage.extend({
  addNodeView: () => ReactNodeViewRenderer(MarkdownImageView, { as: 'span' }),
});

export function MarkdownEditor({
  ariaLabel,
  autoFocus,
  className,
  contentClassName,
  density = 'document',
  onBlur,
  onChange,
  onFocus,
  onHeightChange,
  onKeyDown,
  onUploadAsset,
  placeholder,
  readOnly = false,
  ref,
  renderDiagrams = false,
  spellCheck = true,
  suppressHtmlProcessing = false,
  value = '',
  variant = 'plain',
}: MarkdownEditorProps) {
  const upload = useRef(onUploadAsset);
  const lastMarkdown = useRef(value);
  const diagrams = readOnly && renderDiagrams;
  const parseMode = useRef({ diagrams, suppressHtmlProcessing });
  const lastHeight = useRef<number | null>(null);
  const container = useRef<HTMLDivElement>(null);
  const [initial] = useState(() => parseEditorMarkdown(value, suppressHtmlProcessing, diagrams));
  const [empty, setEmpty] = useState(!value.trim());
  const [uploadError, setUploadError] = useState(false);

  useLayoutEffect(() => {
    upload.current = onUploadAsset;
  }, [onUploadAsset]);

  const editor = useEditor({
    content: initial,
    editable: !readOnly,
    editorProps: {
      attributes: {
        'aria-label': ariaLabel ?? 'Markdown',
        'aria-multiline': 'true',
        'aria-readonly': String(readOnly),
        class: ['codiff-markdown-content', contentClassName].filter(Boolean).join(' '),
        'data-placeholder': readOnly ? '' : (placeholder ?? ''),
        role: 'textbox',
        spellcheck: String(spellCheck && !readOnly),
      },
      handleDOMEvents: {
        click(_view, event) {
          const href = (event.target as Element | null)?.closest?.('a')?.getAttribute('href');
          if (href == null) {
            return false;
          }
          event.preventDefault();
          if ((readOnly || event.metaKey || event.ctrlKey) && /^https?:\/\//i.test(href)) {
            window.open(href, '_blank', 'noopener,noreferrer');
          }
          return true;
        },
      },
      handlePaste(view, event) {
        if (!view.editable) {
          return false;
        }
        const file = Array.from(event.clipboardData?.files ?? []).find((file) =>
          file.type.startsWith('image/'),
        );
        if (file && upload.current) {
          setUploadError(false);
          void Promise.resolve()
            .then(() => upload.current?.(file))
            .then((src) => {
              if (!view.isDestroyed && view.editable && src && safeImage(src)) {
                view.dispatch(
                  view.state.tr.replaceSelectionWith(view.state.schema.nodes.image.create({ src })),
                );
              }
            })
            .catch(() => setUploadError(true));
          return true;
        }
        const text = event.clipboardData?.getData('text/plain');
        if (
          text &&
          !event.clipboardData?.getData('text/html') &&
          !view.state.selection.$from.parent.type.spec.code &&
          /(?:^|\n)\s*(?:#{1,6} |[-+*>] |\d+\. |```)|\[[^\]]+\]\([^)]+\)|\*\*[^*]+\*\*/.test(text)
        ) {
          const content = view.state.schema.nodeFromJSON(parseEditorMarkdown(text));
          view.dispatch(view.state.tr.replaceSelection(Slice.maxOpen(content.content, false)));
          return true;
        }
        return false;
      },
    },
    extensions: [
      ...markdownExtensions.map((extension) =>
        extension.name === 'image' ? ResolvedMarkdownImage : extension,
      ),
      MermaidDiagram,
    ],
    onUpdate({ editor }) {
      const markdown = serializeEditorMarkdown(editor.getJSON());
      setEmpty(editor.isEmpty);
      if (markdown !== lastMarkdown.current) {
        lastMarkdown.current = markdown;
        onChange?.(markdown);
      }
    },
    shouldRerenderOnTransaction: false,
  });

  useLayoutEffect(() => {
    if (
      editor &&
      (value !== lastMarkdown.current ||
        diagrams !== parseMode.current.diagrams ||
        suppressHtmlProcessing !== parseMode.current.suppressHtmlProcessing)
    ) {
      lastMarkdown.current = value;
      parseMode.current = { diagrams, suppressHtmlProcessing };
      editor.commands.setContent(parseEditorMarkdown(value, suppressHtmlProcessing, diagrams), {
        emitUpdate: false,
      });
      setEmpty(editor.isEmpty);
    }
  }, [diagrams, editor, suppressHtmlProcessing, value]);
  useLayoutEffect(() => {
    editor?.setEditable(!readOnly, false);
  }, [editor, readOnly]);

  const focus = ({ defaultSelection, preventScroll = true }: FocusOptions = {}) => {
    if (!editor || editor.isDestroyed) {
      return;
    }
    const { state, view } = editor;
    if (defaultSelection) {
      const selection =
        defaultSelection === 'rootEnd' ? Selection.atEnd(state.doc) : Selection.atStart(state.doc);
      view.dispatch(state.tr.setSelection(selection));
    }
    view.focus();
    if (!preventScroll) {
      view.dispatch(view.state.tr.scrollIntoView());
    }
  };

  useImperativeHandle(ref, () => ({
    focus,
  }));

  useEffect(() => {
    if (editor && autoFocus && !editor.isDestroyed) {
      editor.view.focus();
    }
  }, [autoFocus, editor]);

  useLayoutEffect(() => {
    const element = container.current;
    if (!editor || !element || !onHeightChange) {
      return;
    }
    const measure = () => {
      const height = element.getBoundingClientRect().height;
      if (lastHeight.current !== height) {
        lastHeight.current = height;
        onHeightChange(height);
      }
    };
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(element);
    measure();
    return () => observer?.disconnect();
  }, [editor, onHeightChange, value]);

  return (
    <div
      className={`codiff-markdown-editor ${className ?? ''}`}
      data-density={density}
      data-empty={empty || undefined}
      data-variant={variant}
      onBlur={onBlur}
      onFocus={onFocus}
      onKeyDownCapture={onKeyDown}
      ref={container}
    >
      <EditorContent editor={editor} />
      {uploadError ? (
        <div className="review-comment-error" role="alert">
          Could not upload image.
        </div>
      ) : null}
    </div>
  );
}
