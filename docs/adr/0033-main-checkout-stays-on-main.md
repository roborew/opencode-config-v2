# 0033 — The main checkout stays on main

Status: proposed (2026-12-17).

## Context

After `/spec` and `/doc-audit` runs, the main checkouts of RoborewDev/myceliatree
and RoborewDev/blocshed were left on branches like `spec/app-layout` and
`spec/doc-audit`, with stray untracked files (scratch notes, `PR194.diff`,
docs learning) and leftover `spec/*` and `backup/*` branches. Plan's doc PRs
were made by drafting the files in the main checkout, switching it to
`spec/<slug>`, committing and pushing there, with no worktree and no switch
back. Everything else that reads the main checkout (the slice tick, Build's
coordinator, the code index, the next Plan session) then saw a stale or
foreign branch.

## Decision

1. **Doc PRs from their own worktree.** A new plugin tool, `docpr_publish`
   (oc-worktree, `plugins/oc-worktree/doc-pr.ts`), is the only way Plan's
   documents reach GitHub. It creates a worktree under the slice worktree root
   (`<root>/<project>/doc-<branch>`) from a fresh `origin/main`, or from
   `origin/<branch>` when the PR branch exists, writes the files, commits,
   pushes, opens the PR when the branch has none, and removes the worktree and
   the local branch. A failed run removes its worktree too; only a commit that
   could not be pushed keeps its local branch. It changes only `docs/prd`,
   `docs/spec`, `docs/roadmap` and `docs/decisions`. Plan loses its file-edit
   permission, so drafts can no longer land in the working tree.
2. **Guard.** oc-worktree registers a `tool` `execute.before` hook. A shell
   call that would, in the main checkout, check out or switch to anything but
   `main`, create, rename or force-move a branch, commit (also cherry-pick,
   revert, am, rebase, or a merge/pull without `--ff-only`), run
   `gh pr checkout`, or redirect output into the working tree is rejected with
   a message pointing to `docpr_publish`, `slice_start` and `mktemp -d`.
   Commits are refused even on `main`: nothing may push to `main`, so a local
   commit there only blocks the next fast-forward.
3. **Sync.** On the first prompt of each session in the main checkout, and at
   the start of every slice tick, `syncMainCheckout` fetches `origin/main`;
   with no uncommitted change to a tracked file it switches back to `main`
   (keeping the other branch) and fast-forwards. A dirty checkout, local
   commits on `main`, untracked files and leftover doc/backup branches are
   reported as an `[oc-worktree] main checkout:` note, never fixed by
   stashing, resetting or deleting.
4. **Scratch outside the repo.** Commands and skills say to use
   `mktemp -d`; the guard enforces it for shell redirects.

## Consequences

- The guard reads ordinary commands (quotes, `cd`, `git -C`, here-documents)
  but is not a full shell parser; a command it cannot resolve (a path in a
  variable) is let through. The sync and the session-start report catch what
  slips past.
- Revising a doc PR means calling `docpr_publish` again with whole files or
  exact `replace` edits; Plan cannot edit files in place.
- Leftover branches and files from before this change are reported, not
  removed: the user deletes them, or `/cleanup` lists leftover worktrees.
