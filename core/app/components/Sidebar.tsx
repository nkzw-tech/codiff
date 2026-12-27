import { Button, SegmentedControl } from '@nkzw/design';
import { ArrowDownIcon } from '@phosphor-icons/react/ArrowDown';
import { GitBranchIcon } from '@phosphor-icons/react/GitBranch';
import { GitPullRequestIcon } from '@phosphor-icons/react/GitPullRequest';
import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { matchesShortcut } from '../../config/keymap.ts';
import type { CodiffKeymap } from '../../config/types.ts';
import type { SidebarMode, WalkthroughError } from '../../lib/app-types.ts';
import { isNativeInputTarget } from '../../lib/keyboard.ts';
import type { ChangedFile, HistoryEntry, NarrativeWalkthrough, ReviewSource } from '../../types.ts';
import { DiffSummaryFooter } from './DiffSummaryFooter.tsx';
import { ReviewFileTree } from './FileTree.tsx';
import { HistorySidebar } from './HistorySidebar.tsx';
import { SidebarSearch } from './SidebarSearch.tsx';
import { NarrativeSidebar } from './walkthrough/NarrativeSidebar.tsx';
import type { NarrativeNavigation } from './walkthrough/useNarrativeNavigation.ts';
import { WalkthroughProgress } from './walkthrough/WalkthroughProgress.tsx';

export function Sidebar({
  commitFiles,
  currentSource,
  files,
  findings,
  historyEntries,
  historyHasMore,
  historyListRef,
  historyLoading,
  historySource,
  historyTabs,
  keymap,
  mode,
  narrativeNavigation,
  narrativeWalkthrough,
  nextUnviewed,
  onActivatePath,
  onLoadMoreHistory,
  onRetryWalkthrough,
  onSearchQueryChange,
  onSelectSource,
  onShareWalkthrough,
  onSort,
  productionFirst,

  reloadDeltaPaths,
  searchQuery,
  selectedPath,
  shareWalkthroughDisabled,
  showWhitespace,
  summaryLoading,
  viewed,
  walkthroughError,
  walkthroughLoading,
  walkthroughProgress,
}: {
  commitFiles: ReadonlyArray<ChangedFile>;
  currentSource: ReviewSource;
  files: ReadonlyArray<ChangedFile>;
  findings?: ReactNode;
  historyEntries: ReadonlyArray<HistoryEntry>;
  historyHasMore: boolean;
  historyListRef: RefObject<HTMLDivElement | null>;
  historyLoading: boolean;
  historySource: ReviewSource | null;
  historyTabs?: {
    disabled: boolean;
    error: string | null;
    onSwitch: () => void;
    pullRequest: Extract<ReviewSource, { type: 'pull-request' }>;
  };
  keymap: CodiffKeymap;
  mode: SidebarMode;
  narrativeNavigation: NarrativeNavigation;
  narrativeWalkthrough: NarrativeWalkthrough | null;
  nextUnviewed: string | null;
  onActivatePath: (path: string) => void;
  onLoadMoreHistory: () => void;
  onRetryWalkthrough?: () => void;
  onSearchQueryChange: (query: string) => void;
  onSelectSource: (source: ReviewSource) => void;
  onShareWalkthrough?: () => void;
  onSort: (value: boolean) => void;
  productionFirst: boolean;

  reloadDeltaPaths: ReadonlySet<string>;
  searchQuery: string;
  selectedPath: string | null;
  shareWalkthroughDisabled?: boolean;
  showWhitespace: boolean;
  summaryLoading: boolean;
  viewed: Record<string, string>;
  walkthroughError: WalkthroughError | null;
  walkthroughLoading: boolean;
  walkthroughProgress: {
    phase: import('../../types.ts').WalkthroughProgressPhase | null;
    responseLabelIndex: number;
    stageRevision: number;
  };
}) {
  const searchInputRef = useRef<HTMLInputElement>(null);
  const count = files.filter((file) => viewed[file.path] === file.fingerprint).length;
  const total = narrativeNavigation.walkthroughView?.sequence.length ?? 0;
  const step = narrativeNavigation.mode === 'support' ? total : narrativeNavigation.index + 1;
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        searchInputRef.current &&
        !isNativeInputTarget(event.target) &&
        matchesShortcut(event, keymap, 'fileFilter')
      ) {
        event.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [keymap]);

  return (
    <>
      {mode === 'history' && historyTabs && (
        <>
          <SegmentedControl
            className="history-tabs"
            disabled={historyTabs.disabled}
            label="History source"
            onChange={historyTabs.onSwitch}
            options={[
              {
                label: (
                  <>
                    <GitPullRequestIcon size={14} />
                    {historyTabs.pullRequest.provider === 'gitlab' ? 'MR !' : 'PR #'}
                    {historyTabs.pullRequest.number}
                  </>
                ),
                value: 'review',
              },
              {
                label: (
                  <>
                    <GitBranchIcon size={14} />
                    Local history
                  </>
                ),
                value: 'local',
              },
            ]}
            value={historySource?.type === 'pull-request' ? 'review' : 'local'}
          />
          {historyTabs.error && (
            <div className="history-error" role="alert">
              {historyTabs.error}
            </div>
          )}
        </>
      )}
      {mode === 'walkthrough' ? (
        total > 0 && (
          <div className="sidebar-progress">
            Step {step} of {total}
            <meter aria-label="Walkthrough progress" max={total} value={step} />
          </div>
        )
      ) : (
        <SidebarSearch
          keymap={keymap}
          label={mode === 'history' ? 'Filter history' : 'Filter changed files'}
          onChange={onSearchQueryChange}
          onSort={mode === 'tree' ? onSort : undefined}
          placeholder={mode === 'history' ? 'Filter history' : 'Filter files'}
          productionFirst={productionFirst}
          ref={searchInputRef}
          value={searchQuery}
        />
      )}
      {mode !== 'history' && findings}
      {mode === 'history' ? (
        <HistorySidebar
          currentSource={currentSource}
          entries={historyEntries}
          hasMore={historyHasMore}
          historySource={historySource}
          listRef={historyListRef}
          loading={historyLoading}
          onLoadMore={onLoadMoreHistory}
          onSelectSource={onSelectSource}
          searchQuery={searchQuery}
          showPullRequestWorkingTree={!historyTabs}
        />
      ) : mode === 'walkthrough' && narrativeWalkthrough ? (
        <NarrativeSidebar
          allowCommit={!window.codiff?.webPanel}
          files={commitFiles}
          navigation={narrativeNavigation}
          onShareWalkthrough={onShareWalkthrough}
          shareWalkthroughDisabled={shareWalkthroughDisabled}
          showWhitespace={showWhitespace}
          walkthrough={narrativeWalkthrough}
        />
      ) : mode === 'walkthrough' ? (
        <>
          {walkthroughLoading ? (
            <div className="sidebar-walkthrough-status-shell">
              <div className="sidebar-walkthrough-status codex">
                <WalkthroughProgress
                  phase={walkthroughProgress.phase}
                  responseLabelIndex={walkthroughProgress.responseLabelIndex}
                  stageRevision={walkthroughProgress.stageRevision}
                />
              </div>
            </div>
          ) : walkthroughError ? (
            <div className="sidebar-walkthrough-status" title={walkthroughError.reason}>
              <strong>Walkthrough unavailable</strong>
              <span>{walkthroughError.reason}</span>
              {onRetryWalkthrough && (
                <Button onClick={onRetryWalkthrough} size="small" type="button">
                  Retry Walkthrough
                </Button>
              )}
            </div>
          ) : null}
        </>
      ) : (
        <ReviewFileTree
          files={files}
          onActivatePath={onActivatePath}
          productionFirst={productionFirst}
          reloadDeltaPaths={reloadDeltaPaths}
          scrollSelectedPathIntoView
          selectedPath={selectedPath}
          showWhitespace={showWhitespace}
          viewed={viewed}
        />
      )}
      {mode === 'tree' && !summaryLoading && files.length > 0 && (
        <div className="sidebar-progress review-progress">
          <div>
            <span>
              {count} of {files.length} viewed
            </span>
            {nextUnviewed && (
              <button onClick={() => onActivatePath(nextUnviewed)} type="button">
                Next unviewed <ArrowDownIcon size={12} />
              </button>
            )}
          </div>
          <meter aria-label="Viewed files" max={files.length} value={count} />
        </div>
      )}
      <DiffSummaryFooter
        files={mode === 'history' ? commitFiles : files}
        loading={summaryLoading}
        showWhitespace={showWhitespace}
      />
    </>
  );
}
