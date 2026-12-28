import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it, vi } from "vitest"
import worktreePlugin from "../../plugins/oc-worktree/index"
import { docPathProblem, docWorktreeDir, githubRepoOf, publishDocPR, symlinkProblem, type Run } from "../../plugins/oc-worktree/doc-pr"
import { inMainCheckout, mainCheckoutViolation, tokenize } from "../../plugins/oc-worktree/main-guard"
import { mainSyncNote, syncMainCheckout } from "../../plugins/oc-worktree/main-sync"

const tmpDirs: string[] = []
afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true })
})
const tmp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix))
  tmpDirs.push(d)
  return d
}

const run: Run = (cwd, args) => {
  try {
    return { code: 0, out: execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString() }
  } catch (e: any) {
    return { code: e.status ?? 1, out: (e.stdout?.toString() ?? "") + (e.stderr?.toString() ?? "") }
  }
}
const git = (cwd: string, ...args: string[]) => {
  const r = run(cwd, args)
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.out}`)
  return r.out.trim()
}

/** A bare origin with one commit on main, and a main checkout cloned from it. */
function repo() {
  const base = tmp("mc-")
  const origin = join(base, "origin.git")
  const seed = join(base, "seed")
  const canonical = join(base, "app")
  const root = join(base, "worktrees")
  mkdirSync(root)
  git(base, "init", "-q", "--bare", "-b", "main", origin)
  git(base, "init", "-q", "-b", "main", seed)
  for (const dir of [seed]) {
    git(dir, "config", "user.name", "t")
    git(dir, "config", "user.email", "t@t")
    git(dir, "config", "commit.gpgsign", "false")
  }
  mkdirSync(join(seed, "docs", "spec"), { recursive: true })
  writeFileSync(join(seed, "README.md"), "app\n")
  writeFileSync(join(seed, "docs", "spec", "old.md"), "# Old\n\nStatus: draft\n")
  git(seed, "add", "-A")
  git(seed, "commit", "-qm", "init")
  git(seed, "remote", "add", "origin", origin)
  git(seed, "push", "-q", "origin", "main")
  git(base, "clone", "-q", origin, canonical)
  git(canonical, "config", "user.name", "t")
  git(canonical, "config", "user.email", "t@t")
  git(canonical, "config", "commit.gpgsign", "false")
  /** Push one more commit to origin/main from the seed. */
  const advance = (name: string) => {
    writeFileSync(join(seed, name), `${name}\n`)
    git(seed, "add", "-A")
    git(seed, "commit", "-qm", name)
    git(seed, "push", "-q", "origin", "main")
  }
  return { base, origin, seed, canonical, root, advance }
}

/** A fake gh: records calls; `pr list` answers from `open`, `pr create` opens one. */
function fakeGh(open: { branch: string; url: string }[] = [], headOf?: (branch: string) => string) {
  const calls: string[][] = []
  const gh: Run = (_cwd, args) => {
    calls.push(args)
    if (args[0] === "pr" && args[1] === "list") {
      const head = args[args.indexOf("--head") + 1]
      expect(args[args.indexOf("--base") + 1]).toBe("main")
      return {
        code: 0,
        out: JSON.stringify(open.filter((p) => p.branch === head).map((p, i) => ({ number: 100 + i, url: p.url, isCrossRepository: false, headRefOid: headOf?.(head) }))),
      }
    }
    if (args[0] === "pr" && args[1] === "create") {
      const head = args[args.indexOf("--head") + 1]
      const url = `https://github.com/example/app/pull/${200 + open.length}`
      open.push({ branch: head, url })
      return { code: 0, out: `${url}\n` }
    }
    return { code: 1, out: "unexpected gh call" }
  }
  return { gh, calls, open }
}

const expectMainUntouched = (canonical: string) => {
  expect(git(canonical, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main")
  expect(git(canonical, "status", "--porcelain")).toBe("")
  expect(git(canonical, "for-each-ref", "--format=%(refname:short)", "refs/heads")).toBe("main")
  expect(git(canonical, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length).toBe(1)
}

describe("main-checkout guard", () => {
  const canonical = "/srv/repos/app"
  const worktreeRoot = "/srv/worktrees"
  const v = (command: string, cwd = canonical) => mainCheckoutViolation(command, { cwd, canonical, worktreeRoot })

  it("refuses branch switches, branch creation and commits in the main checkout", () => {
    for (const cmd of [
      "git checkout -b spec/app-layout",
      "git checkout spec/doc-audit",
      "git switch -c spec/x",
      "git switch spec/x",
      "git branch backup/before-audit",
      "git branch -m spec/a spec/b",
      "git commit -m 'docs: spec'",
      "git add -A && git commit -qm wip",
      "git -c user.name=x commit -m y",
      "git merge spec/x",
      "git pull",
      "git rebase origin/main",
      "git cherry-pick abc123",
      "gh pr checkout 194",
      "git checkout --detach",
      "git checkout README.md",
    ]) {
      expect(v(cmd), cmd).toBeTruthy()
    }
    expect(v("git checkout -b spec/x")).toContain("creates a branch")
    expect(v("git commit -m x")).toContain("commits in the main checkout")
  })

  it("allows main, read-only branch commands, deletes, restores and fast-forwards", () => {
    for (const cmd of [
      "git checkout main",
      "git switch main",
      "git switch -q main",
      "git branch",
      "git branch -a",
      "git branch --show-current",
      "git branch -D spec/app-layout backup/x",
      "git checkout -- README.md",
      "git checkout main -- README.md",
      "git status && git log --oneline -5",
      "git pull --ff-only",
      "git merge --ff-only origin/main",
      "git fetch origin main",
      "git diff > /dev/null 2>&1",
      "gh pr view 194",
    ]) {
      expect(v(cmd), cmd).toBeUndefined()
    }
  })

  it("follows cd, git -C and --work-tree into and out of the main checkout", () => {
    expect(v("git checkout -b x", "/srv/worktrees/app/slice-7-demo")).toBeUndefined()
    expect(v("git commit -m x", "/srv/worktrees/app/doc-spec-x")).toBeUndefined()
    expect(v("cd /srv/worktrees/app/slice-7-demo && git commit -m x")).toBeUndefined()
    expect(v("cd /srv/repos/app && git checkout -b x", "/tmp")).toBeTruthy()
    expect(v("git -C /srv/repos/app switch -c x", "/tmp")).toBeTruthy()
    expect(v("git -C /srv/worktrees/app/slice-7-demo switch -c x")).toBeUndefined()
    expect(v("git --work-tree=/srv/repos/app commit -m x", "/tmp")).toBeTruthy()
    expect(v("cd src && git commit -m x")).toBeTruthy()
  })

  it("refuses scratch and diff files written into the main checkout, not to a temp dir", () => {
    expect(v("gh pr diff 194 > PR194.diff")).toContain("PR194.diff")
    expect(v("gh pr diff 194 >> notes/scratch.md")).toBeTruthy()
    expect(v("gh pr diff 194 | tee PR194.diff")).toBeTruthy()
    expect(v("echo x 2> err.log")).toBeTruthy()
    expect(v("gh pr diff 194 > /tmp/oc-x/PR194.diff")).toBeUndefined()
    expect(v('d=$(mktemp -d) && gh pr diff 194 > "$TMPDIR/PR194.diff"')).toBeUndefined()
    expect(v("gh pr diff 194 > PR194.diff", "/srv/worktrees/app/slice-7-demo")).toBeUndefined()
  })

  it("leaves quoted text and here-document bodies alone", () => {
    expect(v('gh issue comment 5 --body "run git checkout -b x; then git commit"')).toBeUndefined()
    expect(v("gh pr comment 5 --body 'a > b.txt'")).toBeUndefined()
    expect(v("cat <<'EOF' | gh issue comment 5 --body-file -\ngit checkout -b nope\ngit commit -m nope\nEOF\ngit status")).toBeUndefined()
    expect(v("cat <<EOF > /tmp/x.md\nbody\nEOF\ngit commit -m real")).toBeTruthy()
    expect(tokenize("a 'b c' \"d\\\"e\"").map((t) => t.text)).toEqual(["a", "b c", 'd"e'])
  })

  it("treats the worktree root as outside the main checkout even when nested", () => {
    expect(inMainCheckout("/srv/repos/app/sub", "/srv/repos/app")).toBe(true)
    expect(inMainCheckout("/srv/repos/app2", "/srv/repos/app")).toBe(false)
    expect(inMainCheckout("/srv/repos/app/.wt/x", "/srv/repos/app", "/srv/repos/app/.wt")).toBe(false)
  })

  it("is wired as a tool execute.before hook that rejects only main-checkout calls", async () => {
    const canonicalDir = tmp("guard-canonical-")
    const rootDir = tmp("guard-root-")
    const sliceDir = join(rootDir, "app", "slice-7-demo")
    let hook: ((event: any) => Promise<void>) | undefined
    const ctx = {
      options: { worktreeRoot: rootDir },
      location: { directory: canonicalDir, project: { id: "app", canonical: canonicalDir } },
      worktree: { transform: async (cb: any) => cb({ add: vi.fn() }) },
      tool: {
        transform: async (cb: any) => cb({ namespace: vi.fn(), add: vi.fn() }),
        hook: async (name: string, cb: any) => {
          if (name === "execute.before") hook = cb
        },
      },
      session: {
        get: vi.fn(async ({ sessionID }: { sessionID: string }) => ({ location: { directory: sessionID === "worker" ? sliceDir : canonicalDir } })),
      },
    }
    await worktreePlugin.setup(ctx as any)
    expect(hook).toBeDefined()
    const call = (sessionID: string, command: string, tool = "bash") => hook!({ tool, sessionID, input: { command } })
    await expect(call("plan", "git checkout -b spec/app-layout")).rejects.toThrow(/refused this command.*creates a branch.*docpr_publish/s)
    await expect(call("plan", "gh pr diff 194 > PR194.diff")).rejects.toThrow(/temp directory outside the repo/)
    await expect(call("worker", "git commit -m 'feat: x'")).resolves.toBeUndefined()
    await expect(call("worker", "git -C . push -uf origin slice/7-demo")).rejects.toThrow(/force-pushes.*slice_block/s)
    await expect(call("plan", "git status")).resolves.toBeUndefined()
    await expect(call("plan", "git checkout -b x", "read")).resolves.toBeUndefined()
  })
})

describe("main checkout sync (session start and slice_tick)", () => {
  it("switches a clean checkout back from a spec branch and fast-forwards main, keeping the branch", () => {
    const r = repo()
    git(r.canonical, "switch", "-q", "-c", "spec/app-layout")
    r.advance("one.md")
    r.advance("two.md")
    const result = syncMainCheckout((args) => run(r.canonical, args))
    expect(result.changed).toBe(true)
    expect(git(r.canonical, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main")
    expect(git(r.canonical, "rev-parse", "HEAD")).toBe(git(r.canonical, "rev-parse", "origin/main"))
    expect(result.lines.join("\n")).toContain("was on spec/app-layout; switched it back to main")
    expect(result.lines.join("\n")).toContain("fast-forwarded main by 2 commit(s)")
    expect(result.lines.join("\n")).toContain("leftover local branches spec/app-layout")
    expect(mainSyncNote(result)).toMatch(/^\[oc-worktree\] main checkout: /)
  })

  it("never discards uncommitted changes: a dirty checkout is reported and left alone", () => {
    const r = repo()
    git(r.canonical, "switch", "-q", "-c", "spec/doc-audit")
    writeFileSync(join(r.canonical, "README.md"), "edited\n")
    r.advance("one.md")
    const result = syncMainCheckout((args) => run(r.canonical, args))
    expect(result.changed).toBe(false)
    expect(git(r.canonical, "rev-parse", "--abbrev-ref", "HEAD")).toBe("spec/doc-audit")
    expect(readFileSync(join(r.canonical, "README.md"), "utf8")).toBe("edited\n")
    expect(result.lines[0]).toContain("uncommitted change(s) to tracked files, so it was left as it is")
  })

  it("does not fast-forward over local changes or local commits on main", () => {
    const r = repo()
    writeFileSync(join(r.canonical, "README.md"), "edited\n")
    r.advance("one.md")
    let result = syncMainCheckout((args) => run(r.canonical, args))
    expect(result.changed).toBe(false)
    expect(result.lines[0]).toContain("1 commit(s) behind origin/main but has 1 uncommitted change(s)")
    expect(readFileSync(join(r.canonical, "README.md"), "utf8")).toBe("edited\n")

    const s = repo()
    writeFileSync(join(s.canonical, "local.md"), "x\n")
    git(s.canonical, "add", "-A")
    git(s.canonical, "commit", "-qm", "local")
    s.advance("one.md")
    result = syncMainCheckout((args) => run(s.canonical, args))
    expect(result.changed).toBe(false)
    expect(result.lines[0]).toContain("local main has 1 commit(s) that are not on origin/main and is 1 behind")
  })

  it("reports untracked scratch files without touching them, and says nothing when all is well", () => {
    const r = repo()
    expect(syncMainCheckout((args) => run(r.canonical, args))).toEqual({ lines: [], changed: false })
    writeFileSync(join(r.canonical, "PR194.diff"), "diff\n")
    mkdirSync(join(r.canonical, "scratch"))
    writeFileSync(join(r.canonical, "scratch", "notes.md"), "x\n")
    const result = syncMainCheckout((args) => run(r.canonical, args))
    expect(result.lines.join("\n")).toMatch(/2 untracked file\(s\) in the main checkout \(PR194\.diff, scratch\/\)/)
    expect(existsSync(join(r.canonical, "PR194.diff"))).toBe(true)
  })
})

describe("docpr_publish worktree flow", () => {
  const deps = (r: ReturnType<typeof repo>, gh: Run) => ({ canonical: r.canonical, worktreeRoot: r.root, projectKey: "app", git: run, gh })

  it("/spec: commits the PRD and spec on spec/<slug> in its own worktree, opens one PR and leaves main alone", () => {
    const r = repo()
    const { gh, calls } = fakeGh()
    const result = publishDocPR(
      {
        branch: "spec/app-layout",
        message: "docs: PRD and spec for app layout",
        files: [
          { path: "docs/prd/app-layout.md", content: "# PRD\n" },
          { path: "docs/spec/app-layout.md", content: "# Spec\n\n## Modules\n" },
        ],
        title: "Spec: app layout",
        body: "Review surface for the app layout spec.",
      },
      deps(r, gh),
    )
    expect(result.ok, result.content).toBe(true)
    expect(result.prURL).toBe("https://github.com/example/app/pull/200")
    expect(result.head).toMatch(/^[0-9a-f]{40}$/)
    expect(result.content).toContain(`PR head (full SHA for SPEC-APPROVAL-REQUEST): ${result.head}`)
    expect(git(r.origin, "rev-parse", "refs/heads/spec/app-layout")).toBe(result.head)
    expect(git(r.origin, "show", "spec/app-layout:docs/spec/app-layout.md")).toContain("## Modules")
    expect(git(r.origin, "rev-parse", "spec/app-layout~1")).toBe(git(r.origin, "rev-parse", "main"))
    const create = calls.find((c) => c[1] === "create")!
    expect(create.slice(0, 8)).toEqual(["pr", "create", "--base", "main", "--head", "spec/app-layout", "--title", "Spec: app layout"])
    expect(create[9].startsWith(join(r.canonical, ""))).toBe(false)
    expect(existsSync(docWorktreeDir(r.root, "app", "spec/app-layout"))).toBe(false)
    expectMainUntouched(r.canonical)
  })

  it("/doc-audit: branches from a fresh origin/main even when the main checkout is behind", () => {
    const r = repo()
    r.advance("newer.md")
    const before = git(r.canonical, "rev-parse", "HEAD")
    const { gh } = fakeGh()
    const result = publishDocPR(
      {
        branch: "spec/doc-audit-2026-12-17",
        message: "docs: doc audit 2026-12-17",
        files: [{ path: "docs/spec/doc-audit-2026-12-17.md", content: "# Doc audit\n" }],
        title: "Doc audit 2026-12-17",
        body: "Migration spec.",
      },
      deps(r, gh),
    )
    expect(result.ok, result.content).toBe(true)
    expect(git(r.origin, "rev-parse", "spec/doc-audit-2026-12-17~1")).toBe(git(r.origin, "rev-parse", "main"))
    expect(git(r.origin, "show", "spec/doc-audit-2026-12-17:newer.md")).toBe("newer.md")
    // The main checkout is not even fast-forwarded by a publish: only the sync moves it.
    expect(git(r.canonical, "rev-parse", "HEAD")).toBe(before)
    expectMainUntouched(r.canonical)
  })

  it("revises an open doc PR on its existing branch without opening a second one", () => {
    const r = repo()
    const fake = fakeGh([], (b) => git(r.origin, "rev-parse", `refs/heads/${b}`))
    const first = publishDocPR(
      { branch: "spec/app-layout", message: "docs: spec", files: [{ path: "docs/spec/app-layout.md", content: "# Spec\n\nOpen question: A\n" }], title: "Spec", body: "b" },
      deps(r, fake.gh),
    )
    expect(first.ok, first.content).toBe(true)
    const second = publishDocPR(
      {
        branch: "spec/app-layout",
        message: "docs: answer review",
        replace: [{ path: "docs/spec/app-layout.md", old: "Open question: A", new: "Decision: A" }],
        remove: ["docs/spec/old.md"],
      },
      deps(r, fake.gh),
    )
    expect(second.ok, second.content).toBe(true)
    expect(second.prURL).toBe(first.prURL)
    expect(second.content).toContain("updated")
    expect(fake.calls.filter((c) => c[1] === "create")).toHaveLength(1)
    expect(git(r.origin, "rev-parse", "spec/app-layout~1")).toBe(first.head)
    expect(git(r.origin, "show", "spec/app-layout:docs/spec/app-layout.md")).toContain("Decision: A")
    expect(run(r.origin, ["cat-file", "-e", "spec/app-layout:docs/spec/old.md"]).code).not.toBe(0)
    expectMainUntouched(r.canonical)
  })

  it("refuses paths outside the planning folders and bad branch names before touching anything", () => {
    const r = repo()
    const { gh, calls } = fakeGh()
    for (const input of [
      { branch: "spec/x", message: "m", files: [{ path: "src/app.ts", content: "x" }] },
      { branch: "spec/x", message: "m", files: [{ path: "docs/spec/../../etc.md", content: "x" }] },
      { branch: "main", message: "m", files: [{ path: "docs/spec/x.md", content: "x" }] },
      { branch: "spec/x", message: "m" },
    ]) {
      const result = publishDocPR(input as any, deps(r, gh))
      expect(result.ok).toBe(false)
      expect(result.content).toMatch(/^refused: .*nothing was changed$/)
    }
    expect(docPathProblem("docs/roadmap/README.md")).toBeUndefined()
    expect(docPathProblem("AGENTS.md")).toContain("may only change")
    expect(calls).toHaveLength(0)
    expectMainUntouched(r.canonical)
  })

  it("an abandoned or failed run removes its worktree; an unpushed commit keeps only its local branch", () => {
    const r = repo()
    const { gh } = fakeGh()
    // A failed replace aborts before commit: nothing is left at all.
    const failed = publishDocPR(
      { branch: "spec/x", message: "m", replace: [{ path: "docs/spec/old.md", old: "missing", new: "y" }] },
      deps(r, gh),
    )
    expect(failed.ok).toBe(false)
    expect(failed.content).toContain("occurs 0 times")
    expectMainUntouched(r.canonical)

    // The push is rejected: the worktree goes, the commit stays on the local branch.
    writeFileSync(join(r.origin, "hooks", "pre-receive"), "#!/bin/sh\necho rejected >&2\nexit 1\n", { mode: 0o755 })
    const rejected = publishDocPR(
      { branch: "spec/y", message: "m", files: [{ path: "docs/spec/y.md", content: "y\n" }], title: "t", body: "b" },
      deps(r, gh),
    )
    expect(rejected.ok).toBe(false)
    expect(rejected.content).toContain("git push")
    expect(rejected.content).toContain("keeps the unpushed commit")
    expect(existsSync(docWorktreeDir(r.root, "app", "spec/y"))).toBe(false)
    expect(git(r.canonical, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main")
    expect(git(r.canonical, "status", "--porcelain")).toBe("")
    // A retry refuses to clobber that commit.
    const retry = publishDocPR({ branch: "spec/y", message: "m", files: [{ path: "docs/spec/y.md", content: "y\n" }] }, deps(r, gh))
    expect(retry.content).toContain("has 1 commit(s) that are not on origin/main")
  })

  it("refuses a branch that the main checkout itself is on", () => {
    const r = repo()
    git(r.canonical, "switch", "-q", "-c", "spec/app-layout")
    const result = publishDocPR({ branch: "spec/app-layout", message: "m", files: [{ path: "docs/spec/a.md", content: "a" }] }, deps(r, fakeGh().gh))
    expect(result.ok).toBe(false)
    expect(result.content).toContain("the main checkout must be on main")
  })
})

describe("commands and skills use the worktree flow", () => {
  const read = (p: string) => readFileSync(p, "utf8")
  it("/spec, /doc-audit, /plan and the planning skills publish through docpr_publish", () => {
    for (const p of [
      "commands/spec.md",
      "commands/doc-audit.md",
      "commands/plan.md",
      "skills/oc/oc-plan-gateway/SKILL.md",
      "skills/oc/oc-doc-audit/SKILL.md",
      "skills/oc/oc-github/SKILL.md",
      "skills/oc/oc-worktree/SKILL.md",
      "AGENTS.md",
    ]) {
      const text = read(p)
      expect(text, p).toContain("docpr_publish")
      expect(text, p).not.toMatch(/[Cc]ommit (the PRD and spec|it|both)[^.]* on `spec\//)
    }
    expect(read("commands/doc-audit.md")).toContain("mktemp -d")
    expect(read("AGENTS.md")).toContain("mktemp -d")
  })
})

describe("review hardening", () => {
  const deps = (r: ReturnType<typeof repo>, gh: Run) => ({ canonical: r.canonical, worktreeRoot: r.root, projectKey: "app", git: run, gh })

  it("never writes through a symlink committed on the branch", () => {
    const r = repo()
    const outside = tmp("outside-")
    symlinkSync(outside, join(r.seed, "docs", "decisions"))
    git(r.seed, "add", "-A")
    git(r.seed, "commit", "-qm", "link")
    git(r.seed, "push", "-q", "origin", "main")
    const result = publishDocPR({ branch: "spec/x", message: "m", files: [{ path: "docs/decisions/0001.md", content: "pwned\n" }], title: "t", body: "b" }, deps(r, fakeGh().gh))
    expect(result.ok).toBe(false)
    expect(result.content).toContain("docs/decisions is a symlink")
    expect(existsSync(join(outside, "0001.md"))).toBe(false)
    expect(symlinkProblem(r.seed, "docs/spec/old.md")).toBeUndefined()
    expectMainUntouched(r.canonical)
  })

  it("keeps a leftover worktree that holds uncommitted files, and one on another branch", () => {
    const r = repo()
    const dir = docWorktreeDir(r.root, "app", "spec/x")
    mkdirSync(join(r.root, "app"), { recursive: true })
    git(r.canonical, "worktree", "add", "-q", "-b", "spec/x", dir, "origin/main")
    writeFileSync(join(dir, "docs", "spec", "draft.md"), "unsaved\n")
    const result = publishDocPR({ branch: "spec/x", message: "m", files: [{ path: "docs/spec/x.md", content: "x" }] }, deps(r, fakeGh().gh))
    expect(result.content).toContain("holds uncommitted or ignored files")
    expect(readFileSync(join(dir, "docs", "spec", "draft.md"), "utf8")).toBe("unsaved\n")

    git(dir, "switch", "-q", "-c", "spec/other")
    rmSync(join(dir, "docs", "spec", "draft.md"))
    const other = publishDocPR({ branch: "spec/x", message: "m", files: [{ path: "docs/spec/x.md", content: "x" }] }, deps(r, fakeGh().gh))
    expect(other.content).toContain("is on spec/other, not spec/x")
    expect(existsSync(dir)).toBe(true)
    expect(docWorktreeDir(r.root, "app", "spec/a-b")).not.toBe(docWorktreeDir(r.root, "app", "spec/a/b"))
  })

  it("reports a PR whose live head is not the commit it pushed", () => {
    const r = repo()
    const { gh } = fakeGh([{ branch: "spec/x", url: "https://github.com/example/app/pull/7" }], () => "f".repeat(40))
    git(r.seed, "push", "-q", "origin", "main:refs/heads/spec/x")
    const result = publishDocPR({ branch: "spec/x", message: "m", files: [{ path: "docs/spec/x.md", content: "x\n" }] }, deps(r, gh))
    expect(result.ok).toBe(false)
    expect(result.content).toContain(`has head ${"f".repeat(40)}`)
    expectMainUntouched(r.canonical)
  })

  it("sync never overwrites an ignored local file that main starts tracking", () => {
    const r = repo()
    writeFileSync(join(r.canonical, ".git", "info", "exclude"), "local.env\n")
    writeFileSync(join(r.canonical, "local.env"), "SECRET=mine\n")
    r.advance("local.env")
    const result = syncMainCheckout((args) => run(r.canonical, args))
    expect(result.changed).toBe(false)
    expect(result.lines.join("\n")).toContain("the fast-forward failed")
    expect(readFileSync(join(r.canonical, "local.env"), "utf8")).toBe("SECRET=mine\n")
  })

  it("sync leaves a detached HEAD whose commit is on no branch", () => {
    const r = repo()
    git(r.canonical, "switch", "-q", "--detach")
    writeFileSync(join(r.canonical, "lost.md"), "x\n")
    git(r.canonical, "add", "-A")
    git(r.canonical, "commit", "-qm", "detached work")
    const tip = git(r.canonical, "rev-parse", "HEAD")
    const result = syncMainCheckout((args) => run(r.canonical, args))
    expect(result.changed).toBe(false)
    expect(git(r.canonical, "rev-parse", "HEAD")).toBe(tip)
    expect(result.lines[0]).toContain(`detached HEAD whose commit ${tip} is on no branch`)
    expect(result.lines[0]).toContain(`git branch <name> ${tip}`)
  })
})

describe("PR lookup is pinned to origin", () => {
  it("reads owner/name from GitHub remote URLs", () => {
    expect(githubRepoOf("https://github.com/RoborewDev/blocshed.git\n")).toBe("RoborewDev/blocshed")
    expect(githubRepoOf("git@github.com:RoborewDev/blocshed.git")).toBe("RoborewDev/blocshed")
    expect(githubRepoOf("ssh://git@github.com/RoborewDev/blocshed")).toBe("RoborewDev/blocshed")
    expect(githubRepoOf("/tmp/origin.git")).toBeUndefined()
  })

  it("passes --repo <origin> to gh when origin is on GitHub", () => {
    const r = repo()
    // origin names GitHub; insteadOf below routes git's traffic to the local bare repo.
    git(r.canonical, "remote", "set-url", "origin", "git@github.com:RoborewDev/blocshed.git")
    git(r.canonical, "remote", "set-url", "--push", "origin", "https://github.com/RoborewDev/blocshed.git")
    const calls: string[][] = []
    const gh: Run = (_c, args) => {
      calls.push(args)
      return args[1] === "list" ? { code: 0, out: "[]" } : { code: 0, out: "https://github.com/RoborewDev/blocshed/pull/1\n" }
    }
    const local: Run = (cwd, args) =>
      args[0] === "remote" ? run(cwd, args) : run(cwd, ["-c", `url.${r.origin}.insteadOf=https://github.com/RoborewDev/blocshed.git`, "-c", `url.${r.origin}.insteadOf=git@github.com:RoborewDev/blocshed.git`, ...args])
    const result = publishDocPR(
      { branch: "spec/x", message: "m", files: [{ path: "docs/spec/x.md", content: "x\n" }], title: "t", body: "b" },
      { canonical: r.canonical, worktreeRoot: r.root, projectKey: "app", git: local, gh },
    )
    expect(result.ok, result.content).toBe(true)
    for (const c of calls) expect(c.slice(2, 4)).toEqual(["--repo", "RoborewDev/blocshed"])
  })
})
