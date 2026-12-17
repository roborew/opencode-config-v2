import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, posix } from "node:path"

/**
 * Doc PRs from their own worktree (the main checkout stays on main).
 *
 * Plan's spec, PRD, roadmap, decision and doc-audit PRs used to be committed by
 * switching the project's main checkout to `spec/<slug>`, which left it on that
 * branch with stray files and local branches. `publishDocPR` does the whole
 * round trip in a throwaway worktree under the slice worktree root instead:
 * branch from a fresh `origin/main` (or the PR branch, when it already exists),
 * write the files, commit, push, open the PR if there is none, then remove the
 * worktree and the local branch. The main checkout is never touched.
 */

export const DOC_BRANCH = /^(spec|docs|audit|backup)\/[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/
/** The planning folders Plan may write (ADR 0026); nothing else goes on a doc PR. */
export const DOC_PATH_PREFIXES = ["docs/prd/", "docs/spec/", "docs/roadmap/", "docs/decisions/"]

export type Run = (cwd: string, args: string[]) => { code: number; out: string }

export interface DocFile {
  path: string
  content: string
}
export interface DocReplace {
  path: string
  old: string
  new: string
}
export interface DocPRInput {
  branch: string
  message: string
  files?: DocFile[]
  replace?: DocReplace[]
  remove?: string[]
  title?: string
  body?: string
}
export interface DocPRDeps {
  canonical: string
  /** The slice worktree root; doc worktrees go to <root>/<projectKey>/doc-<branch>. */
  worktreeRoot: string
  projectKey: string
  git: Run
  gh: Run
}
export interface DocPRResult {
  ok: boolean
  content: string
  prURL?: string
  head?: string
  directory?: string
}

/** One directory per branch: the hash keeps spec/a-b and spec/a/b apart. */
export function docWorktreeDir(worktreeRoot: string, projectKey: string, branch: string): string {
  const hash = createHash("sha1").update(branch).digest("hex").slice(0, 8)
  return join(worktreeRoot, projectKey.replace(/[^A-Za-z0-9._-]+/g, "-") || "project", `doc-${branch.replace(/[^A-Za-z0-9._-]+/g, "-")}-${hash}`)
}

/**
 * Refuses a path whose existing components inside `dir` include a symlink, so
 * a link committed on the base cannot redirect a write outside the worktree
 * or the planning folders.
 */
export function symlinkProblem(dir: string, path: string): string | undefined {
  let cur = dir
  for (const part of path.split("/")) {
    cur = join(cur, part)
    let st
    try {
      st = lstatSync(cur)
    } catch {
      return undefined // the rest does not exist yet: it is created as plain dirs and files
    }
    if (st.isSymbolicLink()) return `${path}: ${cur.slice(dir.length + 1)} is a symlink on the branch; refusing to write through it`
  }
  return undefined
}

/** owner/name of a GitHub remote URL (https, ssh or scp form), or undefined. */
export function githubRepoOf(url: string): string | undefined {
  const m = url.trim().match(/github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/)
  return m ? `${m[1]}/${m[2]}` : undefined
}

/** A `rev-list --count` that must succeed: undefined when Git could not answer. */
const countOf = (r: { code: number; out: string }): number | undefined => {
  const t = r.out.trim()
  return r.code === 0 && /^\d+$/.test(t) ? Number(t) : undefined
}

/** Returns the problem with a doc path, or undefined when it may be written. */
export function docPathProblem(path: string): string | undefined {
  if (typeof path !== "string" || !path.trim()) return "empty path"
  if (path.startsWith("/") || path.includes("\\")) return `${path}: give a path relative to the repo root`
  const norm = posix.normalize(path)
  if (norm !== path || norm.split("/").includes("..")) return `${path}: not a normalised relative path`
  if (!DOC_PATH_PREFIXES.some((p) => norm.startsWith(p))) {
    return `${path}: a doc PR may only change ${DOC_PATH_PREFIXES.map((p) => `${p}**`).join(", ")}`
  }
  return undefined
}

export function validateDocPR(input: DocPRInput): string | undefined {
  if (!input || typeof input.branch !== "string" || !DOC_BRANCH.test(input.branch) || input.branch.includes("..") || input.branch.endsWith(".lock")) {
    return `branch must look like spec/<slug> (also docs/, audit/ or backup/), got ${JSON.stringify(input?.branch)}`
  }
  if (!input.message || !String(input.message).trim()) return "a commit message is required"
  const files = input.files ?? []
  const replace = input.replace ?? []
  const remove = input.remove ?? []
  if (!files.length && !replace.length && !remove.length) return "nothing to change: pass files, replace or remove"
  for (const p of [...files.map((f) => f.path), ...replace.map((r) => r.path), ...remove]) {
    const problem = docPathProblem(p)
    if (problem) return problem
  }
  for (const f of files) if (typeof f.content !== "string") return `${f.path}: content must be a string`
  for (const r of replace) if (typeof r.old !== "string" || !r.old || typeof r.new !== "string") return `${r.path}: replace needs a non-empty old and a new string`
  if (Boolean(input.title) !== Boolean(input.body)) return "pass title and body together (they are used only when the branch has no open PR)"
  return undefined
}

const firstLine = (s: string) => s.trim().split("\n").slice(-3).join(" ").slice(0, 300)

export function publishDocPR(input: DocPRInput, deps: DocPRDeps): DocPRResult {
  const invalid = validateDocPR(input)
  if (invalid) return { ok: false, content: `refused: ${invalid}; nothing was changed` }
  const { canonical, git, gh } = deps
  const branch = input.branch
  const fail = (why: string): DocPRResult => ({ ok: false, content: why })

  // 1. Fresh refs: origin/main, and the PR branch when it already exists.
  const fetchMain = git(canonical, ["fetch", "--quiet", "origin", "main"])
  if (fetchMain.code !== 0) return fail(`refused: could not fetch origin/main (${firstLine(fetchMain.out)}); nothing was changed`)
  const remote = git(canonical, ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`])
  const remoteExists = remote.code === 0 && remote.out.trim() !== ""
  if (remote.code !== 0 && remote.code !== 2) return fail(`refused: could not read origin's branches (${firstLine(remote.out)}); nothing was changed`)
  if (remoteExists) {
    const f = git(canonical, ["fetch", "--quiet", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`])
    if (f.code !== 0) return fail(`refused: could not fetch origin/${branch} (${firstLine(f.out)}); nothing was changed`)
  }
  const base = remoteExists ? `origin/${branch}` : "origin/main"

  // 2. Never clobber local work: a branch checked out elsewhere, or with
  //    commits that are not on its base, stays as it is.
  const dir = docWorktreeDir(deps.worktreeRoot, deps.projectKey, branch)
  const porcelain = git(canonical, ["worktree", "list", "--porcelain"]).out
  const holders = porcelain
    .split("\n\n")
    .filter((block) => block.split("\n").includes(`branch refs/heads/${branch}`))
    .map((block) => block.split("\n")[0].replace(/^worktree /, ""))
  for (const holder of holders) {
    if (holder !== dir) return fail(`refused: ${branch} is checked out in ${holder}; ${holder === canonical ? "the main checkout must be on main — switch it back (the session-start check does this when it is clean)" : "remove that worktree first"}. Nothing was changed`)
  }
  const localExists = git(canonical, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).code === 0
  if (localExists) {
    const res = git(canonical, ["rev-list", "--count", `${base}..refs/heads/${branch}`])
    const ahead = countOf(res)
    if (ahead === undefined) return fail(`refused: could not compare the local branch ${branch} with ${base} (${firstLine(res.out)}); nothing was changed`)
    if (ahead > 0) return fail(`refused: the local branch ${branch} has ${ahead} commit(s) that are not on ${base}; push or remove them first. Nothing was changed`)
  }

  // 3. A worktree left by an interrupted run: remove it when it holds nothing unpushed.
  if (existsSync(dir)) {
    const known = porcelain.split("\n").includes(`worktree ${dir}`)
    if (!known) return fail(`refused: ${dir} exists but is not a worktree of this repo; move it away. Nothing was changed`)
    const owner = git(dir, ["rev-parse", "--abbrev-ref", "HEAD"])
    if (owner.code !== 0 || owner.out.trim() !== branch) {
      return fail(`refused: the leftover worktree ${dir} is on ${owner.out.trim() || "an unreadable HEAD"}, not ${branch}; check it and remove it yourself (/cleanup lists it). Nothing was changed`)
    }
    const res = git(dir, ["rev-list", "--count", `${base}..HEAD`])
    const ahead = countOf(res)
    if (ahead === undefined) return fail(`refused: could not compare the leftover worktree ${dir} with ${base} (${firstLine(res.out)}); nothing was changed`)
    if (ahead > 0) return fail(`refused: the leftover worktree ${dir} has ${ahead} unpushed commit(s); push or remove them first. Nothing was changed`)
    const dirty = git(dir, ["status", "--porcelain", "--ignored"])
    if (dirty.code !== 0 || dirty.out.trim()) {
      return fail(`refused: the leftover worktree ${dir} holds uncommitted or ignored files (${firstLine(dirty.out) || "status failed"}); recover them from there, then remove it (/cleanup lists it). Nothing was changed`)
    }
    const rm = git(canonical, ["worktree", "remove", "--force", dir])
    if (rm.code !== 0) return fail(`refused: could not remove the leftover worktree ${dir} (${firstLine(rm.out)}). Nothing was changed`)
  }
  git(canonical, ["worktree", "prune"])

  mkdirSync(dirname(dir), { recursive: true })
  const add = git(canonical, ["worktree", "add", "--quiet", "-B", branch, dir, base])
  if (add.code !== 0) return fail(`refused: git worktree add failed (${firstLine(add.out)}). Nothing was changed`)

  const scratch = mkdtempSync(join(tmpdir(), "oc-docpr-"))
  let pushed = false
  let committed = false
  const cleanup = (): string => {
    rmSync(scratch, { recursive: true, force: true })
    const notes: string[] = []
    const rm = git(canonical, ["worktree", "remove", "--force", dir])
    if (rm.code !== 0) notes.push(`the worktree ${dir} could not be removed (${firstLine(rm.out)}); /cleanup lists it`)
    git(canonical, ["worktree", "prune"])
    if (committed && !pushed) {
      notes.push(`the local branch ${branch} keeps the unpushed commit; retry docpr_publish once the push problem is fixed`)
    } else {
      const del = git(canonical, ["branch", "-D", branch])
      if (del.code !== 0) notes.push(`the local branch ${branch} could not be deleted (${firstLine(del.out)})`)
    }
    return notes.length ? ` ${notes.join("; ")}.` : " Worktree and local branch removed; the main checkout was not touched."
  }

  try {
    // 4. Apply the changes inside the worktree only, never through a symlink.
    for (const p of [...(input.files ?? []).map((f) => f.path), ...(input.replace ?? []).map((r) => r.path), ...(input.remove ?? [])]) {
      const problem = symlinkProblem(dir, p)
      if (problem) return fail(`refused: ${problem}; nothing was pushed.${cleanup()}`)
    }
    for (const f of input.files ?? []) {
      const target = join(dir, f.path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, f.content)
    }
    for (const r of input.replace ?? []) {
      const target = join(dir, r.path)
      if (!existsSync(target)) return fail(`refused: ${r.path} does not exist on ${base}; nothing was pushed.${cleanup()}`)
      const text = readFileSync(target, "utf8")
      const count = text.split(r.old).length - 1
      if (count !== 1) return fail(`refused: the text to replace in ${r.path} occurs ${count} times (it must occur exactly once); nothing was pushed.${cleanup()}`)
      writeFileSync(target, text.replace(r.old, () => r.new))
    }
    for (const p of input.remove ?? []) {
      const target = join(dir, p)
      if (!existsSync(target)) return fail(`refused: ${p} does not exist on ${base}; nothing was pushed.${cleanup()}`)
      rmSync(target, { force: true })
    }

    const stage = git(dir, ["add", "-A", "--", "docs"])
    if (stage.code !== 0) return fail(`failed: git add (${firstLine(stage.out)}); nothing was pushed.${cleanup()}`)
    const changed = git(dir, ["diff", "--cached", "--quiet"]).code !== 0
    if (!changed && !remoteExists) return fail(`refused: the files already match origin/main, so there is nothing to put on a PR.${cleanup()}`)
    if (changed) {
      const msgFile = join(scratch, "message.txt")
      writeFileSync(msgFile, input.message.endsWith("\n") ? input.message : `${input.message}\n`)
      const commit = git(dir, ["commit", "--quiet", "-F", msgFile])
      if (commit.code !== 0) return fail(`failed: git commit (${firstLine(commit.out)}); nothing was pushed.${cleanup()}`)
      committed = true
      const push = git(dir, ["push", "--quiet", "-u", "origin", `HEAD:refs/heads/${branch}`])
      if (push.code !== 0) return fail(`failed: git push to ${branch} (${firstLine(push.out)}).${cleanup()}`)
      pushed = true
    }
    const head = git(dir, ["rev-parse", "HEAD"]).out.trim()

    // 5. One PR per branch: reuse the open one, otherwise open it. Pin gh
    //    to the repository the branch was pushed to (origin), so an upstream
    //    remote or GH_REPO cannot pick another repository's PR.
    const origin = githubRepoOf(git(canonical, ["remote", "get-url", "--push", "origin"]).out)
    const repoArgs = origin ? ["--repo", origin] : []
    const list = gh(canonical, ["pr", "list", ...repoArgs, "--head", branch, "--base", "main", "--state", "open", "--json", "number,url,headRefOid,isCrossRepository", "--limit", "10"])
    let prURL: string | undefined
    let prHead: string | undefined
    if (list.code === 0) {
      try {
        const own = (JSON.parse(list.out || "[]") as { url?: string; headRefOid?: string; isCrossRepository?: boolean }[]).find((p) => !p.isCrossRepository)
        prURL = own?.url
        prHead = own?.headRefOid
      } catch { }
    }
    if (prURL && prHead && prHead !== head) {
      return { ok: false, head, prURL, content: `${prURL} has head ${prHead}, not the ${head} this call ${changed ? "pushed" : "found"}: someone else moved ${branch}. Read the PR before requesting approval.${cleanup()}` }
    }
    let opened = false
    if (!prURL) {
      if (!input.title || !input.body) {
        return { ok: false, head, content: `pushed ${branch} @ ${head}, but it has no open PR and no title/body was given; call docpr_publish again with title and body.${cleanup()}` }
      }
      const bodyFile = join(scratch, "body.md")
      writeFileSync(bodyFile, input.body)
      const create = gh(canonical, ["pr", "create", ...repoArgs, "--base", "main", "--head", branch, "--title", input.title, "--body-file", bodyFile])
      if (create.code !== 0) return { ok: false, head, content: `pushed ${branch} @ ${head}, but gh pr create failed (${firstLine(create.out)}); call docpr_publish again to open it.${cleanup()}` }
      prURL = create.out.trim().split("\n").reverse().find((l) => /^https?:\/\//.test(l.trim()))?.trim() ?? create.out.trim()
      opened = true
    }
    const what = changed ? `committed and pushed ${branch} @ ${head}` : `no file changed; ${branch} stays at ${head}`
    return { ok: true, prURL, head, directory: dir, content: `${what}; ${opened ? "opened" : "updated"} ${prURL}. PR head (full SHA for SPEC-APPROVAL-REQUEST): ${head}.${cleanup()}` }
  } catch (error: any) {
    return fail(`failed: ${error?.message ?? error}.${cleanup()}`)
  }
}
