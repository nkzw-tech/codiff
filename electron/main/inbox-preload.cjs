// @ts-check
const {
  parseGitHubPullRequestUrl,
  readPullRequestSnapshot,
} = require('../git-state/pull-request.cjs');

/** @typedef {import('../../core/inbox.ts').InboxSnapshot} Snapshot */
/** @typedef {import('../../core/inbox.ts').InboxItem} Item */
/** @typedef {ReturnType<typeof readPullRequestSnapshot>} Pending */

/** @param {Item} item */
const key = (item) =>
  JSON.stringify([item.id, item.url, item.headSha, item.baseSha, item.updatedAt, item.activity]);

/** The cached Inbox revision replaces the initial metadata round trip. The
 * loader still verifies both SHAs with GitHub after the paginated reads.
 * @param {Item} item */
const metadata = (item) => ({
  base: { ref: item.baseRef, sha: item.baseSha },
  head: { sha: item.headSha },
});

/** A hover only reads GitHub. It cannot select a checkout, change the active
 * review, start an agent or switch the window's watcher or draft scope.
 * @param {typeof readPullRequestSnapshot} [read] */
function createInboxPreloader(read = readPullRequestSnapshot) {
  /** @type {{key:string,path:string,pending:Pending,expires:number,loading:boolean}|undefined} */
  let entry;
  return {
    /** @param {Snapshot} snapshot @param {string} id */
    start(snapshot, id) {
      const item = snapshot.items.find((row) => row.id === id);
      if (!item?.headSha || !item.baseSha || !item.baseRef || !item.url) return;
      const path = snapshot.subscriptions.find((sub) => sub.repo === item.repo)?.path;
      if (
        !path ||
        (entry && entry.expires > Date.now() && (entry.loading || entry.key === key(item)))
      )
        return;
      const pr = parseGitHubPullRequestUrl(item.url);
      const pending = read(path, pr, metadata(item));
      const next = { key: key(item), path, pending, expires: Date.now() + 20_000, loading: true };
      entry = next;
      const timer = setTimeout(() => {
        if (entry === next) entry = undefined;
      }, 20_000);
      timer.unref();
      void pending.then(
        ({ metadata: result }) => {
          next.loading = false;
          if (
            entry === next &&
            (result.head?.sha !== item.headSha || result.base?.sha !== item.baseSha)
          )
            entry = undefined;
        },
        () => {
          if (entry === next) entry = undefined;
        },
      );
    },
    /** @param {Snapshot} snapshot @param {{path:string,url:string}} checkout */
    take(snapshot, checkout) {
      const item = snapshot.items.find((row) => row.url === checkout.url);
      if (!item?.baseRef || !item.headSha || !item.baseSha) return;
      const hit =
        entry &&
        entry.key === key(item) &&
        entry.path === checkout.path &&
        entry.expires > Date.now()
          ? entry
          : undefined;
      if (hit) entry = undefined;
      return { initial: metadata(item), pending: hit?.pending };
    },
  };
}
module.exports = { createInboxPreloader };
