import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ execSync: vi.fn() }))
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>()
  return { ...actual, execSync: mocks.execSync }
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
  return { canonical, tick }
}

describe("/autopilot on and off", () => {
  it("does no slice work in a project that never turned it on; only the pipeline label pass reads GitHub", async () => {
    const { canonical, tick } = await setup()
    writeSlice(canonical, { issue: 5, title: "x", labels: [], branch: "slice/5-x", directory: "/nowhere", state: "building", createdAt: 1 } as any)
    const result = await tick("run")
    expect(result.content).toMatch(/^off \(never turned on in this project\): no slice work done/)
    const commands = mocks.execSync.mock.calls.map((c) => String(c[0]))
    expect(commands.every((c) => /^gh repo view /.test(c))).toBe(true)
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
