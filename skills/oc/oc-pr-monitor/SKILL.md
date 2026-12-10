---
name: oc-pr-monitor
description: The zero-token PR wait loop — call prmon_watch after opening a PR, handle wake-ups by fixing or replying to each listed item, and respect the round cap. Use whenever a slice PR is open and waiting on review or CI.
---

# oc-pr-monitor — waiting for review without spending tokens

After `/ship` opens the PR, call `prmon_watch({ slice, pr })` and go idle. The
monitor polls GitHub on a timer (`gh api graphql`) — no model calls happen
between wakes. Every review thread is included regardless of its author or app:
CodeRabbit, Kilo, Copilot, security scanners and human reviewers all follow the
same fix-or-reply-and-resolve loop.

## Handling a wake-up

A wake lists only the NEW unresolved review threads (file, line, body) and the
failed checks (name, log tail URL). For each item, either:

1. **Fix it**: commit, push (only ever to the slice branch), or
2. **Decline it**: reply starting exactly with "Won't fix, because…" and resolve
   the thread.

Then go idle again. Never merge; the user merges.

### Claude review items

Only in repos with a `claude-contract` reviewer. A wake may list the Claude
review's `required` and `recommended` items:

1. Fix every `required` item (commit, push to the slice branch). It may be
   `deferred` only by opening an issue for it.
2. Fix each `recommended` item, or mark it `declined` or `deferred` with a
   one-line reason (`deferred` needs a new issue).
3. Do not act on `human` or `fyi` items.
4. When all are handled and pushed, post exactly ONE response comment with
   `gh pr comment <pr> --body-file <file>`, then go idle. Never edit Claude's
   comment or post a second response to the same review. A `claude:rereview`
   brings a new review, even for the same SHA, with its own response.

A response that misses an item or its evidence wakes you once more: correct
that same comment (`gh pr comment <pr> --edit-last`, after checking it is your
response).

The response format (full schema: `docs/plan/claude-review-contract.md` in the
config repo). The JSON is authoritative; check that it parses before posting,
use full SHAs, and keep the marker as the last line.

````markdown
### 🔧 Response to Claude review `4d8edcc` · head now `9f1e2ab`
| Item | Status | Where |
|---|---|---|
| C1 | Fixed | `9f1e2ab` |
| C3 | Deferred | Operator-only tool; tracked in #140 |

<details><summary>Machine-readable</summary>

```json
{
  "schema": "claude-review/v1",
  "kind": "response",
  "review_sha": "<reviewed_sha from the review>",
  "head_sha": "<head sha after fixes>",
  "items": [
    { "id": "C1", "status": "fixed", "commits": ["9f1e2ab"], "note": "test_non_granting_statuses_resolve_to_free" },
    { "id": "C3", "status": "deferred", "issue": 140, "reason": "Operator-only tool; tracked in #140" }
  ]
}
```
</details>

<!-- claude-review v1 kind=response review_sha=<reviewed_sha> head=<head sha> -->
````

`status` is `fixed` (needs `commits`), `declined` (needs `reason`; `recommended`
items only) or `deferred` (needs `issue` and `reason`).

## Rounds and end states

- Each wake is one round, the Claude wake included. The cap is 5 rounds — on the 6th the slice becomes
  BLOCKED and the monitor posts a summary on the issue.
- A resolved-to-unresolved thread transition counts as actionable feedback even
  if its text did not change. Coordinator READY delivery, worker wake-up and the
  PR comment are retried independently, so a transient failure does not repeat
  the steps that already succeeded.
- Gates are opt-in per repo (`AGENTS.md` `review.reviewers`). A `threads`
  reviewer must have submitted a PR review (or timed out) before READY. With a
  Claude reviewer, resolved threads and a green `ci-ok` lead to
  `status:claude-review`: go idle and wait. Claude reviews once; after your
  response it verifies once, and the PR goes to the human whatever the result.
  `claude:skip` bypasses the stage and only `claude:rereview` asks for a new
  full review. Commits pushed after Claude's sign-off (even an empty one) put
  `status:claude-review` back for a verification of the new head.
- READY means every review thread is resolved, `ci-ok` passed and any declared
  gates are through: the monitor
  moves the slice to READY (its issue stays `status:in-review`), posts a short PR comment and notifies both the worker and
  central build session. It keeps watching for late feedback until merge.
- READY is announced once per PR head. Calling `prmon_watch` again or restarting
  the server does not repeat it. A new head, or a PR that stops being ready and
  recovers (including work sent back with `slice_message`), announces once more.
- MERGED stops the watch and notifies central build. CLOSED without merge also
  stops it and asks the user to decide whether to reopen or close the slice.

## Tools

- `prmon_watch({ slice, pr })` — start or resume watching; records the PR URL
  and `in-review` state, then returns `{ watching: true }`. Call it again after
  pushing a fix requested through `slice_message`.
- `prmon_status({ slice })` — `{ round, threadsOpen, checks: {pending, failed,
  passed}, state }`.
