# 0043 — Autopilot stays on across restarts

Status: proposed (2026-12-29). Replaces the restart rule in
[0021](0021-scheduled-slice-reconciler.md) ("Opt-in").

## Context

`/autopilot on` stored the server's start time, and any later start counted as
off. That was deliberate: on 10 December the first rebuild started every
`status:ready` issue before the owner had reviewed them. The real protection
against that is that a project is off until it is turned on, which stays.

Since then restarts have only cost time. On 29 December Docker crashed. The
containers now come back by themselves, but every project would have stayed off
until the owner ran `/autopilot on` in each one, so all work would have
stalled. The owner's rule: autopilot is on or off because of a command, not
because something restarted.

## Decision

1. **Only a command changes it.** `/autopilot on` lasts until `/autopilot off`
   (or `/abandon`, which runs it). A project that is off, paused or was never
   turned on stays that way after a restart.
2. **The first tick after a restart picks the work up.** It tells the
   coordinator, and tells each worker that was running to check its worktree
   and carry on. Each worker is told once per restart; a message that fails is
   sent again on the next tick.
3. **Repeated restarts hold it.** If three restarts, each seen by a tick, fall
   within two hours, the autopilot does no slice work until two hours after the
   last one (another restart during the hold extends it), in case the work is what brings the server down. The labels pass
   still runs. The setting stays on: the hold ends by itself, or at once with
   `/autopilot on`. The coordinator session is told and `/autopilot` shows it.
4. **Projects already switched off by the old rule stay off.** Their last tick
   says "off since the server restarted". They need one more `/autopilot on`.

## Consequences

- The setting is in `.git/opencode/autopilot.json` in the main checkout, which
  is on the host, so it survives a container rebuild. opencode-server needs no
  code change.
- A rebuild that loads new config also starts work again within one tick. Run
  `/autopilot off` first to look around before anything starts.
- Three rebuilds within two hours trigger the hold too. `/autopilot on` ends it.
- The hold is announced in OpenCode only. It does not reach the live board.
