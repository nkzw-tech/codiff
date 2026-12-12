/**
 * @vitest-environment jsdom
 */

import { act } from 'react';
import { expect, test } from 'vite-plus/test';
import type { NarrativeNavigation } from '../app/components/walkthrough/useNarrativeNavigation.ts';
import { useNarrativeNavigation } from '../app/components/walkthrough/useNarrativeNavigation.ts';
import type { NarrativeWalkthrough, WalkthroughStop } from '../types.ts';
import { renderReact } from './helpers/react.tsx';

const stop = (id: string): WalkthroughStop => ({
  added: 1,
  deleted: 0,
  hunkIds: [],
  hunks: [],
  id,
  importance: 'normal',
  prose: id,
  title: id,
});

const walkthrough: NarrativeWalkthrough = {
  agent: 'codex',
  chapters: [
    {
      blurb: 'Main path',
      icon: 'path',
      id: 'main',
      stops: [stop('first'), stop('second'), stop('third')],
      title: 'Main',
    },
  ],
  focus: 'Focus',
  generatedAt: '2026-06-08T00:00:00.000Z',
  kind: 'narrative',
  repo: { branch: 'main', root: '/repo' },
  source: { type: 'working-tree' },
  support: [],
  title: 'Walkthrough',
  version: 4,
};

function NavigationHarness({
  manual = false,
  onNavigation,
}: {
  manual?: boolean;
  onNavigation: (navigation: NarrativeNavigation) => void;
}) {
  const navigation = useNarrativeNavigation(walkthrough, [], '', manual);
  onNavigation(navigation);
  return null;
}

test.each([false, true])(
  'navigation and scrolling respect manual completion = %s',
  async (manual) => {
    let navigation!: NarrativeNavigation;
    await using _view = await renderReact(
      <NavigationHarness manual={manual} onNavigation={(next) => (navigation = next)} />,
    );
    expect([...navigation.visited]).toEqual(manual ? [] : ['first']);
    await act(async () => navigation.goNext());
    await act(async () => navigation.releaseStopScrollLock());
    await act(async () => navigation.syncIndexFromScroll(2));
    expect(navigation.index).toBe(2);
    expect([...navigation.visited]).toEqual(manual ? [] : ['first', 'second', 'third']);
    await act(async () => navigation.syncSupportFromScroll());
    expect(navigation.supportVisited).toBe(!manual);
    await act(async () => navigation.openSupport());
    expect(navigation.supportVisited).toBe(!manual);
  },
);

test('switching to manual keeps the reading position and clears automatic checks', async () => {
  let navigation!: NarrativeNavigation;
  const render = (manual: boolean) => (
    <NavigationHarness manual={manual} onNavigation={(next) => (navigation = next)} />
  );
  await using view = await renderReact(render(false));
  await act(async () => navigation.goStop(2));
  await view.rerender(render(true));
  expect(navigation.index).toBe(2);
  expect(navigation.visited.size).toBe(0);
  await act(async () => navigation.toggleReviewed?.());
  expect([...navigation.visited]).toEqual(['third']);
  await act(async () => navigation.goPrev());
  expect([...navigation.visited]).toEqual(['third']);
  await view.rerender(render(false));
  expect(navigation.index).toBe(1);
  expect([...navigation.visited]).toEqual(['second']);
});

test('clicked walkthrough stops hold selection until target reached or user scroll input releases it', async () => {
  const navigationRef: { current: NarrativeNavigation | null } = {
    current: null,
  };
  const getNavigation = () => {
    if (!navigationRef.current) {
      throw new Error('Navigation did not render.');
    }
    return navigationRef.current;
  };

  await using _view = await renderReact(
    <NavigationHarness onNavigation={(next) => (navigationRef.current = next)} />,
  );

  expect(getNavigation().index).toBe(0);
  await act(async () => {
    getNavigation().goStop(2);
  });
  expect(getNavigation().index).toBe(2);
  await act(async () => {
    getNavigation().syncIndexFromScroll(1);
  });
  expect(getNavigation().index).toBe(2);
  await act(async () => {
    getNavigation().syncIndexFromScroll(2);
  });
  expect(getNavigation().index).toBe(2);
  await act(async () => {
    getNavigation().syncIndexFromScroll(1);
  });
  expect(getNavigation().index).toBe(1);
  await act(async () => {
    getNavigation().goStop(2);
  });
  expect(getNavigation().index).toBe(2);
  await act(async () => {
    getNavigation().releaseStopScrollLock();
    getNavigation().syncIndexFromScroll(1);
  });
  expect(getNavigation().index).toBe(1);
});

test('support navigation holds support mode until the support block is reached', async () => {
  const navigationRef: { current: NarrativeNavigation | null } = {
    current: null,
  };
  const getNavigation = () => {
    if (!navigationRef.current) {
      throw new Error('Navigation did not render.');
    }
    return navigationRef.current;
  };

  await using _view = await renderReact(
    <NavigationHarness onNavigation={(next) => (navigationRef.current = next)} />,
  );

  await act(async () => {
    getNavigation().goStop(2);
  });
  expect(getNavigation().index).toBe(2);
  await act(async () => {
    getNavigation().openSupport();
  });
  expect(getNavigation().mode).toBe('support');
  expect(getNavigation().supportVisited).toBe(true);
  await act(async () => {
    getNavigation().syncIndexFromScroll(1);
  });
  expect(getNavigation().mode).toBe('support');
  expect(getNavigation().index).toBe(2);
  await act(async () => {
    getNavigation().syncSupportFromScroll();
  });
  expect(getNavigation().mode).toBe('support');
  await act(async () => {
    getNavigation().releaseStopScrollLock();
    getNavigation().syncIndexFromScroll(1);
  });
  expect(getNavigation().mode).toBe('stop');
  expect(getNavigation().index).toBe(1);
});

test('scrolling across support blocks does not hijack a pending stop scroll', async () => {
  const navigationRef: { current: NarrativeNavigation | null } = {
    current: null,
  };
  const getNavigation = () => {
    if (!navigationRef.current) {
      throw new Error('Navigation did not render.');
    }
    return navigationRef.current;
  };

  await using _view = await renderReact(
    <NavigationHarness onNavigation={(next) => (navigationRef.current = next)} />,
  );

  await act(async () => {
    getNavigation().goStop(1);
  });
  expect(getNavigation().mode).toBe('stop');
  await act(async () => {
    getNavigation().syncSupportFromScroll();
  });
  expect(getNavigation().mode).toBe('stop');
  expect(getNavigation().index).toBe(1);
  await act(async () => {
    getNavigation().syncIndexFromScroll(1);
  });
  await act(async () => {
    getNavigation().syncSupportFromScroll();
  });
  expect(getNavigation().mode).toBe('support');
});

test('stop and support scroll requests share one monotonic nonce sequence', async () => {
  const navigationRef: { current: NarrativeNavigation | null } = {
    current: null,
  };
  const getNavigation = () => {
    if (!navigationRef.current) {
      throw new Error('Navigation did not render.');
    }
    return navigationRef.current;
  };

  await using _view = await renderReact(
    <NavigationHarness onNavigation={(next) => (navigationRef.current = next)} />,
  );

  expect(getNavigation().scrollTarget).toEqual({ index: 0, kind: 'stop', nonce: 0 });
  await act(async () => {
    getNavigation().goStop(2);
  });
  expect(getNavigation().scrollTarget).toEqual({ index: 2, kind: 'stop', nonce: 1 });
  await act(async () => {
    getNavigation().openSupport();
  });
  expect(getNavigation().scrollTarget).toMatchObject({ kind: 'support', nonce: 2 });
  await act(async () => {
    getNavigation().goStop(0);
  });
  expect(getNavigation().scrollTarget).toEqual({ index: 0, kind: 'stop', nonce: 3 });
});
