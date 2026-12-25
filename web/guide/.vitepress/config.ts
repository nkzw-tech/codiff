import { resolve } from 'node:path';
import { defineConfig } from 'vitepress';
import llmstxt from 'vitepress-plugin-llms';

const github = 'https://github.com/nkzw-tech/codiff';

export default defineConfig({
  base: '/guide/',
  cleanUrls: true,
  description: 'Learn how to review code with Codiff.',
  head: [
    ['link', { href: '/icon.png', rel: 'icon' }],
    [
      'link',
      {
        href: '/icon-dark.svg',
        media: '(prefers-color-scheme: dark)',
        rel: 'icon',
        type: 'image/svg+xml',
      },
    ],
  ],
  lang: 'en',
  themeConfig: {
    editLink: { pattern: `${github}/edit/main/web/guide/:path` },
    logoLink: { link: 'https://codiff.dev/', target: '_self' },
    nav: [{ link: `${github}/releases`, text: 'Releases' }],
    outline: [2, 3],
    search: { provider: 'local' },
    sidebar: [
      {
        items: [
          { link: '/', text: 'Getting Started' },
          { link: '/why', text: 'Why Codiff' },
          { link: '/agents', text: 'Set Up Your Agent' },
        ],
        text: 'Introduction',
      },
      {
        items: [
          { link: '/local-changes', text: 'Local Changes' },
          { link: '/pull-requests', text: 'Pull Requests' },
          { link: '/walkthroughs', text: 'Walkthroughs' },
          { link: '/terminal', text: 'In the Terminal' },
          { link: '/web-panel', text: 'In the Browser' },
          { link: '/sharing', text: 'Share a Review' },
        ],
        text: 'Review',
      },
      {
        items: [
          { link: '/inbox', text: 'Overview' },
          { link: '/agent-reviews', text: 'Agent Reviews' },
          { link: '/notifications', text: 'Notifications' },
          { link: '/background-updates', text: 'Background Updates' },
        ],
        text: 'Inbox',
      },
      {
        items: [
          { link: '/cli', text: 'CLI' },
          { link: '/configuration', text: 'Configuration' },
          { link: '/shortcuts', text: 'Keyboard Shortcuts' },
          { link: '/relay', text: 'Self-Hosting the Relay' },
        ],
        text: 'Reference',
      },
    ],
    socialLinks: [{ icon: 'github', link: github }],
  },
  title: 'Codiff',
  vite: {
    plugins: [llmstxt({ domain: 'https://codiff.dev', excludeIndexPage: false })],
    // The dev server cannot resolve relative images outside this folder.
    resolve: { alias: { '@assets': resolve(import.meta.dirname, '../../src/assets') } },
  },
});
