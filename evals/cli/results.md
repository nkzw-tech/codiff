# Codiff and gh on Void

The reference snapshot at 2026-12-20 23:28 UTC had 25 open PRs. The [suite](README.md) used GPT-6.3 Astra and GPT-6.2 Sol at low reasoning effort. Sol 6.2 was the available Sol model. Each model answered the same 16 questions under three tool policies. All 16 answer keys verified against GitHub after each run.

## Final comparison

These are the results from the corrected runner with six workers and one repetition. Exact scores require the requested JSON shape. One call counts attempts with exactly one tool invocation. Time savings compare individual questions where both policies answered exactly.

| Policy                        | Astra exact | Sol exact | Exact within 10 s | One call | Faster than gh | Median paired saving |
| ----------------------------- | ----------- | --------- | ----------------- | -------- | -------------- | -------------------- |
| gh only                       | 16/16       | 14/16     | 26/32             | 21/32    | —              | —                    |
| Codiff only                   | 16/16       | 15/16     | 31/32             | 28/32    | 24/30          | 838 ms               |
| Codiff first with gh fallback | 16/16       | 14/16     | 29/32             | 26/32    | 21/29          | 533 ms               |

Astra saved a median 842 ms with Codiff alone across 16 pairs. Sol saved 783 ms across 14 pairs. The only direct fallback was a second lookup of review threads. The skill recommends keeping that option for missing, stale or truncated evidence.

Sol wrapped single file paths in arrays in all three policies. With fallback available it also included an extra blockers object alongside the correct PR groups. With gh alone it omitted PR #1005 from the new group in the re-review case. Allowing just the two formatting variations yielded 32/32 for both Codiff policies and 31/32 for gh. The strict scores above stand.

The Codiff skill costs input tokens. Mean cumulative input per attempt was 2,522 tokens for Codiff alone, 2,705 with fallback and 2,194 for gh. Median raw stdout was 1,337 bytes for Codiff alone and 9,996 for gh. After filtering, the median text returned to the agent was 759 and 637 bytes respectively.

## Iterations

| Run                                                  | Codiff only | Codiff first | gh only | Median Codiff-only calls |
| ---------------------------------------------------- | ----------- | ------------ | ------- | ------------------------ |
| Original binary without skill                        | 12/32       | 29/32        | 30/32   | 5                        |
| Expanded commands and skill                          | 31/32       | 31/32        | 31/32   | 1                        |
| Compact checks and rerun comparison, two repetitions | 57/64       | 62/64        | 62/64   | 1                        |
| Same improvements with corrected runner              | 31/32       | 30/32        | 30/32   | 1                        |

The original CLI could answer local questions but lacked key PR and CI evidence. The first pass added filtered projections, PR context, unresolved threads, issue conversations and job diagnostics. The second pass added compact check summaries, explicit job status and attempt comparisons.

The runner originally rejected some valid gh option orders and four Codiff-only attempts used an unsupported environment prefix in the second pass. We corrected option handling, clarified the required argument vector and repeated the full comparison. Use the last run for head-to-head timing. The baseline comparison includes skill guidance and runner changes, so it cannot isolate the binary's effect. No model run had an infrastructure failure.

## Raw retrieval

Three repetitions with one worker completed 48/48 recipes per tool. The six questions that Codiff could answer from the warm Inbox took a median 11.5 ms with Codiff and 603 ms with gh. The other ten took 702.5 ms and 965 ms respectively. Warm reads exclude initial sync. Live reads include GitHub latency.

The results cover structured evidence retrieval on one repository. They do not measure review judgment, automatic skill selection or performance on a cold Inbox. Repeat with fresh snapshots before generalizing the speed difference.
