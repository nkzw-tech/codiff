import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chapters, parseGuide } from '../src/guide/content.ts';

export async function writeGuide(root: string, clientDir: string) {
  const dir = resolve(clientDir, 'guide');
  await mkdir(dir, { recursive: true });
  const index = ['# Codiff', '> Learn how to review code with Codiff.'];
  const full = [];
  const files = ['llms.txt', 'llms-full.txt'];
  for (const { name, slugs } of chapters) {
    const links = [];
    for (const slug of slugs) {
      const filename = slug + '.md';
      const { description, markdown, title } = parseGuide(
        slug,
        await readFile(resolve(root, 'guide', filename), 'utf8'),
      );
      const text = `# ${title}\n\n${markdown.replaceAll(/\]\(\.\/([\w-]+)/g, '](https://codiff.dev/guide/$1.md')}\n`;
      await writeFile(resolve(dir, filename), text);
      files.push(filename);
      full.push(text);
      links.push(`- [${title}](https://codiff.dev/guide/${filename}): ${description}`);
    }
    index.push('## ' + name, links.join('\n'));
  }
  const contents = index.join('\n\n') + '\n';
  await writeFile(resolve(clientDir, 'llms.txt'), contents);
  await writeFile(resolve(dir, 'llms.txt'), contents);
  await writeFile(resolve(dir, 'llms-full.txt'), full.join('\n'));
  return files;
}
