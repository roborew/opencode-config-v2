---
description: Cleanup — list what finished work left behind (sessions, worktrees, sandboxes), then remove it once you confirm
agent: build
---

@oc-worktree

Arguments: $ARGUMENTS

Run from the main checkout. This is a utility, not a delivery phase.

1. Call `slice_cleanup` without `apply` (pass `olderThanDays` if the arguments give a number of days). It changes nothing.
2. Show the user the report as it came back, shortened only where a list is very long. Say plainly what will be removed, and what is kept and why.
3. Ask the user to confirm in a normal message (the `question` tool is denied in Build), then stop and wait for the reply. Accept only a clear yes.
4. On a yes, call `slice_cleanup` with `apply: true` and the same `olderThanDays`, then show the result, including anything that failed or was skipped.

Never call `apply: true` without that confirmation in this session. Never remove anything by other means — no raw `docker`, `git worktree` or session deletes. What the report keeps (uncommitted or unpushed work, open PRs, running sessions) stays.
