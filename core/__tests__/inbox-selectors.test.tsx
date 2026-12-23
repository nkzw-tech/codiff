/** @vitest-environment jsdom */
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vite-plus/test';
import {
  useInboxItems,
  useInboxJobs,
  useInboxRow,
  useInboxSummary,
  usePullRequest,
  useRevision,
} from '../app/data/inbox.ts';
import { CodiffProvider } from '../app/data/Provider.tsx';
import type { InboxItem, InboxNotification, InboxSnapshot } from '../inbox.ts';
import { renderReact } from './helpers/react.tsx';

const pr: InboxItem = {
  author: 'sam',
  changedFiles: 1,
  changedPaths: ['src/main.ts'],
  checks: [{ name: 'build', status: 'pending' }],
  discussion: [{ role: 'user', text: 'What changed?' }],
  fileAdditions: [42],
  fileNetLines: [2],
  headSha: 'first',
  id: 'Owner/Repo#9',
  number: 9,
  repo: 'Owner/Repo',
  status: 'waiting',
  title: 'Parse filenames',
  updatedAt: 1,
  url: 'https://github.com/Owner/Repo/pull/9',
};
const initial: InboxSnapshot = {
  items: [pr],
  jobs: [],
  settings: { enabled: true, paused: false },
  subscriptions: [{ repo: pr.repo }],
};

afterEach(() => vi.unstubAllGlobals());

function mockInbox() {
  let snapshot = initial;
  const listeners: Array<() => void> = [];
  vi.stubGlobal('codiff', {
    // Electron delivers fresh objects on every IPC response.
    inbox: async () => structuredClone(snapshot),
    onInboxChanged: (listener: () => void) => {
      listeners.push(listener);
      return () => listeners.splice(listeners.indexOf(listener), 1);
    },
  });
  return async (next: Partial<InboxSnapshot>, index = 0) => {
    snapshot = { ...snapshot, ...next };
    await act(async () => listeners[index]());
  };
}

function Jobs() {
  const jobs = useInboxJobs();
  return <footer>{jobs[0]?.label}</footer>;
}

function Pinned() {
  return <span>{useRevision(pr.id, pr.headSha)?.headSha}</span>;
}

function Detail() {
  const item = usePullRequest(pr.id.toLowerCase());
  return (
    <aside>
      {[item?.headSha, item?.checks?.[0].status, item?.discussion?.at(-1)?.text].join(' ')}
    </aside>
  );
}

test('job, discussion and CI updates leave the Inbox list and row readers alone', async () => {
  const update = mockInbox();
  const list = vi.fn();
  const row = vi.fn();
  function List() {
    const items = useInboxItems();
    list(items);
    return <main>{items[0]?.title}</main>;
  }
  function Row() {
    const item = useInboxRow(pr.id);
    row(item);
    return <span>{item?.title}</span>;
  }

  await using app = await renderReact(
    <CodiffProvider>
      <List />
      <Row />
      <Jobs />
      <Detail />
    </CodiffProvider>,
  );
  const text = (selector: string) => app.container.querySelector(selector)?.textContent;
  expect(text('main')).toBe(pr.title);
  expect(text('span')).toBe(pr.title);
  expect(text('aside')).toBe('first pending What changed?');
  list.mockClear();
  row.mockClear();
  await update({ jobs: [{ id: 'job', label: 'Reviewing', status: 'running', updatedAt: 2 }] });
  expect(text('footer')).toBe('Reviewing');
  expect(list).not.toHaveBeenCalled();
  expect(row).not.toHaveBeenCalled();

  const reply: InboxItem = { ...pr, discussion: [{ role: 'assistant', text: 'Parser updated' }] };
  await update({ items: [reply] });
  expect(text('aside')).toBe('first pending Parser updated');
  expect(list).not.toHaveBeenCalled();
  expect(row).not.toHaveBeenCalled();

  await update({ items: [{ ...reply, checks: [{ name: 'build', status: 'success' }] }] });
  expect(text('aside')).toBe('first success Parser updated');
  expect(list).not.toHaveBeenCalled();
  expect(row).not.toHaveBeenCalled();

  await update({
    items: [
      {
        ...reply,
        reviewHistory: [
          {
            headSha: 'earlier',
            reviewedAt: 1,
            summary: 'Looks good',
            verdict: 'ready',
          },
        ],
        verification: 'Ran integration tests',
      },
    ],
  });
  expect(list).not.toHaveBeenCalled();
  expect(row).not.toHaveBeenCalled();

  await update({ items: [{ ...pr, title: 'New title' }] });
  expect(text('main')).toBe('New title');
  expect(text('span')).toBe('New title');
});

test('only the notified window advances its PR and keeps the reviewed revision pinned', async () => {
  const update = mockInbox();

  const tree = (
    <CodiffProvider>
      <Detail />
      <Pinned />
    </CodiffProvider>
  );
  await using first = await renderReact(tree);
  await using second = await renderReact(tree);
  const next = { ...pr, headSha: 'second' };
  await update({ items: [next] });
  expect(first.container.querySelector('aside')?.textContent).toBe('second pending What changed?');
  expect(first.container.querySelector('span')?.textContent).toBe('first');
  expect(second.container.querySelector('aside')?.textContent).toBe('first pending What changed?');
  await update({}, 1);
  expect(second.container.querySelector('aside')?.textContent).toBe('second pending What changed?');
});

function Count() {
  return <span>{useInboxSummary().count}</span>;
}

test('notification totals only count active conversations and count a PR handoff once', async () => {
  const update = mockInbox();
  await using app = await renderReact(
    <CodiffProvider>
      <Count />
    </CodiffProvider>,
  );
  const thread: InboxNotification = {
    author: pr.author,
    explanation: 'You were mentioned.',
    id: '1',
    kind: 'Mentions',
    number: pr.number,
    pr: true,
    reason: 'mention',
    repo: pr.repo,
    state: 'inbox',
    summary: 'Take another look',
    title: pr.title,
    type: 'PullRequest',
    unread: true,
    url: pr.url,
    version: '2026-01-01T12:34:56Z',
  };
  const settings = { ...initial.settings, notificationScope: 'all' as const };
  const items = [{ ...pr, notificationId: thread.id, status: 'decision' as const }];
  const notifications: Array<InboxNotification> = [
    { ...thread, state: 'decision' },
    { ...thread, id: '2', state: 'ignored' },
    { ...thread, id: '3', state: 'snoozed' },
    { ...thread, id: '4' },
  ];
  await update({ items, notifications, settings });
  expect(app.container.textContent).toBe('2');
  await update({ items, notifications, settings: initial.settings });
  expect(app.container.textContent).toBe('1');
});
