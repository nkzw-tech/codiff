import { FilterInput, type FilterToken } from '@nkzw/design';
import {
  Button,
  Checkbox,
  Dialog,
  Field,
  Notification,
  RadioGroup,
  SearchField,
  Select,
  Settings,
  Switch,
  TextField,
} from '@nkzw/design';
import { BellIcon } from '@phosphor-icons/react/Bell';
import { CaretRightIcon } from '@phosphor-icons/react/CaretRight';
import { ChatTextIcon } from '@phosphor-icons/react/ChatText';
import { GearIcon } from '@phosphor-icons/react/Gear';
import { GithubLogoIcon } from '@phosphor-icons/react/GithubLogo';
import { RobotIcon } from '@phosphor-icons/react/Robot';
import { SlidersHorizontalIcon } from '@phosphor-icons/react/SlidersHorizontal';
import { TrayIcon } from '@phosphor-icons/react/Tray';
import { useEffect, useRef, useState } from 'react';
import type { CodiffConfig, CodiffKeymap, CodiffSettings } from '../../../config/types.ts';
import type { InboxRepository, InboxSettings, ReviewThread } from '../../../inbox.ts';
import { getAgentLabel } from '../../../lib/app-constants.ts';
import { useInboxActions, useInboxSettings, useInboxSubscriptions } from '../../data/inbox.ts';
import { MarkdownEditor } from '../LazyMarkdownEditor.tsx';
import {
  SettingChoice,
  AppearanceSettings,
  DiffSettings,
  appearanceCategory,
  diffsCategory,
  shortcutsCategory,
} from '../ReviewPreferences.tsx';
import { ShortcutRecorder } from '../ShortcutRecorder.tsx';
import { message, type Actions } from './model.ts';
import { NotificationScope, NotificationSettings, Teach } from './NotificationSettings.tsx';
import { OwnerList, useAvailableRepositories } from './OwnerList.tsx';
import { useOperation } from './Parts.tsx';
import { RepositorySync, ThreadCard, ThreadPicker } from './ReviewThreads.tsx';
import { SettingsCredits } from './SettingsCredits.tsx';
const categories = [
  { icon: <GearIcon />, label: 'General', value: 'settings' },
  appearanceCategory,
  diffsCategory,
  { icon: <ChatTextIcon />, label: 'Comments', value: 'comments' },
  { icon: <RobotIcon />, label: 'Agents', value: 'agents' },
  shortcutsCategory,
  { icon: <TrayIcon />, label: 'Inbox', value: 'inbox' },
  { icon: <BellIcon />, label: 'Notifications', value: 'notifications' },
  { icon: <SlidersHorizontalIcon />, label: 'Automation', value: 'rules' },
] as const;
type Section = (typeof categories)[number]['value'];
const agents = ['codex', 'claude', 'opencode', 'pi', 'agy'] as const;
const reviewModes = [
  {
    description: 'Sync PRs and checks. No automatic reviews.',
    label: 'Monitor',
    value: 'monitor',
  },
  {
    description: 'Run the first review automatically. Request follow-ups manually.',
    label: 'Review once per PR',
    value: 'once',
  },
  {
    description: 'Review PRs automatically and re-review them after changes.',
    label: 'Review new and updated PRs',
    value: 'updates',
  },
] as const;

function RepositoryPicker({
  change,
  onboarding,
  selected,
}: {
  change: (repo: InboxRepository, checked: boolean) => void;
  onboarding: boolean;
  selected: ReadonlyArray<InboxRepository>;
}) {
  const [query, search] = useState('');
  const [status, setStatus] = useState<FilterToken | null>(null);
  const { available, busy, error, retry } = useAvailableRepositories();
  const [owner, pick] = useState(() => selected[0]?.repo.split('/')[0].toLowerCase() ?? '');
  const [seen, remember] = useState<ReadonlySet<string>>(() => new Set());
  // GitHub sorts by recent activity. Keep the first display order across
  // refreshes, and filter only after assigning positions to newly seen rows.
  const repos = new Map([...(available ?? []), ...selected].map((r) => [r.repo.toLowerCase(), r]));
  const order = new Set([...seen, ...repos.keys()]);
  if (order.size !== seen.size) {
    remember(order);
  }
  const requested = query.trim().toLowerCase();
  // A partially typed owner/repo is only a suggestion until selected.
  const keys = [...order];
  if (/^[\w.-]+\/[\w.-]+$/.test(requested) && !repos.has(requested)) {
    repos.set(requested, { repo: query.trim() });
    if (!order.has(requested)) {
      keys.push(requested);
    }
  }
  const checked = new Set(selected.map((r) => r.repo.toLowerCase()));
  const groups = new Map<string, Array<InboxRepository>>();
  for (const key of keys) {
    const name = key.split('/')[0];
    const rows = groups.get(name) ?? [];
    groups.set(name, rows);
    const repo = repos.get(key);
    if (
      repo &&
      key.includes(requested) &&
      (!status || checked.has(key) === (status.value === 'Selected'))
    ) {
      rows.push(repo);
    }
  }
  const owners = [...groups].filter(([, rows]) => rows.length);
  const current = groups.get(owner)?.length ? owner : '';
  const all = owners.flatMap(([, rows]) => rows);
  const counts = new Map(owners.map(([name, rows]) => [name, rows.length]));
  counts.set('', all.length);
  return (
    <div className="ib-picker">
      <div className="ib-row">
        {onboarding ? <h2>Choose repositories</h2> : <span>Repositories</span>}
        <span className="ib-sp" />
        <span aria-live="polite" className="ib-sub">
          {selected.length} selected
        </span>
      </div>
      <div className="ib-row ib-search-row">
        <SearchField
          label="Search repositories"
          onChange={(value) => {
            search(value);
            pick('');
          }}
          placeholder="Find a repository or enter owner/repository"
          value={query}
        />
        <FilterInput
          field={{ key: 'subscription', label: 'Subscription', options: ['Selected', 'Available'] }}
          labels={{ any: 'All', filter: (label) => label }}
          onChange={setStatus}
          value={status}
        />
      </div>
      {error && (
        <p className="ib-error">
          {error}{' '}
          <Button disabled={busy} onClick={retry}>
            Retry
          </Button>
        </p>
      )}
      {owners.length ? (
        <div className="ib-columns">
          <OwnerList
            counts={counts}
            current={current}
            owners={owners.map(([, rows]) => rows[0].repo.split('/')[0])}
            pick={pick}
          />
          <div aria-label={current || 'All repositories'} key={current} role="group">
            {(groups.get(current) ?? all).map((r) => (
              <div className="ib-choice" key={r.repo.toLowerCase()}>
                <Checkbox
                  aria-label={r.repo}
                  checked={checked.has(r.repo.toLowerCase())}
                  label={
                    <>
                      <span className="ib-ellipsis" title={r.repo}>
                        {current ? r.repo.split('/')[1] : r.repo}
                      </span>
                      {r.webhooks !== undefined && checked.has(r.repo.toLowerCase()) && (
                        <RepositorySync webhooks={r.webhooks} />
                      )}
                    </>
                  }
                  onChange={(checked) => change(r, checked)}
                />
              </div>
            ))}
          </div>
        </div>
      ) : (
        <span className="ib-sub ib-picker-empty">
          {busy ? 'Loading repositories…' : 'No matches'}
        </span>
      )}
    </div>
  );
}

function WebhookDialog({ close, current }: { close: () => void; current: InboxSettings }) {
  const { invoke } = useInboxActions();
  const { busy, error, run } = useOperation();
  const [relay, setRelay] = useState('');
  const [slug, setSlug] = useState('');
  const [pairing, setPairing] = useState('');
  const relayUrl = current.relayUrl ?? relay;
  const connect = () =>
    run(async () => {
      const pair = await invoke({ relayUrl: relayUrl.trim() || undefined, verb: 'connect' });
      setPairing(pair.code);
    });
  const disconnect = () =>
    run(async () => {
      await invoke({ verb: 'disconnect' });
      setRelay('');
      setPairing('');
    });
  return (
    <Dialog
      busy={busy}
      className="ib ib-sheet ib-webhooks"
      footer={
        <>
          <Button
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await invoke({ slug: slug.trim() || undefined, verb: 'install' });
              })
            }
            variant="quiet"
          >
            <GithubLogoIcon size={16} />
            Install GitHub App
          </Button>
          <span className="ib-sp" />
          {(current.connected || current.relayUrl) && (
            <Button disabled={busy} onClick={() => void disconnect()} variant="quiet">
              Disconnect
            </Button>
          )}
          {!current.connected && (
            <Button disabled={busy} onClick={() => void connect()}>
              Connect GitHub
            </Button>
          )}
        </>
      }
      onOpenChange={(open) => {
        if (!open) {
          close();
        }
      }}
      open
      title="GitHub webhooks"
    >
      <div className="ib-pad">
        {current.connected ? (
          <strong>GitHub connected</strong>
        ) : pairing ? (
          <div aria-live="polite" className="ib-row ib-setting">
            Confirm this code in your browser
            <code>{pairing}</code>
          </div>
        ) : (
          <p>Install the GitHub App on your selected repositories, then connect this device.</p>
        )}
        <Field label="Relay URL" layout="inline">
          {(control) => (
            <TextField
              {...control}
              disabled={busy || !!current.relayUrl}
              onChange={(e) => setRelay(e.target.value)}
              placeholder="https://codiff.dev"
              type="url"
              value={relayUrl}
            />
          )}
        </Field>
        <Field label="GitHub App slug" layout="inline">
          {(control) => (
            <TextField
              {...control}
              disabled={busy}
              onChange={(e) => setSlug(e.target.value)}
              placeholder="codiff-app"
              value={slug}
            />
          )}
        </Field>
        {error}
      </div>
    </Dialog>
  );
}

type PreferenceEdit = {
  keymap?: Partial<CodiffKeymap>;
  settings: Partial<CodiffSettings>;
};

// Each desktop write also refreshes the native menu. Coalesce typing, but
// flush the last edit when focus leaves the field or the dialog closes.
function usePreferenceEdits(notify: Actions['notify']) {
  const { invoke } = useInboxActions();
  const [failure, report] = useState('');
  const [draft, edit] = useState<PreferenceEdit>();
  const pending = useRef<{ send: () => void; timer: number } | undefined>(undefined);
  const mounted = useRef(true);
  const flush = () => {
    const task = pending.current;
    if (task) {
      pending.current = undefined;
      window.clearTimeout(task.timer);
      task.send();
    }
  };
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      flush();
    };
  }, []);
  const persist = async (write: () => Promise<unknown>) => {
    report('');
    try {
      await write();
    } catch (error) {
      if (mounted.current) {
        report(message(error));
      } else {
        notify(message(error));
      }
    }
  };
  const save = (change: PreferenceEdit) =>
    persist(async () => {
      await invoke({ ...change, verb: 'preferences' });
      if (change.settings.agentBackend) {
        await invoke({ agent: change.settings.agentBackend, verb: 'settings' });
      }
    });
  const type = (change: PreferenceEdit) => {
    edit(change);
    window.clearTimeout(pending.current?.timer);
    pending.current = {
      send: () => void save(change),
      timer: window.setTimeout(flush, 300),
    };
  };
  // Desktop normalizes fields such as model names and font families. Keep
  // the original text and caret while the user is still editing the field.
  const finishTyping = () => {
    flush();
    edit(undefined);
  };
  return { clearFailure: () => report(''), draft, failure, finishTyping, persist, save, type };
}

export function InboxPreferences({
  close,
  config,
  initial,
  notify,
  onboarding = false,
  teach,
}: { config: CodiffConfig; initial: Section; onboarding?: boolean; teach?: string } & Actions) {
  const { invoke } = useInboxActions();
  const current = useInboxSettings();
  const subscriptions = useInboxSubscriptions();
  const [teaching, educate] = useState<string | undefined>(teach);
  const [section, pick] = useState<Section>(initial);
  const { clearFailure, draft, failure, finishTyping, persist, save, type } =
    usePreferenceEdits(notify);
  const settings = { ...config.settings, ...draft?.settings };
  const keymap = config.keymap;
  // Keep only unsaved selections. Concurrent subscription changes made by
  // the CLI or another window remain visible while the dialog is open.
  const [edits, editSubscriptions] = useState(new Map<string, InboxRepository | null>());
  const [threadEdits, editThreads] = useState(new Map<string, ReviewThread | null>());
  const [savingThread, setSavingThread] = useState<{ key: string; thread: ReviewThread | null }>();
  const [pickingThread, pickThread] = useState<string>();
  const [editingRepos, editRepos] = useState(false);
  const currentThread = (repository: InboxRepository) => {
    const key = repository.repo.toLowerCase();
    return threadEdits.has(key)
      ? (threadEdits.get(key) ?? null)
      : (repository.reviewThread ?? null);
  };
  const change = (repository: InboxRepository, checked: boolean) => {
    if (!checked) {
      const threads = new Map(threadEdits);
      threads.delete(repository.repo.toLowerCase());
      editThreads(threads);
    }
    editSubscriptions((previous) => {
      const next = new Map(previous);
      const key = repository.repo.toLowerCase();
      if (subscriptions.some((r) => r.repo.toLowerCase() === key) === checked) {
        next.delete(key);
      } else {
        next.set(key, checked ? repository : null);
      }
      return next;
    });
  };
  const selected = new Map(subscriptions.map((r) => [r.repo.toLowerCase(), r]));
  for (const [key, repo] of edits) {
    if (repo) {
      selected.set(key, repo);
    } else {
      selected.delete(key);
    }
  }
  const repos = [...selected.values()];
  const [patch, update] = useState<Partial<InboxSettings>>({});
  const mac = navigator.platform.toLowerCase().includes('mac');
  const [webhooks, showWebhooks] = useState(false);
  const saved = {
    automation: 'review' as const,
    initialReview: 'new' as const,
    prepareFeedback: true,
    reviewDelayMinutes: 240,
    reviewNewRevisions: true,
    runAtLogin: onboarding && mac,
    ...current,
    agent: onboarding ? settings.agentBackend : (current.agent ?? settings.agentBackend),
  };
  const inbox = { ...saved, ...patch };
  const stage = <K extends keyof InboxSettings>(key: K, value: InboxSettings[K]) => {
    update((previous) => {
      const next = { ...previous, [key]: value };
      if (value === saved[key]) {
        delete next[key];
      }
      return next;
    });
  };
  // The worker stores follow-up discussions separately from review frequency.
  const monitoring = inbox.automation === 'monitor';
  const reviewMode = monitoring ? 'monitor' : inbox.reviewNewRevisions ? 'updates' : 'once';
  const changeReviewMode = (mode: string) => {
    if (mode === 'monitor') {
      stage('automation', 'monitor');
      // Don't apply unsaved automatic review options once they're hidden.
      for (const key of ['reviewNewRevisions', 'initialReview', 'reviewDelayMinutes'] as const) {
        stage(key, saved[key]);
      }
    } else {
      if (monitoring) {
        stage('automation', saved.automation === 'automate' ? 'automate' : 'review');
      }
      stage('reviewNewRevisions', mode === 'updates');
    }
  };

  const { busy, clearError, error, errorMessage, run } = useOperation();
  const dirtyRepos = edits.size > 0;
  const set = <K extends keyof CodiffSettings>(key: K, value: CodiffSettings[K]) =>
    void save({ settings: { [key]: value } });
  const input = <K extends keyof CodiffSettings>(key: K, value: CodiffSettings[K]) =>
    type({ settings: { [key]: value } });
  const choice = (key: keyof CodiffSettings, label: string, options: ReadonlyArray<string>) => (
    <SettingChoice
      label={label}
      options={options}
      set={(value) => set(key, value || undefined)}
      value={String(settings[key] ?? '')}
    />
  );
  const text = (key: keyof CodiffSettings, label: string, hint = '') => (
    <Field label={label} layout="inline">
      {(control) => (
        <TextField
          {...control}
          onChange={(e) => input(key, e.target.value)}
          placeholder={hint}
          value={String(settings[key] ?? '')}
        />
      )}
    </Field>
  );
  const markdown = (
    key: 'walkthroughPrompt' | 'reviewCommentsPrefix',
    label: string,
    hint = '',
  ) => (
    <div className="ib-stack">
      <span className="nkzw-label">{label}</span>
      <MarkdownEditor
        ariaLabel={label}
        contentClassName="ib-editor"
        density="compact"
        key={key}
        onChange={(value) => input(key, value)}
        placeholder={hint}
        value={settings[key]}
      />
    </div>
  );
  const toggle = (key: keyof CodiffSettings, label: string) => (
    <Switch checked={!!settings[key]} label={label} onChange={(v) => set(key, v)} />
  );
  const preference = (key: 'runAtLogin' | 'notifications' | 'prepareFeedback', label: string) => (
    <Switch
      checked={!!inbox[key]}
      label={label}
      onChange={(value) => {
        if (onboarding || key === 'prepareFeedback') {
          stage(key, value);
        } else if (key === 'runAtLogin') {
          void run(async () => {
            await invoke({ verb: value ? 'start' : 'stop' });
          });
        } else {
          void persist(() => invoke({ notifications: value, verb: 'settings' }));
        }
      }}
    />
  );
  const agent = onboarding || section === 'rules' ? inbox.agent : settings.agentBackend;
  const codex = (onboarding ? agent : saved.agent) === 'codex';
  const picking = codex && pickingThread ? selected.get(pickingThread) : undefined;
  // A thread can only belong to one repository. Keep saved bindings
  // reserved until a disconnect has been committed.
  const reserved = new Map<string, string>();
  if (picking) {
    for (const repository of [...subscriptions, ...repos]) {
      if (repository.repo.toLowerCase() !== pickingThread) {
        for (const thread of [repository.reviewThread, currentThread(repository)]) {
          if (thread) {
            reserved.set(thread.id, repository.repo);
          }
        }
      }
    }
  }
  const back = () => pickThread(undefined);
  const picker = picking && (
    <ThreadPicker
      back={onboarding ? undefined : back}
      choose={(thread) => {
        const key = picking.repo.toLowerCase();
        // Existing subscriptions already have a place to store the binding.
        // New repositories bind their thread atomically when subscribed.
        const existing = subscriptions.find((entry) => entry.repo.toLowerCase() === key);
        if (!onboarding && existing) {
          back();
          if (existing.reviewThread?.id !== thread?.id) {
            void run(async () => {
              setSavingThread({ key, thread });
              try {
                await invoke({
                  repo: existing.repo,
                  threadId: thread?.id ?? null,
                  verb: 'set-review-thread',
                });
              } finally {
                setSavingThread(undefined);
              }
            });
          }
          return;
        }
        const next = new Map(threadEdits);
        if (picking.reviewThread?.id === thread?.id) {
          next.delete(key);
        } else {
          next.set(key, thread);
        }
        editThreads(next);
        back();
      }}
      key={picking.repo}
      repo={picking.repo}
      reserved={reserved}
      selected={currentThread(picking)?.id}
    />
  );
  const agentChoice = (
    <Field
      label={
        monitoring && (onboarding || section === 'rules') ? 'Agent for manual reviews' : 'Agent'
      }
      layout="inline"
    >
      {(control) => (
        <Select
          {...control}
          onChange={(value) => {
            if (onboarding || section === 'rules') {
              stage('agent', value as typeof agent);
            } else {
              stage('agent', saved.agent);
              set('agentBackend', value as typeof agent);
            }
          }}
          value={agent}
        >
          {agents.map((id) => (
            <option key={id} value={id}>
              {getAgentLabel(id)}
            </option>
          ))}
        </Select>
      )}
    </Field>
  );
  const connection = (
    <Button
      aria-haspopup="dialog"
      disabled={busy}
      onClick={() => showWebhooks(true)}
      variant="quiet"
    >
      <GithubLogoIcon size={16} />
      GitHub webhooks
      {current.connected && <span className="ib-sub">Connected</span>}
      <CaretRightIcon size={14} />
    </Button>
  );
  const apply = () =>
    run(async () => {
      if ((onboarding || section === 'rules') && patch.agent) {
        await invoke({ settings: { agentBackend: patch.agent }, verb: 'preferences' });
      }
      if (!onboarding && section === 'rules') {
        await invoke({ ...patch, verb: 'settings' });
        update({});
        return;
      }
      for (const [key, repository] of edits) {
        const subscribed = subscriptions.find((r) => r.repo.toLowerCase() === key);
        if (repository && !subscribed) {
          const threadId = codex ? threadEdits.get(key)?.id : undefined;
          await invoke({
            path: repository.path,
            repo: repository.repo,
            threadId,
            verb: 'subscribe',
          });
        } else if (!repository && subscribed) {
          await invoke({ repo: subscribed.repo, verb: 'unsubscribe' });
        }
      }
      if (codex) {
        for (const [key, thread] of threadEdits) {
          const existing = subscriptions.find((r) => r.repo.toLowerCase() === key);
          if (existing && selected.has(key) && existing.reviewThread?.id !== thread?.id) {
            await invoke({
              repo: existing.repo,
              threadId: thread?.id ?? null,
              verb: 'set-review-thread',
            });
          }
        }
      }
      if (onboarding) {
        const { runAtLogin: _login, ...updates } = patch;
        await invoke({
          verb: 'settings',
          ...updates,
          ...(!inbox.runAtLogin ? { enabled: true, runAtLogin: false } : {}),
          agent,
        });
        if (inbox.runAtLogin) {
          await invoke({ verb: 'start' });
        }
        close();
        notify('Inbox enabled');
      } else {
        editSubscriptions(new Map());
        editThreads(new Map());
        editRepos(false);
      }
      if ((onboarding || dirtyRepos) && !inbox.runAtLogin && !inbox.paused) {
        void invoke({ verb: 'sync' }).catch((error_) => notify(message(error_)));
      }
    });
  const agentModel = (
    {
      agy: 'agyModel',
      claude: 'claudeModel',
      codex: 'openAIModel',
      opencode: 'opencodeModel',
      pi: 'piModel',
    } as const
  )[agent];
  const theme = settings.codeTheme ?? '';
  const reposView = <RepositoryPicker change={change} onboarding={onboarding} selected={repos} />;
  const cards = codex && repos.length > 0 && (
    <>
      {repos.map((repository) => (
        <ThreadCard
          busy={busy}
          choose={() => pickThread(repository.repo.toLowerCase())}
          compact={onboarding}
          key={repository.repo}
          repository={repository}
          staged={threadEdits.has(repository.repo.toLowerCase())}
          thread={
            savingThread?.key === repository.repo.toLowerCase()
              ? savingThread.thread
              : currentThread(repository)
          }
        />
      ))}
      {!onboarding && repos.some((repository) => !currentThread(repository)) && (
        <p className="ib-sub">
          Codiff starts a dedicated thread for each repository on its first review.
        </p>
      )}
    </>
  );
  const controls = (
    <>
      {onboarding ? (
        <Field label="Pull request reviews" layout="inline">
          {(control) => (
            <Select {...control} onChange={changeReviewMode} value={reviewMode}>
              {reviewModes.map(({ label, value }) => (
                <option key={value} value={value}>
                  {value === 'monitor' ? 'Monitor (manual reviews only)' : label}
                </option>
              ))}
            </Select>
          )}
        </Field>
      ) : (
        <RadioGroup
          label="Pull request reviews"
          name="automation"
          onChange={changeReviewMode}
          options={reviewModes}
          value={reviewMode}
        />
      )}
      {!monitoring && (
        <>
          {!onboarding && saved.automation === 'monitor' && (
            <p className="ib-sub">
              PRs updated while Monitor was on may be reviewed as soon as you apply.
            </p>
          )}
          <Field label="On first sync" layout="inline">
            {(control) => (
              <Select
                {...control}
                onChange={(value) =>
                  stage('initialReview', value as InboxSettings['initialReview'])
                }
                value={inbox.initialReview ?? 'new'}
              >
                <option value="new">New activity only</option>
                <option value="24h">Last 24 hours</option>
                <option value="all">All open PRs</option>
              </Select>
            )}
          </Field>
          <Field label="Wait after last push" layout="inline">
            {(control) => (
              <Select
                {...control}
                onChange={(value) => stage('reviewDelayMinutes', Number(value))}
                value={String(inbox.reviewDelayMinutes)}
              >
                <option value="0">Review immediately</option>
                <option value="15">15 minutes</option>
                <option value="30">30 minutes</option>
                <option value="60">1 hour</option>
                <option value="120">2 hours</option>
                <option value="240">4 hours</option>
                <option value="480">8 hours</option>
              </Select>
            )}
          </Field>
          <Switch
            checked={inbox.automation === 'automate'}
            label="Start an agent discussion when a PR needs my input"
            onChange={(enabled) => stage('automation', enabled ? 'automate' : 'review')}
          />
        </>
      )}
      {!onboarding && <hr />}
      {agentChoice}
      {onboarding && cards}
      {preference('prepareFeedback', 'Prefill feedback from review findings')}
      {agent === 'codex' && !monitoring && (
        <p className="ib-sub">
          Codex runs local tests in a temporary sandbox without network access.
        </p>
      )}
    </>
  );
  const pages = {
    agents: (
      <>
        {agentChoice}
        {text(agentModel, 'Model', 'Default')}
        {(agent === 'codex' || agent === 'agy') &&
          text(
            agent === 'codex' ? 'openAIReasoningEffort' : 'agyReasoningEffort',
            'Reasoning effort',
            'Default',
          )}
        {markdown('walkthroughPrompt', 'Walkthrough instructions', 'Default')}
      </>
    ),
    appearance: (
      <AppearanceSettings input={input} preferences={settings} set={set}>
        <Switch
          checked={typeof theme !== 'string'}
          label="Separate light and dark code themes"
          onChange={(split) =>
            set(
              'codeTheme',
              split
                ? { dark: String(theme), light: String(theme) }
                : typeof theme === 'string'
                  ? theme
                  : (theme.light ?? ''),
            )
          }
        />
        {typeof theme === 'string'
          ? text('codeTheme', 'Code theme', 'Built in')
          : (['light', 'dark'] as const).map((k) => (
              <Field
                key={k}
                label={k === 'light' ? 'Light code theme' : 'Dark code theme'}
                layout="inline"
              >
                {(control) => (
                  <TextField
                    {...control}
                    onChange={(e) => input('codeTheme', { ...theme, [k]: e.target.value })}
                    value={theme[k] || ''}
                  />
                )}
              </Field>
            ))}
      </AppearanceSettings>
    ),
    comments: (
      <>
        {toggle('showOutdated', 'Show outdated comments')}
        {toggle('copyCommentsOnClose', 'Copy comments on close')}
        {markdown('reviewCommentsPrefix', 'Copied comments prefix')}
      </>
    ),
    diffs: (
      <DiffSettings preferences={settings} set={set}>
        {toggle('expandUnchanged', 'Expand unchanged lines')}
      </DiffSettings>
    ),
    inbox: (
      <>
        {connection}
        <hr />
        {(!codex || editingRepos || subscriptions.length === 0) && reposView}
        {cards}
      </>
    ),
    notifications: <NotificationSettings notify={notify} teach={educate} />,
    rules: controls,
    settings: (
      <>
        {choice('interface', 'Open Codiff in', ['', 'app', 'tui'])}
        {choice('defaultView', 'Default view', ['review', 'inbox'])}
        {text('editorCommand', 'Editor command', 'System default')}
        {text('lastRepositoryPath', 'Last repository')}
        <hr />
        {toggle('checkForUpdates', 'Check for updates')}
        {inbox.enabled && mac && preference('runAtLogin', 'Run at login')}
        {inbox.enabled && preference('notifications', 'Desktop notifications')}
        <SettingsCredits />
      </>
    ),
    shortcuts: (
      <>
        {(Object.keys(keymap) as Array<keyof CodiffKeymap>).map((key) => {
          const name = key.replace(/^prev/, 'previous');
          const label =
            name[0].toUpperCase() +
            name.slice(1).replaceAll(/[A-Z]/g, (ch) => ' ' + ch.toLowerCase());
          return (
            <ShortcutRecorder
              key={key}
              label={label}
              onCommit={(raw) => {
                const combos =
                  key === 'prevHunk' || key === 'nextHunk'
                    ? raw
                        .split(',')
                        .map((combo) => combo.trim())
                        .filter(Boolean)
                    : [raw.trim()];
                void save({
                  keymap: { [key]: combos.length > 1 ? combos : (combos[0] ?? '') },
                  settings: {},
                });
              }}
              value={keymap[key]}
            />
          );
        })}
      </>
    ),
  };
  const dirty =
    section === 'inbox'
      ? dirtyRepos || (codex && threadEdits.size > 0)
      : section === 'rules' && Object.keys(patch).length > 0;
  const detail =
    section === 'notifications' && teaching !== undefined ? (
      <Teach back={() => educate(undefined)} notify={notify} target={teaching} />
    ) : (
      picker
    );
  const form = onboarding ? (
    <section className="ib-setup">
      <div className="ib-stack ib-setup-form">
        {reposView}
        <Field label="GitHub notifications" layout="inline">
          {(control) => (
            <NotificationScope
              {...control}
              set={(scope) => stage('notificationScope', scope)}
              value={inbox.notificationScope}
            />
          )}
        </Field>
        {controls}
        {mac ? preference('runAtLogin', 'Run at login') : <code>codiff inbox daemon</code>}
        {error}
      </div>
      <div className="ib-row ib-setup-footer">
        {connection}
        <span className="ib-sp" />
        <Button
          disabled={busy || (!repos.length && !inbox.notificationScope)}
          onClick={() => void apply()}
        >
          Enable Inbox
        </Button>
      </div>
    </section>
  ) : (
    <Dialog
      busy={busy}
      className="ib ib-sheet ib-settings"
      onOpenChange={(open) => {
        if (!open) {
          close();
        }
      }}
      open
      title="Settings"
    >
      <Settings<Section>
        actions={
          <>
            {section === 'inbox' &&
              codex &&
              subscriptions.length > 0 &&
              !(editingRepos && dirty) && (
                <Button
                  aria-expanded={editingRepos}
                  onClick={() => editRepos(!editingRepos)}
                  variant="quiet"
                >
                  {editingRepos ? 'Done' : 'Edit repositories'}
                </Button>
              )}
            {dirty && (
              <Button disabled={busy} onClick={() => void apply()}>
                Apply
              </Button>
            )}
          </>
        }
        heading={detail ? null : undefined}
        inert={busy}
        onBlur={finishTyping}
        onChange={(id) => {
          back();
          educate(undefined);
          pick(id);
        }}
        sections={categories}
        value={section}
      >
        {detail ?? pages[section]}
      </Settings>
      {(failure || errorMessage) && (
        <Notification
          className="ib-change-banner ib-settings-notice"
          dismissLabel="Dismiss error"
          onDismiss={() => {
            clearFailure();
            clearError();
          }}
          role="alert"
        >
          {failure || errorMessage}
        </Notification>
      )}
    </Dialog>
  );
  return (
    <>
      {form}
      {onboarding && picking && (
        <Dialog
          className="ib ib-sheet"
          onOpenChange={(open) => {
            if (!open) {
              back();
            }
          }}
          open
          title={picking.repo}
        >
          <div className="ib-pad">{picker}</div>
        </Dialog>
      )}
      {webhooks && <WebhookDialog close={() => showWebhooks(false)} current={current} />}
    </>
  );
}
