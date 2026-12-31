// @vitest-environment jsdom

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';

const auth = vi.hoisted(() => ({
  signIn: {
    social: vi.fn(),
  },
  signOut: vi.fn(),
  useSession: vi.fn(),
}));
const params = vi.hoisted(() => ({ code: 'share-code', slug: 'shared-slug' }));
const suspendedPage = vi.hoisted(() => new Promise<never>(() => {}));

vi.mock('void/client/react', () => ({ auth }));
vi.mock('@void/react', () => ({
  Link: (props: ComponentProps<'a'>) => <a {...props} />,
  useParams: () => params,
}));
vi.mock('./sharing/ConnectPage.tsx', () => ({
  default: () => {
    throw suspendedPage;
  },
}));
vi.mock('./sharing/StatsPage.tsx', () => ({
  default: () => <main className="codiff-web-stats">Stats</main>,
}));
vi.mock('./sharing/WalkthroughPage.tsx', () => ({
  default: () => {
    throw suspendedPage;
  },
}));

import ErrorPage from '../pages/_error.tsx';
import MissingPage from '../pages/_not-found.tsx';
import ConnectRoute from '../pages/connect/[code].tsx';
import StatsRoute from '../pages/stats.tsx';
import WalkthroughRoute from '../pages/w/[slug].tsx';
import App from './App.tsx';
import PageSuspense from './PageSuspense.tsx';

let container: HTMLDivElement;
let root: Root;

const click = async (element: HTMLElement) => {
  await act(async () => {
    element.click();
    await Promise.resolve();
  });
};

beforeEach(() => {
  (
    globalThis as typeof globalThis & {
      IS_REACT_ACT_ENVIRONMENT: boolean;
    }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  window.history.replaceState({}, '', '/?source=homepage#guide');
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  auth.signIn.social.mockReset().mockResolvedValue({});
  auth.signOut.mockReset().mockResolvedValue({});
  auth.useSession.mockReset();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

test.each([WalkthroughRoute, ConnectRoute])(
  'uses the shared Thinking state while loading %s',
  async (Page) => {
    auth.useSession.mockReturnValue({ data: null, isPending: false });

    await act(async () =>
      root.render(
        <PageSuspense>
          <Page />
        </PageSuspense>,
      ),
    );

    const loading = container.querySelector('[role="status"]');
    expect(loading?.textContent).toBe('Thinking…');
    expect(loading?.className).toBe('review-source-loading loading pulse italic');
    expect(loading?.parentElement?.className).toBe('codiff-web-page-thinking');
  },
);

test('shows a recovery link and a reference for unexpected page failures', async () => {
  const error = {
    id: 'ref-123',
    message: 'Internal Server Error',
    origin: 'server' as const,
    status: 500,
  };
  await act(async () => root.render(<ErrorPage error={error} />));
  expect(container.textContent).toContain('ref-123');
  expect(container.querySelector('a')?.getAttribute('href')).toBe('/');
  await act(async () => root.render(<MissingPage error={{ ...error, status: 404 }} />));
  expect(container.querySelector('h1')?.textContent).toBe('Page not found');
  expect(container.textContent).not.toContain('ref-123');
});

test('renders stats inside the standard public shell and header', async () => {
  auth.useSession.mockReturnValue({ data: null, isPending: false });

  await act(async () => root.render(<StatsRoute />));

  expect(container.querySelector('.codiff-web-shell')).not.toBeNull();
  expect(container.querySelector('.nkzw-header[data-nkzw-align=center]')).not.toBeNull();
  expect(container.querySelector('.nkzw-footer[data-nkzw-layout=inline]')).not.toBeNull();
  expect(container.querySelector('.codiff-web-stats')?.textContent).toBe('Stats');
});

test('only highlights the current homepage section', async () => {
  auth.useSession.mockReturnValue({ data: null, isPending: false });
  window.history.replaceState({}, '', '/');
  await act(async () => root.render(<App />));
  const header = container.querySelector('header')!;
  const selected = () =>
    Array.from(header.querySelectorAll('a[aria-current]'), (link) => link.textContent);
  expect(selected()).toEqual([]);
  for (const hash of ['install', 'commands', '']) {
    await act(async () => {
      window.history.replaceState({}, '', '/' + (hash ? '#' + hash : ''));
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(selected()).toEqual(hash ? [hash === 'install' ? 'Install' : 'Commands'] : []);
  }
});

test('shows the aligned public guide and starts GitHub sign-in from the header', async () => {
  auth.useSession.mockReturnValue({ data: null, isPending: false });

  await act(async () => root.render(<App />));

  for (const region of ['header', 'h1']) {
    const logo = container.querySelector(region + ' picture')!;
    expect(logo.querySelector('img')?.getAttribute('src')).toContain('icon.webp');
    expect(
      logo.querySelector('source[media="(prefers-color-scheme: dark)"]')?.getAttribute('srcset'),
    ).toBe('/icon-dark.svg');
  }
  expect(container.textContent).toContain('Review code on your desktop or in the terminal');
  expect(container.textContent).toContain('$codiff share');
  expect(container.textContent).toContain('$codiff share pr 131');
  expect(container.textContent).toContain('codiff --share pr 232');
  expect(container.textContent).not.toContain('codiff mr');
  expect(container.textContent).not.toContain('$codiff share mr');
  const signIn = container.querySelector<HTMLButtonElement>(
    'header [aria-label="Sign in with GitHub"]',
  );
  const footer = container.querySelector('.nkzw-footer');
  expect(footer?.querySelector('.nkzw-nakazawa')?.getAttribute('href')).toBe(
    'https://nakazawa.tech',
  );
  expect(container.querySelector('.codiff-web-guide-intro a')?.getAttribute('href')).toBe(
    'https://github.com/nkzw-tech/codiff/releases/latest',
  );
  for (const region of ['header', 'footer']) {
    expect(container.querySelector(region + ' .nkzw-site-github')?.getAttribute('href')).toBe(
      'https://github.com/nkzw-tech/codiff',
    );
  }
  await click(signIn!);

  expect(auth.signIn.social).toHaveBeenCalledWith({
    callbackURL: '/?source=homepage#guide',
    errorCallbackURL: '/?source=homepage#guide',
    provider: 'github',
  });
});

test('switches the homepage preview between desktop and terminal in both themes', async () => {
  auth.useSession.mockReturnValue({ data: null, isPending: false });
  await act(async () => root.render(<App />));

  const preview = container.querySelector('aside[aria-label="Codiff preview"]')!;
  const [desktop, terminal] = preview.querySelectorAll<HTMLInputElement>('input[type="radio"]');
  for (const [button, filename] of [
    [terminal, 'codiff-tui'],
    [desktop, 'codiff'],
  ] as const) {
    await click(button);
    expect(preview.querySelector(':checked')).toBe(button);
    expect(preview.querySelector('img')?.src).toContain(filename + '-light.webp');
    expect(
      preview.querySelector('source[media="(prefers-color-scheme: dark)"]')?.getAttribute('srcset'),
    ).toContain(filename + '-dark.webp');
  }
});

test('shows the matching authenticated account menu and signs out', async () => {
  auth.useSession.mockReturnValue({
    data: {
      user: {
        image: 'https://example.com/avatar.png',
        name: 'Ada Lovelace',
      },
    },
    isPending: false,
  });

  await act(async () => root.render(<App />));

  expect(container.querySelector('[aria-label="Sign in with GitHub"]')).toBeNull();
  expect(container.querySelector('.codiff-web-user-name')?.textContent).toBe('Ada Lovelace');
  expect(
    container.querySelector<HTMLImageElement>('.codiff-web-user-menu-trigger img.nkzw-avatar')?.src,
  ).toBe('https://example.com/avatar.png');
  const trigger = container.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]');
  expect(trigger?.getAttribute('aria-label')).toBe('Account menu for Ada Lovelace');

  await click(trigger!);
  const signOut = document.body.querySelector<HTMLElement>('[role="menuitem"]');
  expect(signOut?.textContent).toBe('Sign out');
  await click(signOut!);

  expect(auth.signOut).toHaveBeenCalledOnce();
  expect(document.body.textContent).not.toContain('Sign out');
});

test('keeps the account menu open when GitHub sign-out fails', async () => {
  const request = Promise.withResolvers<void>();
  auth.signOut.mockReturnValueOnce(request.promise);
  auth.useSession.mockReturnValue({
    data: {
      user: {
        image: null,
        name: 'Ada Lovelace',
      },
    },
    isPending: false,
  });

  await act(async () => root.render(<App />));
  expect(
    container.querySelector('.codiff-web-user-menu-trigger .nkzw-avatar[data-fallback]')
      ?.textContent,
  ).toBe('AL');

  await click(container.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!);
  const signOut = document.body.querySelector<HTMLButtonElement>('[role="menuitem"]')!;
  await click(signOut);
  expect(signOut.textContent).toBe('Sign out');
  expect(signOut.hasAttribute('data-disabled')).toBe(true);
  await click(signOut);
  expect(auth.signOut).toHaveBeenCalledOnce();

  await act(async () => request.reject(new Error('Network unavailable.')));
  expect(signOut.hasAttribute('data-disabled')).toBe(false);
  expect(document.body.querySelector('[role="alert"]')?.textContent).toBe(
    'Unable to sign out. Try again.',
  );

  await click(signOut);
  expect(auth.signOut).toHaveBeenCalledTimes(2);
  expect(document.body.querySelector('[role="menu"]')).toBeNull();
});
