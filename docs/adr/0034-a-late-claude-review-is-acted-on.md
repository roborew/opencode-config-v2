# 0034 — A Claude review that arrives after the timeout is acted on

Status: proposed (2026-12-17). Amends [0018](0018-claude-review-gate.md) (the 3 h timeout) and
[0023](0023-a-stage-label-at-every-step.md) (owner holds).

## Context

Blocshed #161 waited more than 3 hours for its Claude review on 15 Dec, so the
timeout handed it to the owner with `claude:needs-human`. The review arrived on
17 Dec (72%, one required and two recommended items) for the same head. The
stage stayed closed: only new commits or `claude:rereview` reopened it. The
review was ignored, nothing woke the worker, and the tick put
`claude:needs-human` back every time the owner took it off.

The timeout exists so a missed Claude run never blocks the owner. It was never
meant to decide that a review which does arrive is not needed.

## Decision

1. When the stage was closed by a timeout (its note says "not received
   within"), a Claude review or verification posted after the close reopens it,
   the same way `claude:rereview` does. A late review wakes the worker with
   its items; a late verification of the head that timed out is read for its
   result (open items go to the owner, as always). A verification of an older
   head does not reopen it. A close backed by a
   Claude comment (a verification, a clear review) still needs new commits or
   `claude:rereview`, as before.
2. The tick records when it reopened a timed-out stage (`handoffClearedAt` in
   the slice's Claude memory, also written by the PR monitor when it reopens
   first). A `claude:needs-human` added before then was the timeout's hand-off
   and comes off; one added after, or one whose label event can't be read, is
   the owner's hold and stays.

## Consequences

- The owner no longer gets PRs whose Claude review is waiting to be fixed. Late
  reviews start a fresh round budget, like any new review.
- Owner holds are told apart from timeout hand-offs by when the label was
  added, read from the PR's last 50 label events.
