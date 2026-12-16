import { Extension, Node, type Editor } from '@tiptap/core';
import { Slice } from '@tiptap/pm/model';
import { Selection, type Transaction } from '@tiptap/pm/state';
import { Mapping } from '@tiptap/pm/transform';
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
import {
  anchorForBlock,
  annotationDecorations,
  annotationForSelection,
  annotationPlugin,
  annotationRect,
  blockForElement,
  commentBlocks,
  decorateAnnotations,
  labelForAnchor,
  mapAnnotation,
  resolveAnnotation,
  type MarkdownAnnotation,
  type MarkdownAnnotationAnchor,
  type MarkdownAnnotationLayout,
  type MarkdownCommentTarget,
} from '../../lib/markdown-annotations.ts';
import { MarkdownImageSourceContext } from '../../lib/markdownImageSource.ts';
import { MermaidNodeView } from './MermaidCodeBlock.tsx';

type FocusOptions = { defaultSelection?: 'rootStart' | 'rootEnd'; preventScroll?: boolean };
export type MarkdownEditorHandle = {
  createAnnotation: (
    id: string,
    target?: MarkdownCommentTarget | null,
  ) => MarkdownAnnotationAnchor | null;
  focus: (options?: FocusOptions) => void;
  focusAnnotation: (id: string) => void;
  getAnnotationAnchor: (id: string) => MarkdownAnnotationAnchor | null;
  removeAnnotation: (id: string) => void;
};

export type MarkdownEditorProps = {
  activeAnnotationId?: string | null;
  annotations?: ReadonlyArray<MarkdownAnnotation>;
  ariaLabel?: string;
  autoFocus?: boolean;
  className?: string;
  contentClassName?: string;
  density?: 'compact' | 'document';
  onAnnotationAnchorChange?: (id: string, anchor: MarkdownAnnotationAnchor | null) => void;
  onAnnotationLayoutChange?: (layouts: ReadonlyArray<MarkdownAnnotationLayout>) => void;
  onBlur?: (event: FocusEvent<HTMLDivElement>) => void;
  onChange?: (markdown: string) => void;
  onCommentTargetChange?: (target: MarkdownCommentTarget | null) => void;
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

const emptyAnnotations: ReadonlyArray<MarkdownAnnotation> = [];
const Annotations = Extension.create({
  addProseMirrorPlugins: () => [annotationPlugin()],
  name: 'codiffAnnotations',
});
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

function updateAnnotations(
  editor: Editor,
  annotations: ReadonlyArray<MarkdownAnnotation>,
  activeId?: string | null,
) {
  const { doc, tr } = editor.state;
  const decorations = decorateAnnotations(doc, commentBlocks(doc), annotations, activeId);
  editor.view.dispatch(
    tr.setMeta(annotationDecorations, decorations).setMeta('addToHistory', false),
  );
}

export function MarkdownEditor({
  activeAnnotationId,
  annotations = emptyAnnotations,
  ariaLabel,
  autoFocus,
  className,
  contentClassName,
  density = 'document',
  onAnnotationAnchorChange,
  onAnnotationLayoutChange,
  onBlur,
  onChange,
  onCommentTargetChange,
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
  const hover = useRef<Element | null>(null);
  const pending = useRef(new Map<string, MarkdownAnnotationAnchor>());
  const anchors = useRef(new Map<string, MarkdownAnnotationAnchor>());
  const layouts = useRef('');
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
      Annotations,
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
    createAnnotation(id, target) {
      if (!editor || !target) {
        return null;
      }
      pending.current.set(id, target.anchor);
      updateAnnotations(
        editor,
        [...annotations, { anchor: target.anchor, id }],
        activeAnnotationId,
      );
      return target.anchor;
    },
    focus,
    focusAnnotation(id) {
      if (!editor) {
        return;
      }
      const anchor = anchors.current.get(id) ?? pending.current.get(id);
      const target = anchor && resolveAnnotation(commentBlocks(editor.state.doc), anchor);
      const element = target
        ? (editor.view.nodeDOM(target.block.from) as HTMLElement | null)
        : null;
      element?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    },
    getAnnotationAnchor: (id) => anchors.current.get(id) ?? pending.current.get(id) ?? null,
    removeAnnotation(id) {
      pending.current.delete(id);
      anchors.current.delete(id);
      if (editor) {
        updateAnnotations(
          editor,
          annotations.filter((annotation) => annotation.id !== id),
          activeAnnotationId,
        );
      }
    },
  }));

  useEffect(() => {
    if (editor && autoFocus && !editor.isDestroyed) {
      editor.view.focus();
    }
  }, [autoFocus, editor]);

  const annotationSignature = JSON.stringify(annotations);
  useLayoutEffect(() => {
    if (!editor) {
      return;
    }
    const current = JSON.parse(annotationSignature) as Array<MarkdownAnnotation>;
    if (!current.length && !onAnnotationLayoutChange && !onCommentTargetChange) {
      return;
    }
    for (const { id } of current) {
      pending.current.delete(id);
    }
    const root = editor.view.dom;
    const publishLayout = () => {
      const next = current.map(({ anchor, id }) => {
        const rect = annotationRect(editor, anchors.current.get(id) ?? anchor);
        return {
          detached: !rect,
          id,
          ...(rect
            ? { rect: { height: rect.height, left: rect.left, top: rect.top, width: rect.width } }
            : {}),
        };
      });
      const signature = JSON.stringify(next);
      if (signature !== layouts.current) {
        layouts.current = signature;
        onAnnotationLayoutChange?.(next);
      }
    };
    const refresh = () => {
      updateAnnotations(
        editor,
        [
          ...current.map((annotation) => ({
            ...annotation,
            anchor: anchors.current.get(annotation.id) ?? annotation.anchor,
          })),
          ...Array.from(pending.current, ([id, anchor]) => ({ anchor, id })),
        ],
        activeAnnotationId,
      );
      publishLayout();
    };
    const publishTarget = () => {
      if (!onCommentTargetChange) {
        return;
      }
      const selection = root.ownerDocument.getSelection();
      const blocks = commentBlocks(editor.state.doc);
      let anchor: MarkdownAnnotationAnchor | null = null;
      if (selection && !selection.isCollapsed && selection.rangeCount) {
        const range = selection.getRangeAt(0);
        if (root.contains(range.startContainer) && root.contains(range.endContainer)) {
          anchor = annotationForSelection(
            blocks,
            editor.view.posAtDOM(range.startContainer, range.startOffset),
            editor.view.posAtDOM(range.endContainer, range.endOffset),
          );
        }
      }
      const block = blockForElement(blocks, hover.current);
      anchor ??= block ? anchorForBlock(block) : null;
      const rect = anchor && annotationRect(editor, anchor);
      onCommentTargetChange(
        anchor && rect ? { anchor, label: labelForAnchor(anchor), rect } : null,
      );
    };
    const onPointerMove = (event: PointerEvent) => {
      const next =
        (event.target as Element | null)?.closest?.('[data-markdown-comment-block]') ?? null;
      if (hover.current !== next) {
        hover.current = next;
        publishTarget();
      }
    };
    const onPointerLeave = (event: PointerEvent) => {
      if ((event.relatedTarget as Element | null)?.closest?.('[data-markdown-comment-button]')) {
        return;
      }
      hover.current = null;
      publishTarget();
    };
    const onUpdate = ({
      appendedTransactions,
      transaction,
    }: {
      appendedTransactions: Array<Transaction>;
      transaction: Transaction;
    }) => {
      const previousBlocks = commentBlocks(transaction.before);
      const blocks = commentBlocks(editor.state.doc);
      const mapping = new Mapping();
      mapping.appendMapping(transaction.mapping);
      for (const appended of appendedTransactions) {
        mapping.appendMapping(appended.mapping);
      }
      for (const { anchor, id } of current) {
        const previous = anchors.current.get(id) ?? anchor;
        const next = mapAnnotation(previous, previousBlocks, blocks, mapping);
        if (next) {
          anchors.current.set(id, next);
        }
        if (JSON.stringify(next) !== JSON.stringify(previous)) {
          onAnnotationAnchorChange?.(id, next);
        }
      }
      queueMicrotask(() => {
        if (!editor.isDestroyed) {
          refresh();
        }
      });
    };
    anchors.current = new Map(current.map(({ anchor, id }) => [id, anchor]));
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(publishLayout);
    observer?.observe(root);
    root.addEventListener('pointermove', onPointerMove);
    root.addEventListener('pointerleave', onPointerLeave);
    root.ownerDocument.addEventListener('selectionchange', publishTarget);
    root.ownerDocument.addEventListener('scroll', publishLayout, true);
    editor.on('update', onUpdate);
    editor.on('transaction', publishLayout);
    refresh();
    return () => {
      observer?.disconnect();
      root.removeEventListener('pointermove', onPointerMove);
      root.removeEventListener('pointerleave', onPointerLeave);
      root.ownerDocument.removeEventListener('selectionchange', publishTarget);
      root.ownerDocument.removeEventListener('scroll', publishLayout, true);
      editor.off('update', onUpdate);
      editor.off('transaction', publishLayout);
    };
  }, [
    activeAnnotationId,
    annotationSignature,
    editor,
    onAnnotationAnchorChange,
    onAnnotationLayoutChange,
    onCommentTargetChange,
  ]);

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
