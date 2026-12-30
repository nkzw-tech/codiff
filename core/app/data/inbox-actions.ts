import { type EntityOf, view } from 'react-fate';
import type { InboxItem, InboxRequest, InboxResponse } from '../../inbox.ts';
import type { CodiffClient } from './client.ts';
import { prKey, revisionKey, type Submission } from './inbox-schema.ts';
import { createNotificationThreads } from './notification-threads.ts';

const Tracked = view<EntityOf<CodiffClient, 'PullRequest'>>()({ tracked: true });
function call<T extends InboxRequest>(request: T): Promise<InboxResponse<T>> {
  const inbox = window.codiff.inbox;
  if (!inbox) {
    return Promise.reject(new Error('Inbox is unavailable.'));
  }
  return inbox(request);
}

// Only project readiness when the known merge gates allow it. The worker
// reclassifies the PR from live GitHub data after submission.
function pendingReview(
  item: InboxItem,
  action: 'approve' | 'request_changes',
): Submission['review'] {
  if (action === 'request_changes') {
    return { status: 'waiting', summary: 'Changes requested', viewerReview: 'CHANGES_REQUESTED' };
  }
  const ready =
    !item.draft &&
    !item.conflicts &&
    !item.queued &&
    !item.failedCheck &&
    ['CLEAN', 'HAS_HOOKS', 'BEHIND'].includes(item.mergeState ?? '') &&
    !['CHANGES_REQUESTED', 'REVIEW_REQUIRED'].includes(item.reviewDecision ?? '') &&
    [undefined, 'SUCCESS', 'NONE'].includes(item.workflowState) &&
    [undefined, 'SUCCESS', 'NONE'].includes(item.checkState) &&
    !item.checks?.some((check) => check.status !== 'success');
  return {
    status: ready ? 'ready' : item.status === 'feedback' ? 'decision' : item.status,
    summary: 'Approved',
    viewerReview: 'APPROVED',
  };
}

// One coordinator per renderer. IPC can finish out of order: an older read
// must never replace a newer commit, or roll back a just-completed write.
export function createInboxActions(client: CodiffClient) {
  const mutate = client.mutations.inbox;
  // Lock synchronously, including the gap before React disables the controls.
  // The Fate projection is independent of the authoritative snapshot, so
  // dropping it on failure reveals even updates received during the request.
  const submissions = new Map<string, Submission>();
  const publish = () => void mutate.submissions({ input: Object.fromEntries(submissions) });
  const isSubmitting = (id: string) => !!submissions.get(prKey(id))?.kind;
  function beginSubmission(
    item: InboxItem,
    action: 'approve' | 'request_changes' | 'comment' | 'merge',
  ) {
    const id = prKey(item.id);
    if (isSubmitting(id)) {
      throw new Error('A GitHub action is already pending for this pull request.');
    }
    let submission: Submission = {
      kind: action === 'merge' ? 'merge' : 'review',
      review:
        action === 'approve' || action === 'request_changes'
          ? pendingReview(item, action)
          : undefined,
      revision: revisionKey(id, item.headSha),
    };
    submissions.set(id, submission);
    publish();
    return {
      // A confirmed review can be followed by a merge immediately, even
      // while the native review path refreshes the cached PR.
      confirm() {
        submission = { ...submission, kind: undefined };
        submissions.set(id, submission);
        publish();
      },
      finish() {
        if (submissions.get(id) === submission) {
          submissions.delete(id);
          publish();
        }
      },
    };
  }
  let generation = 0;
  let reading: Promise<void> | undefined;
  let queued: PromiseWithResolvers<void> | undefined;
  let writing = 0;
  const checks = new Map<string, number>();
  let sequence = 0;
  let repositoryRequest = 0;
  const tracked = (key: string) =>
    client.peekView(Tracked, client.ref('PullRequest', key, Tracked))?.data.tracked;

  // A notification click must wait for the next snapshot even when a
  // previous read or a local write is in flight. Coalesce all such callers.
  function flush() {
    if (reading || writing || !queued) {
      return;
    }
    const pending = queued;
    queued = undefined;
    return refresh().then(pending.resolve, pending.reject);
  }
  function refresh(): Promise<void> {
    if (reading || writing) {
      queued ??= Promise.withResolvers<void>();
      return queued.promise;
    }
    const ticket = ++generation;
    reading = call({ all: true, verb: 'list' })
      .then(async (input) => {
        if (ticket === generation) {
          await mutate.snapshot({ input });
        }
      })
      .catch(async (error) => {
        if (ticket === generation) {
          await mutate.error({
            input: { message: error instanceof Error ? error.message : String(error) },
          });
        }
      })
      .finally(async () => {
        reading = undefined;
        await flush();
      });
    return reading;
  }
  function invoke<T extends InboxRequest>(request: T): Promise<InboxResponse<T>>;
  async function invoke(request: InboxRequest): Promise<unknown> {
    if (request.verb === 'preferences') {
      const response = await client.mutations.desktop.savePreferences({
        input: { id: 'main', request },
        // The confirmed config event triggers reloading the diff for whitespace changes.
        optimistic: ({ keymap, settings }) =>
          settings
            ? {
                ...(keymap && request.keymap ? { keymap: { ...keymap, ...request.keymap } } : {}),
                settings: {
                  ...settings,
                  ...request.settings,
                  showWhitespace: settings.showWhitespace,
                },
              }
            : {},
      });
      if (response.error) {
        throw response.error;
      }
      return response.result;
    }
    if (request.verb === 'repositories') {
      const ticket = ++repositoryRequest;
      const result = await call(request);
      if (ticket === repositoryRequest) {
        await mutate.repositories({ input: result });
      }
      return result;
    }
    if (request.verb === 'checks') {
      const key = prKey(request.id);
      const before = generation;
      const wasTracked = tracked(key);
      const ticket = ++sequence;
      checks.set(key, ticket);
      try {
        const result = await call(request);
        if (checks.get(key) === ticket) {
          if ((wasTracked || tracked(key)) && (before !== generation || writing)) {
            // Rust also persists checks for tracked PRs. A newer snapshot
            // may have advanced the head or removed this subscription.
            if (result.status === 'merged') {
              await mutate.merged({ input: result });
            }
            await refresh();
          } else {
            if (reading && wasTracked) {
              ++generation;
              void refresh();
            }
            await mutate.checks({ input: result });
          }
        }
        return result;
      } finally {
        if (checks.get(key) === ticket) {
          checks.delete(key);
        }
      }
    }
    if (
      request.verb === 'remove' ||
      request.verb === 'restore' ||
      request.verb === 'snooze' ||
      request.verb === 'settings' ||
      (request.verb === 'notification-action' && request.action === 'unsubscribe')
    ) {
      ++writing;
      ++generation;
      try {
        if (request.verb === 'settings') {
          const { verb: _verb, ...changes } = request;
          const response = await mutate.settings({
            input: { id: 'main', request },
            optimistic: (current) => ({
              settings: { enabled: false, paused: false, ...current.settings, ...changes },
            }),
          });
          if (response.error) {
            throw response.error;
          }
          return response.result;
        }
        if (request.verb === 'notification-action') {
          const key = request.hiddenBy ? 'hiddenNotifications' : 'notifications';
          const response = await mutate.unsubscribe({
            input: { id: 'main', request },
            optimistic: (current) => ({
              [key]: current[key]?.map((n) =>
                n.id === request.id && n.version === request.version
                  ? { ...n, category: 'Manually ignored', state: 'ignored' }
                  : n,
              ),
            }),
          });
          if (response.error) {
            throw response.error;
          }
          return response.result;
        }
        const snooze = request.verb === 'snooze';
        const nextComment = snooze && 'nextComment' in request ? request.nextComment : null;
        const nextPush = snooze && 'nextPush' in request;
        const snoozedUntil = snooze
          ? 'minutes' in request
            ? Math.floor(Date.now() / 1000) + 60 * request.minutes
            : nextComment
              ? 253_402_300_798
              : 253_402_300_799
          : null;
        const response = await mutate.disposition({
          input: { id: prKey(request.id), request },
          optimistic: () => ({
            nextComment,
            nextPush,
            removed: request.verb === 'remove',
            snoozedUntil,
          }),
        });
        if (response.error) {
          throw response.error;
        }
        return response.result;
      } finally {
        --writing;
        void flush();
      }
    }
    const token = generation;
    switch (request.verb) {
      case 'notification-thread':
      case 'notification-preview':
      case 'retry-failed':
      case 'install':
      case 'review-threads':
      case 'open-review-thread':
      case 'thread':
      case 'preload':
      case 'open':
        return call(request);
      case 'connect':
      case 'discuss': {
        const result = await call(request);
        await refresh();
        return result;
      }
      default: {
        const result = await call(request);
        if (generation === token && !writing) {
          ++generation;
          await mutate.snapshot({ input: result });
        } else {
          // A watcher notification can overtake the merge response. Retain
          // the confirmed merge without replacing a newer snapshot or diff.
          if (request.verb === 'merge') {
            const merged = result.items.find(
              (item) => prKey(item.id) === prKey(request.id) && item.status === 'merged',
            );
            if (merged) {
              await mutate.merged({ input: merged });
            }
          }
          await refresh();
        }
        return result;
      }
    }
  }
  const update = () => {
    if (!document.hidden) {
      if (reading) {
        ++generation;
      }
      void refresh();
    }
  };
  const listen = () => {
    if (!window.codiff.inbox) {
      return;
    }
    const stop = window.codiff.onInboxChanged?.(update);
    document.addEventListener('visibilitychange', update);
    update();
    return () => {
      ++generation;
      stop?.();
      document.removeEventListener('visibilitychange', update);
    };
  };
  const threads = createNotificationThreads(({ hiddenBy, id, version }) =>
    call({ ...(hiddenBy ? { hiddenBy } : {}), id, verb: 'notification-thread', version }),
  );
  return {
    beginSubmission,
    invoke,
    isSubmitting,
    listen,
    refresh,
    threads,
  };
}
