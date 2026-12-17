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
import { readSlice, updateSlice, writeSlice } from "../../plugins/shared/slice-store"

const HEAD = "a4577d70aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const NEXT = "1772cd76bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
const tempDirs: string[] = []

/**
 * The server loads a plugin once per location, and every instance shares the
 * plugin's storage, so `load()` may be called more than once.
 */
async function harness() {
  const canonical = mkdtempSync(join(tmpdir(), "repo-"))
  tempDirs.push(canonical)
  writeSlice<SliceRecord>(canonical, {
    issue: 7,
    title: "Empty states",
    labels: ["slice"],
    branch: "slice/7-empty-states",
    directory: canonical,
    sessionID: "worker-7",
    coordinatorSessionID: "coordinator",
    state: "building",
    createdAt: 1,
  })

  const pr = { head: HEAD, conclusion: "SUCCESS", comments: [] as any[], reviews: [] as any[] }
  const response = () => ({
    data: {
      viewer: { login: "owner-login" },
      repository: {
        pullRequest: {
          state: "OPEN",
          headRefOid: pr.head,
          reviewThreads: { nodes: [] },
          statusCheckRollup: { contexts: { nodes: [{ name: "ci-ok", conclusion: pr.conclusion }] } },
          comments: { nodes: pr.comments },
          reviews: { nodes: pr.reviews },
        },
      },
    },
  })
  const posted: string[] = []
  const comment = (body: string, login = "owner-login") =>
    ({ createdAt: new Date().toISOString(), body, author: { __typename: "User", login } })
  // `hold("api")` delays the next poll's answer (as it is now); `hold("pr")` the next request comment.
  let holding: string | undefined
  let release = () => {}
  const hold = (kind: "api" | "pr") => void (holding = kind)
  mocks.execFile.mockImplementation((_file: string, args: string[], _opts: any, callback: any) => {
    const out = Buffer.from(args[0] === "pr" ? "" : JSON.stringify(response()))
    const answer = () => callback(null, out, Buffer.from(""))
    if (holding !== args[0]) return answer()
    holding = undefined
    release = answer
  })
  mocks.execSync.mockImplementation((command: string) => {
    if (command.startsWith("gh pr view 12")) {
      return Buffer.from(JSON.stringify({ url: "https://github.com/example/app/pull/12", headRefName: "slice/7-empty-states", headRefOid: pr.head }))
    }
    const body = command.match(/^gh pr comment 12 --body "([\s\S]*)"$/)?.[1]
    if (body) {
      posted.push(body)
      pr.comments.push(comment(body))
    }
    return Buffer.from("")
  })

  const values = new Map<string, any>()
  const storage = {
    get: async (key: string) => structuredClone(values.get(key)),
    set: async (key: string, value: any) => void values.set(key, structuredClone(value)),
    remove: async (key: string) => void values.delete(key),
    scan: async ({ prefix }: { prefix: string }) => ({
      entries: [...values].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value: structuredClone(value) })),
      next: undefined,
    }),
  }
  const prompt = vi.fn(async (_input: any) => undefined)

  const load = async () => {
    const tools = new Map<string, any>()
    const dispose = await monitorPlugin.setup({
      options: { intervalMs: 1000 },
      location: { directory: canonical, project: { canonical } },
      storage,
      tool: { transform: async (callback: any) => callback({ namespace: vi.fn(), add: (tool: any) => tools.set(tool.name, tool) }) },
      session: { get: async () => ({ location: { directory: canonical } }), prompt },
    } as any)
    const watch = () => tools.get("watch").execute({ slice: 7, pr: 12 }, { sessionID: "worker-7" })
    return { watch, dispose: dispose as () => void }
  }

  const tick = (ms = 1000) => vi.advanceTimersByTimeAsync(ms)
  const ready = (sessionID: string) =>
    prompt.mock.calls.filter(([input]) => input.sessionID === sessionID && /is READY/.test(input.text)).length
  const counts = () => ({ comment: posted.length, worker: ready("worker-7"), coordinator: ready("coordinator") })
  const setState = (state: SliceRecord["state"]) =>
    updateSlice<SliceRecord>(canonical, 7, (current) => {
      if (current) current.state = state
      return current
    })
  const state = () => readSlice<SliceRecord>(canonical, 7)!.state

  const answerHeld = async () => {
    release()
    await vi.advanceTimersByTimeAsync(0)
  }
  const notices = (text: string) => prompt.mock.calls.filter(([input]) => input.text.includes(text)).length

  return { canonical, pr, posted, comment, values, prompt, load, tick, counts, setState, state, hold, answerHeld, notices }
}

const once = { comment: 1, worker: 1, coordinator: 1 }
const twice = { comment: 2, worker: 2, coordinator: 2 }

describe("READY is announced once per head", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mocks.execSync.mockReset()
    mocks.execFile.mockReset()
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it("with two plugin instances ticking at the same moment", async () => {
    const m = await harness()
    await (await m.load()).watch()
    await m.load()
    await m.tick()
    await m.tick()
    expect(m.counts()).toEqual(once)
  })

  it("with instances ticking at different moments", async () => {
    const m = await harness()
    await (await m.load()).watch()
    await m.tick(300)
    await m.load()
    await m.tick(300)
    await m.load()
    await m.tick(3000)
    expect(m.counts()).toEqual(once)
    expect(m.state()).toBe("ready")
  })

  it("when one instance still holds a watch that another replaced", async () => {
    const m = await harness()
    const first = await m.load()
    await first.watch()
    const second = await m.load()
    await m.tick(500)
    await second.watch()
    await m.tick(3000)
    expect(m.counts()).toEqual(once)
  })

  it("when prmon_watch is called again with nothing changed", async () => {
    const m = await harness()
    const monitor = await m.load()
    await monitor.watch()
    await m.tick()
    await monitor.watch()
    await m.tick()
    expect(m.counts()).toEqual(once)
    expect(m.state()).toBe("ready")
  })

  it("across a server restart", async () => {
    const m = await harness()
    const monitor = await m.load()
    await monitor.watch()
    await m.tick()
    monitor.dispose()
    await m.load()
    await m.tick()
    expect(m.counts()).toEqual(once)
  })

  it("records the head in the watch state and in the comment", async () => {
    const m = await harness()
    await (await m.load()).watch()
    await m.tick()
    expect(m.values.get(watchStorageKey(m.canonical, 7)).readyHead).toBe(HEAD)
    expect(m.posted[0]).toContain(`head=${HEAD}`)
  })

  it("when the local record is lost but the PR already has the READY comment", async () => {
    const m = await harness()
    const monitor = await m.load()
    await monitor.watch()
    await m.tick()
    updateSlice<any>(m.canonical, 7, (current) => {
      delete current.announced
      return current
    })
    m.values.clear()
    await monitor.watch()
    await m.tick()
    expect(m.counts()).toEqual(once)
  })

  it("but not because someone else wrote the same marker", async () => {
    const m = await harness()
    m.pr.comments.push(m.comment(`READY <!-- oc-pr-monitor ready head=${HEAD} n=0 -->`, "mallory"))
    await (await m.load()).watch()
    await m.tick()
    expect(m.counts()).toEqual(once)
  })

  it("does not repeat a READY posted before heads were recorded", async () => {
    const m = await harness()
    const monitor = await m.load()
    await monitor.watch()
    monitor.dispose()
    m.setState("ready")
    m.values.set(watchStorageKey(m.canonical, 7), { ...m.values.get(watchStorageKey(m.canonical, 7)), readyWorkerNotified: true, readyCommentPosted: true, readyNotified: true })
    await m.load()
    await m.tick()
    expect(m.counts()).toEqual({ comment: 0, worker: 0, coordinator: 0 })
  })

  it("announces a new head once, even if the monitor never saw it as not ready", async () => {
    const m = await harness()
    await (await m.load()).watch()
    await m.load()
    await m.tick()
    m.pr.head = NEXT
    await m.tick()
    await m.tick()
    expect(m.counts()).toEqual(twice)
    expect(m.posted[1]).toContain(`head=${NEXT}`)
  })

  it("announces once more after the same head goes not ready and recovers", async () => {
    const m = await harness()
    await (await m.load()).watch()
    await m.load()
    await m.tick()
    m.pr.conclusion = "PENDING"
    await m.tick()
    expect(m.state()).toBe("in-review")
    m.pr.conclusion = "SUCCESS"
    await m.tick()
    await m.tick()
    expect(m.counts()).toEqual(twice)
  })

  it("announces once more after slice_message sends the worker back", async () => {
    const m = await harness()
    const monitor = await m.load()
    await monitor.watch()
    await m.tick()
    m.setState("building")
    await monitor.watch()
    await m.tick()
    await m.tick()
    expect(m.counts()).toEqual(twice)
  })

  it("ignores a late answer for an older head", async () => {
    const m = await harness()
    await (await m.load()).watch()
    await m.tick(500)
    await m.load()
    m.hold("api")
    await m.tick(500) // the first instance polls the old head
    m.pr.head = NEXT
    await m.tick(500) // the second announces the new one
    await m.answerHeld()
    await m.tick(3000)
    expect(m.counts()).toEqual(once)
    expect(m.posted[0]).toContain(`head=${NEXT}`)
  })

  it("ignores a late not-ready answer", async () => {
    const m = await harness()
    await (await m.load()).watch()
    await m.tick(500)
    await m.load()
    m.pr.conclusion = "PENDING"
    m.hold("api")
    await m.tick(500)
    m.pr.conclusion = "SUCCESS"
    await m.tick(500)
    await m.answerHeld()
    await m.tick(3000)
    expect(m.counts()).toEqual(once)
    expect(m.notices("no longer READY")).toBe(0)
    expect(m.state()).toBe("ready")
  })

  it("waits for a reviewer with a request without posting it, then goes READY once (ADR 0032)", async () => {
    const m = await harness()
    writeFileSync(
      join(m.canonical, "AGENTS.md"),
      '---\nreview:\n  reviewers:\n    bot: { kind: threads, authors: [bot], request: "review please" }\n---\n',
    )
    await (await m.load()).watch()
    await m.tick()
    await m.tick()
    expect(m.counts()).toEqual({ comment: 0, worker: 0, coordinator: 0 })
    expect(mocks.execFile.mock.calls.some(([, args]) => (args as string[]).includes("review please"))).toBe(false)
    m.pr.reviews = [{ state: "COMMENTED", author: { __typename: "User", login: "bot" } }]
    await m.tick()
    await m.tick(3000)
    expect(m.counts()).toEqual(once)
  })

  it("still retries a failed coordinator notice when only the ledger is lost", async () => {
    const m = await harness()
    let down = true
    m.prompt.mockImplementation(async (input: any) => {
      if (down && input.sessionID === "coordinator") throw new Error("coordinator unavailable")
    })
    await (await m.load()).watch()
    await m.tick()
    updateSlice<any>(m.canonical, 7, (current) => {
      delete current.announced
      return current
    })
    down = false
    m.prompt.mockClear()
    await m.tick()
    await m.tick()
    expect(m.counts()).toEqual({ comment: 1, worker: 0, coordinator: 1 })
  })
})
