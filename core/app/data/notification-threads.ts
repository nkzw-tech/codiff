import type { NotificationKey, NotificationMessage } from '../../inbox.ts';

type Messages = ReadonlyArray<NotificationMessage>;
type Entry = {
  messages?: Messages;
  pending?: Promise<Messages>;
  updated: number;
};

const key = (account: string | undefined, { id, version }: NotificationKey) =>
  JSON.stringify([account, id, version]);

// The notification version changes with GitHub activity. Keep recent conversations
// in this window only and share a pending read between hover and selection.
export function createNotificationThreads(fetch: (key: NotificationKey) => Promise<Messages>) {
  const threads = new Map<string, Entry>();
  let preloading = false;
  function load(account: string | undefined, thread: NotificationKey) {
    const id = key(account, thread);
    const entry: Entry = threads.get(id) ?? { updated: 0 };
    threads.delete(id);
    threads.set(id, entry);
    if (threads.size > 24) {
      threads.delete(threads.keys().next().value!);
    }
    if (entry.pending) {
      return entry.pending;
    }
    if (entry.messages && Date.now() - entry.updated < 30_000) {
      return Promise.resolve(entry.messages);
    }
    entry.pending = fetch(thread)
      .then((messages) => {
        entry.messages = messages;
        entry.updated = Date.now();
        return messages;
      })
      .finally(() => {
        entry.pending = undefined;
      });
    return entry.pending;
  }
  return {
    invalidate(account: string | undefined, thread: NotificationKey) {
      // A read started before a reply can only populate its detached entry.
      threads.delete(key(account, thread));
    },
    load,
    peek: (account: string | undefined, thread: NotificationKey) =>
      threads.get(key(account, thread))?.messages,
    async preload(account: string | undefined, thread: NotificationKey) {
      if (preloading) {
        return;
      }
      preloading = true;
      try {
        await load(account, thread);
      } catch {
        // A click retries the read and reports any failure in the panel.
      } finally {
        preloading = false;
      }
    },
  };
}
