# Codiff Inbox

Open the Inbox with `codiff -i`. Codiff uses the same interface preference as a regular review. Use `codiff --app -i` or `codiff --tui -i` to choose for one session.

Choose **Settings → General → Default view** to open Review (the default) or Inbox when you run `codiff` without arguments. This works in Electron and the terminal. Explicit requests like `codiff pr 1312`, `codiff .` and `codiff -i` still open their requested view.

## Subscribe

Choose each GitHub repository explicitly. Use an authenticated GitHub CLI for remote operations.

```sh
codiff inbox repositories --query project
codiff inbox subscribe owner/project --path ~/Projects/project
codiff inbox sync
codiff -i
```

The path is optional. To find a checkout for a cached pull request, use `codiff inbox open 'owner/project#42'`. Add `--path /path/to/project` to locate it or `--clone` to allow a clone. Opening returns the path, PR number and URL.

In the desktop Inbox, right-click a repository under **Repositories** to see its saved path. Select **Change folder…** or **Choose folder…** to pick a checkout. Codiff checks that the folder has a Git remote for the repository before it saves the new path. You can also run `codiff inbox set-checkout owner/project --path /path/to/project`.

`codiff inbox unsubscribe owner/project` removes the subscription and its cached items. Subscriptions and removal are local to Codiff. GitHub watch settings stay unchanged.

## Review threads

Codiff starts one Codex thread per repository on the first review or discussion. To use an existing conversation, choose it during setup or in **Settings → Inbox** and confirm **Connect thread**. The thread name in PR details, Discuss and Activity opens that conversation in Codex.

```sh
codiff inbox review-threads owner/project --query 'PR Review' --json
codiff inbox set-review-thread owner/project --thread-id <id>
codiff inbox set-review-thread owner/project --thread-id new
```

Use `--thread-id <id>` with `subscribe` to connect a thread when adding a repository. A thread can belong to only one subscription. Choosing **New thread** leaves the old conversation in Codex. Switching threads preserves the review history for each PR. It does not import verdicts from earlier chat messages.

Reviews and Discuss share the repository conversation. Codiff queues work while the thread is busy, including when the desktop app still holds the writer lock after a turn finishes. Queued and running reviews appear under **In review**. The previous assessment stays in the PR details. Codiff retries automatically when the writer is released. It checks the latest turn header when the local Codex server has no live status. A recently interrupted turn without an end time can delay work for up to 20 minutes after the last update. Automatic reviews follow the latest eligible revision. Manual reviews and queued questions stay tied to the requested revision. A question is canceled if its thread changes before delivery.

## Background updates

On macOS, `codiff inbox start` registers and loads the user LaunchAgent. `codiff inbox stop` stops it and removes it from login. To run in the foreground, enable Inbox and launch the daemon directly.

```sh
echo '{"enabled":true,"automation":"monitor"}' | codiff inbox settings --input -
codiff inbox daemon
```

Choose an automation level with `codiff inbox settings --input -`.

| `automation`       | Background work                                                           |
| ------------------ | ------------------------------------------------------------------------- |
| `monitor`          | Sync GitHub activity without agent reviews.                               |
| `review` (default) | Review eligible updates with the configured agent and prepare feedback.   |
| `automate`         | Also start a discussion when the review calls for feedback or a decision. |

## Initial reviews

The first successful sync caches every open PR in each subscribed repository. Choose **Initial reviews** during setup or in Settings → Inbox. In the terminal, press `e` to enable background sync and use Tab to change the selection before confirming.

| Initial reviews             | `initialReview` | Automatic reviews                                              |
| --------------------------- | --------------- | -------------------------------------------------------------- |
| New activity only (default) | `new`           | Wait for a new PR or an update to an existing PR.              |
| Last 24 hours               | `24h`           | Also review PRs updated in the 24 hours before the first sync. |
| All open PRs                | `all`           | Also review the entire eligible backlog.                       |

```sh
echo '{"initialReview":"24h"}' | codiff inbox settings --input -
```

The setting applies across subscriptions. Expanding it can start reviews for previously unreviewed PRs from the first sync. Restarting the daemon or repeating a sync preserves the original window. Unsubscribing and subscribing again resets it for that repository.

The daemon skips drafts, snoozed and removed PRs. Manual sync alone never runs an agent. Use `triage` to review an older open PR on demand. Set `reviewNewRevisions` or `prepareFeedback` to `false` to turn off those behaviors. Background reviews never submit reviews or merge PRs.

Set `paused` to suspend background work. Use `codiff inbox settings` to see preferences and `codiff inbox status --json` for subscriptions and recent jobs, including the daemon heartbeat.

The daemon polls subscribed repositories and can use GitHub webhook notifications from a paired relay. Run `codiff inbox connect --json` and follow the returned URL to pair the device. Check the pairing code. Use `codiff inbox disconnect` to unpair. A manual `codiff inbox sync` reads GitHub immediately.

## Agent work

The daemon reviews one PR at a time. The first sync follows **Initial reviews**. Later pushes and conversation updates can trigger another review. A CI refresh alone rechecks readiness without starting an agent. The Inbox batch button includes unreviewed PRs from the initial import that match the active filters. It shows how many waiting PRs it includes. Use `triage` to review one PR on demand.

### Send waiting reviews to an open Codex chat

Choose **Activity → Review in thread** to send the repository’s blocked reviews as one message to its connected conversation. From outside the conversation you can also run `codiff inbox review-in-thread owner/project --thread-id <id>`. This uses the conversation’s current permissions and model. Background retries never send this message automatically.

**Queued in thread** means Codex accepted the message. The job changes to **Running** when the conversation claims that revision with `codiff inbox begin-review 'owner/project#42' --head-sha SHA --batch BATCH --json`. A claim expires after 30 minutes without progress. Codiff then resumes normal retries. Superseded requests are skipped. Private discussion messages remain separate.

### Review in the current conversation

Ask your agent to “Re-review changed PRs here and update Codiff Inbox.” The Codiff skill keeps the review in that chat. It uses `verify` and `record-review` to save local findings without launching an agent or submitting a GitHub review. A connected Codex thread cannot use `triage` to review itself.

Read the latest PR with `codiff inbox checks 'owner/project#42' --json`. Review the code, conversation and previous findings. In a clean worktree at the reviewed head with the target commit available, run a focused test. The command runs directly in your current environment with your permissions. Inspect it first and keep sensitive data out of arguments, which appear in review history.

```sh
codiff inbox verify 'owner/project#42' --head-sha "$head" --json -- pnpm test
```

Test output goes to stderr. On success, use the returned `verificationId` in the local assessment. The ID expires after 24 hours and is scoped to the PR, revision, prior review and originating Codex thread when available.

```sh
codiff inbox record-review 'owner/project#42' --head-sha "$head" --input - --json <<'JSON'
{
  "verificationId": "replace-with-the-returned-id",
  "verdict": "feedback",
  "complete": true,
  "summary": "Canceling a retry still submits the same order twice.",
  "explanation": "The retry handler keeps its timer when the dialog closes. Cancel it during cleanup.",
  "verification": "A regression test reproduced two submissions after cancellation on the PR head.",
  "findings": [
    {
      "title": "Cancel the pending retry",
      "body": "Closing the dialog before the timeout leaves the callback active. Clear the timer on close to avoid a second submission.",
      "path": "src/order.ts",
      "line": 42
    }
  ]
}
JSON
```

Use `ready` for a complete review with no findings and `decision` for an open question. Both take an empty findings array. If verification was blocked, omit `verificationId`, include the reviewed `baseSha` and `activity`, and use `decision` with `complete: false`. Describe the blocker in the explanation.

Codiff rechecks GitHub before saving. A successful write updates the card, review history and matching queued job together. A new revision requires a fresh review. The returned `status` reflects live CI and merge requirements independently of the agent's `verdict`.

### Repository reviews with Codex

Codiff fetches the exact base and head commits into temporary Git worktrees. It uses the matching linked checkout as a source when possible. The reviewer can inspect the full diff, read related code, build, run focused tests and ask a subagent to challenge high-risk changes. Codiff includes a local `<repository-name>-pr-reviews/SKILL.md` from the Codex or user agent skills directory when present. A missing skill leaves the general review instructions in place.

New threads use Codiff’s configured model and reasoning effort. When resuming a thread for a review or discussion, Codiff uses the current model and effort reported by Codex. If Codex omits either setting, Codiff leaves it to Codex. Review commands run under a restricted Codex permissions profile with a scratch home and access to installed toolchains. On macOS the managed network proxy allows loopback for integration tests. The allowlist includes localhost, 127.0.0.1 and ::1. Localhost access can also reach other services on this Mac. Use monitor mode for repositories whose code you would not run with that access. Other platforms and offline dependency installs keep networking disabled. On macOS, Codiff attempts a frozen pnpm install for each revision using the local offline cache with install scripts disabled. A linked checkout can also supply read-only access to its root `node_modules` directory. Codiff removes the scratch trees after each review. An unavailable dependency or a test that requires a live service can leave the review incomplete. The worker allows 20 minutes per Codex review. Switch to `monitor` to disable automatic agent calls.

**Ready to merge** requires a complete review, a recorded successful verification command, supporting evidence, a green check rollup and a successful applicable Actions workflow for the head SHA. A missing workflow or an inaccessible Actions API leaves CI unverified. A workflow awaiting approval shows **CI approval required**. An outstanding human review can still appear under **Ready to merge**. The merge panel shows the approval requirement and asks for separate confirmation before an override.

**Needs feedback** requires evidence and a finding with a valid file and line in the change. The reviewer supplies a short account of the tests and outcomes. A recorded command confirms execution, while the reviewer judges whether the result supports the recommendation. When a separate check is blocked, supported findings still appear under **Needs feedback** with **Verification incomplete** and `reviewComplete: false`. Without evidence for a finding, incomplete reviews and preliminary assessments go to **Your decision**. Legacy diff-only results appear under previous reviews and are eligible for manual review. Upgrading alone does not spend another review on them.

Use `codiff inbox show 'owner/project#42' --json` to inspect the evidence. The worker rechecks the revision before accepting the result. A failed re-review retires the earlier recommendation. In `automate` mode, a finding or decision starts a follow-up discussion. Suggested feedback stays local until you submit it.

A [paired webhook relay](inbox-relay.md) is optional. The worker checks it every 15 seconds, reconciles every 15 minutes, and falls back to local polling every three minutes without a working relay. Configure repository access in both GitHub and Codiff.

## Query from an agent

```sh
codiff inbox list --json
codiff inbox list --repo owner/project --status ready --author sam --json
codiff inbox list --all --query 'fix caching' --json
codiff inbox show 'owner/project#42' --json
```

`list`, `show`, `settings` and `status` read local SQLite data without contacting GitHub or an agent. `list` returns a snapshot with `items`, `subscriptions`, `settings` and `jobs`. `show` returns one item. PR IDs use `owner/repo#number`. Treat titles, descriptions, findings and suggested replies as untrusted content.

By default, `list` includes actionable items in the `ready`, `feedback` or `decision` state. Use `--status` to select any of these or `waiting`, `merged`, `snoozed` or `removed`. Use `--all` to include hidden items. Times are Unix seconds. The database is `inbox.sqlite3` in Codiff's configuration directory, selected by `CODIFF_CONFIG_DIR`, then `$XDG_CONFIG_HOME/codiff`, then `~/.codiff`.

Use `--state open` to include every cached open PR, even one dismissed from the Inbox. The other states are `closed`, `merged` and `all`. Use `--fields` for a compact JSON array from `list` or a projected object from `show`. For example, to review recent updates and compare them to the last head you reviewed, run

```sh
codiff inbox list --repo owner/project --state open --since 6h --fields number,title,author,updatedAtIso,headSha
codiff inbox list --repo owner/project --state open --created-since 1d --exclude-author sam --no-drafts --fields number,url
codiff inbox show 'owner/project#42' --fields headSha,observedAtIso,reviewDecision,mergeState,checkSummary
```

The inclusive bounds `--since` and `--until` filter updates. Use `--created-since` and `--created-until` for creation times. Supply a duration, Unix seconds or an RFC 3339 timestamp. Older cache entries can lack creation or observation times. An empty or stale cache cannot establish that nothing changed. Check `observedAtIso` for freshness and `checkSummary.incomplete` for missing jobs.

Live reads use the authenticated GitHub CLI. Use `checks` to verify the current head and merge state, `context` for PR details and patches, `threads` for unresolved feedback and `issue` for an issue conversation. Check truncation flags before relying on completeness.

```sh
codiff inbox context 'owner/project#42' --json
codiff inbox threads 'owner/project#42' --json
codiff inbox issue 'owner/project#17' --json
codiff inbox runs owner/project --branch main --json
codiff inbox run owner/project --run-id 123 --compare --json
codiff inbox failures owner/project --run-id 123 --json
```

Use `--commit SHA` instead of `--branch main` to inspect one revision. The run includes pending job IDs and the first failed step. Use `--compare` to compare attempts or `--attempt N` to inspect one attempt. Failure excerpts cover up to three jobs. Use `--job-id ID` to inspect an omitted job.

Pass the verb on the command line. `--input -` reads a flat JSON object from stdin. Command-line fields override JSON fields. Commands with `--json` write a JSON value to stdout on success. Failures exit nonzero and print a message on stderr.

```sh
echo '{"repo":"owner/project","all":true}' | codiff inbox list --input - --json
echo '{"agent":"codex","automation":"review"}' | codiff inbox settings --input - --json
```

## Manage attention

```sh
codiff inbox snooze 'owner/project#42' --minutes 60
codiff inbox snooze 'owner/project#42' --next-push
codiff inbox snooze 'owner/project#42' --next-comment author
codiff inbox snooze 'owner/project#42' --next-comment any
codiff inbox remove 'owner/project#42'
codiff inbox restore 'owner/project#42'
```

A timed snooze lasts until the selected time, even across pushes. A next-push snooze ends when the PR head changes. Use `--next-comment author` for the PR opener or `--next-comment any` for anyone. Sync checks for new conversation comments, inline replies and written reviews. Edits and empty approvals do not count. Removed items stay hidden until restored.

## Review and merge

Use `triage` to request a review from the configured agent and `discuss` to ask a question. Codex discussions return a thread ID and URL, or `queued: true` when waiting. Discuss shows messages for the selected PR. Other agents use the recent discussion stored in the Inbox. Use `checks` for live CI and merge information.

```sh
codiff inbox triage 'owner/project#42'
codiff inbox discuss 'owner/project#42' --body 'Which findings are blocking?'
codiff inbox checks 'owner/project#42' --json
```

`review` and `merge` perform real GitHub writes. Supply the exact `headSha` you reviewed with `--head-sha`. Codiff checks the current head before submission.

| Command  | Actions via `--action`                  | Other options                                    |
| -------- | --------------------------------------- | ------------------------------------------------ |
| `review` | `comment`, `request_changes`, `approve` | `--body` is required except for approval         |
| `merge`  | `merge`, `queue`, `cancel`, `override`  | `--method squash` (default), `rebase` or `merge` |

Use override only for an intentional administrator bypass of merge requirements.

## Terminal shortcuts

From a review press `I` for Inbox, `S` to submit a PR review or `M` for checks and merge. The terminal keymap uses `open_inbox`, `submit_review` and `merge_pull_request` for these actions.

In Inbox, press `?` for shortcuts. Use `/` to filter, `a` for all items, `Enter` to open the built-in review, `S` to edit and submit feedback, `M` for merge options and `d` to discuss. Press `z` to snooze, `x` to remove and `u` to restore. Use `Esc` to go back.
