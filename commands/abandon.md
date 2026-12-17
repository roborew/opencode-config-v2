---
description: Abandon — stop and remove started slices you do not want (for example to re-size them), after you confirm
agent: build
---

@oc-worktree

Arguments: $ARGUMENTS

Run from the main checkout. This is a utility, not a delivery phase.

A delivered slice (PR merged, or issue closed with nothing on its branch beyond main) is not abandoned: `slice_finish` cleans it up without asking. Use `/abandon` only for work that was not delivered.

The arguments name issue numbers (`#12 #14`) or `all`. With no arguments, ask which slices in a normal message and wait for the reply.

1. Unless autopilot is already off, call `slice_tick` with `action: "off"` first, so the scheduler does not start the same issues again while you work. Say that you turned it off and that `/autopilot on` turns it back on.
2. Call `slice_abandon` with the issues (or `all: true`) and without `confirm`. It changes nothing.
3. Show the user the report as it came back. Say plainly that any uncommitted or unpushed work it lists is lost, and that open PRs are closed.
4. Ask the user to confirm in a normal message (the `question` tool is denied in Build), then stop and wait for the reply. Accept only a clear yes.
5. On a yes, call `slice_abandon` again with the same issues and `confirm: true`, then show the result, including anything that failed.

Never call `confirm: true` without that confirmation in this session. Never remove anything by other means — no raw `docker`, `git worktree`, `gh pr close` or session deletes. The issues go back to the backlog (no status label; planning labels stay). Do not resume autopilot yourself: the user does that once the issues are re-sized and marked `status:ready` again.
