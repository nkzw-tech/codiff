import type { ScrollAnchor } from '@pierre/diffs';
import type { CodeViewHandle } from '@pierre/diffs/react';
import type { ReactNode } from 'react';
import type { CodiffAgentBackend } from '../config/types.ts';
import type {
  ChangedFile,
  DiffSection,
  NarrativeWalkthrough,
  NarrativeWalkthroughResult,
  PullRequestCodeQualityFinding,
  PullRequestExistingReviewComment,
  ReviewSource,
} from '../types.ts';

export type WalkthroughError = Extract<NarrativeWalkthroughResult, { status: 'unavailable' }>;

export type ReviewCommentAnnotationMetadata = {
  commentIds: ReadonlyArray<string>;
  type: 'review-comment';
};

export type CodeQualityAnnotationMetadata = {
  finding: PullRequestCodeQualityFinding;
  type: 'code-quality';
};

type MarkdownPreviewAnnotationMetadata = {
  contents: string;
  editing: boolean;
  layoutKey: string;
  oldContents?: string;
  path: string;
  sectionId: string;
  type: 'markdown-preview';
};

type ImagePreviewAnnotationMetadata = {
  path: string;
  sectionId: string;
  type: 'image-preview';
};

type RenameNoteAnnotationMetadata = {
  type: 'rename-note';
};

type WalkthroughHeaderAnnotationMetadata = {
  header: ReactNode;
  type: 'walkthrough-header';
};

export type ReviewAnnotationMetadata =
  | CodeQualityAnnotationMetadata
  | ImagePreviewAnnotationMetadata
  | MarkdownPreviewAnnotationMetadata
  | RenameNoteAnnotationMetadata
  | ReviewCommentAnnotationMetadata
  | WalkthroughHeaderAnnotationMetadata;

export type CodeViewInstance = NonNullable<
  ReturnType<CodeViewHandle<ReviewAnnotationMetadata, undefined>['getInstance']>
>;

export type ReviewSearchRequest = {
  action: 'close' | 'open';
  request: number;
};

export type ReviewScrollBehavior = 'instant' | 'smooth';

export type ReviewScrollTarget = {
  anchor?: ScrollAnchor;
  behavior?: ReviewScrollBehavior;
  blockId?: string;
  commentId?: string;
  lineNumber?: number;
  path?: string;
  request: number;
};

export type ReviewIdentity = {
  coverage?: {
    allHunkIds: ReadonlyArray<string>;
    file: { fingerprint: string; key: string };
    hunkIds: ReadonlyArray<string>;
  };
  fingerprint: string;
  key: string;
};

export type DiffLineCount = {
  additions: number;
  countable: boolean;
  deletions: number;
};

export type ReviewComment = {
  anchor?: 'file' | 'line';
  author?: PullRequestExistingReviewComment['author'];
  body: string;
  canDelete?: boolean;
  canEdit?: boolean;
  canReplyThread?: boolean;
  canResolveThread?: boolean;
  codexReply?: {
    agentId?: CodiffAgentBackend;
    body?: string;
    error?: string;
    status: 'error' | 'loading' | 'ready';
  };
  feedback?: { body: string; status: string };
  filePath: string;
  id: string;
  isOutdated?: boolean;
  isReadOnly?: boolean;
  isThreadResolved?: boolean;
  lineNumber?: number;
  lineText?: string;
  remoteSubmit?: {
    error?: string;
    status: 'error' | 'submitting';
  };
  reviewedBase?: string;
  reviewedHead?: string;
  sectionId: string;
  side?: 'additions' | 'deletions';
  startLineNumber?: number;
  startSide?: 'additions' | 'deletions';
  submittedAt?: string;
  threadId?: string;
  url?: string;
};

export type SidebarMode = 'tree' | 'walkthrough' | 'history' | 'pull-requests';

export type PullRequestSource = Extract<ReviewSource, { type: 'pull-request' }>;

export type WalkthroughNote = {
  action: 'review' | 'scan' | 'skim';
  context: string;
  groupReason: string;
  groupTitle: string;
  impact: 'wide' | 'contained' | 'mechanical';
  order: number;
  reason: string;
};

export type SourceSession = {
  collapsed: Set<string>;
  expandedReviewKeys: Set<string>;
  /** Populated by a generated or pre-authored narrative walkthrough document. */
  narrativeWalkthrough?: NarrativeWalkthrough | null;
  reviewComments: ReadonlyArray<ReviewComment>;
  selectedPath: string | null;
  viewed: Record<string, string>;
  walkthroughError: WalkthroughError | null;
  walkthroughFiles: ReadonlyArray<{
    fingerprint: string;
    path: string;
    status: ChangedFile['status'];
  }>;
};

export type RepositoryLoadError =
  | {
      kind: 'generic' | 'not-a-repository';
      message: string;
    }
  | { kind: 'missing-pr'; message: string; number: number; url: string };

export type CodeViewItemMetadata = {
  blockId: string;
  canEditMarkdown: boolean;
  canRenderMarkdown: boolean;
  comments: ReadonlyArray<ReviewComment>;
  file: ChangedFile;
  isCollapsed: boolean;
  isMarkdownPreview: boolean;
  /** Walkthrough override. Regular file selection follows the current path. */
  isSelected?: boolean;
  isViewed: boolean;
  lineCount: DiffLineCount;
  reviewIdentity: ReviewIdentity;
  section: DiffSection;
  sectionCount: number;
  walkthroughNote?: WalkthroughNote;
};
