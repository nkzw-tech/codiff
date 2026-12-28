import { Button } from '@nkzw/design';
import { lazy, Suspense, useEffect, useLayoutEffect, useState, useRef } from 'react';
import type { CodiffKeymap } from '../../../config/types.ts';
import type { InboxItem } from '../../../inbox.ts';
import type { ReviewComment } from '../../../lib/app-types.ts';
import { isDraftFromEarlierRevision } from '../../../lib/review-comments.ts';
import type {
  PullRequestReviewEvent,
  PullRequestReviewStatus,
  ReviewSummaryDraft,
} from '../../../types.ts';
import { useComposerDraft, useInboxActions, useInboxItems } from '../../data/inbox.ts';
import { useReviewSummaryDraft } from '../../hooks/useReviewSummaryDraft.ts';
import { ChoiceMenu } from '../ChoiceMenu.tsx';
import { MergePanelView } from '../MergePanel.tsx';
import { RequestHeading } from '../review/RequestHeading.tsx';
import { nonDefaultTarget, MergeTargetWarning, RevisionNotice } from '../review/ReviewNotices.tsx';
import { ReviewPanel } from '../review/ReviewPanel.tsx';
import { usePanelClose } from '../review/useOperation.tsx';
import { ReviewReport } from './Activity.tsx';
import { checkSummary, message, type Actions } from './model.ts';
import { CheckList, Status, Title, useOperation } from './Parts.tsx';
import { discussionTimeline, type useDiscussion } from './useDiscussion.ts';

export type ReviewContext = {
  discard: (id: string) => void;
  discussionKey: string;
  draftScope?: string;
  edit: (id: string, body: string) => void;
  pending: ReadonlyArray<ReviewComment>;
  resolve: (ids: ReadonlySet<string>) => void;
  status?: PullRequestReviewStatus;
  submit: (
    event: PullRequestReviewEvent,
    body?: string,
    summary?: ReviewSummaryDraft,
  ) => Promise<void> | void;
  submitting: boolean;
};
const CommitTitle = lazy(async () => ({
  default: (await import('../MarkdownEditor.tsx')).TitleEditor,
}));
const outcomes = {
  APPROVE: 'Approved',
  COMMENT: 'Commented',
  REQUEST_CHANGES: 'Changes requested',
};
const actions = {
  APPROVE: 'approve',
  COMMENT: 'comment',
  REQUEST_CHANGES: 'request_changes',
} as const;
type Props = Actions & {
  item: InboxItem;
  latest?: InboxItem;
  refreshRevision: (item: InboxItem, previousDraft?: string) => Promise<void>;
};

export function ReviewComposer({
  close: closePanel,
  context,
  data,
  discussion,
  item,
  keymap,
  latest,
  locate,
  notify,
  open,
  previousDraft,
  refreshRevision,
  replyId,
  reviewAction,
  side,
}: {
  context?: ReviewContext;
  data: ReturnType<typeof useDiscussion>;
  discussion?: boolean;
  keymap: CodiffKeymap;
  locate: (item: InboxItem, path: string, line?: number) => void;
  previousDraft?: string;
  replyId?: string;
  reviewAction?: PullRequestReviewEvent | null;
  side: boolean;
} & Props) {
  const recent = !side && !!window.codiff.readPullRequestDiscussion;
  const timeline =
    (side && context) || recent
      ? {
          ...discussionTimeline(data, item.url, recent, context?.resolve),
          discard: context?.discard,
          edit: context?.edit,
          locate: (path: string, line?: number) => {
            if (recent) {
              void open(item, { finding: { body: '', line, path, title: path } });
            } else {
              locate(item, path, line);
            }
          },
        }
      : undefined;
  const { beginSubmission, invoke } = useInboxActions();
  const scope = context?.draftScope;
  const [persisted] = useState(() => {
    try {
      return {
        saved: scope
          ? ['COMMENT', 'REQUEST_CHANGES', 'APPROVE']
              .map((event) => window.codiff.readReviewSummary?.(scope, 'summary:' + event))
              .find(Boolean)
          : null,
      };
    } catch (error_) {
      return { error: message(error_) };
    }
  });
  const {
    change,
    latest: latestSummary,
    summary,
  } = useReviewSummaryDraft(
    scope,
    persisted.saved?.id ?? 'summary:COMMENT',
    item.headSha,
    item.baseSha,
    persisted.saved,
  );
  const [draft, edit] = useComposerDraft(item);
  const [refreshError, report] = useState('');
  const { saved } = summary;
  // Inbox can own a draft before the diff has ever been opened. Only a
  // cached copy of a saved summary can be invalidated by a missing SQLite row.
  const canReadDraft = scope && window.codiff.readReviewSummary && !persisted.error;
  const staleCopy = canReadDraft && draft?.persisted && draft.body !== summary.body;
  const currentDraft = summary.body ?? (staleCopy ? undefined : draft?.body);
  const body = currentDraft ?? previousDraft ?? item.feedback ?? '';
  useEffect(() => {
    if (staleCopy && !summary.error) {
      edit(summary.body, !!saved);
    }
  }, [edit, saved, staleCopy, summary.body, summary.error]);
  const update = (value: string) => {
    if (!persisted.error) {
      change(value);
    }
    const current = latestSummary.current;
    edit(value, !!current.saved && !current.error);
  };
  // A direct PR launch can be newer than the Inbox cache. Resolve the
  // discrepancy through the same client entity used by the merge panel.
  const stale = latest && latest.headSha !== item.headSha;
  const saveError = summary.error || (stale && refreshError);
  // Older Inbox snapshots have a target but no repository default.
  const refreshNeeded = !!(
    (stale && context) ||
    (latest?.baseRef && !latest.defaultBranch && !latest.closed && latest.status !== 'merged')
  );
  useEffect(() => {
    if (!refreshNeeded) {
      return;
    }
    let active = true;
    void invoke({ id: item.id, verb: 'checks' }).catch((error_) => {
      if (active) {
        report(message(error_));
      }
    });
    return () => {
      active = false;
    };
  }, [refreshNeeded, item.id, invoke]);
  const earlier =
    (saved && isDraftFromEarlierRevision(saved, item.headSha, item.baseSha)) ||
    (currentDraft == null && !!previousDraft);
  // Latch the suggested outcome for this composer. Clearing the text or
  // syncing the Inbox must never silently change the shortcut to Approve.
  const [action, selectAction] = useState<PullRequestReviewEvent | null>(
    () =>
      reviewAction ??
      (!discussion && item.feedback?.trim() && body.trim() ? 'REQUEST_CHANGES' : null),
  );
  if (
    !action &&
    !discussion &&
    currentDraft == null &&
    previousDraft == null &&
    item.feedback?.trim()
  ) {
    selectAction('REQUEST_CHANGES');
  }
  const close = usePanelClose(closePanel);
  const submit = async (event: PullRequestReviewEvent, text?: string) => {
    const { confirm, finish } = beginSubmission(item, actions[event]);
    try {
      const submission = context
        ? context.submit(event, text, latestSummary.current.saved ?? undefined)
        : invoke({
            action: actions[event],
            body: text,
            headSha: item.headSha,
            id: item.id,
            verb: 'review',
          });
      if (!submission) {
        throw new Error('This review is unavailable. Refresh the pull request.');
      }

      // The workspace owns the pending state and recovery after unmount.
      close();
      try {
        await submission;
      } catch (error_) {
        notify('Review failed · #' + item.number + ' · ' + message(error_), {
          failed: true,
          native: !!context,
          review: { item, page: 'review', previousDraft, reviewAction: action },
        });
        return;
      }
      edit(undefined);
      if (recent) {
        data.reload();
      }
      notify(outcomes[event] + ' · #' + item.number);
      if (context && latest) {
        confirm();
        // Native reviews include line comments. Keep the projection during
        // reconciliation, but never offer to resend after a failed read.
        await invoke({ id: item.id, verb: 'checks' }).catch(() => {});
      }
    } finally {
      finish();
    }
  };
  const target = latest ?? item;
  const terminal =
    item.closed || item.status === 'merged' || target.closed || target.status === 'merged';
  return (
    <ReviewPanel
      action={action}
      base={item.baseSha}
      blocked={terminal}
      body={body}
      close={close}
      discussion={discussion}
      earlier={!!earlier}
      head={item.headSha}
      heading={<RequestHeading item={item} />}
      initialReplyId={replyId}
      keymap={keymap}
      pending={context?.pending ?? []}
      readDraft={() =>
        latestSummary.current.error ? undefined : (latestSummary.current.body ?? body)
      }
      refreshRevision={
        stale ? () => refreshRevision(latest, currentDraft ?? previousDraft) : undefined
      }
      report={
        recent && (
          <div className="ib-stack ib-compose-report">
            <ReviewReport item={item} notify={notify} open={open} />
          </div>
        )
      }
      saveError={saveError || persisted.error}
      selectAction={selectAction}
      side={side || recent}
      status={context?.status}
      submit={submit}
      submitting={context?.submitting}
      targetWarning={
        <MergeTargetWarning
          baseRef={target.baseRef}
          closed={target.closed || target.status === 'merged'}
          defaultBranch={target.defaultBranch}
        />
      }
      terminal={terminal}
      timeline={timeline}
      update={update}
    />
  );
}

function canOverride(pr: InboxItem, target: InboxItem) {
  return (
    pr.canOverride &&
    pr.id.toLowerCase() === target.id.toLowerCase() &&
    pr.headSha === target.headSha &&
    !pr.closed &&
    pr.status !== 'merged' &&
    !pr.draft &&
    !pr.conflicts
  );
}

export function MergePanel({
  close: closePanel,
  item,
  latest,
  notify,
  refreshRevision,
  show,
}: Props) {
  const close = usePanelClose(closePanel);
  const { beginSubmission, invoke } = useInboxActions();
  const items = useInboxItems();
  const pendingCheck = useRef<Promise<InboxItem> | null>(null);
  const [checkedVersion, setCheckedVersion] = useState<number>();
  const [loadError, report] = useState('');
  const [version, retry] = useState(0);
  const [method, setMethod] = useState<'squash' | 'merge' | 'rebase'>('squash');
  const [title, edit] = useState(item.title + ' (#' + item.number + ')');
  const [remove, check] = useState(false);
  const { busy, error, run } = useOperation();
  useLayoutEffect(() => {
    const request = invoke({ id: item.id, verb: 'checks' });
    pendingCheck.current = request;
    void request
      .then(() => {
        if (pendingCheck.current === request) {
          setCheckedVersion(version);
          report('');
        }
      })
      .catch((error_) => {
        if (pendingCheck.current === request) {
          setCheckedVersion(version);
          report(message(error_));
        }
      });
    return () => {
      pendingCheck.current = null;
    };
  }, [invoke, item.id, version]);
  const checking = checkedVersion !== version;
  const live = !checking && !loadError ? latest : undefined;
  const selected = latest ?? item;
  const { blockedByCI, checks, summary } = checkSummary(selected, !live);
  const stale = item.headSha !== selected.headSha;
  const blocked = !!(
    stale ||
    live?.closed ||
    loadError ||
    busy ||
    !live ||
    (!live.queued && (live.draft || live.conflicts)) ||
    live.status === 'merged'
  );
  const eligible = canOverride(selected, item);
  const stillEligible = useRef(eligible);
  useLayoutEffect(() => {
    stillEligible.current = eligible;
  }, [eligible]);
  const needsApproval = selected.reviewDecision === 'REVIEW_REQUIRED';
  const requiresOverride =
    blockedByCI ||
    needsApproval ||
    (selected.mergeState != null && !['CLEAN', 'HAS_HOOKS'].includes(selected.mergeState)) ||
    selected.reviewDecision === 'CHANGES_REQUESTED';
  const queue = items.filter(
    (i) => i.id !== item.id && !i.removed && (i.queued || i.status === 'ready'),
  );
  const merge = (action: 'merge' | 'queue' | 'cancel' | 'override') =>
    run(async () => {
      const { finish } = beginSubmission(item, 'merge');
      try {
        let baseRef = selected.baseRef;
        if (action === 'override' && checking) {
          // Reuse the panel's live request. Closing or switching panels cancels
          // the intent, and a newer cached revision can invalidate the result.
          const request = pendingCheck.current;
          const fresh = await request?.catch(() => undefined);
          if (
            !fresh ||
            pendingCheck.current !== request ||
            !stillEligible.current ||
            !canOverride(fresh, item) ||
            (baseRef && fresh.baseRef !== baseRef) ||
            nonDefaultTarget(fresh) !== nonDefaultTarget(selected)
          ) {
            return;
          }
          baseRef = fresh.baseRef;
        } else if (blocked) {
          return;
        }
        const request = invoke({
          action,
          baseRef,
          deleteBranch: remove,
          headSha: item.headSha,
          id: item.id,
          method,
          title: method === 'rebase' ? undefined : title,
          verb: 'merge',
        });
        const direct = action === 'merge' || action === 'override';
        if (direct) {
          close();
        }
        const result = await request.catch((error_) => {
          if (!direct) {
            throw error_;
          }
          notify('Merge failed · #' + item.number + ' · ' + message(error_), { failed: true });
        });
        if (!result) {
          return;
        }
        // GitHub can merge immediately on --auto. Use the state re-read by
        // the worker, falling back to a live check for an untracked PR.
        let current = result.items.find(
          (entry) => entry.id.toLowerCase() === item.id.toLowerCase(),
        );
        if (
          current?.status !== 'merged' &&
          (action === 'cancel' || action === 'queue' || !current?.queued)
        ) {
          current = await invoke({ id: item.id, verb: 'checks' }).catch(() => current);
        }
        const status =
          current?.status === 'merged'
            ? 'Merged'
            : current?.inQueue
              ? 'In merge queue'
              : current?.queued
                ? 'Auto-merge enabled'
                : action === 'cancel'
                  ? 'Queue canceled'
                  : 'Merge requested';
        notify(status + ' · #' + item.number, { merged: current?.status === 'merged' });
        if (!direct && (!current || current.status === 'merged')) {
          close();
        }
      } finally {
        finish();
      }
    });
  const override = (busy && checking) || (requiresOverride && selected.canOverride);
  const canMerge = override
    ? eligible && (checking || !blocked)
    : !blocked && !requiresOverride && !selected.draft && !selected.conflicts;
  return (
    <MergePanelView
      busy={busy}
      checking={checking}
      close={close}
      deleteBranch={remove}
      inQueue={selected.inQueue}
      item={item}
      method={
        <ChoiceMenu
          items={[
            { label: 'Squash and merge', value: 'squash' },
            { label: 'Rebase and merge', value: 'rebase' },
            { label: 'Create merge commit', value: 'merge' },
          ]}
          label="Merge method"
          onChange={setMethod}
          side="top"
          value={method}
        />
      }
      onDeleteBranchChange={check}
      onMerge={canMerge ? () => void merge(override ? 'override' : 'merge') : undefined}
      onQueue={blocked ? undefined : () => void merge(selected.queued ? 'cancel' : 'queue')}
      onRefresh={() => retry((v) => v + 1)}
      options={
        method !== 'rebase' && (
          <Suspense fallback={<div className="ib-commit-title" />}>
            <CommitTitle
              ariaLabel="Commit title"
              contentClassName="ib-commit-title"
              onChange={edit}
              value={title}
            />
          </Suspense>
        )
      }
      override={override}
      queued={selected.queued}
      revision={
        stale && (
          <RevisionNotice disabled={busy} refresh={() => run(() => refreshRevision(selected))} />
        )
      }
      target={{
        baseRef: selected.baseRef,
        closed: selected.closed || selected.status === 'merged',
        defaultBranch: selected.defaultBranch,
      }}
    >
      {selected.closed && <p>Closed</p>}
      {selected.status === 'merged' && <p>Merged</p>}
      {selected.draft && <p>Draft pull request</p>}
      {selected.conflicts && <p className="ib-error">Resolve merge conflicts first.</p>}
      {selected.reviewDecision && (
        <p>
          {needsApproval
            ? 'Approval required'
            : selected.reviewDecision.toLowerCase().replaceAll('_', ' ')}
        </p>
      )}
      {loadError && (
        <p className="ib-error">
          {loadError}{' '}
          <Button disabled={busy || checking} onClick={() => retry((v) => v + 1)} size="small">
            Retry
          </Button>
        </p>
      )}
      <CheckList
        checks={checks}
        disabled={busy || checking || stale || !!loadError}
        expanded={requiresOverride}
        item={selected}
        notify={notify}
        summary={summary}
      />
      {error}
      {queue.length > 0 && (
        <nav aria-label="Other pull requests" className="ib-queue">
          {queue.map((pr) => (
            <button
              className="ib-nav"
              disabled={busy}
              key={pr.id}
              onClick={() => show({ item: pr, page: 'merge' })}
              type="button"
            >
              <Status status={pr.status} />
              <Title item={pr} />
              <span className="ib-sp" />
              <small>{pr.repo}</small>
            </button>
          ))}
        </nav>
      )}
    </MergePanelView>
  );
}
