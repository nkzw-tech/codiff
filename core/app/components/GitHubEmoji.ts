import { Extension, InputRule, type JSONContent } from '@tiptap/core';
import { Fragment, type ResolvedPos } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import { nameToEmoji } from 'gemoji';

// GitHub's /emojis also has image-only aliases. Keep their shortcodes in
// submitted Markdown so GitHub can render them on all clients.
const custom = new Set([
  'accessibility',
  'atom',
  'basecamp',
  'basecampy',
  'bowtie',
  'copilot',
  'dependabot',
  'electron',
  'feelsgood',
  'finnadie',
  'fishsticks',
  'goberserk',
  'godmode',
  'hurtrealbad',
  'neckbeard',
  'octocat',
  'rage1',
  'rage2',
  'rage3',
  'rage4',
  'shipit',
  'suspect',
  'trollface',
]);
const imageURL = (name: string) =>
  'https://github.githubassets.com/images/icons/emoji/' + name + '.png?v8';
const names = [...Object.keys(nameToEmoji), ...custom].sort();
const common = ['+1', '-1', 'smile', 'tada', 'heart', 'rocket', 'eyes', 'thinking'];
const emojiFor = (name: string) => (Object.hasOwn(nameToEmoji, name) ? nameToEmoji[name] : null);
const shortcode = /:([a-z0-9_+-]+):/g;
export function hasImageEmoji(value: string) {
  for (const match of value.matchAll(shortcode)) {
    if (custom.has(match[1])) {
      return true;
    }
  }
  return false;
}
export const inProse = (position: ResolvedPos) =>
  !position.parent.type.spec.code &&
  !position.marks().some((mark) => mark.type.spec.code || mark.type.name === 'link');

export const expandShortcodes = (text: string) =>
  text.replaceAll(shortcode, (match, name) => emojiFor(name) ?? match);

export function expandDraft(node: JSONContent): JSONContent {
  if (
    node.type === 'codeBlock' ||
    node.marks?.some(({ type }) => type === 'code' || type === 'link')
  ) {
    return node;
  }
  if (node.text) {
    return { ...node, text: expandShortcodes(node.text) };
  }
  return node.content ? { ...node, content: node.content.map(expandDraft) } : node;
}

// Expand pasted shortcodes only inside prose, after Markdown has been parsed.
export function expandEmoji(content: Fragment): Fragment {
  return Fragment.fromArray(
    content.content.map((node) => {
      if (
        node.type.spec.code ||
        node.marks.some((mark) => mark.type.spec.code || mark.type.name === 'link')
      ) {
        return node;
      }
      if (node.text) {
        const next = expandShortcodes(node.text);
        return next === node.text ? node : node.type.schema.text(next, node.marks);
      }
      return node.copy(expandEmoji(node.content));
    }),
  );
}

function suggestions(query: string) {
  if (!query) {
    return common;
  }
  const prefix = names.filter((name) => name.startsWith(query));
  return [
    ...prefix,
    ...names.filter((name) => !name.startsWith(query) && name.includes(query)),
  ].slice(0, 8);
}

let menuId = 0;

// A manual popover stays above modal dialogs and scrolling diff containers.
// Keep focus in ProseMirror so Enter, Tab and Escape act on this completion
// before the surrounding review form or the title editor handles them.
function emojiMenu(view: EditorView) {
  const menu = document.createElement('div');
  menu.className = 'codiff-emoji-menu';
  menu.id = 'codiff-emoji-' + ++menuId;
  menu.popover = 'manual';
  menu.setAttribute('role', 'listbox');
  menu.setAttribute('aria-label', 'Emoji');
  let start = 0;
  let index = 0;
  let options: Array<string> = [];
  const close = () => {
    // React may have detached the dialog before ProseMirror destroys its view.
    if (!menu.parentNode) {
      return;
    }
    menu.remove();
    view.dom.removeAttribute('aria-controls');
    view.dom.removeAttribute('aria-activedescendant');
    window.removeEventListener('keydown', key, true);
    window.removeEventListener('resize', position);
    document.removeEventListener('scroll', position, true);
  };
  const highlight = (next: number) => {
    index = (next + options.length) % options.length;
    for (const [i, row] of Array.from(menu.children).entries()) {
      row.setAttribute('aria-selected', String(i === index));
    }
    const active = menu.children[index];
    view.dom.setAttribute('aria-activedescendant', active.id);
    active.scrollIntoView?.({ block: 'nearest' });
  };
  const choose = () => {
    const name = options[index];
    close();
    view.dispatch(
      view.state.tr
        .insertText(emojiFor(name) ?? ':' + name + ':', start, view.state.selection.from)
        .scrollIntoView(),
    );
  };
  function key(event: KeyboardEvent) {
    if (
      event.isComposing ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey ||
      !view.hasFocus()
    ) {
      return;
    }
    switch (event.key) {
      case 'ArrowUp':
        highlight(index - 1);
        break;
      case 'ArrowDown':
        highlight(index + 1);
        break;
      case 'Escape':
        close();
        break;
      case 'Enter':
      case 'Tab':
        choose();
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  }
  function position(event?: Event) {
    if (!menu.isConnected || event?.target === menu) {
      return;
    }
    const caret =
      typeof Range.prototype.getClientRects === 'function'
        ? view.coordsAtPos(view.state.selection.from)
        : view.dom.getBoundingClientRect();
    const below = window.innerHeight - caret.bottom - 10;
    const above = caret.top - 10;
    const flip = below < menu.scrollHeight && above > below;
    menu.style.maxHeight = Math.max(0, flip ? above : below) + 'px';
    menu.style.left =
      Math.max(6, Math.min(caret.left, window.innerWidth - menu.offsetWidth - 6)) + 'px';
    menu.style.top = (flip ? caret.top - menu.offsetHeight - 4 : caret.bottom + 4) + 'px';
  }
  function update() {
    const { $from, empty } = view.state.selection;
    if (!view.editable || !empty || !view.hasFocus() || view.composing || !inProse($from)) {
      return close();
    }
    const before = $from.parent.textBetween(
      Math.max(0, $from.parentOffset - 70),
      $from.parentOffset,
      '\n',
      '\uFFFC',
    );
    const match = /(?:^|[\s([{])(:[a-zA-Z0-9_+-]*)$/.exec(before);
    if (!match) {
      return close();
    }
    start = $from.pos - match[1].length;
    options = suggestions(match[1].slice(1).toLowerCase());
    if (!options.length) {
      return close();
    }
    menu.replaceChildren(
      ...options.map((name, i) => {
        const row = document.createElement('div');
        row.id = menu.id + '-' + i;
        row.setAttribute('role', 'option');
        const icon = document.createElement('span');
        icon.setAttribute('aria-hidden', 'true');
        if (custom.has(name)) {
          icon.style.backgroundImage = 'url(' + imageURL(name) + ')';
        } else {
          icon.textContent = nameToEmoji[name];
        }
        row.append(icon, ':' + name + ':');
        row.onpointermove = () => {
          if (i !== index) {
            highlight(i);
          }
        };
        row.onmousedown = (e) => {
          e.preventDefault();
          if (e.button === 0) {
            highlight(i);
            choose();
          }
        };
        return row;
      }),
    );
    if (!menu.isConnected) {
      (view.dom.closest('dialog') ?? document.body).append(menu);
      menu.showPopover?.();
      view.dom.setAttribute('aria-controls', menu.id);
      window.addEventListener('keydown', key, true);
      window.addEventListener('resize', position);
      document.addEventListener('scroll', position, true);
    }
    position();
    highlight(0);
  }
  view.dom.addEventListener('blur', close);
  return {
    destroy() {
      close();
      view.dom.removeEventListener('blur', close);
    },
    update(next: EditorView, prior: typeof view.state) {
      if (next.state.doc !== prior.doc || !next.state.selection.eq(prior.selection)) {
        update();
      } else if (!next.editable) {
        close();
      }
    },
  };
}

export const GitHubEmoji = Extension.create({
  addInputRules() {
    return [
      new InputRule({
        find: /:([a-z0-9_+-]+):$/,
        handler: ({ match, range, state }) => {
          const emoji = emojiFor(match[1]);
          const link = state.schema.marks.link;
          if (!emoji || (link && state.doc.rangeHasMark(range.from, range.to, link))) {
            return null;
          }
          state.tr.insertText(emoji, range.from, range.to);
        },
      }),
    ];
  },
  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          decorations({ doc }) {
            const icons: Array<Decoration> = [];
            doc.descendants((node, pos) => {
              if (node.type.spec.code) {
                return false;
              }
              if (
                !node.text ||
                node.marks.some((mark) => mark.type.spec.code || mark.type.name === 'link')
              ) {
                return;
              }
              for (const match of node.text.matchAll(shortcode)) {
                if (custom.has(match[1])) {
                  const from = pos + match.index;
                  icons.push(
                    Decoration.inline(from, from + match[0].length, {
                      class: 'codiff-emoji-image',
                      style: 'background-image:url(' + imageURL(match[1]) + ')',
                      title: match[0],
                    }),
                  );
                }
              }
            });
            return DecorationSet.create(doc, icons);
          },
        },
        view: emojiMenu,
      }),
    ];
  },
  name: 'githubEmoji',
});
