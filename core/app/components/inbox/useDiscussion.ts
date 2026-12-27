import type { ClientDefinitionOf } from '@nkzw/fate';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type EntityOf, useRequest, useView, view } from 'react-fate';
import type { PullRequestDiscussion, PullRequestDiscussionEntry } from '../../../types.ts';
import { type CodiffClient, useCodiffClient } from '../../data/client.ts';
import { countHumanComments } from '../BotComments.tsx';
import type { TimelineEntry, TimelineData } from '../review/ReviewTimeline.tsx';
import { message } from './model.ts';

const discussionFreshnessMs = 30_000;
const discussionView = view<EntityOf<CodiffClient, 'ReviewDiscussion'>>()({ value: true });

export function useDiscussion(
  url: string | undefined,
  discussionKey: string,
  open: boolean,
  defer = false,
) {
  const client = useCodiffClient();
  const query = { reviewDiscussion: { args: { id: url ?? 'none' }, view: discussionView } };
  const ref = useRequest<typeof query, ClientDefinitionOf<CodiffClient>['roots']>(query, {
    mode: 'cache-only',
  })?.reviewDiscussion;
  const value = useView(discussionView, ref)?.value;
  const count = useMemo(() => countHumanComments(value?.entries ?? []), [value]);
  const reads = useRef(
    new Map<
      string,
      {
        at: number;
        key: string;
        request: Promise<PullRequestDiscussion>;
        saved?: boolean;
      }
    >(),
  );
  const [error, fail] = useState<{ message: string; url: string }>();
  const failure = error && error.url === url ? error.message : '';
  const [version, refresh] = useState(0);
  const reload = useCallback(() => {
    fail(undefined);
    if (url) {
      reads.current.delete(url);
    }
    refresh((n) => n + 1);
  }, [url]);
  const save = useCallback(
    (value: PullRequestDiscussion) => {
      if (url) {
        void client.mutations.review.discussion({ input: { id: url, value } });
      }
    },
    [client, url],
  );
  useEffect(() => {
    if (!url || !window.codiff.readPullRequestDiscussion) {
      return;
    }
    let current = true;
    // Share the active PR's in-flight read across panel opens and quick mode switches.
    const readDiscussion = window.codiff.readPullRequestDiscussion;
    const load = () => {
      let read = reads.current.get(url);
      if (!read || read.key !== discussionKey || Date.now() - read.at > discussionFreshnessMs) {
        read = { at: Date.now(), key: discussionKey, request: readDiscussion(url) };
        for (const [id, entry] of reads.current) {
          if (Date.now() - entry.at > discussionFreshnessMs) {
            reads.current.delete(id);
          }
        }
        reads.current.set(url, read);
      }
      void read.request.then(
        (data) => {
          if (current) {
            fail(undefined);
            // A newer mutation or a read from the other pane may already
            // have updated Fate. Never replay a completed response over it.
            if (!read.saved) {
              read.saved = true;
              save(data);
            }
          }
        },
        (error) => {
          if (current) {
            reads.current.delete(url);
            fail({ message: message(error), url });
          }
        },
      );
    };
    // Scanning Inbox with the arrow keys should not issue a request for each row.
    const timer = defer ? window.setTimeout(load, 180) : undefined;
    if (!defer) {
      load();
    }
    return () => {
      window.clearTimeout(timer);
      current = false;
    };
  }, [defer, discussionKey, save, url, version]);
  useEffect(() => {
    const read = url && reads.current.get(url);
    if (open && read && Date.now() - read.at > discussionFreshnessMs) {
      reload();
    }
  }, [open, reload, url]);
  return { count, failure, reload, save, value };
}

export function discussionTimeline(
  data: ReturnType<typeof useDiscussion>,
  url: string,
  recent: boolean,
  onResolved?: (ids: ReadonlySet<string>) => void,
): TimelineData {
  const { failure, reload, value } = data;
  const reply = async (entry: PullRequestDiscussionEntry, body: string) => {
    const thread = entry.inline;
    if (!thread?.threadId || !window.codiff.actOnPullRequestThread) {
      throw new Error('Cannot reply to this thread.');
    }
    await window.codiff.actOnPullRequestThread({
      action: 'reply',
      body,
      rootId: thread.rootId,
      threadId: thread.threadId,
      url,
    });
    data.reload();
  };
  const resolve = async (entry: PullRequestDiscussionEntry) => {
    const thread = entry.inline;
    if (!thread?.threadId || !window.codiff.actOnPullRequestThread || !data.value) {
      throw new Error('Cannot resolve this thread.');
    }
    await window.codiff.actOnPullRequestThread({
      action: 'resolve',
      rootId: thread.rootId,
      threadId: thread.threadId,
      url,
    });
    const ids = new Set<string>();
    const entries = data.value.entries.map((current) => {
      if (current.inline?.rootId !== thread.rootId) {
        return current;
      }
      ids.add(current.id);
      return { ...current, inline: { ...current.inline, resolved: true } };
    });
    data.save({ ...data.value, entries });
    onResolved?.(ids);
    data.reload();
  };

  return {
    entries:
      value?.entries.map((entry): TimelineEntry => {
        const { inline } = entry;
        if (!inline && recent) {
          return {
            ...entry,
            reply: async (body) => {
              if (!window.codiff.actOnPullRequestThread) {
                throw new Error('Cannot reply to this comment.');
              }
              await window.codiff.actOnPullRequestThread({
                action: 'comment',
                body: '@' + entry.author.login + ' ' + body,
                url,
              });
              data.reload();
            },
          };
        }
        if (!inline) {
          return entry;
        }
        return {
          ...entry,
          reply: inline.canReply ? (body) => reply(entry, body) : undefined,
          resolve: inline.canResolve && !inline.resolved ? () => resolve(entry) : undefined,
          thread: {
            id: String(inline.rootId),
            resolved: inline.resolved,
            root: entry.id === 'github:' + inline.rootId,
          },
        };
      }) ?? [],
    error:
      failure ||
      (value?.unavailable.length
        ? 'Could not load ' + value.unavailable.join(', ') + '.'
        : undefined),
    loading: !value && !!window.codiff.readPullRequestDiscussion,
    recent: recent ? { lastReviewedAt: value?.lastReviewedAt } : undefined,
    reload,
  };
}
