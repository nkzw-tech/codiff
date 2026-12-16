import type { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import type { Mapping } from '@tiptap/pm/transform';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

type Rect = { height: number; left: number; top: number; width: number };
type Quote = { end: number; exact: string; prefix: string; start: number; suffix: string };

// Version 1 anchors are stored in reviews and shared snapshots.
export type MarkdownAnnotationAnchor = {
  block: {
    fingerprint: string;
    path: Array<number>;
    runtimeKey?: string;
    text: string;
    type: string;
  };
  kind: 'block' | 'text';
  quote?: Quote;
  version: 1;
};
export type MarkdownAnnotation = { anchor: MarkdownAnnotationAnchor; id: string };
export type MarkdownAnnotationLayout = { detached: boolean; id: string; rect?: Rect };
export type MarkdownCommentTarget = { anchor: MarkdownAnnotationAnchor; label: string; rect: Rect };

type Block = {
  from: number;
  node: ProseMirrorNode;
  snapshot: MarkdownAnnotationAnchor['block'];
  text: string;
};

const types: Record<string, string> = {
  blockquote: 'quote',
  codeBlock: 'codeblock',
  heading: 'heading',
  horizontalRule: 'horizontalrule',
  image: 'image',
  listItem: 'listitem',
  markdownBlock: 'frontmatter',
  paragraph: 'paragraph',
  table: 'table',
  taskItem: 'listitem',
};
const labels: Record<string, string> = {
  codeblock: 'Code block',
  frontmatter: 'Frontmatter',
  heading: 'Heading',
  horizontalrule: 'Divider',
  image: 'Image',
  listitem: 'List item',
  paragraph: 'Paragraph',
  quote: 'Quote',
  table: 'Table',
};
const preferred = new Set([
  'codeblock',
  'frontmatter',
  'horizontalrule',
  'image',
  'listitem',
  'table',
]);

function fingerprint(value: string) {
  let hash = 2_166_136_261;
  for (let index = 0; index < value.length; index++) {
    hash = Math.imul(hash ^ value.charCodeAt(index), 16_777_619);
  }
  return (hash >>> 0).toString(36);
}

export function commentBlocks(doc: ProseMirrorNode) {
  const blocks: Array<Block> = [];
  const visit = (parent: ProseMirrorNode, start: number, path: Array<number>) =>
    parent.forEach((node, offset, index) => {
      const from = start + offset;
      const childPath = [...path, index];
      const type =
        node.type.name === 'markdownBlock' && !/^---\r?\n/.test(node.attrs.source)
          ? undefined
          : types[node.type.name];
      if (type) {
        const text =
          node.type.name === 'markdownBlock'
            ? node.attrs.source.split(/\r?\n/).slice(1, -1).join('\n')
            : node.textContent;
        const normalized = text.replaceAll(/\s+/g, ' ').trim();
        blocks.push({
          from,
          node,
          snapshot: {
            fingerprint: fingerprint(`${type}\0${normalized}`),
            path: childPath,
            text: normalized,
            type,
          },
          text,
        });
      }
      if (node.childCount) {
        visit(node, from + 1, childPath);
      }
    });
  visit(doc, 0, []);
  return blocks;
}

const sharedPathLength = (a: Array<number>, b: Array<number>) => {
  const end = a.findIndex((index, depth) => index !== b[depth]);
  return end < 0 ? a.length : end;
};

function resolveBlock(blocks: Array<Block>, anchor: MarkdownAnnotationAnchor) {
  const matching = blocks.filter(({ snapshot }) => snapshot.type === anchor.block.type);
  let best: Block | undefined;
  let score = 0;
  for (const block of matching) {
    const { snapshot } = block;
    const exact =
      snapshot.text === anchor.block.text || snapshot.fingerprint === anchor.block.fingerprint;
    const related =
      anchor.block.text &&
      snapshot.text &&
      (snapshot.text.includes(anchor.block.text) || anchor.block.text.includes(snapshot.text));
    if (!exact && !related) {
      continue;
    }
    const length = sharedPathLength(snapshot.path, anchor.block.path);
    const samePath = length === snapshot.path.length && length === anchor.block.path.length;
    const rank = (exact ? 100 : 1) + (samePath ? 20 : length);
    if (rank > score) {
      score = rank;
      best = block;
    } else if (rank === score) {
      best = undefined;
    }
  }
  return best;
}

const textPosition = (block: Block, offset: number, end = false) => {
  let position = block.from + 1;
  block.node.descendants((node, inner) => {
    if (node.isText && offset >= 0) {
      const length = node.nodeSize;
      if (offset < length || (end && offset === length)) {
        position = block.from + 1 + inner + offset;
        offset = -1;
      } else if (offset >= length) {
        position = block.from + 1 + inner + length;
        offset -= length;
      }
    }
  });
  return position;
};

export function resolveAnnotation(blocks: Array<Block>, anchor: MarkdownAnnotationAnchor) {
  const block = resolveBlock(blocks, anchor);
  if (!block) {
    return null;
  }
  if (anchor.kind === 'block') {
    return { block, from: block.from, to: block.from + block.node.nodeSize };
  }
  const quote = anchor.quote;
  if (!quote?.exact) {
    return null;
  }
  let start = quote.start;
  if (block.text.slice(start, quote.end) !== quote.exact) {
    const matches = Array.from(
      block.text.matchAll(new RegExp(RegExp.escape(quote.exact), 'g')),
    ).map((match) => match.index);
    const contextual = matches.filter(
      (index) =>
        block.text.slice(0, index).endsWith(quote.prefix) &&
        block.text.slice(index + quote.exact.length).startsWith(quote.suffix),
    );
    const candidates = contextual.length ? contextual : matches;
    if (candidates.length !== 1) {
      return null;
    }
    start = candidates[0];
  }
  return {
    block,
    from: textPosition(block, start),
    to: textPosition(block, start + quote.exact.length, true),
  };
}

export function annotationForSelection(blocks: Array<Block>, from: number, to: number) {
  const containing = blocks.filter(
    (block) => from > block.from && to < block.from + block.node.nodeSize,
  );
  const block =
    containing.findLast(({ snapshot }) => preferred.has(snapshot.type)) ?? containing.at(-1);
  if (!block) {
    return null;
  }
  const offset = (position: number) => block.node.textBetween(0, position - block.from - 1).length;
  const start = offset(from);
  const end = offset(to);
  const exact = block.text.slice(start, end);
  return exact
    ? {
        block: block.snapshot,
        kind: 'text' as const,
        quote: {
          end,
          exact,
          prefix: block.text.slice(Math.max(0, start - 32), start),
          start,
          suffix: block.text.slice(end, end + 32),
        },
        version: 1 as const,
      }
    : null;
}

export const anchorForBlock = (block: Block): MarkdownAnnotationAnchor => ({
  block: block.snapshot,
  kind: 'block',
  version: 1,
});

export function mapAnnotation(
  anchor: MarkdownAnnotationAnchor,
  previousBlocks: Array<Block>,
  blocks: Array<Block>,
  mapping: Mapping,
) {
  const previous = resolveAnnotation(previousBlocks, anchor);
  if (previous) {
    const from = mapping.mapResult(previous.from, 1);
    const to = mapping.mapResult(previous.to, -1);
    if (!from.deletedAcross && !to.deletedAcross && from.pos < to.pos) {
      if (anchor.kind === 'text') {
        const next = annotationForSelection(blocks, from.pos, to.pos);
        if (next) {
          return next;
        }
      } else {
        const block = blocks.find(
          (candidate) =>
            candidate.from === from.pos && candidate.snapshot.type === anchor.block.type,
        );
        if (block) {
          return anchorForBlock(block);
        }
      }
    }
  }
  const resolved = resolveAnnotation(blocks, anchor);
  return (
    resolved &&
    (anchor.kind === 'block'
      ? anchorForBlock(resolved.block)
      : annotationForSelection(blocks, resolved.from, resolved.to))
  );
}
export const labelForAnchor = (anchor: MarkdownAnnotationAnchor) =>
  anchor.kind === 'text' ? 'Selection' : (labels[anchor.block.type] ?? 'Block');

export function annotationRect(editor: Editor, anchor: MarkdownAnnotationAnchor) {
  const target = resolveAnnotation(commentBlocks(editor.state.doc), anchor);
  if (!target) {
    return undefined;
  }
  const { block, from, to } = target;
  const element = editor.view.nodeDOM(block.from) as HTMLElement | null;
  if (anchor.kind === 'text') {
    const start = editor.view.domAtPos(from);
    const end = editor.view.domAtPos(to);
    const range = editor.view.dom.ownerDocument.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    return range.getBoundingClientRect?.() ?? element?.getBoundingClientRect();
  }
  return element?.getBoundingClientRect();
}

export function blockForElement(blocks: Array<Block>, element: Element | null) {
  const matches = Array.from(
    (function* () {
      for (
        let node = element?.closest<HTMLElement>('[data-markdown-comment-block]');
        node;
        node = node.parentElement?.closest<HTMLElement>('[data-markdown-comment-block]') ?? null
      ) {
        yield Number(node.dataset.markdownCommentBlock);
      }
    })(),
    (from) => blocks.find((block) => block.from === from),
  );
  return matches.find((block) => block && preferred.has(block.snapshot.type)) ?? matches[0];
}

export const annotationDecorations = new PluginKey<DecorationSet>('codiff-markdown-annotations');
export const annotationPlugin = () =>
  new Plugin({
    key: annotationDecorations,
    props: { decorations: (state) => annotationDecorations.getState(state) },
    state: {
      apply: (tr, current) => tr.getMeta(annotationDecorations) ?? current.map(tr.mapping, tr.doc),
      init: () => DecorationSet.empty,
    },
  });

export function decorateAnnotations(
  doc: ProseMirrorNode,
  blocks: Array<Block>,
  annotations: ReadonlyArray<MarkdownAnnotation>,
  activeId?: string | null,
) {
  const targets = new Map<number, Array<string>>();
  const decorations: Array<Decoration> = [];
  for (const { anchor, id } of annotations) {
    const target = resolveAnnotation(blocks, anchor);
    if (!target) {
      continue;
    }
    if (anchor.kind === 'text') {
      decorations.push(
        Decoration.inline(target.from, target.to, {
          'data-markdown-annotation-active': id === activeId ? '' : undefined,
          'data-markdown-annotation-ids': id,
          nodeName: 'mark',
        }),
      );
    } else {
      targets.set(target.from, [...(targets.get(target.from) ?? []), id]);
    }
  }
  for (const { from, node, snapshot } of blocks) {
    const ids = targets.get(from);
    decorations.push(
      Decoration.node(from, from + node.nodeSize, {
        'data-markdown-annotation-active': activeId && ids?.includes(activeId) ? '' : undefined,
        'data-markdown-annotation-block': ids?.join(' '),
        'data-markdown-comment-block': String(from),
        'data-markdown-comment-block-type': snapshot.type,
      }),
    );
  }
  return DecorationSet.create(doc, decorations);
}
