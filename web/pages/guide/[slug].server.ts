import { defineHandler, defineHead } from 'void';
import { pages } from '../../src/guide/pages.ts';

export const loader = defineHandler((c) => {
  const slug = c.req.param('slug') ?? 'index';
  const index = pages.findIndex((page) => page.slug === slug);
  return index < 0 ? c.notFound() : { index };
});

export const head = defineHead<{ index: number }>((_, { index }) => {
  const { description, href, title } = pages[index];
  const url = 'https://codiff.dev' + href;
  return {
    link: [{ href: url, rel: 'canonical' }],
    meta: [
      { content: description, name: 'description' },
      { content: title + ' · Codiff', property: 'og:title' },
      { content: description, property: 'og:description' },
      { content: url, property: 'og:url' },
    ],
    title: title + ' · Codiff',
  };
});
