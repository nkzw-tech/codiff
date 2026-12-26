import { Button } from '@nkzw/design';
import { ArrowsClockwiseIcon as ArrowsClockwise } from '@phosphor-icons/react/ArrowsClockwise';
import { CircleDashedIcon as CircleDashed } from '@phosphor-icons/react/CircleDashed';
import { GitMergeIcon as GitMerge } from '@phosphor-icons/react/GitMerge';
import { GitPullRequestIcon as GitPullRequest } from '@phosphor-icons/react/GitPullRequest';
import { XCircleIcon as XCircle } from '@phosphor-icons/react/XCircle';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { matchesShortcut } from '../../config/keymap.ts';
import type { CodiffKeymap } from '../../config/types.ts';
import { isNativeInputTarget } from '../../lib/keyboard.ts';
import type {
  ReviewRequestFilter,
  ReviewRequestSort,
  ReviewRequestSummary,
  ReviewSource,
} from '../../types.ts';
import { useActiveReviews, useInboxRow, useMergedPullRequests } from '../data/inbox.ts';
import type { useReviewProjects } from '../hooks/useReviewProjects.ts';
import { useReviewRequests } from '../hooks/useReviewRequests.ts';
import { ChoiceMenu } from './ChoiceMenu.tsx';
import { sectionFor } from './inbox/model.ts';
import { SidebarSearch } from './SidebarSearch.tsx';

const filters = { all: 'All states', closed: 'Closed', merged: 'Merged', open: 'Open' };
const sorts = { newest: 'Newest', oldest: 'Oldest', updated: 'Updated' };
const defaultOptions = { filter: 'open', sort: 'updated' } as const;

const readOptions = (key: string): { filter: ReviewRequestFilter; sort: ReviewRequestSort } => {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (value && Object.hasOwn(filters, value.filter) && Object.hasOwn(sorts, value.sort)) {
      return value;
    }
  } catch {
    // The panel also works without storage.
  }
  return defaultOptions;
};

const relativeTime = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'narrow' });

const formatUpdatedAt = (timestamp: number) => {
  const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60_000));
  if (minutes === 0) {
    return 'Just now';
  }
  if (minutes < 60) {
    return relativeTime.format(-minutes, 'minute');
  }
  if (minutes < 1440) {
    return relativeTime.format(-Math.floor(minutes / 60), 'hour');
  }
  if (minutes < 43_200) {
    return relativeTime.format(-Math.floor(minutes / 1440), 'day');
  }
  if (minutes < 525_600) {
    return relativeTime.format(-Math.floor(minutes / 43_200), 'month');
  }
  return relativeTime.format(-Math.floor(minutes / 525_600), 'year');
};

const getStatus = ({ draft, state }: ReviewRequestSummary) => {
  if (draft) {
    return { icon: CircleDashed, label: 'Draft', tone: 'draft' };
  }
  if (state === 'merged') {
    return { icon: GitMerge, label: 'Merged', tone: state };
  }
  if (state === 'closed') {
    return { icon: XCircle, label: 'Closed', tone: state };
  }
  return { icon: GitPullRequest, label: 'Open', tone: state };
};

export function ReviewRequestSidebar({
  active,
  currentSource,
  keymap,
  onSelect,
  reviewProjects,
  root,
}: {
  active: boolean;
  currentSource: ReviewSource;
  keymap: CodiffKeymap;
  onSelect: (source: ReviewRequestSummary['source']) => void;
  reviewProjects: ReturnType<typeof useReviewProjects>;
  root: string;
}) {
  const { project, projects } = reviewProjects;
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const noun = project?.provider === 'gitlab' ? 'merge requests' : 'pull requests';

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 220);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    if (!active) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isNativeInputTarget(event.target) && matchesShortcut(event, keymap, 'fileFilter')) {
        event.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active, keymap]);

  return (
    <div className="review-requests-sidebar" hidden={!active}>
      <SidebarSearch
        keymap={keymap}
        label={`Search ${noun}`}
        onChange={setSearch}
        placeholder={`Search ${noun}…`}
        ref={inputRef}
        value={search}
      />
      {project ? (
        <ReviewRequestList
          active={active}
          currentUrl={currentSource.type === 'pull-request' ? currentSource.url : undefined}
          noun={noun}
          onSelect={onSelect}
          project={project}
          projectPicker={
            projects.length > 1 ? (
              <ChoiceMenu
                items={projects.map(({ host, id, path, remote }) => ({
                  label: `${path} (${remote})`,
                  title: `${host}/${path}`,
                  value: id,
                }))}
                label="Review repository"
                onChange={reviewProjects.select}
                value={project.id}
              />
            ) : null
          }
          root={root}
          search={query}
          searching={search.trim() !== query}
        />
      ) : (
        <div className="review-requests-message" role={reviewProjects.error ? 'alert' : 'status'}>
          {reviewProjects.error ? (
            <>
              <strong>Could not read Git remotes</strong>
              <span>{reviewProjects.error}</span>
              <Button
                appearance="tinted"
                disabled={reviewProjects.loading}
                onClick={reviewProjects.retry}
                size="small"
                type="button"
              >
                Retry
              </Button>
            </>
          ) : reviewProjects.loading ? (
            'Finding review repositories…'
          ) : (
            'Add a GitHub or GitLab remote to browse reviews.'
          )}
        </div>
      )}
    </div>
  );
}

function ReviewRequestList({
  active,
  currentUrl,
  noun,
  onSelect,
  project,
  projectPicker,
  root,
  search,
  searching,
}: {
  active: boolean;
  currentUrl?: string;
  noun: string;
  onSelect: (source: ReviewRequestSummary['source']) => void;
  project: NonNullable<ReturnType<typeof useReviewProjects>['project']>;
  projectPicker: ReactNode;
  root: string;
  search: string;
  searching: boolean;
}) {
  const storageKey = `codiff.reviewRequests.${root}:${project.id}`;
  // Keep the repository menu mounted so focus returns to it after a switch.
  const [choices, setChoices] = useState<Record<string, ReturnType<typeof readOptions>>>({});
  const options = useMemo(
    () => choices[storageKey] ?? readOptions(storageKey),
    [choices, storageKey],
  );
  const { filter, sort } = options;
  const { error, load, loading, page, retry } = useReviewRequests(
    { filter, projectId: project.id, search, sort },
    active && !searching,
  );
  const listRef = useRef<HTMLDivElement>(null);
  const merged = useMergedPullRequests();
  const getActiveReview = useActiveReviews();
  const entries = (page?.entries ?? []).flatMap((entry) => {
    if (
      project.host !== 'github.com' ||
      !merged.has(project.path.toLowerCase() + '#' + entry.source.number)
    ) {
      return [entry];
    }
    return filter === 'open' || filter === 'closed'
      ? []
      : [{ ...entry, draft: false, state: 'merged' as const }];
  });

  const changeOptions = (next: typeof options) => {
    setChoices((current) => ({ ...current, [storageKey]: next }));
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      // The current selection is still kept in memory.
    }
  };

  useEffect(() => {
    if (listRef.current) {
      listRef.current.scrollTop = 0;
    }
  }, [filter, search, sort]);

  return (
    <>
      <div
        className={projectPicker ? 'review-requests-controls' : 'review-requests-controls compact'}
      >
        <div className="review-requests-project">
          {projectPicker}
          <Button
            aria-label={`Refresh ${noun}`}
            className="review-requests-refresh"
            disabled={searching || loading}
            icon={<ArrowsClockwise aria-hidden size={14} weight="bold" />}
            iconOnly
            onClick={() => load()}
            title={`Refresh ${noun}`}
            type="button"
            variant="quiet"
          />
        </div>
        <div className="review-requests-filters">
          <ChoiceMenu
            items={(['open', 'merged', 'closed', 'all'] as const).map((value) => ({
              label: filters[value],
              value,
            }))}
            label="Review state"
            onChange={(filter) => changeOptions({ filter, sort })}
            value={filter}
          />
          <ChoiceMenu
            align="end"
            items={(['updated', 'newest', 'oldest'] as const).map((value) => ({
              label: sorts[value],
              value,
            }))}
            label="Sort reviews"
            onChange={(sort) => changeOptions({ filter, sort })}
            value={sort}
          />
        </div>
      </div>
      <div
        aria-busy={loading || searching}
        aria-label={noun}
        className="history-list review-requests-list"
        key={storageKey}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') {
            return;
          }
          const rows = [
            ...event.currentTarget.querySelectorAll<HTMLButtonElement>('.review-request-row'),
          ];
          const index = rows.indexOf(event.target as HTMLButtonElement);
          const next = index + (event.key === 'ArrowDown' ? 1 : -1);
          if (index >= 0 && rows[next]) {
            event.preventDefault();
            rows[next].focus();
          }
        }}
        ref={listRef}
      >
        {entries.map((entry) => {
          const { icon: Icon, label, tone } = getStatus(entry);
          const { source, updatedAt } = entry;
          const title = `${project.provider === 'gitlab' ? '!' : '#'}${source.number} ${source.title}`;
          const date = new Date(updatedAt);
          const selected = currentUrl?.toLowerCase() === source.url.toLowerCase();
          return (
            <button
              aria-current={selected || undefined}
              className={`history-entry review-request-row${selected ? ' selected' : ''}`}
              key={source.url}
              onClick={() => onSelect(source)}
              type="button"
            >
              <Icon
                aria-label={label}
                className="review-request-state"
                data-state={tone}
                role="img"
                size={15}
                weight="bold"
              />
              <span className="review-request-title" title={title}>
                {title}
              </span>
              <span className="review-request-meta">
                <span>{entry.author}</span>
                {entry.state === 'open' && project.host === 'github.com' && entry.headSha && (
                  <RequestStatus
                    headSha={entry.headSha}
                    id={project.path + '#' + source.number}
                    reviewing={!!getActiveReview(project.path + '#' + source.number)}
                  />
                )}
                <time dateTime={date.toISOString()} title={date.toLocaleString()}>
                  {formatUpdatedAt(updatedAt)}
                </time>
              </span>
            </button>
          );
        })}
        {error ? (
          <div className="review-requests-message" role="alert">
            <strong>Could not load {noun}</strong>
            <span>{error.replace(/^Error invoking remote method '[^']+': Error: /, '')}</span>
            <Button
              appearance="tinted"
              disabled={loading || searching}
              onClick={retry}
              size="small"
              type="button"
            >
              Retry
            </Button>
          </div>
        ) : (loading && !page) || searching ? (
          <div className="review-requests-message" role="status">
            Loading {noun}…
          </div>
        ) : entries.length === 0 ? (
          <div className="review-requests-message" role="status">
            {search ? `No matching ${noun}.` : `No ${filter === 'all' ? '' : `${filter} `}${noun}.`}
          </div>
        ) : null}
        {page?.nextCursor && !error ? (
          <Button
            className="review-requests-more"
            disabled={loading || searching}
            onClick={() => load(page.nextCursor)}
            size="small"
            type="button"
            variant="quiet"
          >
            Load more
          </Button>
        ) : null}
      </div>
    </>
  );
}

function RequestStatus({
  headSha,
  id,
  reviewing,
}: {
  headSha: string;
  id: string;
  reviewing: boolean;
}) {
  const item = useInboxRow(id);
  if (!item || item.headSha !== headSha || item.removed || item.snoozedUntil || item.closed) {
    return null;
  }
  const status = reviewing ? 'reviewing' : sectionFor(item);
  if (status === 'merged') {
    return null;
  }
  const labels = {
    decision: 'Decision',
    feedback: 'Feedback',
    ready: 'Ready',
    reviewing: 'In review',
    unreviewed: 'Needs review',
    waiting: 'Waiting',
  };
  return (
    <span className="review-request-status" data-status={status}>
      {labels[status]}
    </span>
  );
}
