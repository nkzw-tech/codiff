import type { NativeKeyboardLayout } from './config/keyboard-layout.ts';
import type { CodiffConfig } from './config/types.ts';
import type { InboxRequest, InboxResponse } from './inbox.ts';
import type {
  AgentSkillStatus,
  CodiffFeatureFlags,
  CodiffLaunchOptions,
  CodiffMarkdownDocument,
  CodiffPreferences,
  CodiffUpdateStatus,
  DefinitionSearchRequest,
  DefinitionSearchResult,
  DiffImageContentRequest,
  DiffImageContentResult,
  DiffSection,
  DiffSectionContentRequest,
  GitIdentity,
  NarrativeWalkthroughRequestOptions,
  NarrativeWalkthroughResult,
  OpenReviewSourceKind,
  PreviousCommit,
  RepositoryHistory,
  RepositoryFileDocument,
  RepositoryState,
  ReviewAssistantRequest,
  ReviewAssistantResult,
  ReviewProgressChange,
  ReviewProject,
  ReviewRequestListQuery,
  ReviewRequestPage,
  ReviewSource,
  SaveMarkdownDocumentRequest,
  SaveMarkdownDocumentResult,
  SaveRepositoryFileRequest,
  SaveRepositoryFileResult,
  SetPullRequestFileViewedRequest,
  SharedWalkthroughSnapshot,
  ShareWalkthroughResult,
  SubmitPullRequestCommentRequest,
  PullRequestDiscussion,
  PullRequestThreadAction,
  PullRequestExistingReviewComment,
  SubmitPullRequestReviewRequest,
  TerminalHelperStatus,
  WalkthroughCommitMessageRequest,
  WalkthroughCommitMessageResult,
  WalkthroughCommitRequest,
  WalkthroughCommitResult,
  WalkthroughProgressEvent,
} from './types.ts';

declare module '*.css';

declare global {
  interface Window {
    codiff: {
      actOnPullRequestThread?: (request: PullRequestThreadAction) => Promise<void>;
      applyUpdate: () => Promise<CodiffUpdateStatus>;
      askReviewAssistant: (request: ReviewAssistantRequest) => Promise<ReviewAssistantResult>;
      changeReviewDraft?: (
        scope: string,
        id: string,
        previousBody: string | null,
        draft:
          | import('./types.ts').StoredReviewDraft
          | import('./types.ts').ReviewSummaryDraft
          | null,
      ) => void;
      createWalkthroughCommit: (
        request: WalkthroughCommitRequest,
      ) => Promise<WalkthroughCommitResult>;
      decreaseCodeFontSize: () => Promise<void>;
      dismissUpdate: () => Promise<CodiffUpdateStatus>;
      findDefinitions: (request: DefinitionSearchRequest) => Promise<DefinitionSearchResult>;
      findPullRequestAlternatives: (
        url: string,
      ) => Promise<ReadonlyArray<{ repo: string; url: string }>>;
      getAgentSkillStatus: () => Promise<AgentSkillStatus>;
      getConfig: () => Promise<CodiffConfig>;
      getDiffImageContent: (request: DiffImageContentRequest) => Promise<DiffImageContentResult>;
      getDiffSectionContent: (request: DiffSectionContentRequest) => Promise<DiffSection>;
      getFeatureFlags: () => Promise<CodiffFeatureFlags>;
      getGitIdentity: () => Promise<GitIdentity>;
      getKeyboardLayout: () => Promise<NativeKeyboardLayout | null>;
      getLaunchOptions: () => Promise<CodiffLaunchOptions>;
      getMarkdownDocument: (request: {
        kind: CodiffMarkdownDocument['kind'];
        path: string;
      }) => Promise<CodiffMarkdownDocument>;
      getNarrativeWalkthrough: (
        source?: ReviewSource,
        options?: NarrativeWalkthroughRequestOptions,
      ) => Promise<NarrativeWalkthroughResult>;
      getPreferences: () => Promise<CodiffPreferences>;
      getPreviousCommit: () => Promise<PreviousCommit | null>;
      getRepositoryFile: (path: string) => Promise<RepositoryFileDocument>;
      getRepositoryHistory: (limit?: number, source?: ReviewSource) => Promise<RepositoryHistory>;
      getRepositoryState: (source?: ReviewSource) => Promise<RepositoryState>;
      getReviewProjects: () => Promise<ReadonlyArray<ReviewProject>>;
      getTerminalHelperStatus: () => Promise<TerminalHelperStatus>;
      getUpdateStatus: () => Promise<CodiffUpdateStatus>;
      inbox?: <T extends InboxRequest>(request: T) => Promise<InboxResponse<T>>;
      increaseCodeFontSize: () => Promise<void>;
      installAgentSkill: () => Promise<AgentSkillStatus>;
      installTerminalHelper: () => Promise<TerminalHelperStatus>;
      isWindowFullScreen: () => Promise<boolean>;
      listReviewRequests: (query: ReviewRequestListQuery) => Promise<ReviewRequestPage>;
      markWindowReady: () => void;
      onConfigChanged: (callback: (config: CodiffConfig) => void) => () => void;
      onCopyPendingCommentsRequest: (callback: () => string | Promise<string>) => () => void;
      onFindInDiffs: (callback: () => void) => () => void;
      onInboxChanged?: (callback: () => void) => () => void;
      onInboxOpen?: (callback: (id?: string) => void) => () => void;
      onKeyboardLayoutChanged: (callback: (layout: NativeKeyboardLayout) => void) => () => void;
      onMarkdownDocumentChanged: (
        callback: (
          change:
            | { deleted: true; id: string }
            | { deleted: false; document: CodiffMarkdownDocument; id: string },
        ) => void,
      ) => () => void;
      onOpenReviewSource: (callback: (kind: OpenReviewSourceKind) => void) => () => void;
      onRefreshRequest: (callback: () => void) => () => void;
      onRepositoryChanged: (callback: (change: { root: string }) => void) => () => void;
      onReviewLink?: (callback: (link: { number: number; repo: string }) => void) => () => void;
      onUpdateStatusChanged: (callback: (status: CodiffUpdateStatus) => void) => () => void;
      onWalkthroughCommitOutput: (callback: (chunk: string) => void) => () => void;
      onWalkthroughProgress: (callback: (progress: WalkthroughProgressEvent) => void) => () => void;
      onWindowFullScreenChanged: (callback: (isFullScreen: boolean) => void) => () => void;
      openConfigFile: () => Promise<void>;
      openFile: (path: string, lineNumber?: number) => Promise<void>;
      openReleasePage: () => Promise<void>;
      openRepositoryFolder: () => Promise<void>;
      readPullRequestDiscussion?: (url: string) => Promise<PullRequestDiscussion>;
      readReviewDrafts?: (
        scope: string,
      ) => ReadonlyArray<import('./types.ts').StoredReviewDraft> | null;
      readReviewSummary?: (
        scope: string,
        id: string,
      ) => import('./types.ts').ReviewSummaryDraft | null;
      resetCodeFontSize: () => Promise<void>;
      resolvePullRequestUrl: (value: string) => Promise<string>;
      saveMarkdownDocument: (
        request: SaveMarkdownDocumentRequest,
      ) => Promise<SaveMarkdownDocumentResult>;
      saveRepositoryFile: (request: SaveRepositoryFileRequest) => Promise<SaveRepositoryFileResult>;
      saveReviewProgress?: (change: ReviewProgressChange) => Promise<void>;
      selectRepositoryFolder: (defaultPath?: string) => Promise<string | undefined>;
      sendFeedback?: (
        markdown: string,
        comments: ReadonlyArray<{ body: string; id: string }>,
      ) => Promise<string>;
      setDiffStyle: (value: CodiffPreferences['diffStyle']) => Promise<void>;
      setDiffView?: (value: CodiffPreferences['diffView']) => Promise<void>;
      setInboxVisible?: (visible: boolean) => void;
      setProductionFirst?: (value: boolean) => Promise<void>;
      setPullRequestFileViewed: (request: SetPullRequestFileViewedRequest) => Promise<void>;
      setShowOutdated: (value: boolean) => Promise<void>;
      setWordWrap: (value: boolean) => Promise<void>;
      shareWalkthrough: (snapshot: SharedWalkthroughSnapshot) => Promise<ShareWalkthroughResult>;
      showInFolder: (path: string) => Promise<void>;
      submitPullRequestComment: (
        request: SubmitPullRequestCommentRequest,
      ) => Promise<PullRequestExistingReviewComment>;
      submitPullRequestReview: (request: SubmitPullRequestReviewRequest) => Promise<void>;
      updateWalkthroughCommitMessage: (
        request: WalkthroughCommitMessageRequest,
      ) => Promise<WalkthroughCommitMessageResult>;
      webPanel?: boolean;
    };
  }
}
