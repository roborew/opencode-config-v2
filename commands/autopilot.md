---
description: Autopilot — show, run, or turn on/off the scheduled slice tick for this project
agent: build
---

@oc-worktree

Arguments: $ARGUMENTS

Run from the main checkout. This is a utility, not a delivery phase (ADR 0021).

The slice tick runs every 10 minutes on the server (the `slice-scheduler` service). It tears down merged slices, sends Claude review items, merge conflicts and missed CI to their workers, announces READY, starts `status:ready` issues into free slots, and comments on stuck slices.

- No argument or `status`: call `slice_tick` with `action: "status"` and show the result as it came back.
- `run`: call `slice_tick` with `action: "run"` once and show what it did.
- `on` (or `resume`): call `slice_tick` with `action: "on"` and show the result. This session becomes the coordinator the tick reports to.
- `off` (or `pause`): call `slice_tick` with `action: "off"` and show the result.

The autopilot is OFF by default: it only runs once the user turns it on with `/autopilot on`. It then stays on, also after a server restart or rebuild, until `/autopilot off` (ADR 0043). If the server restarts 3 times within 2 hours it holds until 2 hours after the last restart; `on` ends the hold at once. Never turn it on unless the user asked in this session.

Never run the tick in a loop yourself; the scheduler does that. Never merge.
