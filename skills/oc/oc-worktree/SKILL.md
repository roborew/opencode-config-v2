---
name: oc-worktree
description: Central slice coordination — start/status/sync/finish worktrees, route user feedback to an existing worker with slice_message, let a worker report BLOCKED with slice_block, surface worker questions answered by slice_resume, and never let a slice worktree wait on the human.
---

# oc-worktree — slice worktrees

One slice = one issue = one worktree off `origin/main` on branch
`slice/<N>-<slug>`, with its own OpenCode session already running `/build #N`.

## Tools

- `slice_start({ issue })` — refuses when the issue has open blockers or no
  parallel slot is free (max 3). Creates the worktree through the plugin's own
  worktree strategy, copies `.env*` files for convenience (paths only,
  never values; tests never depend on them), saves the slice record, creates
  the session titled `#N <title>` with the user-facing `question` tool denied
  on that session, and submits `/build #N` in it. Replaces `status:ready` with
  `status:in-progress`. If a slice record already exists, returns that active
  slice instead of creating a duplicate worker.
- `slice_status()` — every active slice as `{issue, branch, sessionID, state,
  prURL?}` with state `building | in-review | claude-review | ready | blocked`, including a
  BLOCKED slice's retained reason and question. Also re-asserts the
  `question` deny on legacy worker sessions.
- `slice_message({ issue, text })` — from the central build session, sends
  The user's pre-merge review/testing feedback to the slice's existing `sessionID`.
  Verifies the PR is still OPEN; MERGED/CLOSED feedback needs a new slice. The
  worker fixes the same worktree, branch and PR, then restarts `prmon_watch`.
  Marks the slice `building` again.
- `slice_resume({ issue, answer? })` — from the central build session, resumes
  a BLOCKED slice in its existing worker and worktree after the blocker is
  resolved. When the worker asked a question, pass the coordinator's `answer`:
  it is delivered as the prompt that wakes the same session — a generic
  "blocker resolved" prompt is not enough, and a replan can be phrased as the
  answer. With `answer` on a building/in-review slice it also settles a worker
  stuck on a user-facing question form: the pending form is cancelled and the
  answer is delivered to that same session.
- `slice_block({ issue, reason, question? })` — from that slice's own worktree
  only, marks it `blocked`, retains the reason (and, when given, the question),
  attempts an issue comment and notifies the central build session. Pass
  `question` when the slice needs a decision or missing information; the
  coordinator answers through `slice_resume`.
- `slice_ask_owner({ issue, context, question, options, recommended, why })` —
  from the central build session, for a BLOCKED slice only the owner can
  unblock. Opens a `question` issue with 2 to 4 options, their consequences and
  a recommendation, which his live board lists under "Decisions waiting on
  you". Refuses thin context. The tick holds the PR with `claude:no-automerge`
  meanwhile, and wakes the worker with the answer once the issue is closed
  (ADR 0030). Never for approving or merging a PR.
- `slice_sync()` — after any merge to `main`, and on every `/build` run: merges
  `origin/main` into building and in-review slices, retrying any `syncPending`
  work. READY and BLOCKED slices are excluded. Conflicts come back as BLOCKED
  and are never forced. When the merge changes an in-review branch, the worker is
  woken to verify and push it, and READY stays deferred until the push lands.
- `slice_finish({ issue })` — once the slice is delivered, without asking the
  user: its PR is merged, or its issue is closed and its branch (local and
  pushed) has no commits that are not on main, in which case an open slice PR
  is closed with a comment. It refuses, and the user decides, only when the
  branch holds commits that are not on main or the worktree has uncommitted
  changes, since that work would be lost. In order: stops the worker
  session, tears the sandbox down (refusing, and keeping the worktree, if
  teardown fails), then refuses dirty or unpushed worktrees — the sandbox is
  already gone at that point, the worktree and session are kept — and
  otherwise removes the worktree and branch behind the device/inode guard and
  deletes the worker session (the issue and PR keep the history; a session whose worktree survived, or that ran the finish, is kept). The one exception: with no recorded sandbox, no
  `OC_SANDBOX_BACKEND` override and no reachable Docker daemon, it finishes
  and says the old containers were not checked — report that to the user. Run `sandbox_reap` if a worktree was removed before its
  sandbox was torn down.
- `slice_cleanup({ apply?, olderThanDays? })` — the `/cleanup` command. Without
  `apply` it only reports: merged slices to finish, other worktrees (merged and
  clean, or holding work, with the reason), sandboxes whose worktree is gone,
  and sessions to delete server-wide (folder gone, or a main-checkout session
  idle for `olderThanDays`, default 7; the newest session per checkout,
  running sessions and live-worktree sessions are kept). Show the report, get
  the user's yes, then call it with `apply: true`. Merged slices go through
  `slice_finish`; nothing with uncommitted or unpushed work is touched.
- `slice_abandon({ issues?, all?, confirm? })` — the `/abandon` command, for
  slices that were started but are not wanted (for example to re-size them).
  Without `confirm` it only reports, including uncommitted and unpushed work
  that would be lost. With `confirm: true`, only after the user's yes, it stops
  the worker, tears down the sandbox, closes the open PR, deletes the remote and
  local branch, force-removes the worktree, deletes the worker sessions, drops
  the record and puts the issue back in the backlog: every `status:*` label
  plus `claude:rereview` and `claude:needs-human` come off, planning labels
  (`slice`, `epic`, `prd`, `priority:*`, `area:*`, `risk:*`, `claude:skip`,
  `claude:no-automerge`) stay. It is not started again until it is marked
  `status:ready`. Merged slices are skipped.

- `docpr_publish({ branch, message, files?, replace?, remove?, title?, body? })`
  — from the main checkout. The only way a planning document (`docs/prd`,
  `docs/spec`, `docs/roadmap`, `docs/decisions`) reaches GitHub: a worktree
  under the slice worktree root off a fresh `origin/main` (or the existing PR
  branch), commit, push, open the PR if the branch has none, then remove the
  worktree and the local branch. A failed run removes its worktree too; only an
  unpushed commit keeps its local branch. Returns the PR URL and full head SHA.

## The main checkout stays on main

- **Guard.** Every shell tool call is checked before it runs. In the main
  checkout it refuses `git checkout`/`git switch` to anything but `main`,
  `git branch <new>` (and rename/copy/force), `git commit`, `cherry-pick`,
  `revert`, `am`, `rebase`, a `merge`/`pull` without `--ff-only`,
  `gh pr checkout`, and any `>`/`>>`/`tee` that writes a file into the working
  tree. The refusal says to use a worktree (`docpr_publish` or `slice_start`)
  and a temp directory (`mktemp -d`). Slice and doc worktrees are not affected.
- **Sync.** The first prompt of each session in the main checkout, and every
  slice tick, checks it: off `main` with no uncommitted change to a tracked
  file → switched back to `main` (the other branch is kept); behind
  `origin/main` and clean → fast-forwarded. A dirty checkout, local commits on
  `main`, untracked files and leftover `spec/*`, `docs/*`, `audit/*` or
  `backup/*` branches are only reported, as an `[oc-worktree] main checkout:`
  note. Nothing is stashed, reset or deleted.

## Rules

- `slice_start`, `slice_status`, `slice_message`, `slice_sync`, `slice_finish`,
  `slice_cleanup`, `slice_abandon` and `slice_ask_owner` run from the main checkout only. `slice_block` is the exception: a worker calls
  it only for its own slice. Never create worktrees by hand (`git worktree` is
  denied), and never start a slice from inside another slice worktree.
- A slice worktree never waits on the human. The user-facing `question` tool is
  denied on every worker session (set at `slice_start`, re-asserted by
  `slice_status`); a denied `question` is never retried. Surface an actionable
  question through `slice_block({ issue, reason, question })`, then go idle; the
  coordinator answers or replans through `slice_resume({ issue, answer })`, which
  wakes this same session with the answer.
- If `slice_start` returns `{ blocked: reason }`, report the reason and pick the
  next unblocked slice instead.
- Errors distinguish "OpenCode server unreachable" (restart the server and
  retry) from "path is not a git worktree" (recoverable: prune and retry once).
