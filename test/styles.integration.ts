import { access, readdir, readFile } from 'node:fs/promises';
import { expect, test } from 'vitest';

test.each(['dist/assets', 'web/dist/client/__assets-v2'])(
  'keeps resets below Apollo in %s even when vendor CSS loads first',
  async (path) => {
    const dir = new URL('../' + path + '/', import.meta.url);
    const files = (await readdir(dir)).filter((name) => name.endsWith('.css'));
    const css = (await Promise.all(files.map((name) => readFile(new URL(name, dir), 'utf8')))).join(
      '\n',
    );
    expect(css).toMatch(/@layer\s+nkzw\s*\{/);
    expect(css).toMatch(/@layer\s+nkzw\.base\s*\{/);
    expect(css).not.toMatch(/@layer\s+base\b/);
  },
);

test('ships the fonts referenced by the bundled core stylesheet', async () => {
  const stylesheet = new URL('../core/dist/style.css', import.meta.url);
  const css = await readFile(stylesheet, 'utf8');
  const fonts = [...css.matchAll(/url\(["']?([^"')]+\.woff2)["']?\)/g)];
  expect(fonts.length).toBeGreaterThan(0);
  for (const [, path] of fonts) {
    await access(new URL(path, stylesheet));
  }
});
