import { chapters, parseGuide } from './content.ts';

const files = import.meta.glob<string>('../../guide/*.md', {
  eager: true,
  import: 'default',
  query: '?raw',
});

// Keep the outline, full-text search and server-rendered anchors in sync.
// Ignore headings inside fenced command examples.
function splitSections(source: string) {
  const markdown = source.replaceAll('](./', '](/guide/').replaceAll(/<kbd>(.*?)<\/kbd>/g, '`$1`');
  const headings = [...markdown.matchAll(/^```[^]*?^```$|^(#{2,3}) (.+)$/gm)].filter(
    (match) => match[1],
  );
  const intro = markdown.slice(0, headings[0]?.index).trim();
  const sections = headings.map((heading, index) => {
    const label = heading[2].replaceAll('`', '').trim();
    const id = label
      .toLowerCase()
      .replaceAll(/[^\w -]/g, '')
      .replaceAll(' ', '-');
    const body = markdown
      .slice(heading.index + heading[0].length, headings[index + 1]?.index)
      .trim();
    return { body, id, label, nested: heading[1] === '###' };
  });
  return { intro, sections };
}

export const pages = chapters.flatMap(({ name, slugs }) =>
  slugs.map((slug) => {
    const { markdown, ...page } = parseGuide(slug, files[`../../guide/${slug}.md`]);
    return { ...page, chapter: name, ...splitSections(markdown) };
  }),
);
