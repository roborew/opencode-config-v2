import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ execSync: vi.fn() }))
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>()
  return { ...actual, execSync: mocks.execSync }
})

import worktreePlugin from "../../plugins/oc-worktree/index"
import { orphanSandboxes, planSessionPrune, summariseDeletions, toMillis } from "../../plugins/oc-worktree/cleanup"

const tmpDirs: string[] = []
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true })
})
const tmp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

const DAY = 86_400_000
const NOW = 1_800_000_000_000

describe("planSessionPrune", () => {
  const base = tmp("prune-")
  const main = join(base, "repo")
  const live = join(base, "wt", "slice-2")
  mkdirSync(main, { recursive: true })
  mkdirSync(live, { recursive: true })
  writeFileSync(join(live, ".git"), "gitdir: elsewhere\n") // linked worktree
  mkdirSync(join(main, ".git"))
  const gone = join(base, "wt", "slice-1")
  const s = (id: string, dir: string, ageDays: number, extra: Record<string, unknown> = {}) => ({
    id,
    location: { directory: dir },
    time: { created: NOW - ageDays * DAY, updated: NOW - ageDays * DAY },
    ...extra,
  })

  it("deletes gone-folder and idle main-checkout sessions, keeps the rest", () => {
    const plan = planSessionPrune(
      [
        s("gone", gone, 20),
        s("gone-child", gone, 20, { parentID: "gone" }),
        s("gone-fresh", gone, 0),
        s("live", live, 30),
        s("main-old", main, 20),
        s("main-new", main, 1),
        s("main-mid", main, 3),
        s("running", main, 40),
        s("nodir", "", 40),
      ],
      { now: NOW, olderThanMs: 7 * DAY, protectedIDs: new Set(["running"]) },
    )
    expect(plan.delete.map((d) => [d.id, d.reason])).toEqual([
      ["gone", "gone"],
      ["main-old", "idle"],
    ])
    expect(plan.delete[0].children).toEqual(["gone-child"])
    expect(plan.kept).toEqual({ inWorktree: 1, recent: 2, newest: 1, protected: 1, noDirectory: 1 })
  })

  it("keeps a whole family when any member is protected", () => {
    const plan = planSessionPrune(
      [s("p", gone, 20), s("c", gone, 20, { parentID: "p" })],
      { now: NOW, olderThanMs: 7 * DAY, protectedIDs: new Set(["c"]) },
    )
    expect(plan.delete).toEqual([])
  })

  it("never deletes the only session in a checkout", () => {
    const plan = planSessionPrune([s("only", main, 400)], { now: NOW, olderThanMs: 7 * DAY, protectedIDs: new Set() })
    expect(plan.delete).toEqual([])
  })

  it("summarises by folder", () => {
    const lines = summariseDeletions([
      { id: "a", directory: "/r", reason: "idle", children: ["x"] },
      { id: "b", directory: "/r", reason: "idle", children: [] },
      { id: "c", directory: "/w/1", reason: "gone", children: [] },
    ])
    expect(lines).toEqual(["  2 in /r (+1 sub-sessions)", "  1 in /w/1 (folder gone)"])
  })

  it("reads the time formats sessions can carry", () => {
    expect(toMillis(1_700_000_000)).toBe(1_700_000_000_000)
    expect(toMillis(1_700_000_000_000)).toBe(1_700_000_000_000)
    expect(toMillis("2026-01-01T00:00:00Z")).toBe(Date.parse("2026-01-01T00:00:00Z"))
    expect(toMillis({ epochMillis: 5 })).toBe(5)
    expect(toMillis(undefined)).toBeUndefined()
  })
})

describe("orphanSandboxes", () => {
  it("lists only s<N>-<hash> projects whose compose folder is gone", () => {
    const present = tmp("orphan-")
    const out = orphanSandboxes([
      { Name: "s7-abc123", Status: "running(2)", ConfigFiles: "/gone/slice-7/compose.yml" },
      { Name: "s8-def456", Status: "running(1)", ConfigFiles: join(present, "compose.yml") },
      { Name: "myapp", Status: "running(1)", ConfigFiles: "/gone/x/compose.yml" },
      { Name: "s9-0a0a0a", Status: "exited(1)" },
    ])
    expect(out).toEqual([{ id: "s7-abc123", worktree: "/gone/slice-7", status: "running(2)" }])
  })
})

describe("slice_cleanup tool", () => {
  beforeEach(() => {
    mocks.execSync.mockReset()
    // git worktree list --porcelain: no linked worktrees; docker unreachable.
    mocks.execSync.mockImplementation((command: string) => {
      if (command.startsWith("docker")) throw Object.assign(new Error("no docker"), { status: 1 })
      return Buffer.from("")
    })
  })

  async function setup(canonical: string, sessions: any[]) {
    const tools = new Map<string, any>()
    const ctx = {
      options: { worktreeRoot: tmp("root-") },
      location: { directory: canonical, project: { id: "project", canonical } },
      storage: { get: vi.fn(), set: vi.fn(), remove: vi.fn(), scan: vi.fn(async () => ({ entries: [] })) },
      worktree: { transform: async (cb: any) => cb({ add: vi.fn() }), remove: vi.fn() },
      tool: { transform: async (cb: any) => cb({ namespace: vi.fn(), add: (t: any) => tools.set(t.name, t) }) },
      session: {
        get: vi.fn(async ({ sessionID }: any) => ({ id: sessionID, location: { directory: sessionID === "elsewhere" ? "/tmp" : canonical } })),
        list: vi.fn(async (input: any) => ({ data: input?.archived === true ? [] : sessions, cursor: {} })),
        active: vi.fn(async () => ({})),
        remove: vi.fn(async (_input: any): Promise<void> => undefined),
        update: vi.fn(),
        interrupt: vi.fn(),
        prompt: vi.fn(),
        command: vi.fn(),
        create: vi.fn(),
      },
    }
    await worktreePlugin.setup(ctx as any)
    return { tool: tools.get("cleanup"), session: ctx.session }
  }

  const old = (id: string, dir: string, extra: Record<string, unknown> = {}) => ({
    id,
    location: { directory: dir },
    time: { created: Date.now() - 30 * DAY, updated: Date.now() - 30 * DAY },
    ...extra,
  })

  it("reports without deleting, then deletes children first on apply", async () => {
    const canonical = tmp("cleanup-canonical-")
    const sessions = [
      old("caller", canonical, { time: { updated: Date.now() } }),
      old("stale", canonical),
      old("gone", "/no/such/worktree"),
      old("gone-kid", "/no/such/worktree", { parentID: "gone" }),
    ]
    const { tool, session } = await setup(canonical, sessions)

    const report = await tool.execute({}, { sessionID: "caller" })
    expect(report.content).toContain("REPORT")
    expect(report.content).toContain("Sessions: 2 to delete (+1 sub-sessions)")
    expect(report.content).toContain("apply: true")
    expect(session.remove).not.toHaveBeenCalled()

    const applied = await tool.execute({ apply: true }, { sessionID: "caller" })
    expect(applied.content).toContain("deleted 2 session(s)")
    const removed = session.remove.mock.calls.map((c: any[]) => c[0].sessionID)
    expect(removed).toEqual(expect.arrayContaining(["stale", "gone", "gone-kid"]))
    expect(removed.indexOf("gone-kid")).toBeLessThan(removed.indexOf("gone"))
    expect(removed).not.toContain("caller")
  })

  it("refuses outside the main checkout", async () => {
    const canonical = tmp("cleanup-canonical-")
    const { tool, session } = await setup(canonical, [])
    const res = await tool.execute({ apply: true }, { sessionID: "elsewhere" })
    expect(res.content).toContain("BLOCKED")
    expect(session.remove).not.toHaveBeenCalled()
  })
})
