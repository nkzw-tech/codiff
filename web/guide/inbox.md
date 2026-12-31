---
description: Follow GitHub repositories and understand where each pull request appears and why.
---

# Inbox

The Inbox collects pull requests from the GitHub repositories you choose and sorts them by what you need to do next. It is available in the desktop app and the [terminal](#in-the-terminal).

## Set it up

1. Install the [GitHub CLI](https://cli.github.com) and sign in with `gh auth login`.
2. Open the Inbox:

   ```bash
   codiff -i
   ```

3. Choose the repositories you want to follow.
4. Choose an agent and when it should start its [first reviews](./agent-reviews).
5. Click **Enable Inbox**.

To change your choice later, open **Settings → Inbox**.

## Where a pull request appears

Two things decide where a pull request goes. An agent reviews the code and gives its assessment. Codiff then combines that with the state on GitHub, such as checks, conflicts and approvals.

| Section            | What it means                                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------------ |
| **Ready to merge** | The review found no problems and CI passed, or you approved it and GitHub allows the merge.      |
| **Needs feedback** | The agent found a problem and backed it up with a test or another check.                         |
| **Your decision**  | Something needs your judgment, such as a failed check, a conflict or a question from the review. |
| **Needs review**   | No one has reviewed this revision yet, neither you nor the agent.                                |
| **In review**      | An agent is reviewing it, or the review is queued.                                               |
| **Waiting**        | There is nothing for you to do yet. It is a draft, checks are running or changes were requested. |
| **Merged**         | It has been merged.                                                                              |

> [!TIP]
> **Why is a pull request not ready to merge?**
>
> A positive review is not enough. If CI failed, is missing or cannot be read, the pull request goes to **Your decision** and the card says why. Being behind the base branch does not move it out of **Ready to merge**.

## Work through the list

In the desktop app, select a pull request to read the summary and the findings. From there you can:

- Click a file and line in a finding to see the code.
- Copy the findings as Markdown to hand them to an agent.
- Click the title or **Review** to open the full diff.
- Open **Write review** to edit the suggested feedback and submit it.
- Open **Merge** to see the checks and merge.
- Open **Discuss** to ask your agent about it.

Press <kbd>Cmd/Ctrl</kbd> + <kbd>1</kbd> for the Inbox and <kbd>Cmd/Ctrl</kbd> + <kbd>2</kbd> to return to your review.

## Search and filter

In the desktop app, type in the search field to find pull requests by title, repository, author or number. To add a filter, type it and press <kbd>Enter</kbd>:

- `@sam` shows pull requests by one author.
- `<100` shows pull requests with fewer than 100 changed lines.

## Hide a pull request for now

In the desktop app, open the menu of a pull request and choose when it should come back: in an hour, tomorrow at 9, after the next push, or after the next comment from the author or from anyone. **Remove** hides it until you restore it.

## Start in the Inbox

To open the Inbox whenever you run `codiff`, choose **Settings → General → Default view** in the desktop app. This applies to the terminal too. `codiff .` still opens your local changes.

## In the terminal

Run `codiff --tui -i`. It shows the same pull requests and reviews as the desktop app.

- To follow a repository, press <kbd>+</kbd> and enter `owner/repo`. Then press <kbd>r</kbd> to load its pull requests.
- On macOS, press <kbd>e</kbd> to turn on [background updates](./background-updates) and choose the first reviews.
- Press <kbd>Enter</kbd> to open the review, <kbd>Shift</kbd> + <kbd>S</kbd> to submit feedback, <kbd>Shift</kbd> + <kbd>M</kbd> to merge and <kbd>z</kbd> to snooze.
- Press <kbd>/</kbd> to filter by text. Filters such as `@sam` work only in the desktop app.
- Press <kbd>a</kbd> to see every pull request. By default, the list shows only **Ready to merge**, **Needs feedback** and **Your decision**.

See [all keys](./shortcuts#in-the-inbox).

## Use it from a script or an agent

Read the local data as JSON without waiting for GitHub:

```bash
codiff inbox list --json
codiff inbox show 'owner/repo#42' --json
```

See [`codiff inbox`](./cli#codiff-inbox) for more commands.
