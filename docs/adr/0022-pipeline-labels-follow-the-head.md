# 0022 — Review labels follow the PR head, for every open PR

Status: proposed (2026-12-10). The labels in decision 2 are superseded by ADR 0023: every stage now has a label, including `status:merge-gate` where this ADR left none.

## Context

Fatebox PR #171 (slice #156), 10 Dec 2026. Claude verified commit `4bef202`
at 19:30 (`kind=verify`, all-verified) and `status:claude-review` came off, as
it should. Four commits had landed or then landed after `4bef202`: an empty
"retrigger Kilo review" commit and three docs commits. Head became `ceb1b22`.

- The Claude gate (ADR 0018) treated any verification of the newest review as
  final, whatever head it covered, and latched closed until `claude:rereview`.
  So nothing put `status:claude-review` back, and oc-pr-monitor posted READY.
- The Claude merge gate only acts when the last Claude check covers head, so it
  skipped the PR silently.
- The PR had no labels at all: invisible on the board, picked up by nothing.
- Issue #156 still said `status:ready`. A READY slice set its issue to
  `status:ready`, the same label that means "ready to start".
- The tick (ADR 0021) only looks at PRs that have a slice record, and does
  nothing at all while the autopilot is off.

Rekalled #211 is in the same state (no labels).

## Decision

1. **A Claude sign-off covers one head.** `claudeGate` reads the head a
   sign-off covers (a verification's `sha=` / `verified_sha`, or a clear
   review's `sha=`). If the PR head has moved past it, the stage reopens in
   the verify phase: `status:claude-review` goes back on, READY is withdrawn,
   and Claude verifies the new commits. The close latch now remembers the
   head it closed at (`closedHead`), so a 3 h timeout still hands the PR to
   the human and holds for that head only. One fix covers both READY paths
   (oc-pr-monitor and the tick), which share `claudeGate`.
2. **A pipeline label pass for PRs without a slice record**
   (`plugins/oc-worktree/pipeline.ts`). Every tick, for each open non-draft
   PR that no record owns (bots and `claude:skip` skipped), it computes the
   stage from the comments and head and sets the labels to match: idempotent,
   it fixes drift rather than reacting to events. It also moves the slice
   issues the PR closes from `status:ready`/`status:in-progress` to
   `status:in-review`.
3. **The pass runs with the autopilot off.** It only edits labels: it wakes
   no worker, starts nothing and posts no comment. Labels are what the Claude
   review and merge gate act on, so a PR never drops out of the pipeline
   because nobody turned the autopilot on after a restart.
4. **A READY slice keeps its issue at `status:in-review`.** `status:ready`
   on an issue only ever means "ready to start".
5. The contract gains the head-drift verification and requires `sha=` on
   verifications (`docs/plan/claude-review-contract.md`).

## Consequences

- Every push after sign-off costs one Claude verification run (small: it
  checks only the new commits). Empty retrigger commits count too; they move
  the head the merge gate checks.
- The Claude review task must handle a `status:claude-review` PR that already
  has a verification for an older head by verifying the delta. The merge gate
  should, when head is not covered, say so (re-add `status:claude-review`)
  instead of skipping silently. Both are Claude-side prompts, outside this repo.
- An orphan PR with `status:changes-requested` has no worker to answer it; the
  label at least shows it on the board.
- Not done: moving an issue back to `status:in-progress` when an orphan PR
  closes unmerged (record slices already go BLOCKED), and reading a merge-gate
  "decision=human" marker (its format is not in this repo).
