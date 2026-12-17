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
import { autopilotOff, readAutopilot, updateAutopilot, writeSlice } from "../../plugins/shared/slice-store"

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

describe("autopilotOff", () => {
  const boot = 1_000_000
  it("is off until turned on, and off again after a restart", () => {
    expect(autopilotOff({}, boot)).toMatch(/never turned on/)
    expect(autopilotOff({ paused: true }, boot)).toBe("paused")
    expect(autopilotOff({ paused: false }, boot)).toMatch(/restarted/)
    expect(autopilotOff({ paused: false, resumedBoot: boot - 60_000 }, boot)).toMatch(/restarted/)
    expect(autopilotOff({ paused: false, resumedBoot: boot + 2 }, boot)).toBeUndefined()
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

  it("turns on from Build, records that session as the coordinator, and is off again after a restart", async () => {
    const { canonical, tick } = await setup()
    const on = await tick("on", "build-7")
    expect(on.content).toContain("autopilot ON")
    expect(on.content).toContain("build-7")
    expect(readAutopilot(canonical).coordinatorSessionID).toBe("build-7")
    expect((await tick("status")).content).toMatch(/^autopilot: ON/)

    // A server started after it was turned on: off again.
    updateAutopilot(canonical, (s) => ({ ...s, resumedBoot: (s.resumedBoot ?? 0) - 3_600_000 }))
    expect((await tick("status")).content).toMatch(/^autopilot: OFF — off since the server restarted/)

    const off = await tick("off")
    expect(off.content).toContain("autopilot OFF")
    expect(readAutopilot(canonical).paused).toBe(true)
  })
})
