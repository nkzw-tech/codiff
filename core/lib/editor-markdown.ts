import { Extension, InputRule, Node, type JSONContent } from '@tiptap/core';
import { CodeBlock } from '@tiptap/extension-code-block';
import { Image } from '@tiptap/extension-image';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { TableCell, TableHeader, TableKit } from '@tiptap/extension-table';
import { StarterKit } from '@tiptap/starter-kit';
import type { BlockContent, Definition, ListItem, PhrasingContent, Root, RootContent } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { frontmatterFromMarkdown } from 'mdast-util-frontmatter';
import { gfmFromMarkdown, gfmToMarkdown } from 'mdast-util-gfm';
import { toMarkdown } from 'mdast-util-to-markdown';
import { frontmatter } from 'micromark-extension-frontmatter';
import { gfm } from 'micromark-extension-gfm';

// Display unsupported Markdown as literal text and retain its source on save.
const sourceNode = (inline: boolean, selectable: boolean) =>
  Node.create({
    addAttributes: () => ({
      source: { default: '', parseHTML: (element) => element.textContent, rendered: false },
    }),
    atom: true,
    group: inline ? 'inline' : 'block',
    inline,
    name: inline ? 'markdownInline' : 'markdownBlock',
    parseHTML: () => [{ tag: `${inline ? 'span' : 'pre'}.codiff-markdown-source` }],
    renderHTML: ({ node }) => [
      inline ? 'span' : 'pre',
      {
        class: 'codiff-markdown-source',
        'data-editor-type': /^---(?:\r?\n)/.test(node.attrs.source) ? 'frontmatter' : undefined,
        spellcheck: 'false',
      },
      node.attrs.source,
    ],
    selectable,
  });

export const FencedCode = CodeBlock.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      meta: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-code-meta'),
        renderHTML: ({ meta }) => (meta ? { 'data-code-meta': meta } : {}),
      },
    };
  },
});

export const MarkdownImage = Image.configure({ allowBase64: true, inline: true });

const baseExtensions = [
  StarterKit.configure({
    codeBlock: false,
    link: { openOnClick: false },
    trailingNode: false,
    underline: false,
  }).extend({
    addExtensions() {
      return (this.parent?.() ?? []).map((extension) =>
        extension.name !== 'link'
          ? extension
          : extension.extend({
              addInputRules() {
                return [
                  ...(this.parent?.() ?? []),
                  new InputRule({
                    find: /\[([^[\]\n]+)\]\(([^\s()]+)\)$/,
                    handler: ({ match, range, state }) => {
                      const [, label, href] = match;
                      const { schema, tr } = state;
                      const link = schema.marks.link.create({ href });
                      tr.replaceWith(range.from, range.to, schema.text(label, [link]));
                      tr.removeStoredMark(link);
                    },
                  }),
                ];
              },
            }),
      );
    },
  }),
  FencedCode,
  MarkdownImage,
  TaskList,
  TaskItem.configure({ nested: true }),
  TableKit.configure({
    table: { allowTableNodeSelection: true, renderWrapper: true },
    tableCell: false,
    tableHeader: false,
  }),
  TableCell.extend({ content: 'paragraph' }),
  TableHeader.extend({ content: 'paragraph' }),
  Extension.create({
    addKeyboardShortcuts() {
      return { Enter: () => this.editor.isActive('table') && this.editor.commands.setHardBreak() };
    },
    name: 'markdownTableBreaks',
    priority: 110,
  }),
];

// ProseMirror makes selected atoms draggable, even in a read-only document.
export const markdownExtensions = [
  ...baseExtensions,
  sourceNode(false, true),
  sourceNode(true, true),
];
export const previewExtensions = [
  ...baseExtensions,
  sourceNode(false, false),
  sourceNode(true, false),
];

type Mark = NonNullable<JSONContent['marks']>[number];

const paragraph = (content: Array<JSONContent> = []): JSONContent => ({
  content,
  type: 'paragraph',
});

const text = (value: string, marks: Array<Mark> = []): Array<JSONContent> =>
  value ? [{ marks, text: value, type: 'text' }] : [];

export function parseEditorMarkdown(
  source: string,
  hideHtml = false,
  renderDiagrams = false,
): JSONContent {
  const document = fromMarkdown(source, {
    extensions: [gfm(), frontmatter(['yaml'])],
    mdastExtensions: [gfmFromMarkdown(), frontmatterFromMarkdown(['yaml'])],
  });

  // Reference definitions are invisible in rendered Markdown. Keep their
  // original source when editing so a round trip cannot discard metadata.
  const definitions = new Map<string, Definition>();
  function collectDefinitions(nodes: ReadonlyArray<RootContent>) {
    for (const node of nodes) {
      if (node.type === 'definition' && !definitions.has(node.identifier)) {
        definitions.set(node.identifier, node);
      } else if (node.type === 'blockquote' || node.type === 'listItem' || node.type === 'list') {
        collectDefinitions(node.children);
      }
    }
  }
  if (hideHtml) {
    collectDefinitions(document.children);
  }

  const raw = (
    node: RootContent,
    inline = false,
    marks: Array<Mark> = [],
    nested = false,
  ): JSONContent => ({
    attrs: {
      source:
        node.type === 'html'
          ? node.value
          : nested && node.position?.start.line !== node.position?.end.line
            ? printMarkdown([node])
            : source.slice(node.position?.start.offset, node.position?.end.offset),
    },
    marks,
    type: inline ? 'markdownInline' : 'markdownBlock',
  });

  const readInline = (nodes: Array<PhrasingContent>, marks: Array<Mark> = []): Array<JSONContent> =>
    nodes.flatMap((node, index): Array<JSONContent> => {
      switch (node.type) {
        case 'text': {
          const size =
            hideHtml &&
            nodes[index - 1]?.type === 'image' &&
            /^\{((?:\s*(?:width|height)=\d{1,5})+)\}/.exec(node.value);
          return text(size ? node.value.slice(size[0].length) : node.value, marks);
        }
        case 'strong':
        case 'emphasis':
        case 'delete':
          return readInline(node.children, [
            ...marks,
            { type: { delete: 'strike', emphasis: 'italic', strong: 'bold' }[node.type] },
          ]);
        case 'inlineCode':
          return text(node.value, [...marks, { type: 'code' }]);
        case 'break':
          return [{ marks, type: 'hardBreak' }];
        case 'html':
          return /^<br\s*\/?>$/i.test(node.value)
            ? [{ marks, type: 'hardBreak' }]
            : hideHtml
              ? []
              : [raw(node, true, marks)];
        case 'linkReference':
        case 'imageReference': {
          const definition = definitions.get(node.identifier);
          if (!definition) {
            return [raw(node, true, marks)];
          }
          const { title, url } = definition;
          return readInline(
            [
              node.type === 'linkReference'
                ? { children: node.children, title, type: 'link', url }
                : { alt: node.alt, title, type: 'image', url },
            ],
            marks,
          );
        }
        case 'link':
          return readInline(node.children, [
            ...marks,
            { attrs: { href: node.url, title: node.title }, type: 'link' },
          ]);
        case 'image': {
          const next = nodes[index + 1];
          const size =
            hideHtml && next?.type === 'text'
              ? /^\{((?:\s*(?:width|height)=\d{1,5})+)\}/.exec(next.value)
              : null;
          const dimensions = size
            ? Object.fromEntries(
                Array.from(size[1].matchAll(/(width|height)=(\d+)/g), ([, key, val]) => [
                  key,
                  Number(val),
                ]),
              )
            : {};
          return [
            {
              attrs: { alt: node.alt, src: node.url, title: node.title, ...dimensions },
              marks,
              type: 'image',
            },
          ];
        }
        default:
          return [raw(node, true, marks)];
      }
    });

  const readItem = (item: ListItem, task: boolean): JSONContent => {
    const content = readBlocks(item.children, true);
    if (content[0]?.type !== 'paragraph') {
      content.unshift(paragraph());
    }
    return {
      attrs: task ? { checked: item.checked } : undefined,
      content,
      type: task ? 'taskItem' : 'listItem',
    };
  };

  function readBlocks(nodes: Array<RootContent>, nested = false): Array<JSONContent> {
    return nodes.flatMap((node): Array<JSONContent> => {
      switch (node.type) {
        case 'definition':
        case 'html':
          return hideHtml ? [] : [raw(node, false, [], nested)];
        case 'paragraph': {
          const content = readInline(node.children);
          return hideHtml && !content.length ? [] : [paragraph(content)];
        }
        case 'heading':
          return [
            { attrs: { level: node.depth }, content: readInline(node.children), type: 'heading' },
          ];
        case 'blockquote':
          return [
            {
              content: node.children.length ? readBlocks(node.children, true) : [paragraph()],
              type: 'blockquote',
            },
          ];
        case 'thematicBreak':
          return [{ type: 'horizontalRule' }];
        case 'code':
          if (renderDiagrams && node.lang?.toLowerCase() === 'mermaid') {
            return [{ attrs: { code: node.value }, type: 'mermaidDiagram' }];
          }
          return [
            {
              attrs: { language: node.lang, meta: node.meta },
              content: text(node.value),
              type: 'codeBlock',
            },
          ];
        case 'list': {
          if (node.ordered) {
            return node.children.some((item) => item.checked != null)
              ? [raw(node, false, [], nested)]
              : [
                  {
                    attrs: { start: node.start },
                    content: node.children.map((item) => readItem(item, false)),
                    type: 'orderedList',
                  },
                ];
          }
          // TaskList and BulletList use distinct item nodes. Preserve mixed lists in order.
          const lists: Array<JSONContent> = [];
          for (const item of node.children) {
            const task = item.checked != null;
            const type = task ? 'taskList' : 'bulletList';
            const last = lists.at(-1);
            if (last?.type === type) {
              last.content?.push(readItem(item, task));
            } else {
              lists.push({ content: [readItem(item, task)], type });
            }
          }
          return lists;
        }
        case 'table':
          return [
            {
              content: node.children.map((row, rowIndex) => ({
                content: row.children.map((cell, columnIndex) => ({
                  attrs: { align: node.align?.[columnIndex] ?? null },
                  content: [paragraph(readInline(cell.children))],
                  type: rowIndex === 0 ? 'tableHeader' : 'tableCell',
                })),
                type: 'tableRow',
              })),
              type: 'table',
            },
          ];
        default:
          return [raw(node, false, [], nested)];
      }
    });
  }

  const content = readBlocks(document.children);
  return { content: content.length ? content : [paragraph()], type: 'doc' };
}

const children = (node: JSONContent) => node.content ?? [];
const markTypes = { bold: 'strong', italic: 'emphasis', strike: 'delete' } as const;
const sameMark = (left: Mark, right: Mark | undefined) =>
  left.type === right?.type && JSON.stringify(left.attrs) === JSON.stringify(right.attrs);

function formatInline(nodes: Array<JSONContent>): Array<PhrasingContent> {
  const content: Array<PhrasingContent> = [];
  for (let index = 0; index < nodes.length;) {
    const node = nodes[index];
    const mark = node.marks?.[0];
    if (mark) {
      let end = index + 1;
      while (end < nodes.length && sameMark(mark, nodes[end].marks?.[0])) {
        end += 1;
      }
      const group = nodes.slice(index, end);
      const marked = formatInline(group.map((leaf) => ({ ...leaf, marks: leaf.marks?.slice(1) })));
      switch (mark.type) {
        case 'bold':
        case 'italic':
        case 'strike':
          content.push({
            children: marked,
            type: markTypes[mark.type],
          });
          break;
        case 'code':
          content.push({
            type: 'inlineCode',
            value: group.map((leaf) => leaf.text ?? '').join(''),
          });
          break;
        case 'link':
          content.push({
            children: marked,
            title: mark.attrs?.title,
            type: 'link',
            url: mark.attrs?.href ?? '',
          });
          break;
        default:
          content.push(...marked);
      }
      index = end;
      continue;
    }
    switch (node.type) {
      case 'text':
        content.push({ type: 'text', value: node.text ?? '' });
        break;
      case 'hardBreak':
        content.push({ type: 'break' });
        break;
      case 'image':
        content.push({
          alt: node.attrs?.alt,
          title: node.attrs?.title,
          type: 'image',
          url: node.attrs?.src ?? '',
        });
        break;
      case 'markdownInline':
        content.push({ type: 'html', value: node.attrs?.source ?? '' });
        break;
    }
    index += 1;
  }
  return content;
}

const formatBlocks = (nodes: Array<JSONContent>): Array<RootContent> =>
  nodes.flatMap((node): Array<RootContent> => {
    switch (node.type) {
      case 'paragraph':
        return [{ children: formatInline(children(node)), type: 'paragraph' }];
      case 'heading':
        return [
          {
            children: formatInline(children(node)),
            depth: node.attrs?.level ?? 1,
            type: 'heading',
          },
        ];
      case 'blockquote':
        return [
          { children: formatBlocks(children(node)) as Array<BlockContent>, type: 'blockquote' },
        ];
      case 'horizontalRule':
        return [{ type: 'thematicBreak' }];
      case 'codeBlock':
        return [
          {
            lang: node.attrs?.language,
            meta: node.attrs?.meta,
            type: 'code',
            value: children(node)
              .map((leaf) => leaf.text ?? '')
              .join(''),
          },
        ];
      case 'bulletList':
      case 'orderedList':
      case 'taskList':
        return [
          {
            children: children(node).map((item) => ({
              checked: item.attrs?.checked,
              children: formatBlocks(children(item)) as ListItem['children'],
              spread: children(item).some(
                (block, index) => index > 0 && block.type === 'paragraph',
              ),
              type: 'listItem',
            })),
            ordered: node.type === 'orderedList',
            start: node.attrs?.start,
            type: 'list',
          },
        ];
      case 'table':
        return [
          {
            align: children(children(node)[0]).map((cell) => cell.attrs?.align ?? null),
            children: children(node).map((row) => ({
              children: children(row).map((cell) => ({
                children: formatInline(children(children(cell)[0])).map((inline) =>
                  inline.type === 'break' ? { type: 'html' as const, value: '<br>' } : inline,
                ),
                type: 'tableCell',
              })),
              type: 'tableRow',
            })),
            type: 'table',
          },
        ];
      case 'markdownBlock':
        return [{ type: 'html', value: node.attrs?.source ?? '' }];
      default:
        return [];
    }
  });

function printMarkdown(content: Root['children']): string {
  const tree: Root = { children: content, type: 'root' };
  return toMarkdown(tree, {
    bullet: '-',
    extensions: [gfmToMarkdown()],
    fences: true,
    listItemIndent: 'one',
    rule: '-',
  }).replace(/\n$/, '');
}

export function serializeEditorMarkdown(document: JSONContent): string {
  return printMarkdown(formatBlocks(children(document)));
}
