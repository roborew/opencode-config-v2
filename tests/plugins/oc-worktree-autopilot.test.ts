import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ execSync: vi.fn(), execFile: vi.fn() }))
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>()
  return { ...actual, execSync: mocks.execSync, execFile: mocks.execFile }
})

import worktreePlugin from "../../plugins/oc-worktree/index"
import { autopilotOff, noteBoot, readAutopilot, updateAutopilot, writeSlice } from "../../plugins/shared/slice-store"

const tmpDirs: string[] = []
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true })
})
const tmp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

beforeEach(() => {
  mocks.execSync.mockReset()
  mocks.execSync.mockImplementation(() => Buffer.from(""))
})

const H = 3_600_000

describe("autopilotOff", () => {
  const now = 100 * H
  it("is off until turned on, and stays on whatever the server start time", () => {
    expect(autopilotOff({}, now)).toMatch(/never turned on/)
    expect(autopilotOff({ paused: true }, now)).toBe("paused")
    expect(autopilotOff({ paused: false, resumedBoot: now - 50 * H }, now)).toBeUndefined()
  })

  it("keeps a project the old restart rule had switched off, until it is turned on again", () => {
    const old = { paused: false, resumedAt: now - 5 * H, resumedBoot: now - 6 * H, lastTick: { at: now - H, outcome: "off since the server restarted; pipeline labels: x" } }
    expect(autopilotOff(old, now)).toBe("off since the server restarted")
    expect(noteBoot(old, now)).toBe(old)
    expect(autopilotOff({ ...old, keepsOn: true }, now)).toBeUndefined()
  })

  it("holds after three restarts within two hours, until two hours after the last", () => {
    const held = noteBoot({ paused: false, resumedBoot: now - H, restarts: [now - 1.5 * H, now - H] }, now)
    expect(autopilotOff(held, now)).toMatch(/^holding until .*restarted 3 or more times/)
    expect(autopilotOff(held, now + 2 * H - 1)).toMatch(/^holding/)
    expect(autopilotOff(held, now + 2 * H)).toBeUndefined()
    expect(autopilotOff(noteBoot({ paused: false, restarts: [now - H] }, now), now)).toBeUndefined()
    expect(autopilotOff(noteBoot({ paused: false, restarts: [now - 2 * H, now - H] }, now), now)).toBeUndefined()
    // A later restart during the hold extends it, though the last three now span more than two hours.
    const again = noteBoot(held, now + 1.6 * H)
    expect(again.heldUntil).toBe(now + 3.6 * H)
    expect(autopilotOff(again, now + 3 * H)).toMatch(/^holding/)
  })
})

describe("noteBoot", () => {
  it("records a new server start once, and only for a project that is on", () => {
    const on = { paused: false, resumedBoot: 1_000_000 }
    expect(noteBoot(on, 1_000_002)).toBe(on)
    const next = noteBoot(on, 2_000_000)
    expect(next).toMatchObject({ paused: false, resumedBoot: 2_000_000, restarts: [2_000_000], workersOwedResume: true })
    expect(noteBoot(next, 2_000_001)).toBe(next)
    for (const off of [{}, { paused: true }]) expect(noteBoot(off, 2_000_000)).toBe(off)
  })
})

async function setup() {
  const canonical = tmp("autopilot-canonical-")
  mkdirSync(join(canonical, ".git", "opencode"), { recursive: true })
  const tools = new Map<string, any>()
  const ctx = {
    options: { worktreeRoot: tmp("autopilot-root-") },
    location: { directory: canonical, project: { id: "project", canonical } },
    storage: {
      get: vi.fn(async () => undefined),
      set: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
      scan: vi.fn(async () => ({ entries: [], next: undefined })),
    },
    worktree: { transform: async (callback: any) => callback({ add: vi.fn() }), remove: vi.fn() },
    tool: { transform: async (callback: any) => callback({ namespace: vi.fn(), add: (tool: any) => tools.set(tool.name, tool) }) },
    session: {
      get: vi.fn(async () => ({ location: { directory: canonical } })),
      list: vi.fn(async () => []),
      prompt: vi.fn(async () => undefined),
      interrupt: vi.fn(async () => ({ interrupted: false })),
      remove: vi.fn(async () => undefined),
    },
  }
  await worktreePlugin.setup(ctx as any)
  const tick = (action: string, sessionID = "build-1") => tools.get("tick").execute({ action }, { sessionID })
  return { canonical, tick, ctx }
}

describe("/autopilot on and off", () => {
  it("does no slice work in a project that never turned it on; only the pipeline label pass reads GitHub", async () => {
    const { canonical, tick } = await setup()
    writeSlice(canonical, { issue: 5, title: "x", labels: [], branch: "slice/5-x", directory: "/nowhere", state: "building", createdAt: 1 } as any)
    const result = await tick("run")
    expect(result.content).toMatch(/^off \(never turned on in this project\): no slice work done/)
    // The main-checkout check runs on every tick, also with autopilot off;
    // with no readable branch it stops at its one probe.
    const all = mocks.execSync.mock.calls.map((c) => String(c[0]))
    const probe = "git 'rev-parse' '--abbrev-ref' 'HEAD'"
    expect(all.filter((c) => c === probe)).toHaveLength(1)
    expect(all.filter((c) => c !== probe).every((c) => /^gh repo view /.test(c))).toBe(true)
  })

  it("with the autopilot off, still labels an orphaned PR, and wakes or starts nothing", async () => {
    const { canonical, tick, ctx } = await setup()
    writeFileSync(join(canonical, "AGENTS.md"), "---\nreview:\n  reviewers:\n    claude:\n      kind: claude-contract\n      authors: [roborew]\n      timeout_hours: 3\n---\n")
    mocks.execSync.mockImplementation((command: string) => {
      if (command.startsWith("gh repo view")) return Buffer.from("https://github.com/o/fatebox\n")
      if (command.startsWith("gh pr list --state open")) {
        return Buffer.from(JSON.stringify([{ number: 171, headRefName: "feature/x", isDraft: false, labels: [], author: { login: "roborew", is_bot: false }, body: "Closes #156" }]))
      }
      if (command.startsWith("gh issue view 156")) return Buffer.from(JSON.stringify({ state: "OPEN", labels: [{ name: "slice" }, { name: "status:ready" }] }))
      return Buffer.from("")
    })
    const graphql = {
      data: {
        viewer: { login: "roborew" },
        repository: {
          pullRequest: {
            number: 171, url: "u", state: "OPEN", mergeable: "MERGEABLE", headRefName: "feature/x", headRefOid: "ceb1b22000000000000000000000000000000000",
            createdAt: new Date().toISOString(),
            reviews: { nodes: [] }, comments: { pageInfo: { hasPreviousPage: false }, nodes: [] }, labels: { nodes: [] }, labelEvents: { nodes: [] },
            reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
            statusCheckRollup: { state: "SUCCESS", contexts: { pageInfo: { hasNextPage: false }, nodes: [{ name: "ci-ok", conclusion: "SUCCESS" }] } },
          },
        },
      },
    }
    mocks.execFile.mockImplementation((_file: string, _args: string[], _opts: any, callback: any) => callback(null, Buffer.from(JSON.stringify(graphql)), Buffer.from("")))
    const result = await tick("run")
    expect(result.content).toMatch(/^off \(never turned on in this project\): no slice work done/)
    expect(result.content).toContain("PR #171 (no slice record): +status:claude-review")
    const commands = mocks.execSync.mock.calls.map((c) => String(c[0]))
    expect(commands.some((c) => c.startsWith("gh pr edit 171") && c.includes("--add-label") && c.includes("status:claude-review"))).toBe(true)
    expect(commands.some((c) => c.startsWith("gh issue edit 156") && c.includes("status:in-review") && c.includes("--remove-label") && c.includes("status:ready"))).toBe(true)
    expect(ctx.session.prompt).not.toHaveBeenCalled()
  })

  it("turns on from Build, records that session as the coordinator, and turns off by command", async () => {
    const { canonical, tick } = await setup()
    const on = await tick("on", "build-7")
    expect(on.content).toContain("autopilot ON")
    expect(on.content).toContain("build-7")
    expect(readAutopilot(canonical).coordinatorSessionID).toBe("build-7")
    expect((await tick("status")).content).toMatch(/^autopilot: ON/)

    const off = await tick("off")
    expect(off.content).toContain("autopilot OFF")
    expect(readAutopilot(canonical).paused).toBe(true)
  })
})

describe("after a server restart (ADR 0043)", () => {
  /** A worker that was building, and enough of GitHub for a tick to take the lock and run. */
  const withWorker = async () => {
    const env = await setup()
    mocks.execSync.mockImplementation((command: string) => {
      if (command.startsWith("gh repo view")) return Buffer.from("https://github.com/o/fatebox\n")
      if (/^gh (issue|pr) list/.test(command)) return Buffer.from("[]")
      return Buffer.from("")
    })
    writeSlice(env.canonical, { issue: 5, title: "x", labels: [], branch: "slice/5-x", directory: env.canonical, sessionID: "worker-5", state: "building", createdAt: 1 } as any)
    return env
  }
  const restart = (canonical: string) =>
    updateAutopilot(canonical, (s) => ({ ...s, resumedBoot: (s.resumedBoot ?? 0) - 10 * H }))
  const sent = (ctx: any, sessionID: string, text: RegExp) =>
    ctx.session.prompt.mock.calls.filter(([p]: any) => p.sessionID === sessionID && text.test(p.text)).length

  it("carries on, and tells the worker and the coordinator once", async () => {
    const { canonical, tick, ctx } = await withWorker()
    await tick("on")
    restart(canonical)
    expect((await tick("run")).content).not.toMatch(/^off|no slice work done/)
    await tick("run")
    expect((await tick("status")).content).toMatch(/^autopilot: ON \(/)
    expect(sent(ctx, "worker-5", /^RESUME \(OpenCode restarted/)).toBe(1)
    expect(sent(ctx, "build-1", /^OpenCode restarted/)).toBe(1)
  })

  it("stays off when it was off", async () => {
    const { canonical, tick, ctx } = await withWorker()
    await tick("on")
    await tick("off")
    restart(canonical)
    expect((await tick("run")).content).toMatch(/^paused: no slice work done/)
    expect(sent(ctx, "worker-5", /OpenCode restarted/)).toBe(0)
  })

  it("holds after the third restart in two hours, and /autopilot on ends the hold", async () => {
    const { canonical, tick, ctx } = await withWorker()
    await tick("on")
    const now = Date.now()
    updateAutopilot(canonical, (s) => ({ ...s, resumedBoot: now - H / 2, restarts: [now - H, now - H / 2] }))
    expect((await tick("run")).content).toMatch(/^holding until .*no slice work done/)
    expect((await tick("status")).content).toMatch(/^autopilot: ON, but holding until/)
    expect(sent(ctx, "worker-5", /OpenCode restarted/)).toBe(0)
    expect(sent(ctx, "build-1", /HOLDING/)).toBe(1)
    await tick("on")
    expect((await tick("run")).content).not.toMatch(/holding/)
    expect((await tick("status")).content).toMatch(/^autopilot: ON \(/)
  })

  it("tells the workers when a hold ends by itself", async () => {
    const { canonical, tick, ctx } = await withWorker()
    await tick("on")
    const now = Date.now()
    updateAutopilot(canonical, (s) => ({ ...s, heldUntil: now - H, workersOwedResume: true }))
    await tick("run")
    expect(sent(ctx, "worker-5", /^RESUME \(OpenCode restarted/)).toBe(1)
  })

  it("tries again next tick when a worker or the coordinator could not be told", async () => {
    const { canonical, tick, ctx } = await withWorker()
    writeSlice(canonical, { issue: 6, title: "y", labels: [], branch: "slice/6-y", directory: canonical, sessionID: "worker-6", state: "building", createdAt: 1 } as any)
    await tick("on")
    restart(canonical)
    const failing = new Set(["worker-5", "build-1"])
    ;(ctx.session.prompt as any).mockImplementation(async (p: any) => {
      if (failing.delete(p.sessionID)) throw new Error("busy")
      return undefined
    })
    await tick("run")
    await tick("run")
    await tick("run")
    // One failed try and one that arrived; the worker that was reached is told once.
    expect(sent(ctx, "worker-5", /^RESUME \(OpenCode restarted/)).toBe(2)
    expect(sent(ctx, "worker-6", /^RESUME \(OpenCode restarted/)).toBe(1)
    expect(sent(ctx, "build-1", /^OpenCode restarted/)).toBe(2)
  })

  it("a tick from before /autopilot on cannot switch it off again by finishing late", async () => {
    const { canonical, tick } = await withWorker()
    await tick("on")
    updateAutopilot(canonical, (s) => ({ ...s, lastTick: { at: Date.now() + 1000, outcome: "off since the server restarted" } }))
    expect((await tick("status")).content).toMatch(/^autopilot: ON \(/)
  })
})
