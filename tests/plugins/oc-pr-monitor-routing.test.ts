import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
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
import { feedbackKey } from "../../plugins/oc-worktree/tick"
import { readSlice, removeSlice, tryTickLock, updateSlice, writeSlice } from "../../plugins/shared/slice-store"

const prURL = "https://github.com/example/app/pull/12"
const tempDirs: string[] = []

function memoryStorage(canonical: string) {
  const values = new Map<string, any>()
  const issue = (key: string) => key.startsWith("slices/") ? Number(key.slice("slices/".length)) : undefined
  // Tests name a watch "watches/<slice>"; the monitor stores it under its project.
  const scoped = (key: string) => key.replace(/^watches\/(\d+)$/, (_m, n) => watchStorageKey(canonical, Number(n)))
  const facade = {
    get: (key: string) => {
      key = scoped(key)
      const n = issue(key)
      return n === undefined ? values.get(key) : readSlice(canonical, n)
    },
    set: (key: string, value: any) => {
      key = scoped(key)
      const n = issue(key)
      if (n === undefined) values.set(key, structuredClone(value))
      else updateSlice(canonical, n, () => structuredClone(value))
    },
    delete: (key: string) => {
      key = scoped(key)
      const n = issue(key)
      if (n === undefined) values.delete(key)
      else removeSlice(canonical, n)
    },
  }
  return {
    values: facade,
    get: vi.fn(async (key: string) => structuredClone(values.get(key))),
    set: vi.fn(async (key: string, value: any) => void values.set(key, structuredClone(value))),
    remove: vi.fn(async (key: string) => void values.delete(key)),
    scan: vi.fn(async ({ prefix }: { prefix: string }) => ({
      entries: [...values.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value: structuredClone(value) })),
      next: undefined,
    })),
  }
}

function githubResponse(state = "OPEN", unresolvedBody?: string, conclusion = "SUCCESS") {
  return {
    data: {
      repository: {
        pullRequest: {
          state,
          reviewThreads: {
            nodes: unresolvedBody
              ? [{ id: "thread-1", isResolved: false, comments: { nodes: [{ body: unresolvedBody }] } }]
              : [],
          },
          statusCheckRollup: { contexts: { nodes: [{ name: "ci-ok", conclusion }] } },
        },
      },
    },
  }
}

async function setupMonitor(maxRounds = 5, response: () => any = () => githubResponse(), directory = "/worktrees/slice-7-empty-states") {
  mocks.execFile.mockImplementation((_file: string, _args: string[], _opts: any, callback: any) => {
    callback(null, Buffer.from(JSON.stringify(response())), Buffer.from(""))
  })
  const tools = new Map<string, any>()
  const record: SliceRecord = {
    issue: 7,
    title: "Empty states",
    labels: ["slice"],
    branch: "slice/7-empty-states",
    directory,
    sessionID: "worker-7",
    coordinatorSessionID: "coordinator",
    state: "building",
    createdAt: 1,
  }
  const canonical = mkdtempSync(join(tmpdir(), "repo-"))
  tempDirs.push(canonical)
  writeSlice(canonical, record)
  const storage = memoryStorage(canonical)
  const prompt = vi.fn(async (_input: any) => undefined)
  const ctx = {
    options: { intervalMs: 1000, maxRounds },
    location: { directory: canonical, project: { canonical } },
    storage,
    tool: {
      transform: async (callback: any) => callback({
        namespace: vi.fn(),
        add: (tool: any) => tools.set(tool.name, tool),
      }),
    },
    session: {
      get: vi.fn(async () => ({ location: { directory: record.directory } })),
      prompt,
    },
  }
  await monitorPlugin.setup(ctx as any)
  return { tools, storage, prompt, canonical, ctx }
}

describe("PR monitor coordinator lifecycle", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mocks.execSync.mockReset()
    mocks.execFile.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it("labels a new PR status:in-review when the watch starts, and leaves a staged PR alone (ADR 0023)", async () => {
    const { tools } = await setupMonitor(5, () => githubResponse())
    let labels: { name: string }[] = []
    mocks.execSync.mockImplementation((command: string) => {
      if (command.includes("gh pr view 12")) return Buffer.from(JSON.stringify({ url: prURL, headRefName: "slice/7-empty-states", labels }))
      return Buffer.from("")
    })
    const edits = () => mocks.execSync.mock.calls.map((c) => String(c[0])).filter((c) => c.includes("gh pr edit 12"))

    await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    expect(edits()).toEqual([expect.stringContaining("--add-label status:in-review")])
    expect(mocks.execSync.mock.calls.some((c) => String(c[0]).includes("gh label create status:in-review --force"))).toBe(true)

    mocks.execSync.mockClear()
    labels = [{ name: "status:claude-review" }]
    await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    expect(edits()).toEqual([])
  })

  it("leaves the label to a tick that holds the lock (CodeRabbit, PR 33)", async () => {
    const { tools, canonical } = await setupMonitor(5, () => githubResponse())
    mocks.execSync.mockImplementation((command: string) => {
      if (command.includes("gh pr view 12")) return Buffer.from(JSON.stringify({ url: prURL, headRefName: "slice/7-empty-states", labels: [] }))
      return Buffer.from("")
    })
    const release = tryTickLock(canonical)!
    try {
      await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    } finally {
      release()
    }
    expect(mocks.execSync.mock.calls.some((c) => String(c[0]).includes("gh pr edit 12 --add-label status:in-review"))).toBe(false)
  })

  it("keeps watching after READY, resumes for late feedback, and reports MERGED", async () => {
    let response = githubResponse()
    const { tools, storage, prompt, canonical } = await setupMonitor(5, () => response)
    mocks.execSync.mockImplementation((command: string) => {
      if (command.includes("gh pr view 12")) return Buffer.from(JSON.stringify({ url: prURL, headRefName: "slice/7-empty-states" }))
      if (command.includes("gh api graphql")) return Buffer.from(JSON.stringify(response))
      return Buffer.from("")
    })

    await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    expect(storage.values.get("slices/7")).toMatchObject({ state: "in-review", prURL })
    await vi.advanceTimersByTimeAsync(1000)

    expect(storage.values.get("slices/7").state).toBe("ready")
    expect(storage.values.get("watches/7")).toMatchObject({ active: true, readyNotified: true })
    expect(prompt).toHaveBeenCalledWith(expect.objectContaining({ sessionID: "worker-7" }))
    expect(prompt).toHaveBeenCalledWith(expect.objectContaining({
      sessionID: "coordinator",
      text: expect.stringContaining("READY"),
    }))
    const graphqlArgs = mocks.execFile.mock.calls[0]![1] as string[]
    expect(mocks.execFile.mock.calls[0]![0]).toBe("gh")
    expect(graphqlArgs.some((arg) => arg.includes("query($owner:String!,$name:String!,$number:Int!,$cursor:String)") && arg.includes("contexts(first:100,after:$cursor)") && arg.includes("pageInfo{hasNextPage endCursor}"))).toBe(true)
    expect(graphqlArgs).toContain("owner=example")

    // An explicit re-watch after user feedback must replace the live timer's
    // stale READY state, even when CI is already green again.
    prompt.mockClear()
    updateSlice<SliceRecord>(canonical, 7, (current) => {
      if (current) current.state = "building" // slice_message
      return current
    })
    await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    await vi.advanceTimersByTimeAsync(1000)
    expect(prompt).toHaveBeenCalledWith(expect.objectContaining({
      sessionID: "coordinator",
      text: expect.stringContaining("READY"),
    }))

    prompt.mockClear()
    response = githubResponse("OPEN", "Please cover the recovery path", "FAILURE")
    await vi.advanceTimersByTimeAsync(1000)

    expect(storage.values.get("slices/7").state).toBe("in-review")
    expect(storage.values.get("watches/7")).toMatchObject({ active: true, readyNotified: false, round: 1 })
    expect(prompt).toHaveBeenCalledWith(expect.objectContaining({
      sessionID: "worker-7",
      text: expect.stringContaining("Please cover the recovery path"),
    }))

    prompt.mockClear()
    response = githubResponse("MERGED")
    await vi.advanceTimersByTimeAsync(1000)

    expect(storage.values.get("watches/7").active).toBe(false)
    expect(prompt).toHaveBeenCalledWith(expect.objectContaining({
      sessionID: "coordinator",
      text: expect.stringContaining("MERGED"),
    }))
    // Cleanup is not gated on the user: the coordinator finishes the slice now.
    expect(prompt).toHaveBeenCalledWith(expect.objectContaining({
      text: expect.stringContaining("Run slice_finish for slice #7 now"),
    }))
  })

  it("reports the round-cap BLOCKED state to the coordinator", async () => {
    const { tools, storage, prompt } = await setupMonitor(0, () => githubResponse("OPEN", "Still broken", "FAILURE"))
    mocks.execSync.mockImplementation((command: string) => {
      if (command.includes("gh pr view 12")) return Buffer.from(JSON.stringify({ url: prURL, headRefName: "slice/7-empty-states" }))
      return Buffer.from("")
    })

    await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    prompt.mockImplementation(async (input: any) => {
      if (input.sessionID === "coordinator") throw new Error("coordinator unavailable")
    })
    await vi.advanceTimersByTimeAsync(1000)

    expect(storage.values.get("slices/7").state).toBe("blocked")
    expect(storage.values.get("watches/7").active).toBe(true)

    prompt.mockImplementation(async () => undefined)
    prompt.mockClear()
    await vi.advanceTimersByTimeAsync(1000)
    expect(storage.values.get("watches/7").active).toBe(false)
    expect(prompt).toHaveBeenCalledWith(expect.objectContaining({
      sessionID: "coordinator",
      text: expect.stringContaining("BLOCKED"),
    }))
  })

  it("retries READY and MERGED coordinator notifications after transient failures", async () => {
    let response = githubResponse()
    const { tools, storage, prompt } = await setupMonitor(5, () => response)
    mocks.execSync.mockImplementation((command: string) => {
      if (command.includes("gh pr view 12")) return Buffer.from(JSON.stringify({ url: prURL, headRefName: "slice/7-empty-states" }))
      if (command.includes("gh api graphql")) return Buffer.from(JSON.stringify(response))
      return Buffer.from("")
    })
    prompt.mockImplementation(async (input: any) => {
      if (input.sessionID === "coordinator") throw new Error("coordinator unavailable")
    })

    await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    await vi.advanceTimersByTimeAsync(1000)
    expect(storage.values.get("watches/7")).toMatchObject({ active: true, readyNotified: false })
    const workerWakes = prompt.mock.calls.filter(([input]) => input.sessionID === "worker-7").length
    expect(workerWakes).toBe(1)

    prompt.mockImplementation(async () => undefined)
    await vi.advanceTimersByTimeAsync(1000)
    expect(storage.values.get("watches/7")).toMatchObject({ active: true, readyNotified: true })
    expect(prompt.mock.calls.filter(([input]) => input.sessionID === "worker-7")).toHaveLength(workerWakes)

    response = githubResponse("MERGED")
    prompt.mockImplementation(async (input: any) => {
      if (input.sessionID === "coordinator") throw new Error("coordinator unavailable")
    })
    await vi.advanceTimersByTimeAsync(1000)
    expect(storage.values.get("watches/7").active).toBe(true)

    prompt.mockImplementation(async () => undefined)
    await vi.advanceTimersByTimeAsync(1000)
    expect(storage.values.get("watches/7").active).toBe(false)
  })

  it("sends one MERGED notice when several instances watch the same PR", async () => {
    let response = githubResponse()
    const { tools, prompt, ctx } = await setupMonitor(5, () => response)
    mocks.execSync.mockImplementation((command: string) => {
      if (command.includes("gh pr view 12")) return Buffer.from(JSON.stringify({ url: prURL, headRefName: "slice/7-empty-states" }))
      return Buffer.from("")
    })
    await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    // Another directory of the same project (a worktree) re-arms the stored watch.
    await monitorPlugin.setup({ ...ctx, location: { ...ctx.location, directory: "/worktrees/slice-7-empty-states" } } as any)
    await monitorPlugin.setup({ ...ctx, location: { ...ctx.location, directory: "/worktrees/slice-8-other" } } as any)

    response = githubResponse("MERGED")
    await vi.advanceTimersByTimeAsync(5000)
    const merged = prompt.mock.calls.filter(([input]) => input.sessionID === "coordinator" && input.text.includes("MERGED"))
    expect(merged).toHaveLength(1)
  })

  it("sends no MERGED notice once the slice tick has sent one", async () => {
    let response = githubResponse()
    const { tools, prompt, canonical } = await setupMonitor(5, () => response)
    mocks.execSync.mockImplementation((command: string) => {
      if (command.includes("gh pr view 12")) return Buffer.from(JSON.stringify({ url: prURL, headRefName: "slice/7-empty-states" }))
      return Buffer.from("")
    })
    await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    updateSlice<SliceRecord>(canonical, 7, (r) => (r ? { ...r, terminal: { kind: "merged", notified: true } } : r))

    response = githubResponse("MERGED")
    await vi.advanceTimersByTimeAsync(3000)
    expect(prompt.mock.calls.filter(([input]) => input.sessionID === "coordinator" && input.text.includes("MERGED"))).toHaveLength(0)
  })

  it("waits on a live MERGED claim, and takes over an abandoned or other-kind one", async () => {
    let response = githubResponse()
    const { tools, prompt, canonical, storage } = await setupMonitor(5, () => response)
    mocks.execSync.mockImplementation((command: string) => {
      if (command.includes("gh pr view 12")) return Buffer.from(JSON.stringify({ url: prURL, headRefName: "slice/7-empty-states" }))
      return Buffer.from("")
    })
    await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    const merged = () => prompt.mock.calls.filter(([input]) => input.sessionID === "coordinator" && input.text.includes("MERGED"))

    // Another sender is delivering it now: no notice, and the watch keeps polling.
    updateSlice<SliceRecord>(canonical, 7, (r) => (r ? { ...r, terminal: { kind: "merged", claimedAt: Date.now() } } : r))
    response = githubResponse("MERGED")
    await vi.advanceTimersByTimeAsync(3000)
    expect(merged()).toHaveLength(0)
    expect(storage.values.get("watches/7").active).toBe(true)

    // That sender died mid-send: the claim goes stale and this monitor sends it.
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(merged()).toHaveLength(1)
    expect(readSlice<SliceRecord>(canonical, 7)?.terminal).toMatchObject({ kind: "merged", notified: true })
    expect(storage.values.get("watches/7").active).toBe(false)
  })

  it("still sends MERGED after an earlier CLOSED notice", async () => {
    let response = githubResponse()
    const { tools, prompt, canonical } = await setupMonitor(5, () => response)
    mocks.execSync.mockImplementation((command: string) => {
      if (command.includes("gh pr view 12")) return Buffer.from(JSON.stringify({ url: prURL, headRefName: "slice/7-empty-states" }))
      return Buffer.from("")
    })
    await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    updateSlice<SliceRecord>(canonical, 7, (r) => (r ? { ...r, terminal: { kind: "closed", notified: true } } : r))

    response = githubResponse("MERGED")
    await vi.advanceTimersByTimeAsync(3000)
    expect(prompt.mock.calls.filter(([input]) => input.sessionID === "coordinator" && input.text.includes("MERGED"))).toHaveLength(1)
  })

  it("rejects a PR whose head branch does not belong to the slice", async () => {
    const { tools, storage } = await setupMonitor()
    mocks.execSync.mockImplementation((command: string) => {
      if (command.includes("gh pr view 13")) return Buffer.from(JSON.stringify({ url: "https://github.com/example/app/pull/13", headRefName: "slice/99-other" }))
      return Buffer.from("")
    })

    const result = await tools.get("watch").execute({ slice: 7, pr: 13 }, { sessionID: "worker-7" })

    expect(result.content).toContain("belongs to slice/99-other")
    expect(storage.values.get("slices/7").state).toBe("building")
    expect(storage.values.get("watches/7")).toBeUndefined()
  })

  it("keeps the old watch running when replacement registration fails", async () => {
    let response = githubResponse()
    const { tools, storage, prompt } = await setupMonitor(5, () => response)
    mocks.execSync.mockImplementation((command: string) => {
      if (command.includes("gh pr view 12")) return Buffer.from(JSON.stringify({ url: prURL, headRefName: "slice/7-empty-states" }))
      return Buffer.from("")
    })

    const oldWatch = await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    expect(oldWatch.content).toContain("watching PR #12")
    storage.set.mockRejectedValueOnce(new Error("storage unavailable"))

    const replacement = await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    expect(replacement.content).toContain("could not register the replacement watch")

    prompt.mockClear()
    await vi.advanceTimersByTimeAsync(1000)
    expect(storage.values.get("slices/7").state).toBe("ready")
    expect(prompt).toHaveBeenCalledWith(expect.objectContaining({ sessionID: "worker-7" }))
  })

  it("retries a failed worker READY prompt without repeating coordinator delivery", async () => {
    const { tools, storage, prompt } = await setupMonitor()
    mocks.execSync.mockImplementation((command: string) => {
      if (command.includes("gh pr view 12")) return Buffer.from(JSON.stringify({ url: prURL, headRefName: "slice/7-empty-states" }))
      return Buffer.from("")
    })
    let workerFailed = false
    prompt.mockImplementation(async (input: any) => {
      if (input.sessionID === "worker-7" && !workerFailed) {
        workerFailed = true
        throw new Error("worker unavailable")
      }
    })

    await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    await vi.advanceTimersByTimeAsync(1000)
    expect(storage.values.get("watches/7")).toMatchObject({ readyWorkerNotified: false, readyNotified: true })
    const commentCount = mocks.execSync.mock.calls.filter(([command]) => command.includes("pr comment 12")).length

    prompt.mockClear()
    await vi.advanceTimersByTimeAsync(1000)
    expect(storage.values.get("watches/7")).toMatchObject({ readyWorkerNotified: true, readyNotified: true })
    expect(prompt).toHaveBeenCalledTimes(1)
    expect(prompt).toHaveBeenCalledWith(expect.objectContaining({ sessionID: "worker-7" }))
    expect(mocks.execSync.mock.calls.filter(([command]) => command.includes("pr comment 12"))).toHaveLength(commentCount)
  })

  it("honours a durable worker BLOCKED state and stops without overwriting it", async () => {
    const { tools, storage, prompt, canonical } = await setupMonitor()
    mocks.execSync.mockImplementation((command: string) => {
      if (command.includes("gh pr view 12")) return Buffer.from(JSON.stringify({ url: prURL, headRefName: "slice/7-empty-states" }))
      return Buffer.from("")
    })

    await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    updateSlice<SliceRecord>(canonical, 7, (current) => {
      if (current) current.state = "blocked"
      return current
    })
    prompt.mockClear()
    await vi.advanceTimersByTimeAsync(1000)

    expect(storage.values.get("slices/7").state).toBe("blocked")
    expect(storage.values.get("watches/7").active).toBe(false)
    expect(prompt).not.toHaveBeenCalledWith(expect.objectContaining({ sessionID: "worker-7" }))
  })

  it("moves durable state back to in-review when a failed READY becomes non-READY", async () => {
    let response = githubResponse()
    const { tools, storage, prompt } = await setupMonitor(5, () => response)
    mocks.execSync.mockImplementation((command: string) => {
      if (command.includes("gh pr view 12")) return Buffer.from(JSON.stringify({ url: prURL, headRefName: "slice/7-empty-states" }))
      if (command.includes("gh api graphql")) return Buffer.from(JSON.stringify(response))
      return Buffer.from("")
    })
    prompt.mockImplementation(async (input: any) => {
      if (input.sessionID === "coordinator") throw new Error("coordinator unavailable")
    })

    await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    await vi.advanceTimersByTimeAsync(1000)
    expect(storage.values.get("slices/7").state).toBe("ready")
    expect(storage.values.get("watches/7").readyNotified).toBe(false)

    response = githubResponse("OPEN", "Late feedback", "FAILURE")
    await vi.advanceTimersByTimeAsync(1000)
    expect(storage.values.get("slices/7").state).toBe("in-review")
  })

  it("does not let an in-flight MERGED tick stop its replacement watch", async () => {
    let response = githubResponse("MERGED")
    const { tools, storage, prompt } = await setupMonitor(5, () => response)
    let releaseCoordinator: (() => void) | undefined
    const coordinatorPending = new Promise<void>((resolve) => { releaseCoordinator = resolve })
    mocks.execSync.mockImplementation((command: string) => {
      if (command.includes("gh pr view 12")) return Buffer.from(JSON.stringify({ url: prURL, headRefName: "slice/7-empty-states" }))
      if (command.includes("gh api graphql")) return Buffer.from(JSON.stringify(response))
      return Buffer.from("")
    })
    prompt.mockImplementation(async (input: any) => {
      if (input.sessionID === "coordinator") await coordinatorPending
    })

    await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    await vi.advanceTimersByTimeAsync(1000)
    response = githubResponse()
    await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    releaseCoordinator!()
    await Promise.resolve()
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(1000)

    expect(storage.values.get("watches/7")).toMatchObject({ active: true, readyNotified: true })
    expect(prompt).toHaveBeenCalledWith(expect.objectContaining({
      sessionID: "coordinator",
      text: expect.stringContaining("READY"),
    }))
  })

  it("serializes a replacement behind an in-flight durable state write", async () => {
    const { tools, storage } = await setupMonitor()
    let releaseStateWrite: (() => void) | undefined
    const stateWritePending = new Promise<void>((resolve) => { releaseStateWrite = resolve })
    mocks.execSync.mockImplementation((command: string) => {
      if (command.includes("gh pr view 12")) return Buffer.from(JSON.stringify({ url: prURL, headRefName: "slice/7-empty-states" }))
      if (command.includes("gh api graphql")) return Buffer.from(JSON.stringify(githubResponse()))
      return Buffer.from("")
    })

    await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    storage.set.mockImplementation(async (key: string, value: any) => {
      if (key === "slices/7" && value.state === "ready") await stateWritePending
      storage.values.set(key, value)
    })
    await vi.advanceTimersByTimeAsync(1000)

    const replacing = tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    releaseStateWrite!()
    await replacing
    await vi.advanceTimersByTimeAsync(0)

    expect(storage.values.get("slices/7").state).toBe("in-review")
    expect(storage.values.get("watches/7").active).toBe(true)
  })

  it("pauses READY transitions while slice_message owns the building state", async () => {
    const { tools, storage, prompt, canonical } = await setupMonitor()
    mocks.execSync.mockImplementation((command: string) => {
      if (command.includes("gh pr view 12")) return Buffer.from(JSON.stringify({ url: prURL, headRefName: "slice/7-empty-states" }))
      if (command.includes("gh api graphql")) return Buffer.from(JSON.stringify(githubResponse()))
      return Buffer.from("")
    })

    await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    updateSlice<SliceRecord>(canonical, 7, (current) => {
      if (current) current.state = "building"
      return current
    })
    prompt.mockClear()
    await vi.advanceTimersByTimeAsync(1000)

    expect(storage.values.get("slices/7").state).toBe("building")
    expect(storage.values.get("watches/7").readyNotified).toBe(false)
    expect(prompt).not.toHaveBeenCalled()
  })

  it("does not acknowledge READY if BLOCKED arrives while its prompt is pending", async () => {
    const { tools, storage, prompt, canonical } = await setupMonitor()
    let releaseCoordinator: (() => void) | undefined
    const coordinatorPending = new Promise<void>((resolve) => { releaseCoordinator = resolve })
    mocks.execSync.mockImplementation((command: string) => {
      if (command.includes("gh pr view 12")) return Buffer.from(JSON.stringify({ url: prURL, headRefName: "slice/7-empty-states" }))
      if (command.includes("gh api graphql")) return Buffer.from(JSON.stringify(githubResponse()))
      return Buffer.from("")
    })
    prompt.mockImplementation(async (input: any) => {
      if (input.sessionID === "coordinator") await coordinatorPending
    })

    await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    await vi.advanceTimersByTimeAsync(1000)
    updateSlice<SliceRecord>(canonical, 7, (current) => {
      if (current) current.state = "blocked"
      return current
    })
    releaseCoordinator!()
    await vi.advanceTimersByTimeAsync(0)

    expect(storage.values.get("slices/7").state).toBe("blocked")
    expect(storage.values.get("watches/7")).toMatchObject({ active: false, readyNotified: false })
  })

  it("keeps READY pending until the coordinator is backfilled", async () => {
    let response = githubResponse()
    const { tools, storage, prompt, canonical } = await setupMonitor(5, () => response)
    updateSlice<SliceRecord>(canonical, 7, (current) => {
      if (current) current.coordinatorSessionID = undefined
      return current
    })
    mocks.execSync.mockImplementation((command: string) => {
      if (command.includes("gh pr view 12")) return Buffer.from(JSON.stringify({ url: prURL, headRefName: "slice/7-empty-states" }))
      return Buffer.from("")
    })

    await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    await vi.advanceTimersByTimeAsync(1000)
    expect(storage.values.get("watches/7")).toMatchObject({ active: true, readyNotified: false })
    expect(prompt.mock.calls.filter(([input]) => input.sessionID === "worker-7")).toHaveLength(1)
    expect(mocks.execSync.mock.calls.filter(([command]) => command.includes("pr comment 12"))).toHaveLength(1)

    updateSlice<SliceRecord>(canonical, 7, (current) => {
      if (current) current.coordinatorSessionID = "coordinator"
      return current
    })
    await vi.advanceTimersByTimeAsync(1000)
    expect(storage.values.get("watches/7")).toMatchObject({ active: true, readyNotified: true })
    expect(prompt.mock.calls.filter(([input]) => input.sessionID === "worker-7")).toHaveLength(1)
    expect(mocks.execSync.mock.calls.filter(([command]) => command.includes("pr comment 12"))).toHaveLength(1)

    response = githubResponse("MERGED")
    await vi.advanceTimersByTimeAsync(1000)
    expect(storage.values.get("watches/7").active).toBe(false)
  })

  it("keeps the watch active when READY is deferred by a pending push", async () => {
    const { tools, storage, canonical } = await setupMonitor()
    mocks.execSync.mockImplementation((command: string) => {
      if (command.includes("gh pr view 12")) return Buffer.from(JSON.stringify({ url: prURL, headRefName: "slice/7-empty-states" }))
      return Buffer.from("")
    })

    await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    updateSlice<SliceRecord>(canonical, 7, (current) => {
      if (current) current.pushPending = true
      return current
    })
    await vi.advanceTimersByTimeAsync(1000)

    expect(storage.values.get("slices/7").state).toBe("in-review")
    expect(storage.values.get("watches/7")).toMatchObject({ active: true, readyNotified: false })

    updateSlice<SliceRecord>(canonical, 7, (current) => {
      if (current) current.pushPending = undefined
      return current
    })
    await vi.advanceTimersByTimeAsync(1000)

    expect(storage.values.get("slices/7").state).toBe("ready")
  })

  it("includes newly arrived feedback when retrying a failed worker wake", async () => {
    const threadA = { id: "a", isResolved: false, comments: { nodes: [{ body: "Fix A" }] } }
    const threadB = { id: "b", isResolved: false, comments: { nodes: [{ body: "Fix B" }] } }
    const responseWith = (threads: any[]) => ({
      data: {
        repository: {
          pullRequest: {
            state: "OPEN",
            reviewThreads: { nodes: threads },
            statusCheckRollup: { contexts: { nodes: [] } },
          },
        },
      },
    })
    let response = responseWith([threadA])
    const { tools, storage, prompt } = await setupMonitor(5, () => response)
    mocks.execSync.mockImplementation((command: string) => {
      if (command.includes("gh pr view 12")) return Buffer.from(JSON.stringify({ url: prURL, headRefName: "slice/7-empty-states" }))
      return Buffer.from("")
    })
    let fail = true
    prompt.mockImplementation(async (input: any) => {
      if (input.sessionID === "worker-7" && fail) throw new Error("worker offline")
    })

    await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    await vi.advanceTimersByTimeAsync(1000)
    expect(storage.values.get("watches/7").pendingWake).toMatchObject({ newUnresolvedThreads: [{ id: "a" }] })

    response = responseWith([threadA, threadB])
    fail = false
    prompt.mockClear()
    await vi.advanceTimersByTimeAsync(1000)

    const wake = prompt.mock.calls.find(([input]) => input.sessionID === "worker-7")?.[0]
    expect(wake.text).toContain("Fix A")
    expect(wake.text).toContain("Fix B")
    expect(storage.values.get("watches/7").pendingWake).toBeUndefined()
    expect(storage.values.get("watches/7").round).toBe(1)
  })

  it("does not prompt feedback the slice tick already delivered", async () => {
    const thread = { id: "a", isResolved: false, comments: { nodes: [{ body: "Fix A" }] } }
    const response = { data: { repository: { pullRequest: { state: "OPEN", reviewThreads: { nodes: [thread] }, statusCheckRollup: { contexts: { nodes: [] } } } } } }
    const { tools, storage, prompt, canonical } = await setupMonitor(5, () => response)
    mocks.execSync.mockImplementation((command: string) => {
      if (command.includes("gh pr view 12")) return Buffer.from(JSON.stringify({ url: prURL, headRefName: "slice/7-empty-states" }))
      return Buffer.from("")
    })
    const key = feedbackKey({ head: undefined, threads: [{ id: "a", resolved: false, lastBody: "Fix A" }], checks: [] })!
    updateSlice<SliceRecord>(canonical, 7, (r) => (r ? { ...r, state: "in-review", followUps: [{ kind: "feedback", key, claimedAt: 1, sentAt: 2 }] } : r))

    await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    prompt.mockClear()
    await vi.advanceTimersByTimeAsync(1000)

    expect(prompt.mock.calls.filter(([input]) => input.sessionID === "worker-7")).toEqual([])
    expect(storage.values.get("watches/7").round).toBe(0)
  })

  it("refuses to clear a pending push until the PR head contains the synced commit", async () => {
    const { tools, storage, canonical } = await setupMonitor()
    mocks.execSync.mockImplementation((command: string) => {
      if (command.includes("gh pr view 12")) return Buffer.from(JSON.stringify({ url: prURL, headRefName: "slice/7-empty-states", headRefOid: "oldsha" }))
      if (command.includes("git merge-base")) throw Object.assign(new Error("not an ancestor"), { status: 1 })
      return Buffer.from("")
    })
    updateSlice<SliceRecord>(canonical, 7, (current) => {
      if (current) {
        current.pushPending = true
        current.pushCommit = "newsha"
      }
      return current
    })

    const result = await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })

    expect(result.content).toContain("does not include the synced commit")
    expect(storage.values.get("slices/7").pushPending).toBe(true)
  })

  it("clears a pending push when the PR head already contains the synced commit", async () => {
    const { tools, storage, canonical } = await setupMonitor()
    mocks.execSync.mockImplementation((command: string) => {
      if (command.includes("gh pr view 12")) return Buffer.from(JSON.stringify({ url: prURL, headRefName: "slice/7-empty-states", headRefOid: "newsha" }))
      return Buffer.from("")
    })
    updateSlice<SliceRecord>(canonical, 7, (current) => {
      if (current) {
        current.pushPending = true
        current.pushCommit = "newsha"
      }
      return current
    })

    const result = await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })

    expect(result.content).toContain("watching PR #12")
    expect(storage.values.get("slices/7").pushPending).toBeUndefined()
  })

  it("stops cleanly when slice_finish removes the record before the merge poll", async () => {
    const { tools, storage } = await setupMonitor()
    mocks.execSync.mockImplementation((command: string) => {
      if (command.includes("gh pr view 12")) return Buffer.from(JSON.stringify({ url: prURL, headRefName: "slice/7-empty-states" }))
      return Buffer.from("")
    })

    await tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    storage.values.delete("slices/7")
    await vi.advanceTimersByTimeAsync(1000)

    expect(storage.values.get("watches/7").active).toBe(false)
    expect(mocks.execFile).not.toHaveBeenCalled()
  })

  describe("optional review gates", () => {
    const HEAD = "4d8edcc4b27be11e85d077fc61f232046babf1db"
    const reviewers = [
      "---",
      "review:",
      "  reviewers:",
      "    coderabbit:",
      "      kind: threads",
      '      authors: ["coderabbitai[bot]"]',
      '      request: "@coderabbitai review"',
      "      timeout_hours: 1",
      "    claude:",
      "      kind: claude-contract",
      "      authors: [owner-login]",
      "      timeout_hours: 3",
      "---",
      "",
    ].join("\n")
    const MINUTE = 60_000

    type PR = { conclusion?: string; reviews?: any[]; comments?: any[]; labels?: string[]; labelEvents?: any[]; threads?: any[]; older?: any[] }

    const start = async (agents: string | undefined, maxRounds = 5) => {
      vi.setSystemTime(new Date("2026-12-05T10:00:00Z"))
      const createdAt = new Date().toISOString()
      const pr: PR = {}
      const response = () => ({
        data: {
          repository: {
            pullRequest: {
              state: "OPEN",
              createdAt,
              reviewThreads: { nodes: pr.threads ?? [] },
              statusCheckRollup: { contexts: { nodes: [{ name: "ci-ok", conclusion: pr.conclusion ?? "SUCCESS" }, { name: "CodeRabbit", conclusion: "SKIPPED" }] } },
              reviews: { nodes: pr.reviews ?? [] },
              comments: { pageInfo: { hasPreviousPage: Boolean(pr.older), startCursor: "c1" }, nodes: pr.comments ?? [] },
              labels: { nodes: (pr.labels ?? []).map((name) => ({ name })) },
              labelEvents: { nodes: pr.labelEvents ?? [] },
            },
          },
        },
      })
      const worktree = mkdtempSync(join(tmpdir(), "worktree-"))
      tempDirs.push(worktree)
      if (agents !== undefined) writeFileSync(join(worktree, "AGENTS.md"), agents)
      const monitor = await setupMonitor(maxRounds, response, worktree)
      const posted: string[][] = []
      mocks.execFile.mockImplementation((_file: string, args: string[], _opts: any, callback: any) => {
        if (args[0] === "pr") posted.push(args)
        const body = args.some((a) => a.startsWith("before="))
          ? { data: { repository: { pullRequest: { comments: { pageInfo: { hasPreviousPage: false }, nodes: pr.older ?? [] } } } } }
          : response()
        callback(null, Buffer.from(args[0] === "pr" ? "" : JSON.stringify(body)), Buffer.from(""))
      })
      const commands: string[] = []
      mocks.execSync.mockImplementation((command: string) => {
        commands.push(command)
        // GitHub keeps the labels the monitor edits, and the next read shows them.
        const edit = command.match(/^gh pr edit 12 --(add|remove)-label (\S+)$/)
        if (edit) pr.labels = edit[1] === "add" ? [...new Set([...(pr.labels ?? []), edit[2]!])] : (pr.labels ?? []).filter((l) => l !== edit[2])
        if (command.includes("gh pr view 12")) return Buffer.from(JSON.stringify({ url: prURL, headRefName: "slice/7-empty-states" }))
        return Buffer.from("")
      })
      const watch = () => monitor.tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
      await watch()
      const tick = async (minutes = 0) => {
        vi.setSystemTime(Date.now() + minutes * MINUTE)
        await vi.advanceTimersByTimeAsync(1000)
      }
      const state = () => monitor.storage.values.get("slices/7").state
      const prompts = (sessionID: string) => monitor.prompt.mock.calls.filter(([input]) => input.sessionID === sessionID).map(([input]) => input.text as string)
      const readyComments = () => commands.filter((c) => c.startsWith("gh pr comment 12"))
      return { ...monitor, pr, posted, commands, watch, tick, state, prompts, readyComments }
    }

    const comment = (json: any, marker: string) => ({
      createdAt: new Date().toISOString(),
      author: { __typename: "User", login: "owner-login" },
      body: `text\n\n\`\`\`json\n${JSON.stringify(json)}\n\`\`\`\n\n<!-- ${marker} -->`,
    })
    const review = () => comment(
      { schema: "claude-review/v1", kind: "review", pr: 12, reviewed_sha: HEAD, verdict: "changes-needed", items: [{ id: "C1", severity: "required", title: "Add the test", problem: "p", fix: "f", done_when: "d" }] },
      `claude-review v1 kind=review sha=${HEAD}`,
    )
    const reply = () => comment(
      { schema: "claude-review/v1", kind: "response", review_sha: HEAD, head_sha: HEAD, items: [{ id: "C1", status: "fixed", commits: [HEAD] }] },
      `claude-review v1 kind=response review_sha=${HEAD} head=${HEAD}`,
    )
    const verify = () => comment(
      { schema: "claude-review/v1", kind: "verify", review_sha: HEAD, verified_sha: HEAD, result: "all-verified", items: [{ id: "C1", check: "verified" }] },
      `claude-review v1 kind=verify review_sha=${HEAD} sha=${HEAD}`,
    )
    const botReview = { state: "COMMENTED", author: { __typename: "Bot", login: "coderabbitai" } }

    it.each([
      ["no AGENTS.md", undefined],
      ["no review block", "---\napps: {}\n---\n"],
      ["an invalid review block", "---\nreview:\n  reviewers:\n    x: { kind: nope, authors: [a] }\n---\n"],
    ])("with %s goes READY exactly as before", async (_label, agents) => {
      const m = await start(agents)
      await m.tick()
      expect(m.state()).toBe("ready")
      expect(m.readyComments()).toEqual(['gh pr comment 12 --body "READY: all review threads resolved and ci-ok green. The user reviews, tests and merges."'])
      expect(m.commands.join("\n")).not.toContain("claude")
      expect(m.posted).toEqual([])
    })

    it("runs the whole cycle: await reviewer, never ask, review, response, verify, READY", async () => {
      const m = await start(reviewers)
      m.pr.comments = [{ createdAt: new Date().toISOString(), body: "Review skipped", author: { __typename: "Bot", login: "coderabbitai" } }]
      await m.tick()
      expect(m.state()).toBe("in-review")
      expect(m.posted).toEqual([])
      await m.tick(15)
      await m.tick(1)
      await m.watch()
      await m.tick()
      // Only the shared CodeRabbit queue asks (ADR 0032); the monitor waits.
      expect(m.posted).toEqual([])
      expect(m.prompt).not.toHaveBeenCalled()

      m.pr.reviews = [botReview]
      await m.tick()
      expect(m.state()).toBe("claude-review")
      expect(m.commands).toContainEqual(expect.stringContaining("gh issue edit 7 --add-label status:claude-review"))
      expect(m.commands).toContainEqual(expect.stringContaining("gh pr edit 12 --add-label status:claude-review"))
      // The first stage label watch added goes in the same edit (CodeRabbit, PR 33).
      expect(m.commands).toContainEqual("gh pr edit 12 --add-label status:claude-review --remove-label status:in-review")
      expect(m.prompt).not.toHaveBeenCalled()
      expect(m.readyComments()).toEqual([])

      m.pr.comments = [review()]
      await m.tick(60)
      expect(m.state()).toBe("in-review")
      // The PR keeps its label: the slice tick swaps it for the next stage
      // label in one edit (ADR 0023), so the PR is never unlabelled.
      expect(m.commands).not.toContainEqual(expect.stringContaining("gh pr edit 12 --remove-label status:claude-review"))
      // The slice tick sends the items and counts the round (ADR 0021).
      expect(m.prompts("worker-7")).toHaveLength(0)
      expect(m.storage.values.get("watches/7").round).toBe(0)
      await m.tick(1)
      expect(m.prompts("worker-7")).toHaveLength(0)

      m.pr.conclusion = "PENDING"
      m.pr.comments = [...m.pr.comments, reply()]
      await m.tick(1)
      expect(m.state()).toBe("in-review")
      m.pr.conclusion = "SUCCESS"
      await m.tick(1)
      expect(m.state()).toBe("claude-review")

      m.pr.comments = [...m.pr.comments, verify()]
      await m.tick(30)
      expect(m.state()).toBe("ready")
      expect(m.readyComments()).toEqual([expect.stringContaining("Claude verification: all verified")])
      expect(m.prompts("coordinator").at(-1)).toContain("Claude verification: all verified")

      // A later commit goes through the usual loop and never back to Claude.
      m.commands.length = 0
      m.pr.conclusion = "PENDING"
      await m.tick(1)
      expect(m.state()).toBe("in-review")
      m.pr.conclusion = "SUCCESS"
      await m.tick(1)
      expect(m.state()).toBe("ready")
      expect(m.commands.join("\n")).not.toContain("--add-label status:claude-review")
      expect(m.readyComments()).toEqual([expect.stringContaining("Claude verification: all verified")])

      // claude:rereview is the only way back.
      m.pr.labels = ["claude:rereview"]
      m.pr.labelEvents = [{ createdAt: new Date(Date.now() + MINUTE).toISOString(), label: { name: "claude:rereview" } }]
      await m.tick(2)
      expect(m.state()).toBe("claude-review")
      expect(m.prompts("coordinator").at(-1)).toContain("claude:rereview")
    })

    it("holds a PR CodeRabbit never answered for the queue, asking nothing itself", async () => {
      const m = await start(reviewers)
      await m.tick(61)
      await m.tick(240)
      expect(m.state()).toBe("in-review")
      expect(m.posted).toEqual([])
      expect(m.readyComments()).toEqual([])
    })

    it("names a thread reviewer that timed out, and times out the Claude stage", async () => {
      const m = await start(reviewers)
      m.pr.comments = [{ createdAt: new Date(Date.now() + MINUTE).toISOString(), body: "Review skipped", author: { __typename: "Bot", login: "coderabbitai" } }]
      await m.tick(61)
      expect(m.state()).toBe("claude-review")
      await m.tick(179)
      expect(m.state()).toBe("claude-review")
      await m.tick(2)
      expect(m.state()).toBe("ready")
      expect(m.readyComments()).toEqual([expect.stringContaining("coderabbit did not review within 1 h")])
      expect(m.readyComments()[0]).toContain("Claude review not received within 3 h")
      expect(m.prompts("coordinator").at(-1)).toContain("coderabbit did not review within 1 h")

      // Re-watching keeps the completed stage closed.
      await m.watch()
      await m.tick(1)
      expect(m.state()).toBe("ready")
    })

    it("keeps the Claude deadline when the same PR is watched again", async () => {
      const m = await start(reviewers)
      m.pr.reviews = [botReview]
      await m.tick()
      expect(m.state()).toBe("claude-review")
      await m.tick(120)
      await m.watch()
      await m.tick(1)
      expect(m.state()).toBe("claude-review")
      await m.tick(60)
      expect(m.state()).toBe("ready")
    })

    it("finds a review that has fallen out of the latest 100 comments", async () => {
      const m = await start(reviewers)
      m.pr.reviews = [botReview]
      m.pr.older = [review()]
      m.pr.comments = [reply(), verify()]
      await m.tick()
      expect(m.state()).toBe("ready")
      expect(m.readyComments()).toEqual([expect.stringContaining("Claude verification: all verified")])
    })

    it("leaves the Claude items to the slice tick: no wake, no round, no BLOCKED", async () => {
      const m = await start(reviewers, 0)
      m.pr.reviews = [botReview]
      m.pr.comments = [review()]
      await m.tick()
      await m.tick(1)
      expect(m.state()).toBe("in-review")
      expect(m.prompts("worker-7")).toHaveLength(0)
      expect(m.storage.values.get("watches/7").round).toBe(0)
    })
  })
})
