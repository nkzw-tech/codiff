import type {
  NarrativeWalkthrough,
  RepositoryState,
  ReviewPreferences,
  SharedWalkthroughSnapshot,
} from '../types.ts';

/** Stands in for a walkthrough when a snapshot only carries a diff. */
export const createPlaceholderWalkthrough = (
  { branch, generatedAt, root, source }: RepositoryState,
  title: string,
): NarrativeWalkthrough => ({
  agent: 'codex',
  chapters: [],
  focus: '',
  generatedAt: new Date(generatedAt).toISOString(),
  kind: 'narrative',
  repo: { branch, root },
  source,
  support: [],
  title,
  version: 4,
});

export const createReviewSnapshot = (
  state: RepositoryState,
  walkthrough: NarrativeWalkthrough,
  preferences: ReviewPreferences,
): SharedWalkthroughSnapshot => ({
  branch: state.branch,
  codeQualityFindings: state.codeQualityFindings,
  codiffVersion: 'dev',
  exportedAt: new Date().toISOString(),
  files: state.files,
  kind: 'codiff-walkthrough-share',
  preferences: {
    codeFontFamily: preferences.codeFontFamily,
    codeFontSize: preferences.codeFontSize,
    diffStyle: preferences.diffStyle,
    showWhitespace: preferences.showWhitespace,
    theme: preferences.theme,
    wordWrap: preferences.wordWrap,
  },
  repository: {
    root: state.root,
    source: state.source,
    title: state.source.type === 'commit' ? state.commitMetadata?.subject : undefined,
  },
  reviewComments: state.reviewComments,
  version: 1,
  walkthrough,
});
