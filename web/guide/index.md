---
description: Install Codiff on macOS, Linux or Windows and finish your first review.
---

# Getting Started

Codiff shows you the changes in a Git repository, whether you or an agent wrote them. This page takes you from installing it to finishing your first review.

<img loading="lazy" class="light-only" alt="A pull request in the Codiff Inbox with its review findings" src="@assets/codiff-light.webp">
<img loading="lazy" class="dark-only" alt="A pull request in the Codiff Inbox with its review findings" src="@assets/codiff-dark.webp">

## Prerequisites

To review your own changes, you only need [Git](https://git-scm.com). Install the other tools when you want to use these features:

| Feature                                | What you need                                                                |
| -------------------------------------- | ---------------------------------------------------------------------------- |
| GitHub pull requests and the Inbox     | [GitHub CLI](https://cli.github.com), signed in with `gh auth login`         |
| GitLab merge requests                  | [GitLab CLI](https://docs.gitlab.com/cli/), signed in with `glab auth login` |
| Walkthroughs and answers from an agent | One of the [supported agents](./agents), such as Codex or Claude Code        |

## Install Codiff

### macOS

```bash
brew install --cask nkzw-tech/tap/codiff
```

Homebrew also installs the `codiff` command. If you downloaded the app from [GitHub Releases](https://github.com/nkzw-tech/codiff/releases/latest) instead, open it and choose **Codiff → Install Terminal Helper** to add the command.

### Linux

Download the `.deb` or `.rpm` package for x64 from [GitHub Releases](https://github.com/nkzw-tech/codiff/releases/latest) and install it with your package manager. Both packages include the `codiff` command.

### Windows

Download the x64 zip from [GitHub Releases](https://github.com/nkzw-tech/codiff/releases/latest), extract it and open Codiff. Choose **File → Install Terminal Helper**, then open a new terminal to use the `codiff` command.

## Review your changes

Codiff comes in three versions. Run one of these commands in a Git repository that has uncommitted changes:

| Version                      | Command        | Good for                                    |
| ---------------------------- | -------------- | ------------------------------------------- |
| Desktop app                  | `codiff`       | Everything, including commits and the Inbox |
| [Terminal](./terminal)       | `codiff --tui` | Staying in the terminal                     |
| [Browser panel](./web-panel) | `codiff --web` | Reviewing beside the chat with your agent   |

We recommend the desktop app, but use whichever fits the way you work. All three share your comments, so you can switch at any time.

The files are on the left and the diff is on the right. Try your first review:

|                         | Desktop app and browser panel          | Terminal                        |
| ----------------------- | -------------------------------------- | ------------------------------- |
| Go to the next change   | <kbd>J</kbd>                           | <kbd>Shift</kbd> + <kbd>J</kbd> |
| Go to the previous one  | <kbd>K</kbd>                           | <kbd>Shift</kbd> + <kbd>K</kbd> |
| Comment on a line       | Click the button beside the line       | <kbd>c</kbd>                    |
| Mark the file as viewed | <kbd>V</kbd>                           | <kbd>v</kbd>                    |
| Get your comments       | Click the copy button in the top right | <kbd>m</kbd>                    |

You get your comments as Markdown, ready to paste into your agent. The terminal closes the review and prints them.

Codiff saves your comments and the files you viewed, so you can stop and continue later.

## Let an agent explain the change

If you have a [supported agent](./agents), Codiff can turn a change into a guided walkthrough:

```bash
codiff -w
```

The agent groups related changes, puts them in a sensible reading order and explains each step. See [Walkthroughs](./walkthroughs).

## What to read next

- [Set up your agent](./agents) to open Codiff from a conversation.
- [Review pull requests](./pull-requests) from GitHub and GitLab.
- [Follow repositories in the Inbox](./inbox) to see which pull requests need you.
- [Review in the terminal](./terminal) or [in the browser](./web-panel).
