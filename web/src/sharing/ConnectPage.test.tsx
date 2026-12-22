// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';

const auth = vi.hoisted(() => ({
  useSession: vi.fn(),
}));

const { client, useRequest, useView } = vi.hoisted(() => ({
  client: { clearFailedReads: vi.fn(), request: vi.fn() },
  useRequest: vi.fn(),
  useView: vi.fn(),
}));

const router = vi.hoisted(() => ({ query: new URLSearchParams(), visit: vi.fn() }));
const createFateClient = vi.hoisted(() => vi.fn());
vi.mock('@void/react', () => ({ useRouter: () => router }));
vi.mock('react-fate/client', () => ({ createFateClient }));
vi.mock('void/client/react', () => ({ auth }));
vi.mock('react-fate', () => ({
  FateClient: ({ children }: { children: ReactNode }) => children,
  useFateClient: () => client,
  useRequest,
  useView,
  view: () => (definition: unknown) => definition,
}));

import ConnectPage from './ConnectPage.tsx';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (
    globalThis as typeof globalThis & {
      IS_REACT_ACT_ENVIRONMENT: boolean;
    }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  router.query = new URLSearchParams('secret=upload-secret');
  router.visit.mockReset();
  createFateClient.mockReset().mockReturnValue(client);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  auth.useSession.mockReset().mockReturnValue({
    data: { user: { id: 'github-user' } },
    isPending: false,
  });
  useRequest.mockReset();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

test('uses the shared Thinking state while the GitHub session loads', async () => {
  auth.useSession.mockReturnValue({ data: null, isPending: true });

  await act(async () => root.render(<ConnectPage code="share-code" />));

  const loading = container.querySelector('[role="status"]');
  expect(loading?.textContent).toBe('Thinking…');
  expect(loading?.className).toBe('review-source-loading loading pulse italic');
});

test('reports authenticated upload failures as server errors instead of sign-in failures', async () => {
  useRequest.mockImplementation(() => {
    throw new Error('fate: transport does not support live views.');
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});

  await act(async () => root.render(<ConnectPage code="share-code" />));

  expect(container.textContent).toContain('Unable to authorize upload');
  expect(container.textContent).toContain('fate: transport does not support live views.');
  expect(container.textContent).not.toContain('Upload authorization required');
  const retry = container.querySelector('button')!;
  expect(retry.textContent).toBe('Retry');
  useRequest.mockReturnValue({ uploadIntentByCode: null });
  await act(async () => retry.click());
  expect(client.clearFailedReads).toHaveBeenCalledOnce();
  expect(container.textContent).toContain('invalid or expired');
});

test('replaces the authorization link with the uploaded walkthrough', async () => {
  useRequest.mockReturnValue({ uploadIntentByCode: { id: 'intent' } });
  useView.mockReturnValue({
    expiresAt: Date.now() + 7000,
    status: 'uploaded',
    walkthroughSlug: 'demo',
  });
  await act(async () => root.render(<ConnectPage code="share-code" />));
  expect(router.visit).toHaveBeenCalledWith(
    { params: { slug: 'demo' }, pathname: '/w/[slug]' },
    { replace: true },
  );
});

test('polls once more at the upload deadline and stops', async () => {
  vi.useFakeTimers();
  try {
    useRequest.mockReturnValue({ uploadIntentByCode: { id: 'intent' } });
    useView.mockReturnValue({ expiresAt: Date.now() + 7000, status: 'claimed' });
    client.request.mockResolvedValue({});
    await act(async () => root.render(<ConnectPage code="share-code" />));
    expect(createFateClient).toHaveBeenCalledWith({
      headers: { 'x-codiff-upload-secret': 'upload-secret' },
      requestMode: 'network-only',
    });
    await act(async () => vi.advanceTimersByTimeAsync(5000).then(() => {}));
    expect(client.request).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(2000).then(() => {}));
    expect(container.textContent).toContain('Share link expired');
    await act(async () => vi.advanceTimersByTimeAsync(30_000).then(() => {}));
    expect(client.request).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
