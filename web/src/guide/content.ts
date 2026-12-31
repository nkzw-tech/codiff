export const chapters = [
  { name: 'Introduction', slugs: ['index', 'why', 'agents'] },
  {
    name: 'Review',
    slugs: ['local-changes', 'pull-requests', 'walkthroughs', 'terminal', 'web-panel', 'sharing'],
  },
  { name: 'Inbox', slugs: ['inbox', 'agent-reviews', 'notifications', 'background-updates'] },
  { name: 'Reference', slugs: ['cli', 'configuration', 'shortcuts', 'relay'] },
];

export function parseGuide(slug: string, source: string) {
  const match = /^---\r?\ndescription: (.+)\r?\n---\s+# (.+)\r?\n/.exec(source);
  if (!match) {
    throw new Error(`Missing description or title in ${slug}.md`);
  }
  const [, description, title] = match;
  const markdown = source.slice(match[0].length).trim();
  const href = slug === 'index' ? '/guide' : (`/guide/${slug}` as const);
  return { description, href, markdown, slug, title } as const;
}
