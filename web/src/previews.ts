import { DesktopIcon } from '@phosphor-icons/react/Desktop';
import { TerminalWindowIcon } from '@phosphor-icons/react/TerminalWindow';
import darkPreview from './assets/codiff-dark.webp';
import lightPreview from './assets/codiff-light.webp';
import darkTerminal from './assets/codiff-tui-dark.webp';
import lightTerminal from './assets/codiff-tui-light.webp';

export const previews = [
  {
    alt: 'Codiff Inbox showing a pull request and its review findings',
    dark: darkPreview,
    icon: DesktopIcon,
    label: 'Desktop app',
    light: lightPreview,
    slug: 'index',
  },
  {
    alt: 'Codiff terminal showing a split diff with production files above tests',
    dark: darkTerminal,
    icon: TerminalWindowIcon,
    label: 'Terminal',
    light: lightTerminal,
    slug: 'terminal',
  },
];
