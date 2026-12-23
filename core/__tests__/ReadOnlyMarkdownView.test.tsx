/**
 * @vitest-environment jsdom
 */

import type { Editor } from '@tiptap/core';
import { act } from 'react';
import { expect, test, vi } from 'vite-plus/test';
import { CommentMarkdown, MarkdownEditor } from '../app/components/LazyMarkdownEditor.tsx';
import {
  extractFencedCodeBlocks,
  normalizeReadOnlyMarkdownValue,
  ReadOnlyMarkdownView,
} from '../app/components/ReadOnlyMarkdownView.tsx';
import { MarkdownImageSourceProvider } from '../lib/markdownImageSource.ts';
import { renderReact, waitFor } from './helpers/react.tsx';

const mermaid = vi.hoisted(() => ({
  render: vi.fn(async (id: string, code: string) => ({
    diagramType: 'flowchart',
    height: 100,
    svg: `<svg id="${id}" viewBox="0 0 200 100"><text>${code}</text></svg>`,
    width: 200,
  })),
}));

vi.mock('mermaid', () => ({ default: mermaid }));

const renderDiagram = async (code: string) => {
  const view = await renderReact(
    <ReadOnlyMarkdownView
      ariaLabel="Markdown preview"
      className="markdown-preview"
      value={`\`\`\`mermaid\n${code}\n\`\`\`\n`}
      variant="embedded"
    />,
  );
  await waitFor(() => {
    expect(view.container.querySelector('img.codiff-mermaid-diagram')).not.toBe(null);
  });
  return view;
};

const getButton = (container: HTMLElement, label: string) => {
  const button = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  expect(button).not.toBe(null);
  return button!;
};

const click = (element: HTMLElement) =>
  act(async () => {
    element.click();
  });

const dispatch = (element: Element, event: Event) =>
  act(async () => {
    element.dispatchEvent(event);
  });

const getTransform = (container: HTMLElement) =>
  container.querySelector<HTMLImageElement>('img.codiff-mermaid-diagram')?.style.transform;

const pointer = (type: string, clientX: number, clientY: number, button = 0) =>
  new PointerEvent(type, {
    bubbles: true,
    button,
    cancelable: true,
    clientX,
    clientY,
    pointerId: 1,
  });

test('normalizeReadOnlyMarkdownValue collapses repeated blank lines outside fenced code', () => {
  expect(normalizeReadOnlyMarkdownValue('# Title\n\nNew paragraph.\n')).toBe(
    '# Title\n\nNew paragraph.\n',
  );
  expect(
    normalizeReadOnlyMarkdownValue(
      '\n\nFirst paragraph.\n\n\nSecond paragraph.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n\nThird paragraph.\n\n',
    ),
  ).toBe(
    'First paragraph.\n\nSecond paragraph.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\nThird paragraph.',
  );
});

test('extractFencedCodeBlocks returns the contents of each fenced block', () => {
  expect(
    extractFencedCodeBlocks('Intro.\n\n```sh\nnpm install\n```\n\nOutro.\n\n~~~\nplain\n~~~\n'),
  ).toEqual(['npm install', 'plain']);
  expect(extractFencedCodeBlocks('No code here, only `inline`.')).toEqual([]);
  expect(extractFencedCodeBlocks('````\n```\nnested fence\n```\n````')).toEqual([
    '```\nnested fence\n```',
  ]);
  expect(extractFencedCodeBlocks('```ts\nconst a = 1;\n')).toEqual(['const a = 1;']);
  expect(extractFencedCodeBlocks('```\n\n```')).toEqual([]);
  expect(extractFencedCodeBlocks('```ts\nbefore\n```not-a-close\nafter\n```')).toEqual([
    'before\n```not-a-close\nafter',
  ]);
});

test('ReadOnlyMarkdownView copies the code inside a collapsible block', async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });

  await using view = await renderReact(
    <ReadOnlyMarkdownView
      ariaLabel="Markdown preview"
      className="markdown-preview"
      value={
        '<details><summary>Fix in your Agent</summary>\n\nPaste this:\n\n```\nFix the issues.\n```\n\n</details>'
      }
      variant="embedded"
    />,
  );

  const button = view.container.querySelector<HTMLButtonElement>('.codiff-copy-code-button');
  expect(button).not.toBe(null);

  button?.click();

  await waitFor(() => {
    expect(writeText).toHaveBeenCalledWith('Fix the issues.');
  });
});

test('ReadOnlyMarkdownView omits the copy button for collapsibles without code', async () => {
  await using view = await renderReact(
    <ReadOnlyMarkdownView
      ariaLabel="Markdown preview"
      className="markdown-preview"
      value={'<details><summary>Notes</summary>\n\nJust prose.\n\n</details>'}
      variant="embedded"
    />,
  );

  expect(view.container.querySelector('.codiff-copy-code-button')).toBe(null);
});

test('nested collapsibles copy only the code belonging to their own level', async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });

  await using view = await renderReact(
    <ReadOnlyMarkdownView
      ariaLabel="Markdown preview"
      className="markdown-preview"
      value={
        '<details><summary>Outer</summary>\n\n```\nouter before\n```\n\n<details><summary>Inner</summary>\n\n```\ninner\n```\n\n</details>\n\n```\nouter after\n```\n\n</details>'
      }
      variant="embedded"
    />,
  );

  const details = view.container.querySelectorAll('details');
  const buttons = view.container.querySelectorAll<HTMLButtonElement>('.codiff-copy-code-button');
  expect(details).toHaveLength(2);
  expect(details[0]?.contains(details[1] ?? null)).toBe(true);
  expect(buttons).toHaveLength(2);

  buttons[0]?.click();
  await waitFor(() => {
    expect(writeText).toHaveBeenLastCalledWith('outer before\n\nouter after');
  });

  buttons[1]?.click();
  await waitFor(() => {
    expect(writeText).toHaveBeenLastCalledWith('inner');
  });
});

test('ReadOnlyMarkdownView does not render empty paragraph break blocks', async () => {
  await using view = await renderReact(
    <ReadOnlyMarkdownView
      ariaLabel="Markdown preview"
      className="markdown-preview"
      value={'\n\nFirst paragraph.\n\n\n\nSecond paragraph.\n\n  \n\nThird paragraph.\n\n'}
      variant="embedded"
    />,
  );

  await waitFor(() => {
    expect(view.container.textContent).toContain('First paragraph.');
    expect(view.container.textContent).toContain('Second paragraph.');
    expect(view.container.textContent).toContain('Third paragraph.');
  });
  expect(
    [
      ...view.container.querySelectorAll<HTMLElement>(
        '[data-markdown-comment-block-type="paragraph"]',
      ),
    ].some((paragraph) => !paragraph.textContent?.trim() && paragraph.querySelector('br')),
  ).toBe(false);
});

test('ReadOnlyMarkdownView renders image sources through the host resolver', async () => {
  // jsdom never loads images, so the rendered <img> stays suspended; assert on the resolver.
  const resolveImageSource = vi.fn((source: string) => `/proxy/${source}`);

  await using _view = await renderReact(
    <MarkdownImageSourceProvider value={resolveImageSource}>
      <ReadOnlyMarkdownView
        ariaLabel="Markdown preview"
        className="markdown-preview"
        value={
          '![top](https://git.test/top.png)\n\n<details><summary>More</summary>\n\n![nested](https://git.test/nested.png)\n\n</details>'
        }
        variant="embedded"
      />
    </MarkdownImageSourceProvider>,
  );

  await waitFor(() => {
    expect(resolveImageSource).toHaveBeenCalledWith('https://git.test/top.png');
    expect(resolveImageSource).toHaveBeenCalledWith('https://git.test/nested.png');
  });
});

test('ReadOnlyMarkdownView resolves images in details summaries', async () => {
  await using view = await renderReact(
    <MarkdownImageSourceProvider value={(source) => `/proxy/${source}`}>
      <ReadOnlyMarkdownView
        ariaLabel="Markdown preview"
        className="markdown-preview"
        value={
          '<details><summary>![icon](https://git.test/icon.png)</summary>\n\nBody\n\n</details>'
        }
        variant="embedded"
      />
    </MarkdownImageSourceProvider>,
  );

  await waitFor(() => {
    expect(view.container.querySelector('summary img')?.getAttribute('src')).toBe(
      '/proxy/https://git.test/icon.png',
    );
  });
});

test('ReadOnlyMarkdownView renders mermaid fences as diagram images', async () => {
  await using view = await renderReact(
    <ReadOnlyMarkdownView
      ariaLabel="Markdown preview"
      className="markdown-preview"
      value={'Intro.\n\n```mermaid\nflowchart TD\nview-->image\n```\n\n```ts\nconst a = 1;\n```\n'}
      variant="embedded"
    />,
  );

  await waitFor(() => {
    const image = view.container.querySelector<HTMLImageElement>('img.codiff-mermaid-diagram');
    expect(image?.getAttribute('src')).toMatch(/^data:image\/svg\+xml;charset=utf-8,/);
    expect(decodeURIComponent(image?.getAttribute('src') ?? '')).toContain('view-->image');
    expect(image?.getAttribute('width')).toBe('200');
    expect(image?.getAttribute('height')).toBe('100');
  });
  expect(view.container.querySelector('pre code')?.textContent).toContain('const a = 1;');
  expect(view.container.textContent).not.toContain('flowchart TD');
});

test('ReadOnlyMarkdownView renders mermaid fences inside collapsibles', async () => {
  await using view = await renderReact(
    <ReadOnlyMarkdownView
      ariaLabel="Markdown preview"
      className="markdown-preview"
      value={
        '<details open><summary>Diagram</summary>\n\n```Mermaid\nflowchart TD\ndetails-->image\n```\n\n</details>'
      }
      variant="embedded"
    />,
  );

  await waitFor(() => {
    expect(view.container.querySelector('details img.codiff-mermaid-diagram')).not.toBe(null);
  });
});

test('ReadOnlyMarkdownView shows the code and an error note when a diagram fails', async () => {
  mermaid.render.mockRejectedValueOnce(new Error('Parse error'));

  await using view = await renderReact(
    <ReadOnlyMarkdownView
      ariaLabel="Markdown preview"
      className="markdown-preview"
      value={'```mermaid\nflowchart TD\nbroken-->\n```\n'}
      variant="embedded"
    />,
  );

  await waitFor(() => {
    expect(view.container.querySelector('.codiff-mermaid-error')?.textContent).toBe(
      'Unable to render Mermaid diagram',
    );
  });
  expect(view.container.querySelector('pre code')?.textContent).toContain('broken-->');
  expect(view.container.querySelector('img.codiff-mermaid-diagram')).toBe(null);
  expect(view.container.querySelector('.codiff-mermaid-control')).toBe(null);
});

test('ReadOnlyMarkdownView falls back to source when the SVG image cannot be decoded', async () => {
  await using view = await renderDiagram('flowchart TD\ndecode-->failure');
  const image = view.container.querySelector('img.codiff-mermaid-diagram')!;

  await dispatch(image, new Event('error'));
  await waitFor(() => {
    expect(view.container.querySelector('.codiff-mermaid-error')?.textContent).toBe(
      'Unable to render Mermaid diagram',
    );
  });
  expect(view.container.querySelector('pre code')?.textContent).toContain('decode-->failure');
  expect(view.container.querySelector('img.codiff-mermaid-diagram')).toBe(null);

  // A cached result must not replace the fallback, and another diagram must still work.
  await view.rerender(
    <ReadOnlyMarkdownView
      ariaLabel="Markdown preview"
      className="markdown-preview"
      value={'```mermaid\nflowchart TD\ndecode-->recovered\n```\n'}
      variant="embedded"
    />,
  );
  await waitFor(() => {
    expect(view.container.querySelector('img.codiff-mermaid-diagram')).not.toBe(null);
  });
  expect(view.container.querySelector('.codiff-mermaid-error')).toBe(null);
});

test('GitHub editors expand emoji aliases in prose and keep code and unknown names literal', async () => {
  const onChange = vi.fn();
  await using view = await renderReact(
    <MarkdownEditor emojiShortcodes onChange={onChange} value="Looks good :+1" />,
  );
  const editor = () =>
    view.container.querySelector<HTMLElement & { editor: Editor }>('[role="textbox"]')!.editor;
  await waitFor(() => expect(editor()).toBeTruthy());
  await act(async () => {
    editor().commands.setTextSelection(editor().state.doc.content.size - 1);
    editor().commands.insertContent(':', { applyInputRules: true });
  });
  await waitFor(() => expect(onChange).toHaveBeenLastCalledWith('Looks good 👍'));
  await act(async () => {
    editor().commands.selectAll();
    const text = '**:tada:** :not_an_emoji: `:rocket:`\n\n```\n:+1:\n```';
    const paste = Object.assign(new Event('paste', { bubbles: true, cancelable: true }), {
      clipboardData: { files: [], getData: (type: string) => (type === 'text/plain' ? text : '') },
    });
    editor().view.dom.dispatchEvent(paste);
  });
  expect(editor().getText()).toContain('🎉 :not_an_emoji: :rocket:');
  expect(view.container.querySelector('pre code')?.textContent).toBe(':+1:');
});

test('GitHub emoji suggestions support keyboard selection, cancellation and aliases', async () => {
  const onChange = vi.fn();
  await using view = await renderReact(
    <MarkdownEditor emojiShortcodes onChange={onChange} value=":tada: `:rocket:` " />,
  );
  const textbox = () =>
    view.container.querySelector<HTMLElement & { editor: Editor }>('[role="textbox"]')!;
  await waitFor(() => expect(textbox()?.editor).toBeTruthy());
  const editor = textbox().editor;
  const type = async (text: string) =>
    act(async () => {
      editor.commands.insertContent(text);
    });
  const key = async (key: string) =>
    act(async () => {
      const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key });
      textbox().dispatchEvent(e);
      expect(e.defaultPrevented).toBe(true);
    });
  const selected = () =>
    document.getElementById(textbox().getAttribute('aria-activedescendant') ?? '')?.textContent;
  expect(editor.getText()).toContain('🎉 :rocket:');
  await act(async () => {
    editor.view.focus();
    editor.commands.setTextSelection(1);
  });
  await type(':+1');
  expect(selected()).toContain(':+1:');
  await key('Enter');
  expect(editor.getText()).toMatch(/^👍/);
  await type(' :');
  await key('ArrowDown');
  expect(selected()).toContain(':-1:');
  await key('Tab');
  expect(editor.getText()).toMatch(/^👍 👎/);
  await type(' :shi');
  await key('Escape');
  expect(selected()).toBeUndefined();
  expect(editor.getText()).toContain(':shi');
  await type('pit:');
  expect(view.container.querySelector('.codiff-emoji-image')?.textContent).toBe(':shipit:');
  expect(onChange.mock.calls.at(-1)?.[0]).toContain(':shipit:');
});

test('editable Markdown editors keep mermaid fences as code', async () => {
  mermaid.render.mockClear();

  await using view = await renderReact(
    <MarkdownEditor
      ariaLabel="Edit comment"
      value={'```mermaid\nflowchart TD\neditable-->code\n```\n'}
      variant="embedded"
    />,
  );

  await waitFor(() => {
    expect(view.container.querySelector('pre code')?.textContent).toContain('editable-->code');
  });
  expect(view.container.querySelector('img.codiff-mermaid-diagram')).toBe(null);
  expect(mermaid.render).not.toHaveBeenCalled();
});

test("rendered diagrams offer GitHub's zoom and pan controls plus source and copy", async () => {
  await using view = await renderDiagram('flowchart TD\ncontrols-->listed');

  for (const label of [
    'Zoom in',
    'Zoom out',
    'Reset view',
    'Pan up',
    'Pan down',
    'Pan left',
    'Pan right',
    'Show source',
    'Copy code',
  ]) {
    getButton(view.container, label);
  }
  expect(getTransform(view.container)).toBe('translate(0px) scale(1)');
});

test('diagram buttons zoom, pan, and reset the view', async () => {
  await using view = await renderDiagram('flowchart TD\nbuttons-->move');
  const { container } = view;

  await click(getButton(container, 'Zoom in'));
  expect(getTransform(container)).toBe('translate(0px) scale(1.25)');
  await click(getButton(container, 'Reset view'));
  await click(getButton(container, 'Zoom out'));
  expect(getTransform(container)).toBe('translate(0px) scale(0.8)');
  await click(getButton(container, 'Reset view'));

  await click(getButton(container, 'Pan up'));
  expect(getTransform(container)).toBe('translate(0px, 100px) scale(1)');
  await click(getButton(container, 'Pan left'));
  expect(getTransform(container)).toBe('translate(100px, 100px) scale(1)');
  await click(getButton(container, 'Pan down'));
  expect(getTransform(container)).toBe('translate(100px) scale(1)');
  await click(getButton(container, 'Pan right'));
  await click(getButton(container, 'Pan right'));
  expect(getTransform(container)).toBe('translate(-100px) scale(1)');

  await click(getButton(container, 'Reset view'));
  expect(getTransform(container)).toBe('translate(0px) scale(1)');
});

test('modifier scrolling zooms the diagram while plain scrolling is left alone', async () => {
  await using view = await renderDiagram('flowchart TD\nwheel-->zoom');
  const viewport = view.container.querySelector('.codiff-mermaid-viewport')!;

  const plain = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -500 });
  await dispatch(viewport, plain);
  expect(plain.defaultPrevented).toBe(false);
  expect(getTransform(view.container)).toBe('translate(0px) scale(1)');

  const command = new WheelEvent('wheel', {
    bubbles: true,
    cancelable: true,
    deltaY: -500,
    metaKey: true,
  });
  await dispatch(viewport, command);
  expect(command.defaultPrevented).toBe(true);
  expect(getTransform(view.container)).toBe('translate(0px) scale(2)');

  const pinch = new WheelEvent('wheel', {
    bubbles: true,
    cancelable: true,
    ctrlKey: true,
    deltaY: 50,
  });
  await dispatch(viewport, pinch);
  expect(pinch.defaultPrevented).toBe(true);
  expect(getTransform(view.container)).toBe('translate(0px) scale(1)');
});

test('dragging pans the diagram and double-clicking resets it', async () => {
  await using view = await renderDiagram('flowchart TD\ndrag-->pan');
  const viewport = view.container.querySelector('.codiff-mermaid-viewport')!;
  await dispatch(viewport, pointer('pointerdown', 10, 10, 2));
  await dispatch(viewport, pointer('pointermove', 40, 30));
  expect(getTransform(view.container)).toBe('translate(0px) scale(1)');

  await dispatch(viewport, pointer('pointerdown', 10, 10));
  await dispatch(viewport, pointer('pointermove', 25, 20));
  await dispatch(viewport, pointer('pointermove', 40, 30));
  await dispatch(viewport, pointer('pointerup', 40, 30));
  await dispatch(viewport, pointer('pointermove', 90, 90));
  expect(getTransform(view.container)).toBe('translate(30px, 20px) scale(1)');

  await dispatch(viewport, new MouseEvent('dblclick', { bubbles: true }));
  expect(getTransform(view.container)).toBe('translate(0px) scale(1)');
});

test('diagrams copy their Mermaid code and toggle to the source', async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  await using view = await renderDiagram('flowchart TD\ncopy-->source');
  const { container } = view;

  await click(getButton(container, 'Copy code'));
  await waitFor(() => {
    expect(writeText).toHaveBeenCalledWith('flowchart TD\ncopy-->source');
  });

  await click(getButton(container, 'Show source'));
  await waitFor(() => {
    expect(container.querySelector('.codiff-mermaid-source pre code')?.textContent).toContain(
      'copy-->source',
    );
  });
  expect(container.querySelector('img.codiff-mermaid-diagram')).toBe(null);
  getButton(container, 'Copy code');

  await click(getButton(container, 'Show diagram'));
  expect(container.querySelector('img.codiff-mermaid-diagram')).not.toBe(null);
  expect(container.querySelector('.codiff-mermaid-source')).toBe(null);
});

test('previews hide Markdown definitions, resolve references and keep literal examples intact', async () => {
  const value = [
    '[cloudflare-bot-data]: #eyJ9',
    '',
    'See [deployment][preview].',
    '',
    '[preview]: https://example.com/preview',
    '',
    '    [cloudflare-bot-data]: #literal',
  ].join('\n');
  await using preview = await renderReact(
    <ReadOnlyMarkdownView ariaLabel="Preview" className="preview" value={value} />,
  );
  await waitFor(() =>
    expect(preview.container.querySelector('a')?.getAttribute('href')).toBe(
      'https://example.com/preview',
    ),
  );
  expect(preview.container.textContent).not.toContain('#eyJ9');
  expect(preview.container.textContent).toContain('[cloudflare-bot-data]: #literal');
  expect(preview.container.querySelector('.codiff-markdown-source')).toBeNull();
  await using editor = await renderReact(<MarkdownEditor ariaLabel="Draft" value={value} />);
  await waitFor(() =>
    expect(editor.container.textContent).toContain('[cloudflare-bot-data]: #eyJ9'),
  );
});

test('read-only source blocks do not become draggable node selections', async () => {
  await using preview = await renderReact(
    <ReadOnlyMarkdownView
      ariaLabel="Preview"
      className="preview"
      value={'---\ntitle: Example\n---\n\nBody'}
    />,
  );
  await waitFor(() =>
    expect(preview.container.querySelector('.codiff-markdown-source')).not.toBeNull(),
  );
  const node = preview.container.querySelector<HTMLElement>('.codiff-markdown-source')!;
  expect(node.draggable).toBe(false);
  expect(node.classList.contains('ProseMirror-selectednode')).toBe(false);
});

test('static comments retain GitHub formatting, read-only tasks, links and emoji', async () => {
  const resolveSource = vi.fn((src: string) => src);
  const comment = (value: string) => (
    <MarkdownImageSourceProvider value={resolveSource}>
      <CommentMarkdown ariaLabel="Comment" value={value} />
    </MarkdownImageSourceProvider>
  );
  await using view = await renderReact(
    comment(
      '[See **this**](https://github.com) :+1: `:+1:`\n\n- [x] Done\n\n<!-- hidden -->\n\n| A |\n| - |\n| B |',
    ),
  );
  const { container } = view;
  await waitFor(() => expect(container.querySelector('a strong')?.textContent).toBe('this'));
  expect(container.querySelector('a')?.target).toBe('_blank');
  expect(container.textContent).toContain('👍 :+1:');
  expect(container.textContent).not.toContain('hidden');
  expect(container.querySelector('input:disabled:checked')).toBeTruthy();
  expect(container.querySelector('td')?.textContent).toBe('B');
  expect(container.querySelector('.ProseMirror')).toBeNull();
  await view.rerender(comment('![Graph](https://example.org/graph.png) :shipit:'));
  await waitFor(() => expect(resolveSource).toHaveBeenCalledWith('https://example.org/graph.png'));
  expect(container.querySelector('.codiff-emoji-image')).toBeTruthy();
  await view.rerender(comment('**Updated**'));
  expect(container.querySelector('strong')?.textContent).toBe('Updated');
});
