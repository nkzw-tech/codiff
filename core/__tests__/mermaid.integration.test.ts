/**
 * @vitest-environment jsdom
 */

import { afterEach, expect, test, vi } from 'vite-plus/test';
import { getCachedMermaidDiagram, renderMermaidDiagram } from '../lib/mermaid.ts';

afterEach(() => vi.restoreAllMocks());

test('Mermaid image nodes never reach the browser and the queue stays usable', async () => {
  const image = vi.spyOn(window, 'Image');

  for (const metadata of [
    'img: "https://example.com/slow.png"',
    String.raw`"\u0069mg": "https://example.com/escaped.png"`,
    'img: "data:image/png;base64,iVBORw0KGgo="',
  ]) {
    const code = `flowchart TD\nA@{${metadata}, label: "Image"}`;
    await expect(renderMermaidDiagram(code, 'default')).rejects.toThrow(
      'Images are not supported in Mermaid diagrams',
    );
    expect(getCachedMermaidDiagram(code, 'default')).toBe(null);
  }
  expect(image).not.toHaveBeenCalled();
  await expect(
    renderMermaidDiagram('flowchart TD\nqueue-->continues', 'default'),
  ).resolves.toMatchObject({
    height: expect.any(Number),
    src: expect.stringMatching(/^data:image\/svg\+xml/),
    width: expect.any(Number),
  });
});

test('Mermaid renders SVG labels even when diagram text requests HTML', async () => {
  for (const directive of [
    '---\nconfig:\n  htmlLabels: true\n  flowchart:\n    htmlLabels: true\n  securityLevel: loose\n  secure: []\n---',
    '%%{init: {"htmlLabels": true, "flowchart": {"htmlLabels": true}, "securityLevel": "loose", "secure": []}}%%',
  ]) {
    const diagram = await renderMermaidDiagram(
      `${directive}\nflowchart TD\nA["One<br/>Two"]-->B`,
      'dark',
    );
    const svg = decodeURIComponent(diagram.src);
    expect(svg).toContain('One');
    expect(svg).toContain('Two');
    expect(svg).not.toMatch(/<foreignObject|<img\b/i);
  }
});
