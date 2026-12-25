---
description: Every codiff target, option and command, including codiff inbox and shell completions.
---

# CLI

```text
codiff [options] [target] [path]
```

Run `codiff --help` for the full list. Without a target, Codiff reviews your uncommitted changes in the current repository.

## Targets

| Target                               | Reviews                                                        |
| ------------------------------------ | -------------------------------------------------------------- |
| `codiff`                             | Uncommitted changes, or the Inbox if it is your default view   |
| `codiff .`                           | Uncommitted changes in the current repository                  |
| `codiff <path>`                      | Uncommitted changes in another repository                      |
| `codiff <commit>`                    | One commit, such as `HEAD` or `a1b2c3d`                        |
| `codiff <branch>`                    | The current branch and uncommitted changes against that branch |
| `codiff <base>..<head>`              | The difference between two commits                             |
| `codiff <base>...<head>`             | The changes since the two commits split                        |
| `codiff pr <number>`, `codiff '#75'` | A GitHub pull request                                          |
| `codiff pr <branch>`                 | The open pull request for a branch                             |
| `codiff mr <number>`                 | A GitLab merge request, in the desktop app                     |
| `codiff <url>`                       | A pull request or merge request by its URL                     |

## Options

### Where to open the review

| Option          | Description                                             |
| --------------- | ------------------------------------------------------- |
| `-a`, `--app`   | Open the desktop app.                                   |
| `-t`, `--tui`   | Open the terminal. `--terminal` also works.             |
| `--web`         | Serve a [browser panel](./web-panel) and print its URL. |
| `-i`, `--inbox` | Open the [Inbox](./inbox).                              |
| `--here`        | In Rex, open in the current pane instead of a new one.  |

### What to review

| Option            | Description                                                       |
| ----------------- | ----------------------------------------------------------------- |
| `--commit <ref>`  | Review a commit, even if a branch or folder has the same name.    |
| `--branch <ref>`  | Compare the current branch with another one.                      |
| `--remote <name>` | Use this Git remote for a numbered pull request or merge request. |

### Walkthroughs

| Option                         | Description                                                      |
| ------------------------------ | ---------------------------------------------------------------- |
| `-w`, `--walkthrough`          | Create a [walkthrough](./walkthroughs).                          |
| `--share`                      | Create a walkthrough, [upload it](./sharing) and print the link. |
| `--agent <name>`               | Use `codex`, `claude`, `opencode`, `pi` or `agy` this time.      |
| `--walkthrough-file <file>`    | Open a walkthrough from a JSON file.                             |
| `--check`                      | Check that the walkthrough file fits the diff, then exit.        |
| `--walkthrough-guide`          | Print how to write a walkthrough file, then exit.                |
| `--walkthrough-context <file>` | Give the agent conversation context from a JSON file.            |
| `--codex-session <id>`         | Include a Codex conversation.                                    |
| `--claude-session <id>`        | Include a Claude Code conversation.                              |
| `--opencode-session <id>`      | Include an OpenCode conversation.                                |
| `--pi-session <id>`            | Include a Pi conversation.                                       |
| `--agy-session <id>`           | Include an Antigravity conversation.                             |

### Other

| Option                  | Description                                                    |
| ----------------------- | -------------------------------------------------------------- |
| `--completions <shell>` | Print [completions](#shell-completions) for bash, fish or zsh. |
| `-h`, `--help`          | Print help.                                                    |
| `-v`, `--version`       | Print the version.                                             |

## Commands

| Command              | Description                                                                           |
| -------------------- | ------------------------------------------------------------------------------------- |
| `codiff update`      | Install the latest version on macOS. On other systems, print the link to download it. |
| `codiff setup skill` | Install the [Codiff skill](./agents#install-the-codiff-skill) for your agents.        |
| `codiff setup rex`   | Set up Codiff in [Rex](./terminal#use-codiff-in-rex).                                 |
| `codiff inbox`       | Read and manage the Inbox.                                                            |

## `codiff inbox`

Add `--json` for output that scripts can read. Run `codiff inbox --help` for everything they accept.

### Read

```bash
# What needs you
codiff inbox list --json

# Pull requests in one repository that are ready to merge
codiff inbox list --repo owner/repo --status ready --json

# Open pull requests updated in the last six hours
codiff inbox list --state open --since 6h --fields number,title

# One pull request and its review
codiff inbox show 'owner/repo#42' --json

# Notifications
codiff inbox notifications --json
```

These read the data on your computer and do not contact GitHub, so the result can be out of date. To read from GitHub directly:

```bash
# Current state and CI
codiff inbox checks 'owner/repo#42' --json

# Description, files and patches
codiff inbox context 'owner/repo#42' --json

# Unresolved review threads
codiff inbox threads 'owner/repo#42' --json

# Workflow runs and why one failed
codiff inbox runs owner/repo --branch main --json
codiff inbox failures owner/repo --run-id 123 --json
```

### Manage

```bash
codiff inbox subscribe owner/repo --path ~/code/repo
codiff inbox unsubscribe owner/repo
codiff inbox sync
codiff inbox snooze 'owner/repo#42' --next-push
codiff inbox remove 'owner/repo#42'
codiff inbox restore 'owner/repo#42'
```

### Review

`triage` asks your agent to review a pull request. It does not post anything:

```bash
codiff inbox triage 'owner/repo#42'
```

`review` and `merge` change the pull request on GitHub. They need the commit you reviewed, and they fail if someone has pushed since:

```bash
codiff inbox review 'owner/repo#42' --action approve --head-sha <sha>
codiff inbox merge 'owner/repo#42' --action merge --method squash --head-sha <sha>
```

## Shell completions

::: code-group

```bash [bash]
# Add to ~/.bashrc
source <(codiff --completions bash)
```

```fish [fish]
# Add to ~/.config/fish/completions/codiff.fish
codiff --completions fish | source
```

```zsh [zsh]
# Use a folder that is on your fpath
codiff --completions zsh > ~/.zsh/completions/_codiff
```

:::
