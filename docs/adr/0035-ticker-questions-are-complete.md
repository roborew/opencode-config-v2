# 0035 — Questions the tick opens are complete, and CI outages are not review rounds

Status: proposed (2026-12-17). Amends [0030](0030-owner-decisions-go-to-the-board.md).

## Context

Blocshed #169 reached the owner's board as "Decision needed on #152: How should
this slice continue?" with no options and no recommendation. Slice #152 had hit
the 5-round review cap and nobody called `slice_ask_owner`, so after the grace
period the tick opened the question from the bare block, and `slice_ask_owner`'s
checks never ran.

Most of those five rounds were CI jobs that never started (the runner outage on
15 Dec), not review churn. The tick and the PR monitor counted each one.

## Decision

1. A question the tick opens itself is built from the block and the PR's newest
   Claude review. It always has two options and a recommendation, so the board
   shows a guide:
   - a round-cap block asks "carry on with the open items, or re-plan?", with
     the review's required, recommended and owner items listed in the context;
   - any other block offers "carry on as the worker proposes" or "stop and
     re-plan", with the worker's note in the context.

   Every owner item of the review is listed; the limit of eight applies only
   to the others. Choosing "stop and re-plan" (by its label or its letter in
   the guide) does not resume the worker: the coordinator is told to run
   `slice_abandon` from the main checkout, which closes the PR and puts the
   issue back in the backlog.

   The review summary says how current it is: a verification that closed the
   review, items a later check found still open, or a review of an older
   commit than the head. The options are also listed in the issue body, and
   the tick saves the decision only once the board's guide comment is posted.
2. CI feedback where every failed run on the head failed only because its jobs
   never started (no runner, billing, spending limit), with no open review
   threads, still wakes the worker but is not counted as a review round, in the
   tick and in the PR monitor. Anything that can't be read counts as a round,
   and so does a head with more runs than one pass inspects, or a failing
   check (or commit status) that is not one of the jobs that never started. A free wake that
   fails to send is classified again on retry, so a real failure since then is
   charged.

## Consequences

- The owner can answer every decision from the board without opening the PR.
- An outage no longer pushes a slice to the round cap. A transient failure in a
  job that did start (for example the board-sync GraphQL error on 17 Dec) still
  counts.
