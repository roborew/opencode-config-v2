# 0042 — Workers never wait for a command approval

Status: proposed (2026-12-28). Amends the Build permissions in
[blueprint.md](../plan/blueprint.md) §4.2.

## Context

Build's shell rule was `*` ask with a short allow list. `grep`, `sed`, `cat`
and `git branch` were not on it, so a worker stopped at one of its first
commands until an OpenCode app approved it. While an app was connected that
took seconds. From 26 to 28 December 2026 nobody was: 29 commands were held
for more than 15 minutes, some for a day, across 15 slices in three projects.
The stall checker then reported working slices as stuck.

## Decision

1. **Build allows every shell command it does not refuse.** `*` is allow and no
   Build shell rule is "ask".
2. **The refusals stay, and cover more spellings:** docker, the sandbox,
   deploys, secret import, hard resets, force-pushes in any position, and
   pushes to main (`HEAD:main` too).
3. **New refusals:** `sudo`, `ssh`, and `gh auth`, `secret`, `repo`, `release`
   and `workflow run`. No worker needs them. A refused command fails at once,
   so the worker can carry on.
4. **Plan keeps "ask".** The owner is in that chat.

## Consequences

- Workers keep going with no app connected.
- A refusal matches text, so it guards against mistakes, not a determined
  bypass. GitHub's rules on `main` (required checks, no force-push, no
  deletion) are the real protection there.
- Rejected: a longer allow list. One missed command stalls a slice again.
