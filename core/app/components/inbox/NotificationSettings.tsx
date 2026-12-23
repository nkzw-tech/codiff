import { ArrowCounterClockwiseIcon } from '@phosphor-icons/react/ArrowCounterClockwise';
import { ArrowLeftIcon } from '@phosphor-icons/react/ArrowLeft';
import { ArrowRightIcon } from '@phosphor-icons/react/ArrowRight';
import { BellIcon } from '@phosphor-icons/react/Bell';
import { BellSlashIcon } from '@phosphor-icons/react/BellSlash';
import { CaretRightIcon } from '@phosphor-icons/react/CaretRight';
import { GithubLogoIcon } from '@phosphor-icons/react/GithubLogo';
import { NotePencilIcon } from '@phosphor-icons/react/NotePencil';
import { useState } from 'react';
import type { InboxSettings, InboxNotification as Thread } from '../../../inbox.ts';
import {
  useInboxActions,
  useInboxJobs,
  useInboxSettings,
  useNotifications,
} from '../../data/inbox.ts';
import { Avatar } from '../Avatar.tsx';
import { Button } from '../Button.tsx';
import { Select } from '../Select.tsx';
import { Toggle } from '../SettingsLayout.tsx';
import { type Actions, elapsed, message } from './model.ts';
import { Description, notificationKey } from './Notifications.tsx';
import { Status, useOperation } from './Parts.tsx';

type ScopeValue = InboxSettings['notificationScope'];
export function NotificationScope({
  set,
  value,
}: {
  set: (scope: ScopeValue) => void;
  value: ScopeValue;
}) {
  return (
    <Select
      label="Import from GitHub"
      onChange={(v) => set((v || null) as InboxSettings['notificationScope'])}
      value={value ?? ''}
    >
      <option value="">Off</option>
      <option value="all">All notifications</option>
      <option value="participating">Participating &amp; mentions</option>
      <option value="mentions">Mentions only</option>
    </Select>
  );
}

export function NotificationSettings({
  notify,
  teach,
}: { teach: (target: string) => void } & Pick<Actions, 'notify'>) {
  const settings = useInboxSettings();
  const { invoke } = useInboxActions();
  const job = useInboxJobs().find((j) => j.id === 'notifications');
  const enabled = !!settings.notificationScope;
  const rules = (settings.notificationPrompt || '')
    .split('\n')
    .map((text, index) => ({ index, text }))
    .filter(({ text }) => text.trim());
  const change = async (patch: Partial<InboxSettings>) => {
    try {
      await invoke({ verb: 'settings', ...patch });
      if (patch.notificationScope) {
        await invoke({ verb: 'notification-sync' });
      }
    } catch (error) {
      notify(message(error));
    }
  };
  return (
    <>
      <div aria-busy={enabled && job?.status === 'running'} className="ib-row">
        <GithubLogoIcon size={24} weight="fill" />
        <strong className="ib-ellipsis ib-sp" title={settings.notificationAccount}>
          {settings.notificationAccount || 'GitHub'}
        </strong>
        {enabled && job?.status === 'error' && (
          <Button
            aria-label="Retry notification sync"
            onClick={() => void change({ notificationScope: settings.notificationScope })}
            size="sm"
            title={job.error}
            variant="ghost"
          >
            Retry
          </Button>
        )}
        <NotificationScope
          set={(notificationScope) => void change({ notificationScope })}
          value={settings.notificationScope}
        />
      </div>
      <section className="ib-triage-card">
        <div className="ib-row">
          <strong>Triage rules</strong>
          <small>{rules.length}</small>
          <span className="ib-sp" />
          <Select
            label="Classify with"
            onChange={(v) =>
              void change({ notificationAgent: v as InboxSettings['notificationAgent'] })
            }
            value={settings.notificationAgent ?? 'light'}
          >
            <option value="light">Codex · Light</option>
            <option value="codex">Codex</option>
            <option value="rules">Rules only</option>
          </Select>
        </div>
        {rules.slice(0, 4).map(({ index: i, text: s }) => (
          <button className="ib-nav" key={i} onClick={() => teach('prompt:' + i)} type="button">
            {s.startsWith('Ignore ') ? <BellSlashIcon /> : <NotePencilIcon />}
            <span className="ib-ellipsis ib-sp">{s}</span>
            <CaretRightIcon />
          </button>
        ))}
        <div className="ib-row">
          <Button onClick={() => teach('')} variant="ghost">
            <NotePencilIcon />
            Edit rules
          </Button>
        </div>
      </section>
      <Toggle
        label="Desktop notifications"
        set={(v) => void change({ notificationDesktop: v })}
        value={!!settings.notificationDesktop}
      />
      <Toggle
        label="Hide counts on collapsed sections"
        set={(v) => void change({ hideCollapsedCounts: v })}
        value={!!settings.hideCollapsedCounts}
      />
      <Toggle
        label="Mark as read on GitHub when opened"
        set={(v) => void change({ notificationRead: v })}
        value={!!settings.notificationRead}
      />
      <Toggle
        label="Mark as done on GitHub"
        set={(v) => void change({ notificationDone: v })}
        value={!!settings.notificationDone}
      />
    </>
  );
}
type Action = 'Keep' | 'Ignore' | 'Your decision';
type Scope = { label: string; match: (n: Thread) => boolean; subject: string };
const ready = (r: Thread) => !!r.ready && !!r.comment;
export function scopes(n: Thread, decision: boolean): Array<Scope> {
  const trigger = ready(n)
    ? 'Comments on merge-ready PRs'
    : n.bot
      ? 'Bot updates'
      : n.kind === 'Mentions'
        ? 'Direct mentions'
        : n.kind === 'Replies'
          ? 'Replies'
          : 'All notifications';
  const matches = (r: Thread) =>
    ready(n) ? ready(r) : n.bot ? !!r.bot : n.kind === 'Other' || n.kind === r.kind;
  return [
    {
      label: 'This conversation',
      match: (r) => n.id === r.id,
      subject: n.number ? 'this conversation ' + n.repo + '#' + n.number : 'thread ' + n.id,
    },
    {
      label: trigger + ' in ' + n.repo,
      match: (r) => r.repo === n.repo && matches(r),
      subject: trigger.toLowerCase() + ' in ' + n.repo,
    },
    ...(!decision && trigger !== 'All notifications'
      ? [
          {
            label: 'Everything in ' + n.repo,
            match: (r: Thread) => n.repo === r.repo,
            subject: 'all notifications from ' + n.repo,
          },
        ]
      : []),
    ...(!decision && n.author
      ? [
          {
            label: 'From @' + n.author,
            match: (r: Thread) => r.author === n.author,
            subject: 'notifications from @' + n.author,
          },
        ]
      : []),
    ...(trigger !== 'All notifications'
      ? [{ label: trigger + ' everywhere', match: matches, subject: trigger.toLowerCase() }]
      : []),
  ];
}
function OutcomeIcon({ action }: { action: Action }) {
  return action === 'Keep' ? (
    <BellIcon className="ib-n-Notifications" />
  ) : action === 'Ignore' ? (
    <BellSlashIcon />
  ) : (
    <Status status="decision" />
  );
}
const outcome = (n: Thread): Action =>
  n.state === 'ignored' ? 'Ignore' : n.state === 'decision' ? 'Your decision' : 'Keep';
const result = (n: Thread): Action =>
  n.action === 'ignore' ? 'Ignore' : n.action === 'decision' ? 'Your decision' : 'Keep';
type Draft = {
  action?: Action;
  index: number;
  predictions?: ReadonlyMap<string, Action>;
  prompt: string;
  scope?: string;
};
export function Teach({
  back,
  notify,
  target,
}: { back: () => void; target: string } & Pick<Actions, 'notify'>) {
  const settings = useInboxSettings();
  const { invoke } = useInboxActions();
  const notifications = useNotifications();
  const { busy, error, run } = useOperation();
  const [samples] = useState(() => {
    const id = target.replace(/^repo:/, '');
    const first = notifications.find((n) => n.id === id);
    return [
      ...(first ? [first] : []),
      ...notifications.filter((n) => n !== first && n.state !== 'snoozed'),
    ].slice(0, 16);
  });
  const [initial] = useState(settings.notificationPrompt ?? '');
  const repo = target.startsWith('repo:') && samples[0]?.repo;
  const [draft, edit] = useState<Draft>({
    index: 0,
    prompt: initial,
    ...(repo ? { action: 'Ignore' as const, scope: 'all notifications from ' + repo } : {}),
  });
  const [undo, push] = useState<Array<Draft>>([]);
  const [writing, write] = useState(!samples.length || target.startsWith('prompt:'));
  const [tested, test] = useState<{ prompt: string; rows: ReadonlyArray<Thread> }>();
  const n = samples[draft.index];
  const options = n ? scopes(n, draft.action === 'Your decision') : [];
  const scope = options.find((s) => s.subject === draft.scope) ?? options[1];
  const sentence =
    draft.action && scope
      ? draft.action === 'Your decision'
        ? 'Move ' + scope.subject + ' to Your decision.'
        : draft.action + ' ' + scope.subject + '.'
      : '';
  const prompt = sentence
    ? [draft.prompt.trimEnd(), sentence].filter(Boolean).join('\n')
    : draft.prompt;
  const checked = tested?.prompt === prompt ? tested.rows : undefined;
  const prediction = (r: Thread): Action => {
    if (checked) {
      const match = checked.find((x) => x.id === r.id);
      if (match) {
        return result(match);
      }
    }
    return draft.action && scope?.match(r)
      ? draft.action
      : (draft.predictions?.get(r.id) ?? outcome(r));
  };
  const items = samples.map(notificationKey);
  const submit = (apply: boolean) =>
    run(async () => {
      if ((settings.notificationPrompt ?? '') !== initial) {
        throw new Error('Rules changed in another window. Reopen the editor.');
      }
      if (apply) {
        await invoke({ items, prompt, verb: 'notification-apply' });
        back();
        notify('Rules applied');
      } else {
        const rows = await invoke({ items, prompt, verb: 'notification-preview' });
        test({ prompt, rows });
      }
    });
  const commit = (index: number) => {
    if (sentence) {
      push([...undo, { index: draft.index, predictions: draft.predictions, prompt: draft.prompt }]);
    }
    edit({
      index,
      predictions: new Map(samples.map((item) => [item.id, prediction(item)])),
      prompt,
    });
  };
  const change = (action: Action) => {
    if (draft.action === action) {
      edit({ ...draft, action: undefined });
      return;
    }
    edit({ ...draft, action });
  };
  const changed = samples.filter((s) => outcome(s) !== prediction(s)).length;
  return (
    <div className="ib-teach">
      <div className="ib-row">
        <Button
          aria-label="Back to notifications"
          disabled={busy}
          onClick={back}
          size="icon"
          variant="ghost"
        >
          <ArrowLeftIcon />
        </Button>
        <strong>Triage rules</strong>
      </div>
      <div className={'ib-teach-grid' + (!samples.length ? ' ib-prompt-only' : '')} inert={busy}>
        {samples.length > 0 && (
          <div className="ib-teach-roll">
            <div className="ib-row">
              <strong>Recent notifications</strong>
              <small>{samples.length}</small>
            </div>
            {samples.map((s, i) => {
              const next = prediction(s);
              return (
                <button
                  aria-current={i === draft.index}
                  className="ib-nav ib-sample"
                  key={s.id}
                  onClick={() => {
                    if (i !== draft.index) {
                      commit(i);
                    }
                    write(false);
                  }}
                  type="button"
                >
                  <span className="ib-row">
                    <Avatar name={s.author || s.repo} size="small" />
                    <span className="ib-sp ib-ellipsis">
                      {s.number ? '#' + s.number + ': ' : ''}
                      {s.title}
                    </span>
                  </span>
                  <span className="ib-row ib-sub">
                    <span className="ib-sp ib-ellipsis">{s.repo}</span>
                    {next !== outcome(s) && (
                      <>
                        <OutcomeIcon action={outcome(s)} />
                        <ArrowRightIcon />
                      </>
                    )}
                    <OutcomeIcon action={next} />
                    {next}
                  </span>
                </button>
              );
            })}
          </div>
        )}
        {writing || !n ? (
          <div className="ib-triage-prompt">
            <strong>What should reach you?</strong>
            <textarea
              aria-label="Triage prompt"
              autoFocus
              onChange={(e) => edit({ index: draft.index, prompt: e.target.value })}
              onFocus={(e) => {
                if (target.startsWith('prompt:') && prompt === initial) {
                  const lines = prompt.split('\n');
                  const at = Number(target.slice(7));
                  let i = 0;
                  let start = 0;
                  for (const line of lines) {
                    if (line.trim() && i++ === at) {
                      e.currentTarget.setSelectionRange(start, start + line.length);
                      break;
                    }
                    start += line.length + 1;
                  }
                }
              }}
              placeholder="Ignore all notifications from jestjs/jest."
              value={prompt}
            />
            <small>
              {settings.notificationAgent === 'rules'
                ? 'Rules only matches the exact sentences created by Teach Codiff.'
                : 'Codex receives the prompt and recent notification excerpts for classification.'}
            </small>
          </div>
        ) : (
          <div className="ib-teach-roll ib-teach-detail" key={n.id}>
            <div className="ib-row ib-sub">
              {n.repo}
              {n.number ? ' · #' + n.number : ''}
              <span className="ib-sp" />
              <OutcomeIcon action={outcome(n)} />
              {outcome(n)}
            </div>
            <strong className="ib-title">{n.title}</strong>
            <div className="ib-row">
              <Avatar name={n.author || n.repo} size="small" />
              <strong>{n.author || n.repo}</strong>
              <small>{elapsed(Date.parse(n.version) / 1000)}</small>
            </div>
            <p>
              <Description text={(n.excerpt || n.summary || n.title).slice(0, 360)} />
            </p>
            <small>
              <Description
                text={checked?.find((x) => x.id === n.id)?.explanation || n.explanation}
              />
            </small>
            <hr />
            <strong>What should happen?</strong>
            <div className="ib-row ib-teach-options">
              {(['Keep', 'Ignore', 'Your decision'] as const).map((a) =>
                a === 'Your decision' && !(n.comment && n.ready) ? null : (
                  <Button aria-pressed={a === draft.action} key={a} onClick={() => change(a)}>
                    <OutcomeIcon action={a} />
                    {a}
                  </Button>
                ),
              )}
            </div>
            <div>
              {options.map((o) => (
                <label className="ib-row" key={o.subject}>
                  <input
                    checked={scope === o}
                    name="scope"
                    onChange={() => edit({ ...draft, scope: o.subject })}
                    type="radio"
                  />
                  <Description text={o.label} />
                  <span className="ib-sp" />
                  <small>{samples.filter(o.match).length}</small>
                </label>
              ))}
            </div>
            {sentence && (
              <div className="ib-triage-card">
                <small>Draft rule</small>
                <p>{sentence}</p>
              </div>
            )}
          </div>
        )}
      </div>
      {error}
      <div className="ib-row">
        {samples.length > 0 && (
          <>
            <Button onClick={() => write(!writing)} variant="ghost">
              {writing ? 'Examples' : 'Edit prompt'}
            </Button>
            <Button disabled={busy || !!checked} onClick={() => void submit(false)}>
              Preview
            </Button>
            <small>{checked || sentence || draft.predictions ? changed + ' changed' : ''}</small>
          </>
        )}
        <span className="ib-sp" />
        <Button
          disabled={busy || (!sentence && !undo.length && prompt === initial)}
          onClick={() => {
            if (sentence) {
              edit({ index: draft.index, predictions: draft.predictions, prompt: draft.prompt });
            } else {
              edit(undo.at(-1) ?? { index: 0, prompt: initial });
              push(undo.slice(0, -1));
            }
          }}
          variant="ghost"
        >
          <ArrowCounterClockwiseIcon />
          Undo
        </Button>
        <Button disabled={busy || prompt === initial} onClick={() => void submit(true)}>
          Apply
        </Button>
      </div>
    </div>
  );
}
