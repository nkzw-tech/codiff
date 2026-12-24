import {
  Avatar,
  Button,
  Disclosure,
  Field,
  SearchField,
  Select,
  Switch,
  Textarea,
} from '@nkzw/design';
import { ArrowCounterClockwiseIcon } from '@phosphor-icons/react/ArrowCounterClockwise';
import { ArrowLeftIcon } from '@phosphor-icons/react/ArrowLeft';
import { ArrowRightIcon } from '@phosphor-icons/react/ArrowRight';
import { BellIcon } from '@phosphor-icons/react/Bell';
import { BellSlashIcon } from '@phosphor-icons/react/BellSlash';
import { CaretRightIcon } from '@phosphor-icons/react/CaretRight';
import { EyeIcon } from '@phosphor-icons/react/Eye';
import { GithubLogoIcon } from '@phosphor-icons/react/GithubLogo';
import { LaptopIcon } from '@phosphor-icons/react/Laptop';
import { RobotIcon } from '@phosphor-icons/react/Robot';
import { useState } from 'react';
import type { InboxSettings, InboxNotification as Thread } from '../../../inbox.ts';
import {
  useAllNotifications,
  useInboxActions,
  useInboxJobs,
  useInboxSubscriptions,
  useInboxSettings,
  useNotifications,
} from '../../data/inbox.ts';
import { type Actions, elapsed, message } from './model.ts';
import { Description, notificationKey } from './Notifications.tsx';
import { OwnerList, useAvailableRepositories } from './OwnerList.tsx';
import { Status, useOperation } from './Parts.tsx';

type ScopeValue = InboxSettings['notificationScope'];
export function NotificationScope({
  activity,
  id,
  set,
  value,
}: {
  activity?: boolean;
  id?: string;
  set: (scope: ScopeValue) => void;
  value: ScopeValue;
}) {
  return (
    <Select
      aria-label="Import from GitHub"
      id={id}
      onChange={(v) => set((v || null) as InboxSettings['notificationScope'])}
      value={value ?? ''}
    >
      <option value="">Off</option>
      <option value="all">{activity ? 'All activity' : 'All notifications'}</option>
      <option value="participating">Participating &amp; mentions</option>
      <option value="mentions">Mentions only</option>
    </Select>
  );
}

// Generate local search text only. Codiff never connects to a mailbox.
function EmailFilters({ notify }: Pick<Actions, 'notify'>) {
  const subscriptions = useInboxSubscriptions();
  const threads = useNotifications();
  const repos = [...new Set([...subscriptions, ...threads].map((r) => r.repo))];
  const [selected, select] = useState('');
  const [format, change] = useState('reviews');
  if (!repos.length) {
    return null;
  }
  const repo = repos.includes(selected) ? selected : repos[0];
  const [owner, name] = repo.split('/');
  const list = name + '.' + owner + '.github.com';
  const query =
    format === 'outlook'
      ? '<' + list + '>'
      : 'from:notifications@github.com list:' +
        list +
        (format === 'reviews'
          ? ' cc:review_requested@noreply.github.com'
          : ' -cc:security_alert@noreply.github.com');
  return (
    <Disclosure className="ib-email-filters" title="Email filters">
      <div className="ib-row">
        <Select aria-label="Email filter repository" onChange={select} value={repo}>
          {repos.map((r) => (
            <option key={r}>{r}</option>
          ))}
        </Select>
        <Select aria-label="Email filter type" onChange={change} value={format}>
          <option value="reviews">Gmail · Review requests</option>
          <option value="repo">Gmail · Repository</option>
          <option value="outlook">Outlook · List-ID</option>
        </Select>
      </div>
      <code>{query}</code>
      <div className="ib-row">
        <span className="ib-sub ib-sp">
          {format === 'outlook'
            ? 'Matches all mail from this list, including security alerts.'
            : 'Preview in Gmail before creating a filter.'}
        </span>
        <Button
          onClick={() =>
            void navigator.clipboard.writeText(query).then(
              () => notify('Copied'),
              (error) => notify(message(error)),
            )
          }
          variant="quiet"
        >
          {format === 'outlook' ? 'Copy header' : 'Copy search'}
        </Button>
      </div>
    </Disclosure>
  );
}

type DeviceChange = (patch: Partial<InboxSettings>) => void;
const exceptions = [
  ['security', 'Security alerts', 'Security'],
  ['mention', 'Direct mentions', 'Mentions'],
  ['review_requested', 'Review requests', 'Reviews'],
] as const;
type Page = 'Organizations' | 'Always include' | 'Preview';

function Organizations({
  change,
  settings,
  threads,
}: {
  change: DeviceChange;
  settings: InboxSettings;
  threads: ReadonlyArray<Thread>;
}) {
  const { available, busy, error, retry } = useAvailableRepositories();
  const subscriptions = useInboxSubscriptions();
  const [query, search] = useState('');
  // Keep the order stable while repository discovery finishes or the selection changes.
  const [seen, remember] = useState<ReadonlyMap<string, string>>(() => new Map());
  const names = new Map(seen);
  for (const repo of [...threads, ...subscriptions, ...(available ?? [])]
    .map((r) => r.repo)
    .concat(settings.notificationOwners ?? [])) {
    const name = repo.split('/')[0];
    if (!names.has(name.toLowerCase())) {
      names.set(name.toLowerCase(), name);
    }
  }
  if (names.size !== seen.size) {
    remember(names);
  }
  const selected = new Set(
    settings.notificationOwners?.map((name) => name.toLowerCase()) ?? names.keys(),
  );
  const owners = [...names.values()].filter((name) =>
    name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const toggle = (name: string) => {
    const next = new Set(selected);
    if (next.has(name)) {
      next.delete(name);
    } else {
      next.add(name);
    }
    change({ notificationOwners: [...next] });
  };
  const all = settings.notificationOwners == null;
  return (
    <div className="ib-picker">
      <small className="ib-sub">
        Choose what reaches triage on this device. “Always include” overrides this list.
      </small>
      <div className="ib-row">
        <span aria-live="polite" className="ib-sub">
          {all ? 'All organizations' : selected.size + ' selected'}
        </span>
        <span className="ib-sp" />
        <Button onClick={() => change({ notificationOwners: all ? [] : null })} variant="quiet">
          {all ? 'Clear all' : 'Select all'}
        </Button>
      </div>
      <SearchField
        label="Find an organization or account"
        onChange={search}
        placeholder="Find an organization or account"
        value={query}
      />
      {error && (
        <div className="ib-row ib-error">
          {error}
          <Button disabled={busy} onClick={retry}>
            Retry
          </Button>
        </div>
      )}
      {owners.length ? (
        <div className="ib-columns ib-owners">
          <OwnerList owners={owners} pick={toggle} selected={selected} />
        </div>
      ) : (
        <span className="ib-sub ib-picker-empty">
          {busy ? 'Loading organizations…' : 'No matches'}
        </span>
      )}
    </div>
  );
}

function breakdown(threads: ReadonlyArray<Thread>) {
  const groups = {
    Hidden: [] as Array<Thread>,
    Ignored: [] as Array<Thread>,
    'In Inbox': [] as Array<Thread>,
    Snoozed: [] as Array<Thread>,
    'Your decision': [] as Array<Thread>,
  };
  for (const n of threads) {
    const group = n.hiddenBy
      ? 'Hidden'
      : n.state === 'inbox'
        ? 'In Inbox'
        : n.state === 'ignored'
          ? 'Ignored'
          : n.state === 'snoozed'
            ? 'Snoozed'
            : 'Your decision';
    groups[group].push(n);
  }
  return groups;
}
function NotificationPreview({ groups }: { groups: ReturnType<typeof breakdown> }) {
  const [group, choose] = useState<keyof typeof groups>('In Inbox');
  return (
    <>
      <div className="ib-row ib-device-groups">
        {(['In Inbox', 'Hidden', 'Ignored', 'Snoozed', 'Your decision'] as const)
          .filter(
            (key) =>
              groups[key].length ||
              key === group ||
              key === 'Hidden' ||
              key === 'Ignored' ||
              key === 'In Inbox',
          )
          .map((key) => (
            <button
              aria-current={group === key}
              className="ib-nav"
              key={key}
              onClick={() => choose(key)}
              type="button"
            >
              {key}
              <strong>{groups[key].length}</strong>
            </button>
          ))}
      </div>
      <small className="ib-sub">
        {group === 'Hidden'
          ? 'Hidden threads skip triage on this device.'
          : group === 'Ignored'
            ? 'Triage rules and conversations you ignored.'
            : 'Based on the latest sync. Previewing keeps threads unread.'}
      </small>
      {groups[group].length === 0 && <span className="ib-sub">No notifications</span>}
      {groups[group].map((n) => (
        <div className="ib-device-thread" key={n.id}>
          <strong>{n.title}</strong>
          <div className="ib-sub">
            {n.repo} ·{' '}
            {n.hiddenBy === 'organization'
              ? 'Organization not selected'
              : n.hiddenBy
                ? 'Activity excluded'
                : n.explanation}
          </div>
        </div>
      ))}
    </>
  );
}

export function NotificationSettings({
  notify,
  teach,
}: { teach: (target: string) => void } & Pick<Actions, 'notify'>) {
  const settings = useInboxSettings();
  const { invoke } = useInboxActions();
  const threads = useAllNotifications();
  const [page, open] = useState<Page>();
  const job = useInboxJobs().find((j) => j.id === 'notifications');
  const enabled = !!settings.notificationScope;
  const rules = (settings.notificationPrompt || '').split('\n').filter((line) => line.trim());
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
  const owners = settings.notificationOwners;
  const always = settings.notificationAlways ?? ['security', 'mention'];
  const groups = breakdown(threads);
  const preview = (
    <button className="ib-nav ib-device-preview" onClick={() => open('Preview')} type="button">
      <EyeIcon />
      Preview
      <span className="ib-sp" />
      <span className="ib-sub ib-ellipsis">
        {groups['In Inbox'].length} in Inbox · {groups.Hidden.length} hidden ·{' '}
        {groups.Ignored.length} ignored
      </span>
      <CaretRightIcon />
    </button>
  );
  if (page) {
    return (
      <>
        <div className="ib-row ib-device-page">
          <Button
            aria-label="Back to notifications"
            icon={<ArrowLeftIcon />}
            iconOnly
            onClick={() => open(undefined)}
            variant="quiet"
          />
          <strong>{page}</strong>
        </div>
        {page === 'Organizations' ? (
          <Organizations change={change} settings={settings} threads={threads} />
        ) : page === 'Preview' ? (
          <NotificationPreview groups={groups} />
        ) : (
          <>
            <small className="ib-sub">
              Include this activity even outside the organizations and activity selected on this
              device.
            </small>
            {exceptions.map(([key, label]) => (
              <Switch
                checked={always.includes(key)}
                key={key}
                label={label}
                onChange={(on) =>
                  void change({
                    notificationAlways: on ? [...always, key] : always.filter((k) => k !== key),
                  })
                }
              />
            ))}
            <small className="ib-sub">
              {always.includes('security')
                ? 'Security alerts bypass triage.'
                : 'Device filters can hide security alerts.'}
            </small>
          </>
        )}
        {page !== 'Preview' && enabled && preview}
      </>
    );
  }
  return (
    <>
      <section className="ib-triage-card ib-device-card">
        <div aria-busy={enabled && job?.status === 'running'} className="ib-row">
          <LaptopIcon />
          <strong>On this device</strong>
          <span className="ib-sp" />
          <span className="ib-ellipsis ib-sub">{settings.notificationAccount}</span>
          {enabled && job?.status === 'error' && (
            <Button
              aria-label="Retry notification sync"
              onClick={() => void change({ notificationScope: settings.notificationScope })}
              title={job.error}
              variant="quiet"
            >
              Retry
            </Button>
          )}
        </div>
        <button className="ib-nav" onClick={() => open('Organizations')} type="button">
          Organizations
          <span className="ib-sp" />
          <span className="ib-ellipsis ib-sub">
            {!owners
              ? 'All organizations'
              : owners.length === 1
                ? owners[0]
                : owners.length + ' selected'}
          </span>
          <CaretRightIcon />
        </button>
        <Field label="Activity" layout="inline">
          {(control) => (
            <NotificationScope
              {...control}
              activity
              set={(notificationScope) => void change({ notificationScope })}
              value={settings.notificationScope}
            />
          )}
        </Field>
        <button className="ib-nav" onClick={() => open('Always include')} type="button">
          Always include
          <span className="ib-sp" />
          <span className="ib-ellipsis ib-sub">
            {exceptions
              .filter(([key]) => always.includes(key))
              .map((x) => x[2])
              .join(' · ') || 'None'}
          </span>
          <CaretRightIcon />
        </button>
        <small className="ib-sub">
          {enabled
            ? 'Hidden threads stay on GitHub and skip triage.'
            : 'Choose an activity level to turn on notifications.'}
        </small>
      </section>
      <section className="ib-triage-card ib-device-card">
        <div className="ib-row">
          <RobotIcon />
          <strong>Triage</strong>
        </div>
        <Field label="Agent" layout="inline">
          {(control) => (
            <Select
              {...control}
              aria-label="Classify with"
              onChange={(v) =>
                void change({ notificationAgent: v as InboxSettings['notificationAgent'] })
              }
              value={settings.notificationAgent ?? 'light'}
            >
              <option value="light">Codex · Light</option>
              <option value="codex">Codex</option>
              <option value="rules">Rules only</option>
            </Select>
          )}
        </Field>
        <button className="ib-nav" onClick={() => teach('')} type="button">
          Edit rules
          <span className="ib-sp" />
          <span className="ib-ellipsis ib-sub">
            {rules.length === 0
              ? 'No rules'
              : rules.length === 1
                ? rules[0]
                : rules.length + ' rules'}
          </span>
          <CaretRightIcon />
        </button>
        <small className="ib-sub">
          Rules can ignore threads or move pull requests to Your decision on this device.
        </small>
      </section>
      <section className="ib-triage-card ib-device-card">
        <div className="ib-row">
          <GithubLogoIcon />
          <strong>GitHub sync</strong>
        </div>
        <Switch
          checked={!!settings.notificationRead}
          label="Mark as read when opened"
          onChange={(v) => void change({ notificationRead: v })}
        />
        <Switch
          checked={!!settings.notificationDone}
          label="Mark as done on GitHub"
          onChange={(v) => void change({ notificationDone: v })}
        />
        <small className="ib-sub">These actions also update GitHub and other synced devices.</small>
      </section>
      <Field label="Desktop alerts" layout="inline">
        {(control) => (
          <Select
            {...control}
            aria-label="Desktop notifications"
            onChange={(value) =>
              void change({
                notificationDesktop: value === 'all',
                notificationSecurity: value === 'security',
              })
            }
            value={
              settings.notificationDesktop
                ? 'all'
                : settings.notificationSecurity
                  ? 'security'
                  : 'off'
            }
          >
            <option value="off">Off</option>
            <option value="security">Security alerts only</option>
            <option value="all">All</option>
          </Select>
        )}
      </Field>
      <Switch
        checked={!!settings.hideCollapsedCounts}
        label="Hide counts on collapsed sections"
        onChange={(v) => void change({ hideCollapsedCounts: v })}
      />
      {enabled && preview}
      <EmailFilters notify={notify} />
    </>
  );
}
type Action = 'Keep' | 'Ignore' | 'Your decision';
type Scope = { label: string; match: (n: Thread) => boolean; subject: string };
const ready = (r: Thread) => !!r.ready && !!r.comment;
export function scopes(n: Thread, decision: boolean): Array<Scope> {
  const trigger = ready(n)
    ? 'Comments on merge-ready PRs'
    : n.kind === 'Review requests'
      ? 'Review requests'
      : n.bot
        ? 'Bot updates'
        : n.kind === 'Mentions'
          ? 'Direct mentions'
          : n.kind === 'Replies'
            ? 'Replies'
            : 'All notifications';
  const matches = (r: Thread) =>
    ready(n)
      ? ready(r)
      : n.kind === 'Review requests'
        ? n.kind === r.kind
        : n.bot
          ? !!r.bot
          : n.kind === 'Other' || n.kind === r.kind;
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
          icon={<ArrowLeftIcon />}
          iconOnly
          onClick={back}
          variant="quiet"
        />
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
                    <Avatar decorative name={s.author || s.repo} size="small" />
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
            <Textarea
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
              <Avatar decorative name={n.author || n.repo} size="small" />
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
            <Button onClick={() => write(!writing)} variant="quiet">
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
          variant="quiet"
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
