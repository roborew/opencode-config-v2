# 0023 — A stage label at every step

Status: proposed (2026-12-10)

## Context

Rekalled PR #209, 10 Dec 2026. The Claude review posted a clear verdict at
22:10 and `status:claude-review` came off. The PR then had no label at all
until the merge gate's next run at :34, and nothing showed who acted next.
ADR 0022 had made this gap deliberate ("sign-off covers the head: none, the
merge gate's turn"). The PR was blank at three other points too:

- while CI, the bot reviews and review threads ran or were being fixed (the
  issue said `status:in-review`, the PR said nothing);
- after a Claude timeout, a `claude:skip` PR, or a repo with no Claude stage:
  the merge gate only takes a PR Claude signed off, so these wait for the
  owner, unlabelled;
- with the autopilot off, PRs that a slice record owns were labelled by no
  one but the in-session monitor.

A `claude:needs-human` put on for one version also stayed after new commits.

Nothing owned a PR's label from start to finish: the monitor, the tick, the
label pass and the merge gate each set some labels at some steps.

## Decision

1. **The opencode ticker owns the stage label.** Every open non-draft PR
   (bots other than Dependabot and Renovate excepted, ADR 0024) carries exactly
   one of these, read off GitHub every tick and swapped in one edit, so the PR
   is never without one. `prmon_watch` adds `status:in-review` to a new PR as
   soon as `/ship` opens it, so it is not blank until the next tick:

   | Stage | Label |
   |---|---|
   | CI, bot reviews or review threads running or being fixed | `status:in-review` |
   | Conflicts with main | `status:conflict` |
   | Waiting for the Claude review, or Claude's check of new commits | `status:claude-review` |
   | opencode answering the Claude review | `status:changes-requested` |
   | Claude signed off this version; the merge gate decides at :34 | `status:merge-gate` |
   | The owner acts | `claude:needs-human` |

   Each label carries a plain-English description on GitHub (created or
   updated with `gh label create --force`), so the stage reads off the PR
   for a person and for a sitrep alike.
2. **The ticker labels; it never decides.** For a PR Claude signed off (a
   clear review, or an all-verified verification, at the head), the Claude
   merge gate is the only decider: it merges, or swaps `status:merge-gate`
   for `claude:needs-human` and posts its `decision=human` comment. The
   ticker reads that comment and keeps the label. Items Claude marks `human`
   go through the merge gate too (its hard gate 4).
3. **`claude:needs-human` from the ticker only where no decider exists:** a
   repo without a Claude stage, `claude:skip`, a Claude timeout, or a
   verification that left items open (the merge gate only takes
   all-verified). By the review contract these go to the owner anyway.
4. **A hand-off covers one version.** When the head moves past the version
   the merge gate handed over (or Claude's open-items verification covered),
   the ticker takes `claude:needs-human` off and the PR goes back to
   `status:claude-review`. A `claude:needs-human` with no hand-off on record
   is the owner's own hold and stays beside the stage label.
5. **One owner, one function.** `planPipeline` (`plugins/oc-worktree/pipeline.ts`)
   computes the stage. The slice tick runs it for slice PRs while the
   autopilot is on (with the slice's Claude memory, so timeouts count); the
   label pass runs it for every other PR, and for slice PRs too while the
   autopilot is off. The in-session monitor still adds `status:claude-review`
   but no longer removes it: the tick swaps it for the next label.

## Owner sign-off: `owner:approved`

When the owner has answered what a PR was handed to him for (the `human`
items, the merge gate's reasons) but the PR still needs work (Rekalled #211,
10 Dec 2026: answered, then a conflict with main to fix), he, or whoever
records his answers on the PR, adds `owner:approved` with a comment saying
what he signed off. It means "these questions are settled", not "merge
whatever comes next":

- The rework moves the head, so the ticker takes off the old
  `claude:needs-human` and the PR goes back to `status:claude-review`.
- The Claude review task checks only the new commits (a head-drift
  verification, no new full review), then the PR moves to
  `status:merge-gate`.
- The merge gate treats the items and sensitive areas the owner signed off as
  settled. It merges when every other gate passes, and hands the PR back only
  for something new: a failing check or thread, a low score, a new `human`
  item, a regression, or new commits that touch a sensitive area the owner
  did not see.

The ticker and the merge gate only read `owner:approved`; only the owner's
decision puts it on. `claude:rereview` still asks for a fresh full review.

## A rate-limited CodeRabbit is waited for, then asked again

Superseded by [0032](0032-one-shared-coderabbit-queue.md): a shared queue is
now the only thing that asks CodeRabbit, and a queued PR is never given up on.

On 10 Dec 2026 CodeRabbit's free tier ran out several times an evening. Its
answer, "Review limit reached… next review available in N minutes", is an
edit to its summary comment, not a review, so the monitor ignored it: it asked
once, waited an hour from the PR opening, then carried on without CodeRabbit
even when the limit lifted minutes later. Nothing ever asked again.

Now a thread reviewer's rate-limit notice that is newer than its last review
(`limitNotice` in `plugins/oc-pr-monitor/lib.ts`) means the review it owes is
held back, not refused:

- The PR stays `status:in-review`, and the tick's reason says
  "CodeRabbit (rate-limited until HH:MM UTC)".
- The usual timeout is replaced by the time the notice gives. Once it passes,
  the reviewer is asked again (its `request` comment), once per notice: the
  monitor asks for its slice, the tick asks when the monitor is down, and the
  label pass asks for a PR no record owns. Whether it was asked is read back
  from the comments, so no memory is needed. If the bot is still limited it
  edits its notice again, and the next ask waits for that time.
- A notice after an earlier review means the new commits wait for that
  review too.
- It is given up on `timeout_hours` (default 1 hour) after the limit lifted with no review, or
  `rate_limit_max_hours` (default 6) after the PR opened or its last review,
  with a note on READY; Kilo and Claude still review.

## The Claude stage is optional

The Claude review, its check of fixes and the merge gate are an optional
add-on to this config, not part of the base flow: a setup with basic models
alone has no Claude stage and works the same way. Without it a PR goes
`status:in-review` (or `status:conflict`) → `claude:needs-human`, and the
owner reviews and merges, as the base flow always had it.

The recommended, more robust setup adds two scheduled Claude tasks that act
on these labels (the owner's own setup, 10 Dec 2026):

- **Claude review** (hourly at :04): picks up PRs labelled
  `status:claude-review`, posts one adversarial review per PR and one check
  of opencode's fixes, in the format of `docs/plan/claude-review-contract.md`.
  It changes no labels.
- **Claude merge gate** (hourly at :34): for each PR Claude signed off at its
  head (`status:merge-gate`), merges it when every hard gate passes, or posts
  its `decision=human` comment and swaps `status:merge-gate` for
  `claude:needs-human`.

`claude:needs-human` keeps its name for compatibility with those tasks and
the Live Board, but it means "waiting on the owner" whether or not a Claude
stage is set up.

## Consequences

- After Claude answers, `status:claude-review` can stay up to one tick (10
  minutes) before the tick swaps it. The review task ignores a stale label
  (it never reviews the same state twice) and the merge gate runs half an
  hour later.
- The Claude merge gate task must remove `status:merge-gate` when it adds
  `claude:needs-human` (a prompt change outside this repo).
- A `claude:needs-human` the owner adds by hand is kept until he removes it, as long as no hand-off for an older version is on record (a merge gate `decision=human`, an open-items verification, or a Claude timeout): new commits clear that one. Use
  `claude:no-automerge` to stop the merge gate from merging.
- Bot PRs (Dependabot) were not labelled here. ADR 0024 brings Dependabot
  and Renovate PRs into the pipeline, Claude review included.
