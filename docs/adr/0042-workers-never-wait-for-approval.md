# 0042 — Workers never wait for a command approval

Status: proposed (2026-12-28). Amends the Build permissions in
[blueprint.md](../plan/blueprint.md) §4.2.

## Context

Build's shell rule was `*` ask with a short allow list. `grep`, `sed`, `cat`
and `git branch` were not on it, so a worker stopped at one of its first
commands until an OpenCode app approved it. The desktop app did that by itself
("Auto-accept permissions"), so nobody saw a prompt, and it stopped whenever
the Mac slept. From 26 to 28 December 2026 that was most of the time: 29 commands were held
for more than 15 minutes, some for a day, across 15 slices in three projects.
The stall checker then reported working slices as stuck.

## Decision

1. **A command runs or is refused; it is never held.** Build's shell `*` is
   allow and no Build shell rule is "ask".
2. **What is refused:**
   - Docker and the sandbox by hand, `sudo`, `ssh` and the like;
   - deploys, secret imports and publishing a package;
   - force-pushes, pushes to main, deleting remote branches, hard resets;
   - merging or approving a PR, and changing GitHub credentials, secrets,
     releases, workflows or repository settings;
   - reading `.env` files or printing the environment;
   - running tests or type checks outside the sandbox, where project code would
     run next to the server's secrets;
   - deleting the checkout, the worktree, the home directory or `.git`.
3. **The refusal reads the whole command.** `command-guard.ts` runs in the
   `execute.before` hook that already guards the main checkout, so
   `git -C dir push -uf` and `bash -c "docker …"` are caught too. The config
   keeps the plain spellings as a second layer. The guard covers every session
   in the project, Plan included.
4. **A person is asked through the board, not a pop-up.** The refusal tells the
   worker to find another way, or to call `slice_block` with the reason; the
   coordinator then asks the owner (ADR 0030). The other slices carry on.
5. **Plan keeps "ask"** for the rest. The owner is in that chat.

## Consequences

- Workers keep going with no app connected.
- This catches mistakes, not a determined bypass: a script can still do what
  the container can. The Docker socket and the secrets in the container's
  environment are the real exposure, and only the server setup can remove them.
  GitHub's rules on `main` protect that branch.
- Rejected: a longer allow list. One missed command stalls a slice again.
