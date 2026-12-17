/**
 * Keeps the project's main checkout on an up-to-date `main`. Run at session
 * start (first prompt of a session in the main checkout) and at the start of
 * every slice tick.
 *
 * It reports when the checkout is off `main`, behind or ahead of
 * `origin/main`, holds untracked files or leftover doc/backup branches, and
 * fixes only what is safe: with no uncommitted change to a tracked file it
 * switches back to `main` (the other branch is kept) and fast-forwards. It
 * never stashes, resets, deletes or discards anything.
 */

export type GitArgv = (args: string[]) => { code: number; out: string }

export interface MainSyncResult {
  /** Human-readable findings and actions; empty when all is well. */
  lines: string[]
  /** True when the checkout was switched or fast-forwarded. */
  changed: boolean
}

const short = (s: string) => s.trim().split("\n").slice(-2).join(" ").slice(0, 200)
const count = (r: { code: number; out: string }) => (r.code === 0 ? Number(r.out.trim() || "0") || 0 : 0)

export function syncMainCheckout(git: GitArgv, opts: { fetch?: boolean } = {}): MainSyncResult {
  const lines: string[] = []
  let changed = false
  const head = git(["rev-parse", "--abbrev-ref", "HEAD"])
  let branch = head.code === 0 ? head.out.trim() : ""
  // Not a git checkout we can read (or a test stub): say nothing.
  if (!branch) return { lines, changed }

  const status = git(["status", "--porcelain=v1", "--untracked-files=normal"])
  const entries = status.code === 0 ? status.out.split("\n").filter((l) => l.trim()) : []
  const tracked = entries.filter((l) => !l.startsWith("??"))
  const untracked = entries.filter((l) => l.startsWith("??")).map((l) => l.slice(3))

  if (opts.fetch !== false) {
    const fetch = git(["fetch", "--quiet", "origin", "main"])
    if (fetch.code !== 0) lines.push(`could not fetch origin/main (${short(fetch.out)}); compared with the last fetched origin/main`)
  }
  const haveOrigin = git(["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"]).code === 0

  if (branch === "HEAD") {
    // Detached: a commit no branch or remote ref holds would be lost from view.
    const held = git(["for-each-ref", "--contains", "HEAD", "--count=1", "--format=%(refname)", "refs/heads", "refs/remotes"])
    if (held.code !== 0 || !held.out.trim()) {
      const sha = git(["rev-parse", "HEAD"]).out.trim() || "<commit>"
      lines.push(`the main checkout has a detached HEAD whose commit ${sha} is on no branch, so it was left as it is; save it first with \`git branch <name> ${sha}\` (run from a worktree: the guard refuses new branches in the main checkout), then sync switches back to main`)
      branch = ""
    }
  }

  if (branch && branch !== "main") {
    const ahead = haveOrigin ? count(git(["rev-list", "--count", `origin/main..${branch}`])) : 0
    const kept = `${branch} is kept${ahead ? ` with ${ahead} commit(s) not on origin/main` : ""}`
    if (tracked.length) {
      lines.push(`the main checkout is on ${branch}, not main, and has ${tracked.length} uncommitted change(s) to tracked files, so it was left as it is; move that work to a worktree, then switch back to main`)
    } else {
      // --no-overwrite-ignore: never replace an ignored local file that main tracks.
      let sw = git(["switch", "--quiet", "--no-overwrite-ignore", "main"])
      if (sw.code !== 0 && haveOrigin && git(["rev-parse", "--verify", "--quiet", "refs/heads/main"]).code !== 0) {
        sw = git(["switch", "--quiet", "--no-overwrite-ignore", "-c", "main", "--track", "origin/main"])
      }
      if (sw.code === 0) {
        changed = true
        lines.push(`the main checkout was on ${branch}; switched it back to main (${kept})`)
        branch = "main"
      } else {
        lines.push(`the main checkout is on ${branch}, not main, and switching back failed (${short(sw.out)}); nothing was changed`)
      }
    }
  }

  if (branch === "main" && haveOrigin) {
    const behind = count(git(["rev-list", "--count", "HEAD..origin/main"]))
    const ahead = count(git(["rev-list", "--count", "origin/main..HEAD"]))
    if (ahead > 0) {
      lines.push(`local main has ${ahead} commit(s) that are not on origin/main${behind ? ` and is ${behind} behind` : ""}; left as it is (nothing commits on main — move those commits to a branch in a worktree)`)
    } else if (behind > 0) {
      if (tracked.length) {
        lines.push(`main is ${behind} commit(s) behind origin/main but has ${tracked.length} uncommitted change(s) to tracked files; not fast-forwarded`)
      } else {
        const ff = git(["merge", "--ff-only", "--no-overwrite-ignore", "--quiet", "origin/main"])
        if (ff.code === 0) {
          changed = true
          lines.push(`fast-forwarded main by ${behind} commit(s) to origin/main`)
        } else {
          lines.push(`main is ${behind} commit(s) behind origin/main and the fast-forward failed (${short(ff.out)}); nothing was changed`)
        }
      }
    } else if (tracked.length) {
      lines.push(`main is up to date but has ${tracked.length} uncommitted change(s) to tracked files`)
    }
  }

  if (untracked.length) {
    const shown = untracked.slice(0, 5).join(", ")
    lines.push(`${untracked.length} untracked file(s) in the main checkout (${shown}${untracked.length > 5 ? ", …" : ""}); scratch and diff files belong in a temp directory outside the repo — move or delete them`)
  }

  const refs = git(["for-each-ref", "--format=%(refname:short)", "refs/heads/spec", "refs/heads/docs", "refs/heads/audit", "refs/heads/backup"])
  const leftovers = refs.code === 0 ? refs.out.split("\n").map((l) => l.trim()).filter(Boolean) : []
  if (leftovers.length) {
    lines.push(`leftover local branches ${leftovers.slice(0, 8).join(", ")}${leftovers.length > 8 ? ", …" : ""}: doc PRs now live only on origin, so delete each one that is pushed (git branch -D) after checking it has nothing unpushed`)
  }
  return { lines, changed }
}

export function mainSyncNote(result: MainSyncResult): string {
  return result.lines.length ? `[oc-worktree] main checkout: ${result.lines.join("; ")}.` : ""
}
