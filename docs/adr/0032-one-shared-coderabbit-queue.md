# 0032 — One shared CodeRabbit queue

Status: proposed (2026-12-17). Supersedes the section "A rate-limited
CodeRabbit is waited for, then asked again" of
[0023](0023-a-stage-label-at-every-step.md).

## Context

On RoborewDev/myceliatree PR #291 (the grouped dependency update for #289),
`@coderabbitai review` was posted 9 times on 15 Dec between 10:35 and 14:38
UTC, mostly in pairs with the same timestamp, until the 6-hour give-up. Two
bugs in the ADR 0023 retry caused it:

1. **The retry re-armed itself.** `limitNotice` dated a notice by its
   `updatedAt`. CodeRabbit edits its summary comment in place every time it
   answers "still limited", so every ask produced what looked like a new
   notice, a new request key (`name@<at>`), and `requestedSince(limit.at)`
   was false again: it asked roughly every hour.
2. **Three things could post the ask:** the monitor's `postRequest`, the
   tick's `request` decision (when the monitor was down) and the label pass
   (PRs with no slice record). Two of them raced, and each posted before it
   could see the other's comment.

Per-PR retries also do not scale: CodeRabbit's limit covers the whole
account, so when it lifts every waiting PR in every repo asks at once and
burns the next window on bounces.

## Decision

One queue for CodeRabbit asks, shared by every repo on the machine, is the
only thing that ever posts `@coderabbitai review` (`plugins/shared/coderabbit-queue.ts`).

- **Normal pushes: nobody asks.** CodeRabbit reviews on PR open and push
  through each repo's `.coderabbit.yaml`. The first ask
  (`request_after_minutes`), the per-PR re-ask after a notice, and every
  direct post from the monitor, the tick and the label pass are gone.
- **Joining.** A PR joins, and gets the overlay label `coderabbit:queued`,
  when CodeRabbit's rate-limit notice is newer than its last review on the
  PR, or when nothing at all came from CodeRabbit (no review, no comment or
  edit) within `timeout_hours` of the PR opening or its head last moving. It
  joins once: repeat edits of the same notice do not re-queue it or move it,
  and it keeps its place across pushes, since the ask reviews whatever the
  head is then.
- **The file.** `$XDG_DATA_HOME/opencode/coderabbit-queue.json` (override:
  `OC_CODERABBIT_QUEUE`), changed only under its lock file with the slice
  records' locking. It holds `entries` (oldest first: `repo`, `pr`,
  `queuedAt`, and the repo's `request` text to post), `inFlight` (`repo`,
  `pr`, `askedAt`, or null), `notBefore` (the latest "available in N
  minutes" from any notice on any repo) and each open PR's head with the
  earliest it can have moved there (when the previous head was last seen),
  so a review CodeRabbit posted before the tick saw the new head still
  counts. An entry also keeps the time it joined, so a review that lands
  after its ask timed out still ends it.
- **One asker.** Each project's slice tick observes its own open PRs during
  its label pass, then, under the lock, syncs that repo's entries and drains
  one step:
  - a review on the PR in flight after the ask clears `inFlight`, the entry
    and the label (the same for a queued PR CodeRabbit reviewed on its own);
  - a newer notice on the PR in flight sets `notBefore` from it, clears
    `inFlight` and puts the PR first in line;
  - no answer within `queue_ask_timeout_minutes` (default 15) clears
    `inFlight` and sends the PR to the back, so one stuck PR cannot block the
    rest; it is not asked again for an hour;
  - with nothing in flight and `now >= notBefore`, the oldest entry is asked
    and the claim (`inFlight`, timed from the post) and the post both happen
    under the lock, so no other drain can expire or replace it meanwhile; a
    failed post leaves no claim. At most one ask per tick across all repos, and never while
    a limit is in force: CodeRabbit's own notice says when it is free, so
    there is no probing.
- **Hold, don't give up.** A queued PR stays `status:in-review` and does not
  go on to the Claude review or `status:merge-gate` until CodeRabbit has
  reviewed it. `rate_limit_max_hours` and the "stayed rate-limited" and "did
  not review within 1 h of its rate limit lifting" notes are gone for queue
  reviewers. The wait reason reads "coderabbit (queued, position 3, next ask
  after 19:40 UTC)". The review CodeRabbit eventually posts flows into
  opencode like any other; a fix push triggers its auto-review again, and the
  PR only re-queues if that one is bounced too.
- **Recovery.** If the file is missing or unreadable (an unreadable one is
  moved aside), each repo's next tick puts its open PRs carrying
  `coderabbit:queued` back in line, ordered by when the label was added.
  That resets the queue; it releases no PR: a hold ends only with a
  CodeRabbit review.
- **Lean.** No backfill or migration: open PRs pick the behaviour up on the
  next tick, and an old `request_after_minutes` key is ignored.

Only the first thread reviewer with a `request` is the queue's. Any other
reviewer (Kilo, or a second one with a `request`, whose text is never posted)
keeps the plain wait: its
timeout, or its notice's time plus its timeout, then a note on READY.

## Consequences

- One ask at a time for the whole account: a limit window is spent on one
  review instead of a burst of bounces.
- A PR CodeRabbit never reviews is held, not let through, and `claude:skip`
  does not release it. The owner can post the ask by hand; the review it
  brings ends the hold (`docs/runbook.md`).
- The queue depends on the tick: with the slice scheduler stopped nothing
  asks. The label pass runs every tick even with the autopilot off, so the
  queue keeps draining.
- A CodeRabbit that posted something but no review (say "Review skipped")
  within `timeout_hours` is still given up on, with a note, as before.
