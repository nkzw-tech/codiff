import { useMemo } from 'react';
import { defaultReviewPreferences } from './defaults.ts';
import { ReviewSurface, type ReviewSurfaceProps } from './SharedWalkthroughApp.tsx';
import type { NarrativeWalkthrough, RepositoryState, SharedWalkthroughSnapshot } from './types.ts';

export type PullRequestReviewProps = NonNullable<ReviewSurfaceProps['interactive']> &
  Pick<
    ReviewSurfaceProps,
    | 'externalUrl'
    | 'gitIdentity'
    | 'initialMode'
    | 'onModeChange'
    | 'repositoryUrl'
    | 'reviewers'
    | 'settingsBar'
  > & {
    preferences?: Partial<SharedWalkthroughSnapshot['preferences']>;
    state: RepositoryState;
    title: string;
    walkthrough: NarrativeWalkthrough | null;
  };

// Keep a single review surface mounted as the walkthrough is generated or refreshed.
export function PullRequestReview({
  externalUrl,
  gitIdentity,
  initialMode,
  onModeChange,
  preferences,
  repositoryUrl,
  reviewers,
  settingsBar,
  state,
  title,
  walkthrough,
  ...interactive
}: PullRequestReviewProps) {
  const placeholderWalkthrough = useMemo<NarrativeWalkthrough>(
    () => ({
      agent: 'codex',
      chapters: [],
      focus: '',
      generatedAt: new Date(state.generatedAt).toISOString(),
      kind: 'narrative',
      repo: {
        branch: state.branch,
        root: state.root,
      },
      source: state.source,
      support: [],
      title,
      version: 4,
    }),
    [state.branch, state.generatedAt, state.root, state.source, title],
  );
  const resolvedPreferences = useMemo(
    () => ({
      ...defaultReviewPreferences,
      ...preferences,
    }),
    [preferences],
  );
  const snapshot = useMemo<SharedWalkthroughSnapshot>(
    () => ({
      branch: state.branch,
      codeQualityFindings: state.codeQualityFindings,
      codiffVersion: 'web',
      exportedAt: new Date(state.generatedAt).toISOString(),
      files: state.files,
      kind: 'codiff-walkthrough-share',
      preferences: resolvedPreferences,
      repository: {
        generalComments: state.generalComments,
        root: state.root,
        source: state.source,
        title,
      },
      reviewComments: state.reviewComments,
      version: 1,
      walkthrough: walkthrough ?? placeholderWalkthrough,
    }),
    [placeholderWalkthrough, resolvedPreferences, state, title, walkthrough],
  );

  const providerLabel =
    state.source.type === 'pull-request' && state.source.provider === 'gitlab'
      ? 'GitLab'
      : 'GitHub';
  return (
    <ReviewSurface
      externalUrl={externalUrl}
      gitIdentity={gitIdentity}
      initialMode={initialMode}
      interactive={interactive}
      key={state.source.type === 'pull-request' ? state.source.url : state.root}
      onModeChange={onModeChange}
      providerLabel={providerLabel}
      repositoryUrl={repositoryUrl}
      reviewers={reviewers}
      settingsBar={settingsBar}
      snapshot={snapshot}
      title={title}
    />
  );
}
