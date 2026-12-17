# 0030 — Owner decisions go to the board, never a pop-up

Status: proposed (2026-12-17). Extends [0021](0021-scheduled-slice-reconciler.md)
and [0023](0023-a-stage-label-at-every-step.md).

## Context

Workers cannot open a question form, but the Build coordinator could. A
READY or BLOCKED notice woke it, and it sometimes turned the notice into a form:
"Do you approve #284 despite the gate-6 sensitive areas?" The form had no
context, lived in one session and left nothing on GitHub. The merge gate had
already put the same three points, explained, on that PR and on the board.

Slices blocked before their PR was ready had the opposite problem. The reason
went to an issue comment and the coordinator session, and the owner's board
reads neither. Rekalled #262 was blocked after five review rounds on 15 Dec and
never appeared there.

The board already lists open issues labelled `question`, and the decision
recorder already records an answer on one and closes it.

## Decision

1. The `question` tool is denied for the `build` agent. `/abandon` and
   `/cleanup` confirm in chat. Plan keeps the tool for its interviews.
2. `slice_ask_owner` opens a `question` issue for a BLOCKED slice: context, 2 to
   4 options with consequences, and a recommendation. It refuses thin context.
3. If a slice has been BLOCKED for 30 minutes with nobody asking, the slice tick
   opens the issue from the recorded reason, with standard options and the
   newest Claude review (ADR 0035). `infra` blocks are left out: they
   clear on their own.
4. While a decision is open the PR carries `claude:no-automerge`, so the merge
   gate leaves it alone. The label comes off only if the tick put it on.
5. Once the issue is closed, the tick passes the owner's `Decision:` comment to
   the worker and resets the slice's review rounds. The PR then goes through
   Claude review and the merge gate as usual.
6. Plan raises an owner question that blocks a planned slice as a `question`
   issue too, and lists it in "Blocked by" as a plain `- #N`. The board shows it
   and the tick unblocks the slice when it closes. Free text such as "#112 item
   7" was seen by neither.
7. Notices to the coordinator say they are status only. PR approval stays with
   the merge gate and the board.

## Consequences

- One place for decisions. The recorder runs hourly, so an answer can take up to
  an hour to reach the worker.
- The tick does this work, so autopilot must be on.
- A PR held by a decision can still get a Claude review; only merging is held.
- A `question` issue is an exception to "the backlog holds only epics and
  slices". It closes as soon as it is answered.
