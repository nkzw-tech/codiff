// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';

const fate = vi.hoisted(() => ({
  clearFailedReads: vi.fn(),
  useRequest: vi.fn(),
}));

vi.mock('react-fate', () => ({
  useFateClient: () => fate,
  useRequest: fate.useRequest,
  useView: (_view: unknown, ref: unknown) => ref,
  useViews: (_view: unknown, refs: unknown) => refs,
  view: () => (selection: unknown) => selection,
}));

import StatsPage from './StatsPage.tsx';

const days = Array.from({ length: 7 }, (_, index) => {
  const date = new Date(Date.UTC(2026, 5, 20 + index)).toISOString().slice(0, 10);
  return {
    date,
    id: `share-stats-day:${date}`,
    walkthroughs: 6 - index,
  };
});

const stats = {
  days,
  id: 'share-stats',
  totalWalkthroughs: 567,
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (
    globalThis as typeof globalThis & {
      IS_REACT_ACT_ENVIRONMENT: boolean;
    }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  fate.useRequest.mockReset().mockReturnValue({ sharingStats: stats });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

test('matches the Codiff stats layout with public share series', async () => {
  await act(async () => root.render(<StatsPage />));

  expect(document.title).toBe('Usage · Codiff');
  expect(container.querySelector('h1')?.textContent).toBe('Codiff usage');
  expect(container.textContent).toContain('567');
  expect(container.textContent).toContain('Walkthroughs shared');
  const chart = container.querySelector('svg[aria-label="Daily shares over the last 7 days"]')!;
  await act(async () => {
    chart.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
  });
  expect(container.querySelector('output')?.textContent).toContain('Shares 6');
  for (const day of days.slice(1)) {
    await act(async () => {
      chart.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }));
    });
    expect(container.querySelector('output')?.textContent).toContain('Shares ' + day.walkthroughs);
  }
  expect(fate.useRequest).toHaveBeenCalledWith({
    sharingStats: {
      view: expect.any(Object),
    },
  });
});

test('shows the lifetime total without a fractional axis for an inactive week', async () => {
  fate.useRequest.mockReturnValue({
    sharingStats: { ...stats, days: days.map((day) => ({ ...day, walkthroughs: 0 })) },
  });
  await act(async () => root.render(<StatsPage />));
  expect(container.textContent).toContain('567');
  expect(container.textContent).toContain('No walkthroughs shared in the last 7 days.');
  expect(container.querySelector('.nkzw-plot')).toBeNull();
});

test('retries a failed statistics read without reloading the page', async () => {
  using _log = vi.spyOn(console, 'error').mockImplementation(() => {});
  fate.useRequest.mockImplementation(() => {
    if (!fate.clearFailedReads.mock.calls.length) {
      throw new Error('Network unavailable');
    }
    return { sharingStats: stats };
  });
  await act(async () => root.render(<StatsPage />));
  expect(container.textContent).toContain('Unable to load');
  await act(async () => container.querySelector('button')!.click());
  expect(fate.clearFailedReads).toHaveBeenCalledOnce();
  expect(container.textContent).toContain('567');
});
