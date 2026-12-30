import { Button, Disclosure, DropdownMenu } from '@nkzw/design';
import { Path } from '@nkzw/design/path';
import { ArrowUpRightIcon } from '@phosphor-icons/react/ArrowUpRight';
import { ClockIcon } from '@phosphor-icons/react/Clock';
import { DotsThreeIcon } from '@phosphor-icons/react/DotsThree';
import { FolderOpenIcon } from '@phosphor-icons/react/FolderOpen';
import { useId, useState } from 'react';
import type { CodiffKeymap } from '../../../config/types.ts';
import type { InboxItem, InboxRepository, InboxRequest } from '../../../inbox.ts';
import { getAgentLabel } from '../../../lib/app-constants.ts';
import {
  useActiveReviews,
  useInboxActions,
  useInboxItems,
  useInboxJobs,
  useInboxRow,
  useInboxSettings,
  useInboxSubscriptions,
  usePendingAction,
} from '../../data/inbox.ts';
import { MarkdownEditor } from '../LazyMarkdownEditor.tsx';
import { ReviewTimeline as CommentTimeline } from '../review/ReviewTimeline.tsx';
import {
  commentSnoozes,
  decisionFor,
  needsAgentReview,
  elapsed,
  labels,
  reviewStatus,
  sectionFor,
  type Actions,
} from './model.ts';
import {
  CheckList,
  GitHubLink,
  Meta,
  ReviewTimeline,
  OpenDiffLink,
  RightPanel,
  Sheet,
  Status,
  StatusLabel,
  Title,
  submitShortcut,
  useOperation,
} from './Parts.tsx';
import { ThreadLink } from './ReviewThreads.tsx';
import { discussionTimeline, type useDiscussion } from './useDiscussion.ts';

type Props = Actions & { item: InboxItem };
function ReviewThreadRow({ item, notify }: Pick<Props, 'item' | 'notify'>) {
  const subscription = useInboxSubscriptions().find(
    (r) => r.repo.toLowerCase() === item.repo.toLowerCase(),
  );
  const { agent } = useInboxSettings();
  if (!subscription || (agent && agent !== 'codex')) {
    return null;
  }
  return (
    <div className="ib-row ib-thread">
      <span className="ib-sub">Review thread</span>
      {subscription.reviewThread ? (
        <ThreadLink notify={notify} repo={subscription.repo} thread={subscription.reviewThread} />
      ) : (
        <span className="ib-sub">New thread</span>
      )}
    </div>
  );
}

export function Activity({ close, notify, show }: Actions) {
  const { invoke } = useInboxActions();
  const { agent, paused } = useInboxSettings();
  const subscriptions = useInboxSubscriptions();
  const items = useInboxItems();
  const activity = useInboxJobs();
  const { busy, error, run } = useOperation();
  const byId = new Map(items.map((item) => [item.id, item]));
  const jobs = activity.filter((j) => j.id !== 'daemon');
  const active = new Map<string, Array<{ item: InboxItem; job: (typeof jobs)[number] }>>();
  const recent = jobs.filter((job) => {
    const item = job.itemId && byId.get(job.itemId);
    if (!item || (job.status !== 'queued' && job.status !== 'running')) {
      return true;
    }
    const group = active.get(item.repo) ?? [];
    group.push({ item, job });
    active.set(item.repo, group);
    return false;
  });
  const daemon = activity.find((j) => j.id === 'daemon');
  const act = (command: InboxRequest) =>
    run(async () => {
      await invoke(command);
    });
  return (
    <Sheet close={close} side title="Activity">
      <div className="ib-pad">
        <div className="ib-row">
          <strong className="ib-sp">
            {paused
              ? 'Paused'
              : daemon
                ? 'Last heartbeat · ' + elapsed(daemon.updatedAt)
                : 'Local sync'}
          </strong>
          <Button
            disabled={busy}
            onClick={() => void act({ paused: !paused, verb: 'settings' })}
            size="small"
          >
            {paused ? 'Resume' : 'Pause'}
          </Button>
          <Button disabled={busy} onClick={() => void act({ verb: 'sync' })} size="small">
            Sync now
          </Button>
        </div>
        {error}
        {daemon?.error && <p className="ib-error">{daemon.error}</p>}
        {!jobs.length && <p className="ib-sub">No recent jobs</p>}
        {[...active].map(([repo, group]) => {
          const thread = subscriptions.find(
            (r) => r.repo.toLowerCase() === repo.toLowerCase(),
          )?.reviewThread;
          const blocked = group.filter(
            ({ item, job }) =>
              job.waitingForThread &&
              job.status === 'queued' &&
              job.id.startsWith('review:') &&
              job.headSha === item.headSha,
          );
          return (
            <section className="ib-stack" key={repo}>
              <div className="ib-row ib-thread">
                <strong className="ib-ellipsis">{repo}</strong>
                {thread && (!agent || agent === 'codex') && (
                  <ThreadLink notify={notify} repo={repo} thread={thread} />
                )}
              </div>
              {group.some(({ job }) => job.waitingForThread) && (
                <div className="ib-row">
                  <span className="ib-sub ib-sp">Waiting for Codex to release the thread</span>
                  {thread && (!agent || agent === 'codex') && blocked.length > 0 && (
                    <Button
                      disabled={busy || paused}
                      onClick={() =>
                        void act({
                          items: blocked.map(({ item: { headSha, id } }) => ({ headSha, id })),
                          repo,
                          threadId: thread.id,
                          verb: 'review-in-thread',
                        })
                      }
                      size="small"
                      title={`Send these reviews to ${thread.name} using its current permissions`}
                    >
                      Review in thread
                    </Button>
                  )}
                </div>
              )}
              {group.map(({ item, job }) => (
                <button
                  className="ib-job ib-stack ib-activity-job"
                  key={job.id}
                  onClick={() => show({ item, page: 'summary' })}
                  type="button"
                >
                  <Title item={item} />
                  <span className="ib-row ib-sub">
                    <code>{(job.headSha ?? item.headSha).slice(0, 8)}</code>
                    <span className="ib-sp" />
                    {job.id.startsWith('discuss:') ? 'Discussion' : 'Review'} ·{' '}
                    <StatusLabel reserve="Running">
                      {job.status === 'queued'
                        ? job.inThread
                          ? 'Queued in thread'
                          : 'Queued'
                        : 'Running'}
                    </StatusLabel>
                  </span>
                  {job.error && <span className="ib-error">{job.error}</span>}
                </button>
              ))}
            </section>
          );
        })}
        {!!active.size && !!recent.length && <hr />}
        {recent.map((job) => {
          const item = job.itemId && byId.get(job.itemId);
          return (
            <div className="ib-job" key={job.id}>
              <button
                className="ib-nav"
                disabled={!item}
                onClick={() => item && show({ item, page: 'summary' })}
                type="button"
              >
                <Status
                  status={
                    job.status === 'done'
                      ? 'ready'
                      : job.status === 'running' || job.status === 'queued'
                        ? 'waiting'
                        : 'feedback'
                  }
                />
                <span className="ib-sp">{job.label}</span>
                <small>
                  {job.status === 'queued' || job.status === 'running' ? (
                    <StatusLabel reserve="Running">
                      {job.status === 'queued' ? 'Queued' : 'Running'}
                    </StatusLabel>
                  ) : (
                    elapsed(job.updatedAt)
                  )}
                </small>
              </button>
              {job.error && <p className="ib-error">{job.error}</p>}
            </div>
          );
        })}
      </div>
    </Sheet>
  );
}

function ReviewHistory({ item }: { item: InboxItem }) {
  const previous = item.reviewHistory
    ?.filter((entry) => entry.headSha !== item.headSha || entry.reviewedAt !== item.reviewedAt)
    .sort((a, b) => b.reviewedAt - a.reviewedAt);
  if (!previous?.length) {
    return null;
  }
  return (
    <Disclosure className="ib-checks ib-history" title={'Previous reviews · ' + previous.length}>
      {previous.map((entry) => (
        <div key={entry.headSha + ':' + entry.reviewedAt}>
          <div className="ib-row ib-sub">
            <code>{entry.headSha.slice(0, 8)}</code>
            {!entry.verification
              ? 'Unverified'
              : entry.complete === false && 'Verification incomplete'}
            <span className="ib-sp" />
            {entry.reviewedAt > 0 && (
              <time title={new Date(entry.reviewedAt * 1000).toLocaleString()}>
                {elapsed(entry.reviewedAt)}
              </time>
            )}
          </div>
          <p>{entry.reviewExplanation || entry.summary}</p>
          {entry.verification && <p className="ib-sub">{entry.verification}</p>}
        </div>
      ))}
    </Disclosure>
  );
}

function DecisionGuide({
  item,
  loading,
  open,
}: Pick<Props, 'item' | 'open'> & { loading?: boolean }) {
  const decision = decisionFor(item);
  if (!decision) {
    return null;
  }
  const { link, question, recommendation } = decision;
  const location = item.decisionLocation;
  const context = link && item.verdict === 'ready' ? item.agentSummary : item.reviewExplanation;
  const destination =
    link &&
    {
      checks: ['View checks', item.url + '/checks'],
      conflicts: ['View conflicts on GitHub', item.url],
      requirements: ['View merge requirements', item.url],
      workflows: ['Review workflows on GitHub', item.url],
    }[link];
  return (
    <div className="ib-decision-guide">
      <strong>{question}</strong>
      {recommendation && <p>{recommendation}</p>}
      {context && context !== question && <p className="ib-explanation">{context}</p>}
      {location && (
        <button
          className="ib-finding-link"
          disabled={loading}
          onClick={() => void open(item, { finding: { ...location, body: '', title: question } })}
          title="Open in Review"
          type="button"
        >
          <code>
            {location.path}
            {location.line ? ':' + location.line : ''}
          </code>
        </button>
      )}
      {destination && (
        <a className="ib-row ib-thread-link" href={destination[1]} rel="noreferrer" target="_blank">
          {destination[0]} <ArrowUpRightIcon aria-hidden />
        </a>
      )}
    </div>
  );
}

export function ReviewReport({
  item,
  loading,
  notify,
  open,
}: Pick<Props, 'item' | 'notify' | 'open'> & { loading?: boolean }) {
  const decision = sectionFor(item) === 'decision';
  const status = !decision && reviewStatus(item);
  const explanation =
    !decision && (item.reviewExplanation || item.agentSummary || item.description);
  const verification = item.verification?.replace(
    /^[^·\n]+ · \w+ \d{1,2}, \d{1,2}:\d{2} [A-Z]+\.\s+/,
    '',
  );
  const failures = item.checks?.filter((check) => check.status === 'failure') ?? [];
  return (
    <>
      {status && <strong>{status}</strong>}
      {explanation && <p className="ib-explanation">{explanation}</p>}
      {!!item.findings?.length && (
        <ul className="ib-review-issues">
          {item.findings.map((finding, index) => {
            const description = (
              <>
                <strong>{finding.title}</strong>
                <span>{finding.body}</span>
              </>
            );
            return (
              <li key={index}>
                {finding.path ? (
                  <button
                    className="ib-finding-link"
                    disabled={loading}
                    onClick={() => void open(item, { finding })}
                    title="Open in Review"
                    type="button"
                  >
                    {description}
                    <code>
                      {finding.path}
                      {finding.line ? ':' + finding.line : ''}
                    </code>
                  </button>
                ) : (
                  description
                )}
              </li>
            );
          })}
        </ul>
      )}
      {(item.failedCheck || failures.length > 0) && (
        <CheckList
          checks={failures}
          expanded={decision}
          item={item}
          notify={notify}
          summary={failures.length ? failures.length + ' failed' : 'Checks failed'}
        />
      )}
      {verification && (
        <Disclosure
          className="ib-checks ib-verification"
          detail={verification}
          title={item.reviewComplete === false ? 'Verification incomplete' : 'Verification'}
        >
          <p>{verification}</p>
        </Disclosure>
      )}
      <ReviewHistory item={item} />
    </>
  );
}

export function Details({
  close,
  discussion,
  embedded = false,
  item,
  loading,
  notify,
  open,
  queue,
  show,
}: Props & {
  discussion?: ReturnType<typeof useDiscussion>;
  embedded?: boolean;
  loading?: boolean;
  queue?: (items: ReadonlyArray<InboxItem>) => Promise<void>;
}) {
  const { invoke } = useInboxActions();
  const stored = useInboxRow(item.id);
  const submission = usePendingAction(item.id);
  const agent = getAgentLabel(useInboxSettings().agent ?? 'codex');
  const reviewLabel = 'Review with ' + agent;
  const repeatLabel = 'Re-review with ' + agent;
  const getActiveReview = useActiveReviews();
  const reviewJob = getActiveReview(item.id);
  const { busy, error, run } = useOperation();
  const hidden = item.removed || !!item.snoozedUntil;
  const active = !item.closed && item.status !== 'merged';
  const needsReview = needsAgentReview(item);
  const footer = (
    <>
      {stored && (
        <Button onClick={() => show({ item, page: 'agent' })} variant="quiet">
          Discuss
        </Button>
      )}
      <span className="ib-sp" />
      {active && (
        <>
          <Button
            aria-busy={submission === 'review' || undefined}
            disabled={!!submission}
            onClick={() => show({ item, page: 'review' })}
          >
            Write review
          </Button>
          <Button
            aria-busy={submission === 'merge' || undefined}
            disabled={!!submission}
            onClick={() => show({ item, page: 'merge' })}
          >
            <StatusLabel reserve="Merge queued">
              {item.queued ? 'Merge queued' : 'Merge'}
            </StatusLabel>
          </Button>
        </>
      )}
    </>
  );
  const body = (
    <div className="ib-pad">
      <div className="ib-row">
        <Status pending={!!submission} status={item.status} />
        {labels[sectionFor({ ...item, reviewJob })]}
        <span className="ib-sp" />
        {embedded ? (
          <button
            aria-busy={loading || undefined}
            className="ib-open-diff"
            disabled={loading}
            onClick={() => void open(item)}
            type="button"
          >
            Review
          </button>
        ) : (
          <GitHubLink item={item} />
        )}
      </div>
      <div>
        <div className="ib-title">
          <Title item={item} />
        </div>
        <Meta item={item} />
      </div>
      {discussion && (
        <div className="ib-timeline">
          <CommentTimeline
            busy={busy || !!loading}
            data={discussionTimeline(discussion, item.url, true)}
            edit={(target) => {
              if (target.kind === 'reply') {
                show({ item, page: 'review', replyId: target.entry.id });
              }
            }}
            head={item.headSha}
            locate={(path, line) =>
              void open(item, { finding: { body: '', line, path, title: path } })
            }
            onResolve={(entry) => {
              if (entry.resolve) {
                void run(entry.resolve);
              }
            }}
            pending={[]}
            quote={(entry) => show({ item, page: 'review', replyId: entry.id })}
          />
          {error}
        </div>
      )}
      <ReviewTimeline item={item} />
      <DecisionGuide item={item} loading={loading} open={open} />
      {stored && <ReviewThreadRow item={item} notify={notify} />}
      <div className="ib-row ib-detail-actions">
        {!embedded && (
          <OpenDiffLink
            disabled={loading}
            item={item}
            onOpen={() => void open(item)}
            opening={loading}
          />
        )}
        {stored && (hidden || (!item.draft && !item.queued && active)) && (
          <Button
            disabled={busy || (!hidden && !!reviewJob)}
            onClick={() =>
              void run(async () => {
                if (!hidden && queue && needsReview) {
                  await queue([item]);
                  return;
                }
                const result = await invoke({ id: item.id, verb: hidden ? 'restore' : 'triage' });
                const queued = result.jobs.some(
                  (job) => job.id === 'review:' + item.id && job.status === 'queued',
                );
                notify(hidden ? 'Restored' : queued ? 'Review queued' : 'Review complete');
              })
            }
            size="small"
          >
            {hidden ? (
              'Restore'
            ) : (
              <StatusLabel reserve={repeatLabel}>
                {reviewJob?.status === 'queued'
                  ? 'Queued'
                  : reviewJob
                    ? 'Reviewing…'
                    : item.reviewedAt
                      ? repeatLabel
                      : reviewLabel}
              </StatusLabel>
            )}
          </Button>
        )}
      </div>
      {!reviewJob && needsReview && item.automaticReviewAfter && (
        <span className="ib-sub">
          Automatic review after{' '}
          {new Date(item.automaticReviewAfter * 1000).toLocaleTimeString(undefined, {
            hour: 'numeric',
            minute: '2-digit',
          })}
        </span>
      )}
      {reviewJob?.waitingForThread && (
        <span className="ib-sub">Waiting for Codex to release the thread</span>
      )}
      {item.reviewError && !reviewJob && <p className="ib-error">{item.reviewError}</p>}
      {!discussion && error}
      <ReviewReport item={item} loading={loading} notify={notify} open={open} />
    </div>
  );
  return embedded ? (
    <RightPanel className="ib-details" title="Details">
      <header className="ib-row">
        <strong>Details</strong>
        <span className="ib-sp" />
        <code className="ib-sub">{item.headSha.slice(0, 8)}</code>
        <Button
          aria-label={'More actions for #' + item.number}
          icon={<DotsThreeIcon size={17} weight="bold" />}
          iconOnly
          onClick={(event) =>
            show({ anchor: event.currentTarget.getBoundingClientRect(), item, page: 'menu' })
          }
          title="More actions"
          variant="quiet"
        />
      </header>
      {body}
      <footer className="ib-row ib-pr-actions">{footer}</footer>
    </RightPanel>
  ) : (
    <Sheet close={close} footer={footer} side title={item.repo}>
      {body}
    </Sheet>
  );
}
export function Discussion({
  close,
  item,
  keymap,
  loading,
  notify,
  open,
}: Props & { keymap: CodiffKeymap; loading: boolean }) {
  const { invoke } = useInboxActions();
  const settings = useInboxSettings();
  const { busy, error, run } = useOperation();
  const [text, write] = useState('');
  const formId = useId();

  const label = getAgentLabel(settings.agent ?? 'codex');
  const jobs = useInboxJobs();
  const pending = jobs.filter(
    (job) => job.id.startsWith('discuss:') && job.itemId === item.id && job.status === 'queued',
  );
  const waiting = jobs.some(
    (job) =>
      job.waitingForThread && job.itemId?.toLowerCase().startsWith(item.repo.toLowerCase() + '#'),
  );
  const threadLabel = getAgentLabel(item.threadAgent ?? settings.agent ?? 'codex');
  return (
    <Sheet
      close={close}
      footer={
        <>
          <span className="ib-sub" role="status">
            {pending.length > 0
              ? pending.length + (pending.length === 1 ? ' message queued' : ' messages queued')
              : waiting
                ? 'Waiting for Codex to release the thread'
                : label + ' · ' + item.headSha.slice(0, 8)}
          </span>
          <span className="ib-sp" />
          <Button disabled={busy || !text.trim()} form={formId} type="submit">
            <StatusLabel reserve="Queue">{waiting ? 'Queue' : 'Send'}</StatusLabel>
          </Button>
        </>
      }
      side
      title={'Discuss #' + item.number}
    >
      <div className="ib-pad">
        <div className="ib-row">
          <code className="ib-sub">{item.repo}</code>
          <span className="ib-sp" />
          <GitHubLink item={item} />
        </div>
        <ReviewThreadRow item={item} notify={notify} />
        <strong>{item.title}</strong>
        <DecisionGuide item={item} loading={loading} open={open} />
        <ReviewReport item={item} loading={loading} notify={notify} open={open} />
        {item.discussion?.map((turn, i) => (
          <MarkdownEditor
            ariaLabel={turn.role === 'user' ? 'Your message' : threadLabel}
            className={turn.role === 'user' ? 'ib-message ib-mine' : 'ib-message'}
            key={i}
            readOnly
            suppressHtmlProcessing
            value={turn.text}
          />
        ))}
        <form
          className="ib-stack"
          id={formId}
          onSubmit={(e) => {
            e.preventDefault();
            if (busy || !text.trim()) {
              return;
            }
            void run(async () => {
              const reply = await invoke({ body: text.trim(), id: item.id, verb: 'discuss' });
              if (reply.queued) {
                notify('Message queued');
              }
              write('');
            });
          }}
        >
          <MarkdownEditor
            ariaLabel="Ask agent"
            autoFocus
            contentClassName="ib-editor"
            onChange={write}
            onKeyDown={(event) => {
              if (submitShortcut(event, keymap)) {
                event.currentTarget.closest('form')?.requestSubmit();
              }
            }}
            placeholder={'Ask about #' + item.number + '…'}
            readOnly={busy}
            value={text}
          />
        </form>
        {error}
      </div>
    </Sheet>
  );
}

const untilTomorrow = () => {
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  return Math.ceil((tomorrow.getTime() - Date.now()) / 60_000);
};

export function RepositoryMenu({
  anchor,
  close,
  notify,
  repository: { path, repo },
}: Pick<Actions, 'close' | 'notify'> & { anchor: DOMRect; repository: InboxRepository }) {
  const { invoke } = useInboxActions();
  const { busy, error, run } = useOperation();
  const description = useId();
  const choose = () =>
    run(async () => {
      const folder = await window.codiff.selectRepositoryFolder(path);
      if (folder && folder !== path) {
        await invoke({ path: folder, repo, verb: 'set-checkout' });
        notify('Checkout updated for ' + repo);
      }
      close();
    });
  return (
    <DropdownMenu
      anchor={anchor}
      busy={busy}
      className="ib ib-menu ib-repository-menu"
      label={repo}
      onClose={close}
    >
      <div id={description}>
        <strong>{repo}</strong>
        {path ? (
          <Path path={path} shortening="middle-ellipsis" />
        ) : (
          <span className="ib-sub">No checkout selected</span>
        )}
      </div>
      <hr />
      <DropdownMenu.Item
        aria-describedby={description}
        className="ib-nav"
        disabled={busy}
        onClick={choose}
      >
        <FolderOpenIcon aria-hidden />
        {path ? 'Change folder…' : 'Choose folder…'}
      </DropdownMenu.Item>
      {error}
    </DropdownMenu>
  );
}

export function ItemMenu({
  anchor,
  close,
  inInbox,
  item,
  notify,
  open,
  show,
}: Props & { anchor?: DOMRect; inInbox: boolean }) {
  const { invoke } = useInboxActions();
  const { busy, error, run } = useOperation();
  const submission = usePendingAction(item.id);
  const disposition = (command: InboxRequest) =>
    run(async () => {
      await invoke(command);
      close();
      notify(
        command.verb === 'remove'
          ? 'Removed from inbox'
          : command.verb === 'restore'
            ? 'Restored'
            : 'Snoozed',
        {
          undo:
            command.verb === 'restore' ? undefined : () => invoke({ id: item.id, verb: 'restore' }),
        },
      );
    });
  return (
    <DropdownMenu
      align="end"
      anchor={anchor ?? new DOMRect(window.innerWidth - 6, 42)}
      busy={busy}
      className="ib ib-menu"
      label="Pull request actions"
      onClose={close}
    >
      <DropdownMenu.Item
        className="ib-nav"
        onClick={() => {
          if (inInbox) {
            close();
            void open(item);
          } else {
            show({ item, page: 'summary' });
          }
        }}
      >
        {inInbox ? 'Review' : 'PR summary'}
      </DropdownMenu.Item>
      <DropdownMenu.Item
        className="ib-nav"
        href={item.url}
        onClick={close}
        rel="noreferrer"
        target="_blank"
      >
        Open on GitHub
        <ArrowUpRightIcon aria-hidden />
      </DropdownMenu.Item>
      {!item.closed && item.status !== 'merged' && (
        <DropdownMenu.Item
          className="ib-nav"
          disabled={!!submission}
          onClick={() => show({ item, page: 'review' })}
        >
          Write review
        </DropdownMenu.Item>
      )}
      <DropdownMenu.Item className="ib-nav" onClick={() => show({ item, page: 'agent' })}>
        Discuss
      </DropdownMenu.Item>
      <hr />
      {item.removed || item.snoozedUntil ? (
        <DropdownMenu.Item
          className="ib-nav"
          disabled={busy}
          onClick={() => void disposition({ id: item.id, verb: 'restore' })}
        >
          Restore to inbox
        </DropdownMenu.Item>
      ) : (
        <>
          <span className="ib-row ib-meta">
            <ClockIcon />
            Snooze
          </span>
          <DropdownMenu.Item
            className="ib-nav"
            disabled={busy}
            onClick={() => void disposition({ id: item.id, minutes: 60, verb: 'snooze' })}
          >
            1 hour
          </DropdownMenu.Item>
          <DropdownMenu.Item
            className="ib-nav"
            disabled={busy}
            onClick={() =>
              void disposition({ id: item.id, minutes: untilTomorrow(), verb: 'snooze' })
            }
          >
            Tomorrow at 9
          </DropdownMenu.Item>
          <DropdownMenu.Item
            className="ib-nav"
            disabled={busy}
            onClick={() => void disposition({ id: item.id, nextPush: true, verb: 'snooze' })}
          >
            Next push
          </DropdownMenu.Item>
          {(['author', 'any'] as const).map((nextComment) => (
            <DropdownMenu.Item
              className="ib-nav"
              disabled={busy}
              key={nextComment}
              onClick={() => void disposition({ id: item.id, nextComment, verb: 'snooze' })}
            >
              {commentSnoozes[nextComment]}
            </DropdownMenu.Item>
          ))}
        </>
      )}
      {!item.removed && (
        <>
          <hr />
          <DropdownMenu.Item
            className="ib-nav"
            disabled={busy}
            onClick={() => void disposition({ id: item.id, verb: 'remove' })}
          >
            Remove from inbox
          </DropdownMenu.Item>
        </>
      )}
      {error}
    </DropdownMenu>
  );
}
