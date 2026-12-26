# 0040 — Dependencies are between tickets, never between PRs

Status: proposed (2026-12-22). Amends [0021](0021-scheduled-slice-reconciler.md),
[0029](0029-plan-holds-slices-that-overlap-in-flight-work.md) and
[0038](0038-delivery-closes-the-slice.md).

## Context

"Blocked by" accepted issues and PRs alike. Follow-up issues opened by the
Claude review and merge gate named the PR they came from, and on 22 Dec
myceliatree #293 stalled because it was blocked by merged PR #283: the tick
counted a merged PR as done and `slice_start` did not. PR 59 made both accept
it, which fixed the stall but kept two kinds of dependency.

The owner's rule (22 Dec 2026): a PR is only the code change. The ticket is
the source of truth and owns its PR; a PR waits for another ticket's work to
finish, never for another PR.

## Decision

1. **A blocker is a ticket.** A PR named as one is read as the ticket that
   owns it: its `slice/<n>-` branch's, else the ones its body closes. It is
   done when those tickets are closed, whatever the PR's own state. A PR no
   ticket owns is done when it merges, so no existing ticket gets stuck.
2. **It is flagged, not silent.** Each tick reports it, and comments once on
   the issue asking for the ticket. `slice_create` refuses a PR and names the
   ticket to list. Naming both the ticket and its PR is fine.
3. **A blocked ticket waits to start,** as before.
4. **Its PR waits to merge.** A PR that could merge stays `status:in-review`
   while a ticket blocking its own ticket is open (a blocker added or reopened
   after the start), so it reaches neither the merge gate nor
   `claude:needs-human`. The READY notice, which reports that CI and reviews
   passed, still goes out. A ticket the same PR closes does not hold it. When the blockers can't be read
   the labels stay as they are. This is a label, not a branch rule: the owner
   can still merge by hand.
5. **A merged PR closes its ticket.** `Closes #N` and teardown (ADR 0038)
   cover most. The tick now also closes an open `slice` issue whose
   `slice/<n>-` PR merged when no slice record is left, unless it was reopened
   after the merge or has another PR open.

The Claude merge gate and review stage (scheduled tasks outside this repo)
name tickets in follow-up issues and check the same hold before merging.

## Consequences

- One question decides both start and merge: are the blocking tickets closed?
- A ticket left open after its PR merged now holds what it blocks, so point 5
  matters.
- Starting a blocked ticket early and holding only its merge would be faster,
  at the cost of building on code that is not on main yet. Not done; the merge
  hold is in place if the owner wants it.
