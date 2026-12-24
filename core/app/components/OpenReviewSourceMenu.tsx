import { DropdownMenu } from '@nkzw/design';
import { FolderOpenIcon as FolderOpen } from '@phosphor-icons/react/FolderOpen';
import { GitBranchIcon as GitBranch } from '@phosphor-icons/react/GitBranch';
import { GitCommitIcon as GitCommit } from '@phosphor-icons/react/GitCommit';
import { GitPullRequestIcon as GitPullRequest } from '@phosphor-icons/react/GitPullRequest';
import { PlusIcon as Plus } from '@phosphor-icons/react/Plus';
import type { OpenReviewSourceKind } from '../../types.ts';

const menuActions = [
  {
    icon: <GitPullRequest aria-hidden size={15} weight="bold" />,
    label: 'Open PR',
    value: 'pull-request',
  },
  {
    icon: <GitBranch aria-hidden size={15} weight="bold" />,
    label: 'Open Branch',
    value: 'branch',
  },
  {
    icon: <GitCommit aria-hidden size={15} weight="bold" />,
    label: 'Open Commit',
    value: 'commit',
  },
  {
    icon: <FolderOpen aria-hidden size={15} weight="bold" />,
    label: 'Open Folder',
    separatorBefore: true,
    value: 'folder',
  },
] as const;

const label = 'Open a PR, branch, commit, or folder';

export function OpenReviewSourceMenu({
  onOpen,
  onOpenFolder,
}: {
  onOpen: (kind: OpenReviewSourceKind) => void;
  onOpenFolder: () => void;
}) {
  return (
    <div className="open-review-source-menu">
      <DropdownMenu
        action={(kind) => (kind === 'folder' ? onOpenFolder() : onOpen(kind))}
        className="open-review-source-menu-list"
        items={menuActions}
        label={label}
        trigger={
          <button
            aria-label={label}
            className="open-review-source-trigger review-top-bar-icon-button"
            id="open-review-source-trigger"
            title={label}
            type="button"
          >
            <Plus aria-hidden size={16} weight="bold" />
          </button>
        }
      />
    </div>
  );
}
