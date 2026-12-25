/// <reference types="vite-plus/client" />
import DefaultTheme from 'vitepress/theme';
import { h } from 'vue';
import darkIcon from '../../../public/icon-dark.svg';
import lightIcon from '../../../src/assets/icon.webp';
import '@nkzw/design/tokens.css';
import './style.css';

const icon = (src: string, mode: 'dark' | 'light') =>
  h('img', { alt: '', class: `guide-logo ${mode}-only`, src });

export default {
  extends: DefaultTheme,
  Layout: () =>
    h(DefaultTheme.Layout, null, {
      'nav-bar-title-before': () => [icon(lightIcon, 'light'), icon(darkIcon, 'dark')],
    }),
};
