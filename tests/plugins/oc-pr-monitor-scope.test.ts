import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ execSync: vi.fn(), execFile: vi.fn() }))
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>()
  return { ...actual, execSync: mocks.execSync, execFile: mocks.execFile }
})

import monitorPlugin from "../../plugins/oc-pr-monitor/index"
import { watchStorageKey } from "../../plugins/oc-pr-monitor/lib"
import type { SliceRecord } from "../../plugins/oc-worktree/lib"
import { readSlice, writeSlice } from "../../plugins/shared/slice-store"

/**
 * The 10 Dec incident (ADR 0021): plugin storage is shared by every project's
 * instance. Each instance re-armed every project's watches, found no slice
 * record under its own checkout, and saved the watch as stopped.
 */

const tempDirs: string[] = []
const dir = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(d)
  return d
}

function sharedStorage() {
  const values = new Map<string, any>()
  return {
    values,
    get: async (key: string) => structuredClone(values.get(key)),
    set: async (key: string, value: any) => void values.set(key, structuredClone(value)),
    remove: async (key: string) => void values.delete(key),
    scan: async ({ prefix }: { prefix: string }) => ({
      entries: [...values].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value: structuredClone(value) })),
      next: undefined,
    }),
  }
}

async function instance(storage: ReturnType<typeof sharedStorage>, canonical: string, worktree: string) {
  const tools = new Map<string, any>()
  const prompt = vi.fn(async (_input: any) => undefined)
  const dispose = await monitorPlugin.setup({
    options: { intervalMs: 1000 },
    location: { directory: canonical, project: { canonical } },
    storage,
    tool: { transform: async (callback: any) => callback({ namespace: vi.fn(), add: (tool: any) => tools.set(tool.name, tool) }) },
    session: { get: async () => ({ location: { directory: worktree } }), prompt },
  } as any)
  return { tools, prompt, dispose: dispose as () => void }
}

const record = (directory: string): SliceRecord => ({
  issue: 73,
  title: "Security",
  labels: ["slice"],
  branch: "slice/73-security",
  directory,
  sessionID: "worker-73",
  coordinatorSessionID: "coordinator",
  state: "building",
  createdAt: 1,
})

describe("watches are scoped to their project", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mocks.execSync.mockReset()
    mocks.execFile.mockReset()
    mocks.execSync.mockImplementation((command: string) =>
      Buffer.from(command.startsWith("gh pr view 77") ? JSON.stringify({ url: "https://github.com/o/blocshed/pull/77", headRefName: "slice/73-security" }) : ""))
    // A PR that is never ready: the watch just keeps polling.
    mocks.execFile.mockImplementation((_f: string, _a: string[], _o: any, cb: any) =>
      cb(null, Buffer.from(JSON.stringify({ data: { repository: { pullRequest: { state: "OPEN", reviewThreads: { nodes: [] }, statusCheckRollup: { contexts: { nodes: [{ name: "ci-ok", conclusion: "PENDING" }] } } } } } })), Buffer.from("")))
  })
  afterEach(() => {
    vi.useRealTimers()
    for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it("another project's instance neither re-arms nor stops the watch", async () => {
    const storage = sharedStorage()
    const blocshed = dir("blocshed-")
    const fatebox = dir("fatebox-")
    const worktree = dir("slice-73-")
    writeSlice(blocshed, record(worktree))
    writeSlice(fatebox, { ...record(dir("other-")), issue: 12, branch: "slice/12-x" }) // fatebox has a .git store too

    const owner = await instance(storage, blocshed, worktree)
    await owner.tools.get("watch").execute({ slice: 73, pr: 77 }, { sessionID: "worker-73" })
    owner.dispose() // blocshed's instance goes idle and is disposed

    const logs = vi.spyOn(console, "log")
    const other = await instance(storage, fatebox, fatebox)
    await vi.advanceTimersByTimeAsync(5000)
    expect(logs.mock.calls.flat().join("\n")).not.toContain("slice #73")
    expect(storage.values.get(watchStorageKey(blocshed, 73))).toMatchObject({ active: true, slice: 73, canonical: blocshed })
    other.dispose()

    // Instances with no checkout at all (/, the home or config directory) arm nothing.
    const bare = await instance(storage, dir("home-"), "/")
    await vi.advanceTimersByTimeAsync(5000)
    expect(mocks.execFile).not.toHaveBeenCalled()
    bare.dispose()

    // blocshed comes back: its watch is re-armed and polls again.
    await instance(storage, blocshed, worktree)
    await vi.advanceTimersByTimeAsync(1000)
    expect(mocks.execFile).toHaveBeenCalled()
    expect(readSlice<SliceRecord>(blocshed, 73)!.monitorAt).toBeTypeOf("number")
    logs.mockRestore()
  })

  it("adopts a watch stored before scoping only in the project that owns it", async () => {
    const storage = sharedStorage()
    const blocshed = dir("blocshed-")
    const fatebox = dir("fatebox-")
    const worktree = dir("slice-73-")
    writeSlice(blocshed, record(worktree))
    writeSlice(fatebox, { ...record(dir("other-")), issue: 73 }) // same issue number, other project
    const legacy = { watchID: "w1", slice: 73, pr: 77, sessionID: "worker-73", repoDir: worktree, owner: "o", name: "blocshed", round: 0, active: true }
    storage.values.set("watches/73", legacy)

    const other = await instance(storage, fatebox, fatebox)
    expect(storage.values.has("watches/73")).toBe(true)
    expect(storage.values.has(watchStorageKey(fatebox, 73))).toBe(false)
    other.dispose()

    const owner = await instance(storage, blocshed, worktree)
    expect(storage.values.has("watches/73")).toBe(false)
    expect(storage.values.get(watchStorageKey(blocshed, 73))).toMatchObject({ active: true, canonical: blocshed })
    owner.dispose()
  })

  it("keeps two projects' slices with the same number apart", () => {
    expect(watchStorageKey("/repos/blocshed", 73)).not.toBe(watchStorageKey("/repos/fatebox", 73))
    expect(watchStorageKey("/repos/blocshed", 73)).toMatch(/^watches\/[0-9a-f]{12}\/73$/)
  })
})
