# 0038 — Delivery closes the slice: QA lives on Trello, and the tick closes merged slices

Status: proposed (2026-12-20). Amends [0021](0021-scheduled-slice-reconciler.md).

## Context

On 20 Dec four merged slices were still open: fatebox #196, #199 and #200
(PRs #213, #215, #214) and blocshed #152 (PR #160). The owner had answered
review questions with "merge, record the staging evidence on the issue and
keep it open until then", so the PRs said `Part of #N` and GitHub never
closed the issues. Nothing owns recording that evidence, so the issues sat
open, and the slices that depend on them (fatebox #201, blocshed #155) could
not start.

Closing a merged slice was also left to the central coordinator (gateway
steps 1 and 4), which only runs when the owner sends `/build`; the tick's
merge notice tells it "Status only: report it in a line and go idle". So a
slice whose `Closes #N` did not fire stayed open with nothing to close it.

## Decision

1. **Delivery closes the slice (owner's rule, 20 Dec 2026).** A slice is done
   when its PR merges. Manual QA and staging evidence become a human task on
   the repo's Trello QA card, linked to the issue; they never hold the issue
   open or block other slices, and anything QA finds becomes a new issue. PR
   bodies always say `Closes #<slice>`; `Part of` is only for the epic.
2. **The tick closes merged slices itself.** After it tears down a merged
   slice, it closes the slice issue if it is still open (commenting that QA is
   on the Trello card), removes its `status:*` labels, and closes the epic
   named by `Part of #E` once no sub-issue under it is open. It never closes a
   parent that is not labelled `epic`, and leaves an epic open when its
   sub-issues can't be read. A failed closure is kept as owed and retried on
   later ticks.
3. The coordinator's steps 1 and 4 stay as a backstop for slices merged while
   autopilot was off; the merge notice stays "status only".

The Claude merge gate and review stage (scheduled tasks outside this repo)
follow the same rule: the gate puts the evidence on the QA card and closes the
slice issue at merge, and the review never offers "keep the issue open".

## Consequences

- A slice that depends on another starts as soon as that one merges.
- Evidence the owner wants lives in one place, the Trello QA list.
- An epic closes automatically when its last slice merges, so the board's
  roadmap view stays current.
