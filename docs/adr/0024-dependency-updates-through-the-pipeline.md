# 0024 — Dependency updates go through the pipeline

Status: proposed (2026-12-11)

## Context

ADR 0023 gives every open PR a stage label, but left bot PRs out: Dependabot's
version bumps sat with no label, no Claude review and nobody fixing them. The
owner's call (11 Dec 2026): a bump should be picked up and checked like any
other change. When it breaks something, opencode fixes it, as the owner would
otherwise ask it to; Claude's review and the merge gate apply the usual
safeguards, so a major or risky bump still ends with the owner.

A new PR was also blank until the next tick (up to 10 minutes) after opencode
opened it.

## Decision

1. **A new PR is labelled at once.** `prmon_watch`, which `/ship` calls right
   after `gh pr create`, adds `status:in-review` to a PR with no stage label.
   The tick owns the label from then on (ADR 0023).
2. **Dependency-bot PRs are in the pipeline.** PRs by Dependabot or Renovate
   (`dependencyBot` in `plugins/oc-worktree/pipeline.ts`) get the stage label
   pass like any PR: `status:in-review` while CI and the bot reviews run, then
   `status:claude-review`, the merge gate, or the owner. Other bots (release
   tooling and the like) stay out.
3. **opencode takes a broken one over in a slice.** When a dependency-bot PR
   needs work (a failing check, review threads left open once the reviewers
   are done, or Claude asking for changes), the label pass opens one slice
   issue for it, labelled `slice`, `status:ready` and `dependencies`, with the
   marker `<!-- oc-adopt v1 pr=<n> -->`, and comments on the PR. The issue
   tells the worker to merge the bot's branch into its own slice branch, fix
   what broke, answer the review items, and open a slice PR that
   `Supersedes #<n>`. From there it is an ordinary slice: the autopilot starts
   it when a slot is free, and its PR goes through every gate.
   - opencode never pushes to the bot's branch and never closes its PR: the
     bot closes it once main has the update.
   - The bot's PR shows `status:changes-requested` ("opencode is fixing this
     dependency update in #<issue>") until then.
   - A PR is taken over once: the issue list (any state, label
     `dependencies`) is the record. If it cannot be read, nothing is taken
     over that tick.
   - A conflict is not taken over: the bot rebases its own branch.
   - A PR the owner labels `claude:skip` goes to him, as before.

## Consequences

- The merge gate's hard gate 6 treats dependency changes as sensitive, so
  every dependency PR, passing or fixed, is handed to the owner until that
  gate is relaxed for small bumps (a prompt change outside this repo).
- A take-over costs a slice slot and a full build. Dispatch only runs with the
  autopilot on; with it off, the take-over issue waits at `status:ready`.
- Claude reviews dependency PRs, which costs one review per bump.
