---
description: Autopilot — show, run, pause or resume the scheduled slice tick for this project
agent: build
---

@oc-worktree

Arguments: $ARGUMENTS

Run from the main checkout. This is a utility, not a delivery phase (ADR 0021).

The slice tick runs every 10 minutes on the server (the `slice-scheduler` service). It tears down merged slices, sends Claude review items, merge conflicts and missed CI to their workers, announces READY, starts `status:ready` issues into free slots, and comments on stuck slices.

- No argument or `status`: call `slice_tick` with `action: "status"` and show the result as it came back.
- `run`: call `slice_tick` with `action: "run"` once and show what it did.
- `pause` or `resume`: call `slice_tick` with that action and show the result.

Never run the tick in a loop yourself; the scheduler does that. Never merge.
