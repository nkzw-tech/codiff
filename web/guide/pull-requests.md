---
description: Open, review and merge GitHub pull requests and GitLab merge requests.
---

# Pull Requests

Review GitHub pull requests and GitLab merge requests just like your local changes. The desktop app supports both, and the terminal supports GitHub.

## Before you start

Codiff uses the [GitHub CLI](https://cli.github.com) for GitHub and the [GitLab CLI](https://docs.gitlab.com/cli/) for GitLab. Install the one you need and sign in:

::: code-group

```bash [GitHub]
gh auth login
```

```bash [GitLab]
glab auth login
```

:::

Self-hosted GitLab instances work without extra configuration.

## Open a pull request

Run these commands inside a checkout of the repository:

```bash
codiff pr 75               # GitHub pull request 75
codiff '#75'               # The same, in a shorter form
codiff pr my-branch        # The open pull request for a branch
codiff pr owner:my-branch  # A branch from a fork
codiff mr 23               # GitLab merge request 23
```

You can also pass the full URL. Numbers refer to the `origin` remote. In a fork, add `--remote upstream` to open one from the original repository.

To browse open requests in the desktop app, select **PRs** or **MRs** beside **History**. In the terminal, press <kbd>Shift</kbd> + <kbd>P</kbd>.

## Write a review

You can post a comment immediately or collect several and submit them as one review with **Comment**, **Approve** or **Request changes**.

|                        | Desktop app                          | Terminal                        |
| ---------------------- | ------------------------------------ | ------------------------------- |
| Write a comment        | Click the button beside the line     | <kbd>c</kbd>                    |
| Post only this comment | Click **Comment** on it              | <kbd>Shift</kbd> + <kbd>C</kbd> |
| Submit your review     | Open **Review & discuss** at the top | <kbd>Shift</kbd> + <kbd>S</kbd> |

Comments you have not posted stay on your computer until you submit the review.

In the desktop app, **Review & discuss** also shows the whole conversation, where you can reply to threads and resolve them.

> [!NOTE] Comments on GitLab
> Submitting with **Comment** posts each of your comments separately instead of as one review.

## Merge

In the desktop app, click **Merge** to see the checks and the available options.

- **Merge now** merges the request if the host allows it.
- **Queue merge** merges it later, through auto-merge or a merge queue.

On GitHub, administrators can also see **Override and merge**, which bypasses the merge requirements.

In the terminal, press <kbd>Shift</kbd> + <kbd>M</kbd> to see the checks and merge.
