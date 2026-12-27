import { expect, test } from 'vite-plus/test';
import { splitDiscussion } from '../app/components/review/RecentComments.tsx';
import type { TimelineEntry } from '../app/components/review/ReviewTimeline.tsx';

function comment(id: number): TimelineEntry {
  return {
    author: { login: 'mia' },
    body: 'Message ' + id,
    id: String(id),
    submittedAt: new Date(id * 1000).toISOString(),
  };
}

test('Inbox starts with the latest five human messages before the first review', () => {
  const bot = { ...comment(8), author: { login: 'reviews[bot]' } };
  const { current, history, total } = splitDiscussion([
    ...Array.from({ length: 7 }, (_, i) => comment(i)),
    bot,
  ]);
  expect(total).toBe(2);
  expect(history.map((entry) => entry.id)).toEqual(['0', '1']);
  expect(current.map((entry) => entry.id)).toEqual(['2', '3', '4', '5', '6', '8']);
});

test('Every new comment is visible alongside the original feedback, even across pages', () => {
  const thread = { id: 'one', resolved: false, root: false };
  const root = { ...comment(1), thread: { ...thread, root: true } };
  const entries = [
    root,
    ...Array.from({ length: 25 }, (_, i) => comment(i + 2)),
    { ...comment(27), thread },
    ...Array.from({ length: 7 }, (_, i) => comment(i + 28)),
    { ...comment(35), thread },
  ];
  const { current, history, total } = splitDiscussion(entries, comment(26).submittedAt);
  expect(current.map((entry) => entry.id)).toEqual([
    '1',
    '27',
    '28',
    '29',
    '30',
    '31',
    '32',
    '33',
    '34',
    '35',
  ]);
  expect(history).not.toContain(root);
  expect(total).toBe(25);
});
