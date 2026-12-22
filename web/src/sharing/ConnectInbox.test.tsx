// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vite-plus/test';
import ConnectInbox from '../../pages/inbox/connect.tsx';

const auth = vi.hoisted(() => ({ useSession: vi.fn() }));
vi.mock('void/client/react', () => ({ auth }));

afterEach(() => {
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

test('preserves the device across sign-in and waits for explicit approval', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const fetch = vi.fn(async () => Response.json({ ok: true }));
  vi.stubGlobal('fetch', fetch);
  const device = 'abc123ef'.repeat(8);
  history.replaceState(null, '', '/inbox/connect#' + device);
  const container = document.createElement('div');
  const root = createRoot(container);
  auth.useSession.mockReturnValue({ data: null, isPending: false });
  await act(async () => root.render(<ConnectInbox />));
  expect(location.hash).toBe('');
  expect(container.textContent).toContain('Sign in with GitHub');
  auth.useSession.mockReturnValue({ data: { user: { username: 'viewer' } }, isPending: false });
  await act(async () => root.render(<ConnectInbox key="return" />));
  expect(container.textContent).toContain('@viewer');
  expect(container.textContent).toContain('ABC1-23EF');
  expect(fetch).not.toHaveBeenCalled();
  await act(async () => container.querySelector('button')!.click());
  expect(fetch).toHaveBeenCalledWith(
    '/api/inbox/connect',
    expect.objectContaining({ body: JSON.stringify({ device }), method: 'POST' }),
  );
  expect(container.textContent).toContain('Inbox connected');
  await act(async () => root.render(<ConnectInbox key="after" />));
  expect(container.textContent).toContain('Open this link from Codiff');
  await act(async () => root.unmount());
});
