# 0036 — The owner's feedback on a PR is always work for opencode

Status: proposed (2026-12-19). Extends [0021](0021-scheduled-slice-reconciler.md)
and [0030](0030-owner-decisions-go-to-the-board.md).

## Context

On fatebox #227 (18 Dec) the owner answered three Claude review questions in
PR comments: `Owner decision (Robin, 18 Dec 2026) on C13: A, plus a label
change … show the label "Surprise me"`, and so on. The other fixes were built;
the "Surprise me" label was not. Claude's verification then found it missing
and the merge gate handed the PR back to the owner.

Nothing in opencode read those comments. The owner gives feedback on a PR in
three ways, and only one reached the worker:

- inline review comments become review threads, which the monitor and the
  tick send to the worker (ADR 0021);
- an answer to a Claude review `human` item is a PR conversation comment,
  read only by the merge gate, which can merge or hand back but never change
  code;
- a change request in a conversation comment was read by nothing.

ADR 0030 only covers BLOCKED slices: their questions are `question` issues
the tick reads. Review `human` items never become issues.

Two designs were weighed. Opening a `question` issue for every unanswered
`human` item and waking the worker when it closes would reuse ADR 0030, but
adds an issue per question, waits for the hourly decision recorder, and still
misses feedback that is not an answer to a review item. Reading the owner's PR
comments directly covers both, with no new issue and no hourly wait.

## Decision

1. **Owner feedback** is a PR conversation comment by an owner login that
   starts with `Owner decision` or `Owner feedback` and has no automation
   marker (`<!--`). Every automated comment is posted from the owner's own
   account, so the opening words, not the author, tell them apart.
   `Owner sign-off` (an approval) is not feedback.
2. The owner logins are `review.owners` in the repo's AGENTS.md front matter;
   when unset, the `claude-contract` reviewer's `authors`. They are read from
   the main checkout, never the slice's worktree, so a PR cannot choose whose
   comments direct its worker. RoborewDev's repos need no change: their
   Claude authors are the owner.
3. On every pass the slice tick sends the unanswered owner feedback to the
   worker (on a new session if the old one is gone), whatever stage the PR is
   at. It is never a review round, and a new or edited comment is a new send.
4. The worker carries it out in the same PR, pushes, and posts one PR comment
   saying what it changed or why nothing was needed, ending with
   `<!-- oc-owner-feedback v1 answered=<createdAt>@<updatedAt>,… -->`, naming the revision of each comment it was sent. Until that answer
   covers every owner comment, the PR is not READY (tick and monitor) and its
   stage label is `status:changes-requested`, so the merge gate does not take
   it. An answer only counts from an owner login or the PR's own login, and an
   owner comment edited after the revision that was answered counts again.
5. Feedback counts from the first tick that sees a slice
   (`ownerFeedbackSince`), so comments from before this change are not
   replayed.

## Consequences

- Answers on the live board ("Owner decision … on C<n>") and hand-written
  `Owner feedback:` comments both reach the worker within one tick, and the
  answer comment shows the owner that they did.
- The merge gate still reads owner decisions as before. It can no longer merge
  a PR while a change the owner asked for is with the worker.
- An approval written as `Owner decision … approved to merge` also goes to the
  worker, which answers that nothing was needed; the PR returns to READY after
  one tick.
- Hand-added `claude:rereview` to pass a decision back (the 18 Dec workaround
  on #227) is no longer needed.
- PRs without a slice record (dependency updates) are not covered: no worker
  owns them.
