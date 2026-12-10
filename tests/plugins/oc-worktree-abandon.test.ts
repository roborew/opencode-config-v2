import { existsSync, mkdtempSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ execSync: vi.fn() }))
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>()
  return { ...actual, execSync: mocks.execSync }
})

import worktreePlugin from "../../plugins/oc-worktree/index"
import type { SliceRecord } from "../../plugins/oc-worktree/lib"
import { writeSandboxRecord } from "../../plugins/shared/sandbox-state"
import { readSlice, writeSlice } from "../../plugins/shared/slice-store"

const tmpDirs: string[] = []
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true })
})
const tmp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

const savedEnv = { OC_SANDBOX_BACKEND: process.env.OC_SANDBOX_BACKEND, OC_SANDBOX_URL: process.env.OC_SANDBOX_URL, OC_SANDBOX_TOKEN: process.env.OC_SANDBOX_TOKEN }
afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

let prState = "OPEN"
const commands = () => mocks.execSync.mock.calls.map((c) => String(c[0]))

beforeEach(() => {
  prState = "OPEN"
  mocks.execSync.mockReset()
  mocks.execSync.mockImplementation((command: string) => {
    if (command.startsWith("gh pr view")) return Buffer.from(JSON.stringify({ state: prState, number: 12 }))
    if (command.startsWith("git status --porcelain")) return Buffer.from(" M src/a.ts\n?? notes.md\n")
    if (command.startsWith("git log --oneline")) return Buffer.from("abc123 wip\n")
    if (command.startsWith("gh issue view")) return Buffer.from("slice\npriority:high\nstatus:in-progress\nstatus:conflict\nclaude:needs-human\nclaude:skip\n")
    return Buffer.from("")
  })
  delete process.env.OC_SANDBOX_BACKEND
  delete process.env.OC_SANDBOX_URL
  delete process.env.OC_SANDBOX_TOKEN
})

function slice(issue: number) {
  const canonical = tmp("abandon-canonical-")
  const root = tmp("abandon-root-")
  const directory = join(root, `slice-${issue}-too-big`)
  mkdirSync(directory, { recursive: true })
  const record: SliceRecord = {
    issue,
    title: "Too big",
    labels: ["slice"],
    branch: `slice/${issue}-too-big`,
    directory,
    sessionID: `worker-${issue}`,
    coordinatorSessionID: "coordinator",
    state: "building",
    createdAt: 1,
  }
  return { canonical, root, record }
}

async function setup(canonical: string, worktreeRoot: string, record: SliceRecord) {
  const tools = new Map<string, any>()
  writeSlice(canonical, record)
  // The real removal deletes the folder; the worker session is only deleted once it is gone.
  const remove = vi.fn(async (input: any): Promise<void> => rmSync(input.directory, { recursive: true, force: true }))
  const ctx = {
    options: { worktreeRoot },
    location: { directory: canonical, project: { id: "project", canonical } },
    storage: {
      get: vi.fn(async () => undefined),
      set: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
      scan: vi.fn(async () => ({ entries: [], next: undefined })),
    },
    worktree: { transform: async (callback: any) => callback({ add: vi.fn() }), remove },
    tool: { transform: async (callback: any) => callback({ namespace: vi.fn(), add: (tool: any) => tools.set(tool.name, tool) }) },
    session: {
      get: vi.fn(async ({ sessionID }: { sessionID: string }) => ({
        location: { directory: sessionID === "coordinator" ? canonical : record.directory },
      })),
      list: vi.fn(async () => []),
      prompt: vi.fn(async () => undefined),
      create: vi.fn(async () => ({ id: "x" })),
      command: vi.fn(async () => undefined),
      update: vi.fn(async (_input: any): Promise<void> => undefined),
      interrupt: vi.fn(async (_input: any) => ({ interrupted: true })),
      remove: vi.fn(async (_input: any): Promise<void> => undefined),
    },
  }
  await worktreePlugin.setup(ctx as any)
  return { tools, remove, session: ctx.session }
}

describe("slice_abandon", () => {
  it("only reports without confirm, naming the work that would be lost", async () => {
    const { canonical, root, record } = slice(21)
    const { tools, remove, session } = await setup(canonical, root, record)
    const result = await tools.get("abandon").execute({ issues: [21] }, { sessionID: "coordinator" })

    expect(result.content).toContain("REPORT")
    expect(result.content).toContain("PR #12 open (would be closed)")
    expect(result.content).toContain("LOSES 2 uncommitted file(s), 1 unpushed commit(s)")
    expect(remove).not.toHaveBeenCalled()
    expect(session.interrupt).not.toHaveBeenCalled()
    expect(commands().some((c) => c.startsWith("gh pr close") || c.includes("push origin --delete"))).toBe(false)
    expect(readSlice(canonical, 21)).toBeTruthy()
  })

  it("tears the slice down and unlabels the issue on confirm", async () => {
    const { canonical, root, record } = slice(22)
    const { tools, remove, session } = await setup(canonical, root, record)
    const result = await tools.get("abandon").execute({ all: true, confirm: true }, { sessionID: "coordinator" })

    expect(result.content).toContain("#22 (slice/22-too-big): abandoned")
    expect(session.interrupt).toHaveBeenCalledWith({ sessionID: "worker-22", resume: false })
    expect(remove).toHaveBeenCalledWith({ projectID: "project", directory: record.directory, force: true })
    expect(existsSync(record.directory)).toBe(false)
    const run = commands()
    expect(run.some((c) => c.startsWith("gh pr close 12"))).toBe(true)
    expect(run.some((c) => c.startsWith('git branch -D "slice/22-too-big"'))).toBe(true)
    expect(run.some((c) => c.startsWith('git push origin --delete "slice/22-too-big"'))).toBe(true)
    expect(run.some((c) => c.startsWith("gh issue edit 22") && c.includes("--remove-label 'status:in-progress'") && c.includes("--remove-label 'status:conflict'") && c.includes("--remove-label 'claude:needs-human'"))).toBe(true)
    for (const kept of ["'slice'", "'priority:high'", "'claude:skip'"]) expect(run.some((c) => c.startsWith("gh issue edit 22") && c.includes(kept))).toBe(false)
    expect(session.remove).toHaveBeenCalledWith({ sessionID: "worker-22" })
    expect(readSlice(canonical, 22)).toBeUndefined()
  })

  it("never abandons a slice whose PR is merged", async () => {
    prState = "MERGED"
    const { canonical, root, record } = slice(23)
    const { tools, remove } = await setup(canonical, root, record)
    const result = await tools.get("abandon").execute({ issues: [23], confirm: true }, { sessionID: "coordinator" })

    expect(result.content).toContain("PR is merged, skipped")
    expect(remove).not.toHaveBeenCalled()
    expect(readSlice(canonical, 23)).toBeTruthy()
  })

  it("keeps the worktree and record when the sandbox cannot be torn down", async () => {
    const { canonical, root, record } = slice(24)
    writeSandboxRecord(canonical, "24", { id: "s24-abc123", backend: "sysbox", worktree: record.directory, createdAt: 1 })
    const { tools, remove } = await setup(canonical, root, record)
    const result = await tools.get("abandon").execute({ issues: [24], confirm: true }, { sessionID: "coordinator" })

    expect(result.content).toContain("NOT abandoned, sandbox teardown failed")
    expect(remove).not.toHaveBeenCalled()
    expect(commands().some((c) => c.startsWith("gh pr close"))).toBe(false)
    expect(readSlice(canonical, 24)).toBeTruthy()
  })

  it("runs from the main checkout only", async () => {
    const { canonical, root, record } = slice(25)
    const { tools } = await setup(canonical, root, record)
    const result = await tools.get("abandon").execute({ all: true, confirm: true }, { sessionID: "worker-25" })
    expect(result.content).toMatch(/^BLOCKED: run slice_abandon from the main checkout/)
    expect(readSlice(canonical, 25)).toBeTruthy()
  })
})
