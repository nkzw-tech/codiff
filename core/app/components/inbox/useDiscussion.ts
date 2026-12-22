import type { ClientDefinitionOf } from '@nkzw/fate';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type EntityOf, useRequest, useView, view } from 'react-fate';
import type { PullRequestDiscussion } from '../../../types.ts';
import { type CodiffClient, useCodiffClient } from '../../data/client.ts';
import { countHumanComments } from '../BotComments.tsx';
import { message } from './model.ts';

const discussionFreshnessMs = 30_000;
const discussionView = view<EntityOf<CodiffClient, 'ReviewDiscussion'>>()({ value: true });

export function useDiscussion(url: string | undefined, discussionKey: string, open: boolean) {
  const client = useCodiffClient();
  const query = { reviewDiscussion: { args: { id: url ?? 'none' }, view: discussionView } };
  const ref = useRequest<typeof query, ClientDefinitionOf<CodiffClient>['roots']>(query, {
    mode: 'cache-only',
  })?.reviewDiscussion;
  const value = useView(discussionView, ref)?.value;
  const count = useMemo(() => countHumanComments(value?.entries ?? []), [value]);
  const lastRead = useRef<{
    at: number;
    key: string;
    request: Promise<PullRequestDiscussion>;
  } | null>(null);
  const [error, fail] = useState<{ message: string; url: string }>();
  const failure = error && error.url === url ? error.message : '';
  const [version, refresh] = useState(0);
  const reload = useCallback(() => {
    fail(undefined);
    refresh((n) => n + 1);
  }, []);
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
    const key = `${url}:${discussionKey}:${version}`;
    let read = lastRead.current;
    if (!read || read.key !== key || Date.now() - read.at > discussionFreshnessMs) {
      read = { at: Date.now(), key, request: window.codiff.readPullRequestDiscussion(url) };
      lastRead.current = read;
    }
    void read.request.then(
      (data) => {
        if (current) {
          fail(undefined);
          save(data);
        }
      },
      (error) => {
        if (current) {
          lastRead.current = null;
          fail({ message: message(error), url });
        }
      },
    );
    return () => {
      current = false;
    };
  }, [discussionKey, save, url, version]);
  // Opening a prefetched discussion should reuse its request, even while it's in flight.
  useEffect(() => {
    if (
      open &&
      url &&
      lastRead.current &&
      Date.now() - lastRead.current.at > discussionFreshnessMs
    ) {
      reload();
    }
  }, [open, reload, url]);
  return { count, failure, reload, save, value };
}
