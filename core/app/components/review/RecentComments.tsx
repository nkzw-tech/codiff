import { CaretRightIcon } from '@phosphor-icons/react/CaretRight';
import { CaretUpIcon } from '@phosphor-icons/react/CaretUp';
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { isBot } from '../BotComments.tsx';
import type { TimelineEntry } from './ReviewTimeline.tsx';

const pageSize = 5;
const counts = (entry: TimelineEntry) => !isBot(entry) && !!(entry.body.trim() || entry.review);

export function splitDiscussion(entries: ReadonlyArray<TimelineEntry>, lastReviewedAt?: string) {
  // A PR with no previous review starts with one page. Keep comments with
  // unknown timestamps visible when we can't place them before the review.
  let remaining = pageSize;
  const recent = new Set<TimelineEntry>();
  const roots = new Map<string, TimelineEntry>();
  for (const entry of entries.toReversed()) {
    if (entry.thread?.root) {
      roots.set(entry.thread.id, entry);
    }
    if (lastReviewedAt ? !entry.submittedAt || entry.submittedAt > lastReviewedAt : remaining > 0) {
      recent.add(entry);
      if (counts(entry)) {
        remaining--;
      }
    }
  }
  const current: Array<TimelineEntry> = [];
  for (const entry of entries) {
    if (!recent.has(entry)) {
      continue;
    }
    // Pull the original feedback out of history once, next to the first new reply.
    const root = entry.thread && roots.get(entry.thread.id);
    if (root && !recent.has(root)) {
      current.push(root);
      recent.add(root);
    }
    current.push(entry);
  }
  const history = entries.filter((entry) => !recent.has(entry));
  return { current, history, total: history.filter(counts).length };
}

export function RecentComments({
  entries,
  focus,
  lastReviewedAt,
  render,
}: {
  entries: ReadonlyArray<TimelineEntry>;
  focus?: string | null;
  lastReviewedAt?: string;
  render: (entries: ReadonlyArray<TimelineEntry>) => ReactNode;
}) {
  const { current, history, total } = useMemo(
    () => splitDiscussion(entries, lastReviewedAt),
    [entries, lastReviewedAt],
  );
  const [shown, setShown] = useState(() => {
    const index = focus ? history.findIndex((e) => e.id === focus) : -1;
    return index < 0
      ? 0
      : Math.ceil(history.slice(index).filter(counts).length / pageSize) * pageSize;
  });
  const earlier = useRef<HTMLDivElement>(null);
  const boundary = useRef<HTMLDivElement>(null);
  const previous = useRef<number | null>(null);
  const change = (next: number) => {
    previous.current = boundary.current?.getBoundingClientRect().top ?? null;
    setShown(next);
  };
  useLayoutEffect(() => {
    const el = boundary.current;
    const scroller = el?.closest<HTMLElement>('.ib-pad');
    const top = previous.current;
    previous.current = null;
    if (!el || !scroller || top == null) {
      return;
    }
    const padding = scroller.style.paddingBottom;
    const restore = () => {
      const target = scroller.scrollTop + el.getBoundingClientRect().top - top;
      // A short conversation may leave blank space below the findings. Preserve
      // that space or the browser will clamp scrollTop before the anchor.
      const missing = target + scroller.clientHeight - scroller.scrollHeight;
      if (shown && missing > 0.5) {
        scroller.style.paddingBottom =
          Number.parseFloat(getComputedStyle(scroller).paddingBottom) + missing + 'px';
      }
      scroller.scrollTop = target;
    };
    restore();
    // Markdown and images can settle after layout. Stop anchoring as soon
    // as the reader starts scrolling through the newly revealed comments.
    const reset = () => {
      scroller.style.paddingBottom = padding;
    };
    if (!shown || !earlier.current || typeof ResizeObserver === 'undefined') {
      return reset;
    }
    let position = scroller.scrollTop;
    const observer = new ResizeObserver(() => {
      if (scroller.scrollTop !== position) {
        observer.disconnect();
        return;
      }
      restore();
      position = scroller.scrollTop;
    });
    observer.observe(earlier.current);
    return () => {
      observer.disconnect();
      reset();
    };
  }, [shown]);
  let start = history.length;
  let remaining = total;
  while (start > 0 && (total - remaining < shown || !counts(history[start - 1]))) {
    if (counts(history[--start])) {
      remaining--;
    }
  }
  return (
    <>
      <div ref={earlier}>
        {shown > 0 && remaining > 0 && (
          <button
            className="ib-row ib-earlier"
            onClick={() => change(shown + pageSize)}
            type="button"
          >
            <CaretUpIcon />
            Show earlier comments · {remaining}
          </button>
        )}
        {(shown > 0 || !total) && history.length > 0 && render(history.slice(start))}
      </div>
      <div className="ib-recent" ref={boundary}>
        {total > 0 && (
          <button
            aria-expanded={shown > 0}
            className="ib-row ib-earlier"
            onClick={() => change(shown ? 0 : pageSize)}
            type="button"
          >
            {shown ? <CaretUpIcon /> : <CaretRightIcon />}
            {shown ? 'Hide earlier comments' : 'Earlier comments · ' + total}
          </button>
        )}
        {render(current)}
      </div>
    </>
  );
}
