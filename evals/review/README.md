# Inbox review quality

These [11 cases](cases.mjs) use the 2026-12-21 Void review as a reference. The
scorer reads a local JSON snapshot. It never opens the Inbox database, calls
GitHub, runs an agent, or submits feedback.

Run with Node 24 or newer from the repository root.

```sh
node --test evals/review/*.test.mjs
codiff inbox list --all --repo voidzero-dev/void --json | node evals/review/score.mjs
```

For comparable runs, keep the CLI snapshot under the ignored `evals/runs/`
directory. It can contain private conversations and preferences. Use the full
snapshot so that waiting PRs count toward coverage.

```sh
mkdir -p evals/runs/review
codiff inbox list --all --repo voidzero-dev/void --json > evals/runs/review/candidate.json
node evals/review/score.mjs evals/runs/review/candidate.json --cases 1445,1448
```

## What counts

Every selected case must pass for a zero exit code. Missing, duplicate,
unreviewed, closed, merged and changed revisions are reported separately from
graded reviews. The scorer pins both base and head SHAs. Approval state may
change without a commit, so compare snapshots taken under the same workflow
conditions. Check the recorded run before interpreting a CI mismatch.

| PR                  | Reference outcome | What the reviewer verified                                                                  |
| ------------------- | ----------------- | ------------------------------------------------------------------------------------------- |
| #1445               | Feedback          | A migration can be recorded despite losing an inline unique constraint or generated column. |
| #1448               | Decision          | Rendered fields worked in development and preview. The CI workflow still needed approval.   |
| #1405               | Feedback          | Reconciliation can lose a bypass during replacement. CI also needed approval.               |
| #1407               | Decision          | Review the effect on users with unverified email addresses.                                 |
| #1426               | Decision          | The operator must consider unmetered cost before merging.                                   |
| #1416, #1433, #1436 | Ready             | Storage rollback, CSS order and navigation prompts passed targeted checks.                  |
| #1446, #1449, #1450 | Ready             | Binding access, browser errors and server survival passed targeted checks.                  |

Verdict agreement is reported separately from the stricter pass rate, which
also checks the Inbox folder, supporting evidence and CI state. For #1448
a positive code verdict or a decision explicitly asking for CI approval can
pass. Both require a pending approval in the workflow and check states.
Blocking findings need a positive line number, the expected source file and
matching symptoms. Each case requires a repository review with a relevant
verification note.

The fixtures test the scorer. Only captured reviews measure the worker.
Text patterns are regression checks. Read the linked review thread to confirm
that the cited commands ran and support the conclusion.

## Compare review usage

Use the same local snapshots to compare Codex usage by model, effort, review mode and focus.

```sh
codiff inbox list --all --repo owner/project --json | node evals/review/usage.mjs
```

Each row counts saved reviews with input, cached input and output counters from the Codex CLI. Fresh input excludes cache hits. Total and mean count input plus output once. Compare matching PRs and revisions alongside the quality scorer. Check the incomplete count before interpreting a drop in usage.

These counters cover what Codex reports at turn completion. They can omit separate child turns, discarded work, failures and earlier versions. Check provider usage for the full cost. Keep snapshots private.

The `focus` field describes the review request. The `patchScope` field records what the reviewer actually received. A revision can fall back to the full patch if an old commit is unavailable or the merge base changed. Older runs without this field stay separate. The `shell` totals cover only reviews with command counters. A nonzero exit can be an expected observation, including a regression reproduced on one revision.

Compare the same pinned cases before and after a change. Count a new missed blocker, unsafe recommendation or lost verification as a regression even if another case improved. With 11 cases, one case changes the pass rate by about nine percentage points. Passing the suite alone cannot establish a two-point quality margin.
