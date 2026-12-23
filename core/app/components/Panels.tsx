import { CaretDownIcon as CaretDown } from '@phosphor-icons/react/CaretDown';
import { CaretUpIcon as CaretUp } from '@phosphor-icons/react/CaretUp';
import { ChatCircleIcon as ChatCircle } from '@phosphor-icons/react/ChatCircle';
import { CheckIcon as Check } from '@phosphor-icons/react/Check';
import { CheckCircleIcon as CheckCircle } from '@phosphor-icons/react/CheckCircle';
import { PaperPlaneTiltIcon as PaperPlaneTilt } from '@phosphor-icons/react/PaperPlaneTilt';
import { PowerIcon as Power } from '@phosphor-icons/react/Power';
import { SealQuestionIcon as SealQuestion } from '@phosphor-icons/react/SealQuestion';
import { WarningOctagonIcon as WarningOctagon } from '@phosphor-icons/react/WarningOctagon';
import { XIcon as X } from '@phosphor-icons/react/X';
import { Copy as LucideCopy } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { matchesShortcut } from '../../config/keymap.ts';
import type { CodiffKeymap } from '../../config/types.ts';
import type { RepositoryLoadError, ReviewComment } from '../../lib/app-types.ts';
import {
  buildReviewCommentsMarkdown,
  isDraftFromEarlierRevision,
} from '../../lib/review-comments.ts';
import type {
  ChangedFile,
  CodiffUpdateStatus,
  PullRequestMergeState,
  PullRequestReviewEvent,
  ReviewSummaryDraft,
  PullRequestReviewStatus,
} from '../../types.ts';
import { useReviewSummaryDraft } from '../hooks/useReviewSummaryDraft.ts';
import { Button, buttonVariants } from './Button.tsx';
import { MarkdownEditor } from './LazyMarkdownEditor.tsx';
import type { MarkdownEditorHandle } from './MarkdownEditor.tsx';
import { useCopiedState } from './useCopiedState.ts';

export function ReviewSourceLoading() {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), 200);
    return () => window.clearTimeout(timer);
  }, []);

  return (
    <div className="review-source-loading loading pulse" role="status">
      {visible ? 'Thinking…' : null}
    </div>
  );
}

export function RepositoryChangeBanner({
  onRefresh,
  visible,
}: {
  onRefresh: () => void;
  visible: boolean;
}) {
  const [dismissed, setDismissed] = useState(false);
  // Re-arm the dismiss latch once the current change is refreshed away, so the
  // banner comes back for the next change instead of staying dismissed forever.
  if (!visible && dismissed) {
    setDismissed(false);
  }
  return (
    <ChangeBanner onDismiss={() => setDismissed(true)} tone="green" visible={visible && !dismissed}>
      <span>Local changes detected,</span>
      <button className="repository-change-reload" onClick={onRefresh} type="button">
        refresh to see them.
      </button>
    </ChangeBanner>
  );
}

export function ChangeBanner({
  children,
  className = '',
  onDismiss,
  role = 'status',
  tone = 'neutral',
  visible = true,
}: {
  children: ReactNode;
  className?: string;
  onDismiss?: () => void;
  role?: 'status' | 'alert';
  tone?: 'neutral' | 'green';
  visible?: boolean;
}) {
  return (
    <div
      className={`repository-change-banner${visible ? ' visible' : ''} ${className}`.trim()}
      data-tone={tone}
      inert={!visible}
      role={role}
    >
      <div className="repository-change-banner-content">{children}</div>
      {onDismiss && (
        <button
          aria-label={role === 'alert' ? 'Dismiss error' : 'Dismiss update banner'}
          className="repository-change-dismiss"
          onClick={onDismiss}
          title="Dismiss"
          type="button"
        >
          <X aria-hidden className="diff-search-icon" size={15} weight="bold" />
        </button>
      )}
    </div>
  );
}

export type { CodiffUpdateStatus as UpdateStatus } from '../../types.ts';

export function UpdatePill({
  onApply,
  onDismiss,
  status,
}: {
  onApply: () => void;
  onDismiss?: () => void;
  status: CodiffUpdateStatus;
}) {
  const { currentVersion, message, phase, strategy, version } = status;

  const [retry, setRetry] = useState(false);
  const updating = phase === 'updating';
  const failed = phase === 'error' || (updating && retry);

  if (phase === 'idle') {
    return null;
  }

  const actionable = phase === 'available' || phase === 'error';
  const applyEffect =
    strategy === 'squirrel'
      ? 'Downloads the update and restarts the app.'
      : strategy === 'download'
        ? 'Downloads and opens the update. Quit Codiff to finish installing.'
        : strategy === 'manual'
          ? 'Opens the download page for the new version.'
          : 'Downloads the update.';
  const title =
    phase === 'available'
      ? `Update Codiff${version ? ` v${currentVersion} -> v${version}` : ''}. ${applyEffect}`
      : phase === 'updating'
        ? version
          ? `Updating to Codiff ${version}…`
          : 'Updating Codiff…'
        : phase === 'installerReady'
          ? 'The installer was downloaded and opened. Quit Codiff to finish updating.'
          : `${message ?? 'Something went wrong while updating.'} Click to try again.`;

  return (
    <div aria-live="polite" className="update-pill-anchor">
      <Button
        aria-busy={updating || undefined}
        className={`update-pill ${phase === 'installerReady' ? 'installer-ready' : failed ? 'error' : 'available'}`}
        disabled={!actionable}
        onClick={() => {
          setRetry(phase === 'error');
          onApply();
        }}
        title={title}
        type="button"
        variant={failed ? 'destructive' : 'default'}
      >
        {failed ? <WarningOctagon aria-hidden size={14} weight="bold" /> : null}
        <span>
          {phase === 'installerReady'
            ? 'Quit to finish update'
            : failed
              ? 'Update failed. Try again'
              : 'Update'}
        </span>
      </Button>
      {(actionable || updating) && onDismiss ? (
        <button
          aria-label="Dismiss update"
          className="update-pill-dismiss"
          disabled={updating}
          onClick={onDismiss}
          title="Dismiss"
          type="button"
        >
          <X aria-hidden size={13} weight="bold" />
        </button>
      ) : null}
    </div>
  );
}

export function WalkthroughOutdatedBanner({
  onDismiss,
  reason,
}: {
  onDismiss: () => void;
  reason: string | null;
}) {
  const isVisible = reason != null;

  return (
    <div
      aria-live="polite"
      className={`walkthrough-outdated-banner${isVisible ? ' visible' : ''}`}
      role="status"
    >
      <span className="walkthrough-outdated-banner-content">
        <strong>Walkthrough out of date.</strong>
        <span>{reason ?? ''} Showing history instead.</span>
      </span>
      <button
        aria-label="Dismiss walkthrough banner"
        className="repository-change-dismiss"
        onClick={onDismiss}
        title="Dismiss"
        type="button"
      >
        <X aria-hidden className="diff-search-icon" size={15} weight="bold" />
      </button>
    </div>
  );
}

export function FirstRunPanel({
  agentSkillInstalled,
  agentSkillInstalling,
  agentSkillLabel,
  installing,
  onInstallAgentSkill,
  onInstallTerminalHelper,
}: {
  agentSkillInstalled: boolean;
  agentSkillInstalling: boolean;
  agentSkillLabel: string;
  installing: boolean;
  onInstallAgentSkill: () => void;
  onInstallTerminalHelper: () => void;
}) {
  return (
    <>
      <strong>Open a Git repository</strong>
      <p>
        Install the terminal helper, then run{' '}
        <code className="walkthrough-inline-code">codiff</code> from a Git repository in Terminal.
      </p>
      <p>
        You can also choose <span className="empty-panel-menu-path">File → Open Folder…</span> to
        open a Git repository.
      </p>
      <div className="empty-panel-actions">
        <button disabled={installing} onClick={onInstallTerminalHelper} type="button">
          Install Terminal Helper
        </button>
        {!agentSkillInstalled ? (
          <button disabled={agentSkillInstalling} onClick={onInstallAgentSkill} type="button">
            Install {agentSkillLabel}
          </button>
        ) : null}
      </div>
    </>
  );
}

function MissingPullRequest({
  error,
  onOpen,
}: {
  error: Extract<RepositoryLoadError, { kind: 'missing-pr' }>;
  onOpen: (url: string) => Promise<void>;
}) {
  const [matches, setMatches] = useState<
    Awaited<ReturnType<typeof window.codiff.findPullRequestAlternatives>>
  >([]);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    let current = true;
    void window.codiff
      .findPullRequestAlternatives(error.url)
      .then((results) => {
        if (current) {
          setMatches(results);
        }
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [error.url]);
  return (
    <>
      <strong>{error.message}</strong>
      {matches.map(({ repo, url }) => (
        <Button
          disabled={pending}
          key={url}
          onClick={() => {
            setPending(true);
            void onOpen(url).finally(() => setPending(false));
          }}
        >
          Open #{error.number} on {repo}
        </Button>
      ))}
    </>
  );
}

export function RepositoryLoadErrorPanel({
  error,
  onOpen,
}: {
  error: RepositoryLoadError;
  onOpen: (url: string) => Promise<void>;
}) {
  if (error.kind === 'missing-pr') {
    return <MissingPullRequest error={error} key={error.url} onOpen={onOpen} />;
  }
  if (error.kind === 'not-a-repository') {
    return (
      <>
        <strong>No Git repository found</strong>
        <p>
          Codiff was opened outside a Git repository. Run{' '}
          <code className="walkthrough-inline-code">codiff</code> from inside a repo, or choose{' '}
          <span className="empty-panel-menu-path">File → Open Folder…</span> to open one.
        </p>
      </>
    );
  }

  return (
    <>
      <strong>Unable to read repository</strong>
      <p>{error.message}</p>
    </>
  );
}

export function AgentUnavailablePanel({
  agentLabel,
  onRetry,
  onShowFiles,
  reason,
}: {
  agentLabel: string;
  onRetry: () => void;
  onShowFiles: () => void;
  reason?: string;
}) {
  return (
    <>
      <strong>{agentLabel} CLI not found</strong>
      <p>
        {reason ??
          `Install ${agentLabel} and verify its CLI works in Terminal, then try the walkthrough again.`}
      </p>
      <div className="empty-panel-actions">
        <button onClick={onRetry} type="button">
          Retry Walkthrough
        </button>
        <button onClick={onShowFiles} type="button">
          Review Files
        </button>
      </div>
    </>
  );
}

export function DiffSearchPanel({
  activeIndex,
  focusRequest,
  keymap,
  matchCount,
  onChange,
  onClose,
  onNext,
  onPrevious,
  query,
  visible,
}: {
  activeIndex: number;
  focusRequest: number;
  keymap: CodiffKeymap;
  matchCount: number;
  onChange: (query: string) => void;
  onClose: () => void;
  onNext: () => void;
  onPrevious: () => void;
  query: string;
  visible: boolean;
}) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!visible) {
      return;
    }

    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  }, [focusRequest, visible]);

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      if (matchesShortcut(event, keymap, 'closeSearch')) {
        event.preventDefault();
        onClose();
        return;
      }

      if (matchesShortcut(event, keymap, 'prevSearchMatch')) {
        event.preventDefault();
        onPrevious();
        return;
      }

      if (matchesShortcut(event, keymap, 'nextSearchMatch')) {
        event.preventDefault();
        onNext();
      }
    },
    [keymap, onClose, onNext, onPrevious],
  );

  return (
    <div className={`diff-search-panel${visible ? ' visible' : ''}`}>
      <input
        aria-label="Search diffs"
        className="diff-search-input"
        onChange={(event) => onChange(event.currentTarget.value)}
        onKeyDown={handleKeyDown}
        placeholder="Find in diffs"
        ref={inputRef}
        spellCheck={false}
        type="search"
        value={query}
      />
      <span className="diff-search-count">
        {query.trim() ? (matchCount > 0 ? `${activeIndex + 1}/${matchCount}` : '0/0') : ''}
      </span>
      <button
        aria-label="Previous match"
        disabled={matchCount === 0}
        onClick={onPrevious}
        title="Previous match"
        type="button"
      >
        <CaretUp aria-hidden className="diff-search-icon" size={15} weight="bold" />
      </button>
      <button
        aria-label="Next match"
        disabled={matchCount === 0}
        onClick={onNext}
        title="Next match"
        type="button"
      >
        <CaretDown aria-hidden className="diff-search-icon" size={15} weight="bold" />
      </button>
      <button aria-label="Close search" onClick={onClose} title="Close" type="button">
        <X aria-hidden className="diff-search-icon" size={15} weight="bold" />
      </button>
    </div>
  );
}

export function EarlierReviewDrafts({
  comments,
  description = 'Copy any feedback you want to keep, then discard these drafts to submit your review.',
  onDiscard,
}: {
  comments: ReadonlyArray<ReviewComment>;
  description?: string;
  onDiscard: (id: string) => void;
}) {
  if (!comments.length) {
    return null;
  }
  return (
    <details className="earlier-review-drafts">
      <summary>Drafts from an earlier revision ({comments.length})</summary>
      <p>{description}</p>
      {comments.map((comment) => (
        <div key={comment.id}>
          <strong>
            {comment.filePath}
            {comment.lineNumber != null && `:${comment.lineNumber}`}
            {comment.feedback?.body === comment.body && (
              <Check aria-label={comment.feedback.status} size={14} />
            )}
          </strong>
          <p>{comment.body}</p>
          <Button
            onClick={() => void navigator.clipboard.writeText(comment.body)}
            size="sm"
            variant="secondary"
          >
            Copy
          </Button>{' '}
          <Button onClick={() => onDiscard(comment.id)} size="sm" variant="outline">
            Discard
          </Button>
        </div>
      ))}
    </details>
  );
}

export function SendCommentsButton({
  disabled,
  send,
}: {
  disabled: boolean;
  send: () => Promise<string | undefined>;
}) {
  const [sending, setSending] = useState(false);
  const [sent, markSent] = useCopiedState(5000);
  const [status, setStatus] = useState('');
  const sendComments = async () => {
    // Blur can briefly clear the draft state before click. Read the live refs in send().
    if (sending) {
      return;
    }
    setSending(true);
    try {
      const result = await send();
      if (result) {
        setStatus(result);
        markSent();
      }
    } catch (error) {
      window.alert(String(error));
    } finally {
      setSending(false);
    }
  };
  const Icon = sent && disabled ? Check : PaperPlaneTilt;
  return (
    <>
      <button
        aria-busy={sending}
        aria-disabled={disabled || sending}
        aria-label="Send review comments to your agent"
        className="copy-comments-button"
        disabled={sending}
        onClick={() => void sendComments()}
        title="Send review comments to your agent"
        type="button"
      >
        <Icon aria-hidden size={15} weight="bold" />
        Send
      </button>
      {sent && (
        <div className="panel-feedback-status" role="status">
          {status}
        </div>
      )}
    </>
  );
}

export function CopyCommentsButton({
  comments,
  files,
  reviewCommentsPrefix,
  showWhitespace,
}: {
  comments: ReadonlyArray<ReviewComment>;
  files: ReadonlyArray<ChangedFile>;
  reviewCommentsPrefix: string;
  showWhitespace: boolean;
}) {
  const [copied, markCopied] = useCopiedState(2000);
  const pendingCommentCount = comments.filter(
    (comment) => !comment.isReadOnly && comment.body.trim(),
  ).length;

  const copyComments = useCallback(async () => {
    const markdown = buildReviewCommentsMarkdown(
      files,
      comments,
      showWhitespace,
      reviewCommentsPrefix,
    );
    if (!markdown) {
      return;
    }

    await navigator.clipboard.writeText(markdown);
    markCopied();
  }, [comments, files, markCopied, reviewCommentsPrefix, showWhitespace]);

  return (
    <button
      aria-label={
        pendingCommentCount === 0
          ? 'Copy review comments as markdown, no comments yet'
          : `Copy ${pendingCommentCount} review ${
              pendingCommentCount === 1 ? 'comment' : 'comments'
            }`
      }
      className={`copy-comments-button${copied ? ' copied' : ''}`}
      disabled={pendingCommentCount === 0}
      onClick={() => void copyComments()}
      title="Copy review comments as markdown"
      type="button"
    >
      {copied ? (
        <Check aria-hidden className="copy-comments-icon check" size={15} weight="bold" />
      ) : (
        <LucideCopy aria-hidden className="copy-comments-icon" size={14} strokeWidth={2.25} />
      )}
      <span className="copy-comments-count">{pendingCommentCount}</span>
    </button>
  );
}

const getPullRequestReviewActionStatus = (
  reviewStatus: PullRequestReviewStatus | undefined,
  event: PullRequestReviewEvent,
) =>
  event === 'APPROVE'
    ? reviewStatus?.approve
    : event === 'COMMENT'
      ? reviewStatus?.comment
      : reviewStatus?.requestChanges;

export const isPullRequestReviewActionDisabled = (
  reviewStatus: PullRequestReviewStatus | undefined,
  event: PullRequestReviewEvent,
) => getPullRequestReviewActionStatus(reviewStatus, event)?.disabled === true;

const getPullRequestReviewActionTitle = (
  reviewStatus: PullRequestReviewStatus | undefined,
  event: PullRequestReviewEvent,
  fallback: string,
) => getPullRequestReviewActionStatus(reviewStatus, event)?.reason ?? fallback;

function PullRequestReviewAction({
  disabled,
  draftScope,
  event,
  hasPendingComments = false,
  icon,
  label,
  onSubmitReview,
  reviewedBase,
  reviewedHead,
  title,
}: {
  disabled: boolean;
  draftScope?: string;
  event: PullRequestReviewEvent;
  hasPendingComments?: boolean;
  icon: ReactNode;
  label: string;
  onSubmitReview: (
    event: PullRequestReviewEvent,
    body?: string,
    summary?: ReviewSummaryDraft,
  ) => Promise<void> | void;
  reviewedBase?: string;
  reviewedHead?: string;
  title: string;
}) {
  const [open, setOpen] = useState(false);
  const id = 'summary:' + event;
  const {
    change: changeBody,
    latest: latestSummary,
    reset,
    summary,
  } = useReviewSummaryDraft(draftScope, id, reviewedHead, reviewedBase);
  const { body = '', error: saveError } = summary;
  const toggle = () => {
    if (!open && draftScope) {
      try {
        reset(window.codiff?.readReviewSummary?.(draftScope, id));
      } catch (error) {
        window.alert(String(error));
        return;
      }
    }
    setOpen(!open);
  };
  const [previousDisabled, setPreviousDisabled] = useState(disabled);
  const editorRef = useRef<MarkdownEditorHandle>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const popoverId = useId();
  const trimmedBody = body.trim();
  const isApprove = event === 'APPROVE';
  const isComment = event === 'COMMENT';
  const variant = isApprove ? 'approve' : isComment ? 'comment' : 'request-changes';
  const actionLabel = isApprove
    ? 'Approve review'
    : isComment
      ? 'Submit review comments'
      : 'Request changes';
  const commentLabel = isApprove
    ? 'Add approval comment'
    : isComment
      ? 'Add review comment'
      : 'Add request changes comment';
  const placeholder = isApprove
    ? 'Add an approval comment…'
    : isComment
      ? 'Add a review comment…'
      : 'Add a change request comment…';
  const primaryDisabled = disabled || (isComment && !hasPendingComments);

  useEffect(() => {
    if (!open) {
      return;
    }

    const frame = window.requestAnimationFrame(() => {
      editorRef.current?.focus({ defaultSelection: 'rootEnd', preventScroll: true });
    });
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
      }
    };
    const handlePointerDown = (event: PointerEvent) => {
      // oxlint-disable-next-line @nkzw/no-instanceof
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) {
        setOpen(false);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('pointerdown', handlePointerDown);
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('pointerdown', handlePointerDown);
    };
  }, [open]);

  if (disabled !== previousDisabled) {
    setPreviousDisabled(disabled);
    if (disabled) {
      setOpen(false);
    }
  }

  const submitWithComment = useCallback(() => {
    const { body, error, saved } = latestSummary.current;
    const text = body?.trim();
    if (disabled || error || !text) {
      return;
    }
    if (saved && isDraftFromEarlierRevision(saved, reviewedHead, reviewedBase)) {
      window.alert(
        'This summary was written on an earlier PR revision. Review and edit it before submitting.',
      );
      return;
    }
    void Promise.resolve(saved ? onSubmitReview(event, text, saved) : onSubmitReview(event, text))
      .then(() => {
        reset();
        setOpen(false);
      })
      .catch(() => {});
  }, [latestSummary, disabled, event, onSubmitReview, reset, reviewedHead, reviewedBase]);

  const submitWithoutComment = useCallback(() => {
    if (primaryDisabled) {
      return;
    }
    setOpen(false);
    void Promise.resolve(onSubmitReview(event)).catch(() => {});
  }, [event, onSubmitReview, primaryDisabled]);

  const handleEditorKeyDown = useCallback(
    (keyboardEvent: ReactKeyboardEvent<HTMLDivElement>) => {
      if (
        keyboardEvent.key !== 'Enter' ||
        (!keyboardEvent.metaKey && !keyboardEvent.ctrlKey) ||
        !trimmedBody
      ) {
        return;
      }
      keyboardEvent.preventDefault();
      keyboardEvent.stopPropagation();
      submitWithComment();
    },
    [submitWithComment, trimmedBody],
  );

  return (
    <div className="review-submit-action" ref={rootRef}>
      <div
        className={buttonVariants({ className: `review-submit-button ${variant}` })}
        data-disabled={disabled || undefined}
      >
        <button
          aria-label={actionLabel}
          className="review-submit-primary"
          disabled={primaryDisabled}
          onClick={submitWithoutComment}
          title={
            isComment && !hasPendingComments
              ? 'Add an inline comment or write a review comment from the menu'
              : title
          }
          type="button"
        >
          {icon}
          <span>{label}</span>
        </button>
        <span aria-hidden className="review-submit-divider">
          |
        </span>
        <button
          aria-controls={popoverId}
          aria-expanded={open}
          aria-label={commentLabel}
          className="review-submit-toggle"
          disabled={disabled}
          onClick={toggle}
          title={commentLabel}
          type="button"
        >
          <CaretDown
            aria-hidden
            className={`review-submit-chevron${open ? ' expanded' : ''}`}
            size={13}
            weight="bold"
          />
        </button>
      </div>
      {open ? (
        <div
          aria-label={`${label} with comment`}
          className="review-submit-popover"
          id={popoverId}
          role="group"
        >
          <MarkdownEditor
            ariaLabel={commentLabel}
            autoFocus
            className="review-comment-markdown-editor review-submit-popover-editor"
            contentClassName="review-comment-input general-comment-input"
            density="compact"
            emojiShortcodes
            onChange={changeBody}
            onKeyDown={handleEditorKeyDown}
            placeholder={placeholder}
            readOnly={disabled}
            ref={editorRef}
            spellCheck
            value={body}
            variant="embedded"
          />
          {saveError && (
            <div className="review-comment-error" role="alert">
              {saveError}
            </div>
          )}
          <div className="review-submit-popover-footer">
            <Button
              className={`review-submit-popover-submit ${variant}`}
              disabled={disabled || !!saveError || !trimmedBody}
              onClick={submitWithComment}
              type="button"
              variant={isApprove ? 'positive' : isComment ? 'default' : 'destructive'}
            >
              {icon}
              <span>{label}</span>
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function PullRequestReviewButtons({
  children,
  disabled,
  draftScope,
  hasPendingComments,
  onClosePullRequest,
  onMarkPullRequestReady,
  onSubmitReview,
  reviewedBase,
  reviewedHead,
  reviewStatus,
  showCommentReview = false,
}: {
  children?: ReactNode;
  disabled: boolean;
  draftScope?: string;
  hasPendingComments: boolean;
  onClosePullRequest?: () => void;
  onMarkPullRequestReady?: () => void;
  onSubmitReview: (
    event: PullRequestReviewEvent,
    body?: string,
    summary?: ReviewSummaryDraft,
  ) => Promise<void> | void;
  reviewedBase?: string;
  reviewedHead?: string;
  reviewStatus?: PullRequestReviewStatus;
  showCommentReview?: boolean;
}) {
  const approveBlocked = isPullRequestReviewActionDisabled(reviewStatus, 'APPROVE');
  const commentBlocked = isPullRequestReviewActionDisabled(reviewStatus, 'COMMENT');
  const requestChangesBlocked = isPullRequestReviewActionDisabled(reviewStatus, 'REQUEST_CHANGES');
  const closeStatus = reviewStatus?.close;
  const closeVisible = onClosePullRequest && closeStatus && closeStatus.disabled !== true;
  const markReadyStatus = reviewStatus?.markReady;
  const markReadyVisible =
    onMarkPullRequestReady && markReadyStatus && markReadyStatus.disabled !== true;
  const commentVisible = showCommentReview && !commentBlocked;
  const hasReviewActions =
    commentVisible || !approveBlocked || !requestChangesBlocked || markReadyVisible || closeVisible;
  if (!hasReviewActions && !children) {
    return null;
  }

  return (
    <div
      aria-label={hasReviewActions ? 'Pull request review actions' : 'Pull request status'}
      className="source-description-review-actions"
    >
      {children}
      {commentVisible ? (
        <PullRequestReviewAction
          disabled={disabled}
          draftScope={draftScope}
          event="COMMENT"
          hasPendingComments={hasPendingComments}
          icon={
            <ChatCircle
              aria-hidden
              className="review-submit-icon comment"
              size={15}
              weight="bold"
            />
          }
          label="Comment"
          onSubmitReview={onSubmitReview}
          reviewedBase={reviewedBase}
          reviewedHead={reviewedHead}
          title={getPullRequestReviewActionTitle(reviewStatus, 'COMMENT', 'Submit review comments')}
        />
      ) : null}
      {!approveBlocked ? (
        <PullRequestReviewAction
          disabled={disabled}
          draftScope={draftScope}
          event="APPROVE"
          icon={
            <Check aria-hidden className="review-submit-icon approve" size={15} weight="bold" />
          }
          label="Approve"
          onSubmitReview={onSubmitReview}
          reviewedBase={reviewedBase}
          reviewedHead={reviewedHead}
          title={getPullRequestReviewActionTitle(reviewStatus, 'APPROVE', 'Approve review')}
        />
      ) : null}
      {!requestChangesBlocked ? (
        <PullRequestReviewAction
          disabled={disabled}
          draftScope={draftScope}
          event="REQUEST_CHANGES"
          icon={
            <SealQuestion
              aria-hidden
              className="review-submit-icon request-changes"
              size={15}
              weight="bold"
            />
          }
          label="Request Changes"
          onSubmitReview={onSubmitReview}
          reviewedBase={reviewedBase}
          reviewedHead={reviewedHead}
          title={getPullRequestReviewActionTitle(
            reviewStatus,
            'REQUEST_CHANGES',
            'Request changes',
          )}
        />
      ) : null}
      {markReadyVisible ? (
        <Button
          action={onMarkPullRequestReady}
          aria-label="Mark merge request as ready"
          className="review-submit-button ready"
          disabled={disabled}
          title={markReadyStatus.reason ?? 'Mark merge request as ready'}
          type="button"
        >
          <CheckCircle aria-hidden className="review-submit-icon ready" size={15} weight="bold" />
          <span>Mark ready</span>
        </Button>
      ) : null}
      {closeVisible ? (
        <Button
          action={onClosePullRequest}
          aria-label="Close merge request"
          className="review-submit-button close"
          disabled={disabled}
          title={closeStatus.reason ?? 'Close merge request'}
          type="button"
        >
          <Power aria-hidden className="review-submit-icon close" size={15} weight="bold" />
          <span>Close</span>
        </Button>
      ) : null}
    </div>
  );
}

export const isTerminalPullRequestMergeState = (
  mergeState: Pick<PullRequestMergeState, 'status'>,
) => mergeState.status === 'closed' || mergeState.status === 'merged';

export function PullRequestMergeStatusBadge({
  mergeState,
}: {
  mergeState: Pick<PullRequestMergeState, 'status' | 'statusLabel' | 'reason'>;
}) {
  if (!isTerminalPullRequestMergeState(mergeState)) {
    return null;
  }

  return (
    <span
      className="codiff-status-badge pull-request-merge-status-badge"
      data-status={mergeState.status}
      title={mergeState.reason ?? mergeState.statusLabel}
    >
      {mergeState.status === 'merged' ? (
        <CheckCircle aria-hidden size={14} weight="fill" />
      ) : (
        <X aria-hidden size={14} weight="bold" />
      )}
      <span>{mergeState.statusLabel}</span>
    </span>
  );
}
