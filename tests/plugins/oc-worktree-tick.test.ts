import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { parseReviewConfig, REVIEW_DEFAULTS } from "../../plugins/oc-pr-monitor/config"
import type { PRView } from "../../plugins/shared/pr-fetch"
import { listSlices, readSlice, removeSlice, tryTickLock, updateSlice, writeSlice } from "../../plugins/shared/slice-store"
import { readQueue, updateQueue } from "../../plugins/shared/coderabbit-queue"
import { casClaudeMemory, holdsSlotFromRecord, shareClaudeWrite, type IssueInfo, type SliceRecord } from "../../plugins/oc-worktree/lib"
import { failedOnlyNotStarted, feedbackKey, holdsSlot, INFRA_RESUME_NOTE, jobNotStarted, LABELS, pickIssues, runStarted, runTick, TICK_DEFAULTS, type TickDeps, type WorkflowJob, type WorkflowRun } from "../../plugins/oc-worktree/tick"

const HEAD = "4d8edcc4b27be11e85d077fc61f232046babf1db"
const NEXT = "9a1b2c3d4e5f60718293a4b5c6d7e8f901234567"
const T0 = Date.parse("2026-12-10T01:00:00Z")
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const CLAUDE = parseReviewConfig(
  ["---", "review:", "  reviewers:", "    claude:", "      kind: claude-contract", "      authors: [roborew]", "      timeout_hours: 3", "---", ""].join("\n"),
  REVIEW_DEFAULTS,
)

const contract = (json: any, marker: string, at: number) => ({
  createdAt: new Date(at).toISOString(),
  author: "roborew",
  body: `text\n\n\`\`\`json\n${JSON.stringify(json)}\n\`\`\`\n\n<!-- ${marker} -->`,
})
const review = (at: number) => contract(
  { schema: "claude-review/v1", kind: "review", pr: 77, reviewed_sha: HEAD, verdict: "changes-needed", items: [{ id: "C1", severity: "recommended", title: "Cover the signed-out path", problem: "p", fix: "f", done_when: "d" }] },
  `claude-review v1 kind=review sha=${HEAD}`,
  at,
)
const response = (at: number) => contract(
  { schema: "claude-review/v1", kind: "response", review_sha: HEAD, items: [{ id: "C1", status: "fixed", commits: [NEXT] }] },
  `claude-review v1 kind=response review_sha=${HEAD} head=${NEXT}`,
  at,
)
const verify = (at: number) => contract(
  { schema: "claude-review/v1", kind: "verify", review_sha: HEAD, result: "all-verified", items: [{ id: "C1", check: "verified" }] },
  `claude-review v1 kind=verify review_sha=${HEAD} sha=${NEXT}`,
  at,
)

const prView = (over: Partial<PRView> = {}): PRView => ({
  number: 77,
  url: "https://github.com/RoborewDev/blocshed/pull/77",
  headRefName: "slice/73-security",
  state: "OPEN",
  mergeable: "MERGEABLE",
  head: HEAD,
  createdAt: new Date(T0).toISOString(),
  threads: [],
  checks: [{ name: "ci-ok", state: "pass" }],
  comments: [],
  labels: [],
  labelEvents: [],
  reviews: [],
  complete: true,
  ...over,
})

const slice = (issue: number, over: Partial<SliceRecord> = {}): SliceRecord => ({
  issue,
  title: `Slice ${issue}`,
  labels: ["slice"],
  branch: `slice/${issue}-security`,
  directory: `/worktrees/slice-${issue}`,
  sessionID: `worker-${issue}`,
  coordinatorSessionID: "coordinator",
  state: "in-review",
  createdAt: T0,
  ...over,
})

/**
 * Fake effects around the real slice store. `restart()` returns a fresh set of
 * deps over the same store: everything in memory is gone, as after a server
 * restart or a disposed instance.
 */
function harness(opts: { records?: SliceRecord[]; config?: typeof CLAUDE } = {}) {
  const canonical = mkdtempSync(join(tmpdir(), "repo-"))
  tempDirs.push(canonical)
  for (const r of opts.records ?? [slice(73)]) writeSlice(canonical, r)
  const world = {
    now: T0,
    prs: new Map<number, PRView | undefined | "error">(),
    sessions: new Set<string>(["worker-73", "coordinator"]),
    worktrees: new Set<string>(["/worktrees/slice-73", "/worktrees/slice-74"]),
    gate: new Map<number, string>(),
    ready: [] as IssueInfo[],
    branches: [] as string[],
    items: new Map<number, string>(),
    prompts: [] as { sessionID: string; text: string }[],
    labels: [] as { target: string; number: number; add: string[]; remove: string[] }[],
    comments: [] as { target: string; number: number; body: string }[],
    notices: [] as string[],
    started: [] as number[],
    blocked: [] as { issue: number; reason: string }[],
    finished: [] as number[],
    newSessions: [] as { issue: number; directory: string; seed: string }[],
    failPrompt: 0,
    finishDone: true,
    owed: [] as { issue: number; comment?: string; notice?: string }[],
    paused: false,
    activity: new Map<string, number>(),
    failComment: 0,
  }
  world.prs.set(73, prView())
  const deps = (): TickDeps => ({
    now: () => world.now,
    options: { ...TICK_DEFAULTS },
    records: () => listSlices<SliceRecord>(canonical),
    update: (issue, mutate) => updateSlice<SliceRecord>(canonical, issue, mutate),
    pr: async (record) => world.prs.get(record.issue),
    reviewConfig: () => opts.config ?? CLAUDE,
    gatePassed: (record, head) => world.gate.get(record.issue) === head,
    sessionAlive: async (id) => world.sessions.has(id),
    sessionUpdated: async (id) => world.activity.get(id),
    prompt: async (sessionID, text) => {
      if (world.failPrompt > 0) {
        world.failPrompt--
        throw new Error("server went away")
      }
      world.prompts.push({ sessionID, text })
    },
    newSession: async (record, seed) => {
      const id = `followup-${record.issue}-${world.newSessions.length + 1}`
      world.newSessions.push({ issue: record.issue, directory: record.directory, seed })
      world.sessions.add(id)
      return id
    },
    worktreeExists: (record) => world.worktrees.has(record.directory),
    label: (target, number, add, remove) => {
      world.labels.push({ target, number, add, remove })
      return true
    },
    comment: (target, number, body) => {
      if (world.failComment > 0) {
        world.failComment--
        return false
      }
      world.comments.push({ target, number, body })
      return true
    },
    setState: async (record, state) => {
      let applied = false
      updateSlice<SliceRecord>(canonical, record.issue, (r) => {
        if (!r || (r.state === "blocked" && state !== "blocked")) return r
        applied = true
        return { ...r, state }
      })
      return applied
    },
    notify: async (text) => {
      world.notices.push(text)
      return true
    },
    finish: async (record) => {
      world.finished.push(record.issue)
      if (!world.finishDone) return { done: false, summary: `worktree ${record.directory} is dirty` }
      removeSlice(canonical, record.issue)
      return { done: true, summary: "sandbox torn down, worktree and local branch removed, remote branch deleted, worker session deleted" }
    },
    block: async (record, reason) => {
      world.blocked.push({ issue: record.issue, reason })
      updateSlice<SliceRecord>(canonical, record.issue, (r) => (r ? { ...r, state: "blocked", blockedReason: reason } : r))
    },
    readyIssues: () => world.ready,
    prBranches: () => world.branches,
    itemState: (n) => world.items.get(n),
    start: async (issue) => {
      world.started.push(issue)
      writeSlice(canonical, slice(issue, { state: "building", sessionID: `worker-${issue}` }))
      return `slice #${issue} started`
    },
    owed: () => world.owed,
    setOwed: (list) => {
      world.owed = list
    },
    paused: () => world.paused,
    log: () => { },
  })
  const record = (issue = 73) => readSlice<SliceRecord>(canonical, issue)
  const to = (sessionID: string) => world.prompts.filter((p) => p.sessionID === sessionID)
  const labelled = (label: string, on: "add" | "remove") => world.labels.filter((l) => l[on].includes(label))
  return { canonical, world, deps, record, to, labelled, tick: () => runTick(deps()) }
}

describe("reconciler: the Claude stage", () => {
  it("wakes the worker once for a changes-needed review, even with no monitor running", async () => {
    const h = harness()
    // 10 Dec: the monitor died after 01:57; the review landed at 03:06.
    await h.tick()
    expect(h.record()!.state).toBe("claude-review")
    expect(h.labelled(LABELS.claudeReview, "add").map((l) => l.target).sort()).toEqual(["issue", "pr"])

    h.world.now = T0 + 2 * HOUR
    h.world.prs.set(73, prView({ comments: [review(h.world.now - MINUTE)], labels: [LABELS.claudeReview] }))
    await h.tick()
    expect(h.to("worker-73")).toHaveLength(1)
    expect(h.to("worker-73")[0]!.text).toContain("Cover the signed-out path")
    expect(h.record()!.state).toBe("in-review")
    expect(h.record()!.rounds).toBe(1)
    const swap = h.world.labels.find((l) => l.target === "pr" && l.add.includes(LABELS.changesRequested))!
    expect(swap.remove).toContain(LABELS.claudeReview)

    // The next ticks hold: the worker owns it.
    await h.tick()
    h.world.now += 10 * MINUTE
    await h.tick()
    expect(h.to("worker-73")).toHaveLength(1)
    expect(h.record()!.rounds).toBe(1)
  })

  it("puts status:claude-review back once a valid response is posted", async () => {
    const h = harness()
    h.world.prs.set(73, prView({ comments: [review(T0)] }))
    await h.tick()
    h.world.now += 30 * MINUTE
    h.world.prs.set(73, prView({ head: NEXT, comments: [review(T0), response(h.world.now - MINUTE)], labels: [LABELS.changesRequested] }))
    await h.tick()
    const back = h.world.labels.filter((l) => l.add.includes(LABELS.claudeReview))
    expect(back.length).toBeGreaterThan(0)
    expect(back.at(-1)!.remove).toContain(LABELS.changesRequested)
    expect(h.record()!.state).toBe("claude-review")
  })

  it("announces READY once after all-verified, and clears its labels", async () => {
    const h = harness()
    h.world.prs.set(73, prView({ head: NEXT, comments: [review(T0), response(T0 + MINUTE), verify(T0 + 2 * MINUTE)], labels: [LABELS.claudeReview] }))
    await h.tick()
    await h.tick()
    expect(h.record()!.state).toBe("ready")
    expect(h.world.comments.filter((c) => c.target === "pr" && c.body.startsWith("READY"))).toHaveLength(1)
    expect(h.world.comments[0]!.body).toContain("Claude verification: all verified")
    expect(h.world.notices.filter((n) => n.includes("is READY"))).toHaveLength(1)
    expect(h.to("worker-73").filter((p) => p.text.includes("READY"))).toHaveLength(1)
    expect(h.labelled(LABELS.claudeReview, "remove").length).toBeGreaterThan(0)
  })

  it("times the Claude stage out from the tick's own memory", async () => {
    const h = harness()
    await h.tick()
    h.world.now += 3 * HOUR + MINUTE
    await h.tick()
    expect(h.record()!.state).toBe("ready")
    expect(h.world.comments.find((c) => c.body.startsWith("READY"))!.body).toContain("Claude review not received within 3 h")
  })

  it("acts on a Claude review that lands after the timeout (blocshed #161)", async () => {
    const h = harness()
    await h.tick()
    h.world.now += 3 * HOUR + MINUTE
    await h.tick()
    expect(h.record()!.state).toBe("ready")
    h.world.now += HOUR
    h.world.prs.set(73, prView({ comments: [review(h.world.now - MINUTE)], labels: ["claude:needs-human"] }))
    await h.tick()
    expect(h.to("worker-73").some((p) => p.text.includes("C1"))).toBe(true)
    expect(h.record()!.claude?.handoffClearedAt).toBe(h.world.now)
    expect(h.record()!.claude?.closedAt).toBeUndefined()
    // It is sent once, not on every tick.
    const sent = h.to("worker-73").length
    await h.tick()
    expect(h.to("worker-73").length).toBe(sent)
  })

  it("starts a new session on the same worktree when the worker session is gone", async () => {
    const h = harness()
    h.world.sessions.delete("worker-73")
    h.world.prs.set(73, prView({ comments: [review(T0)] }))
    await h.tick()
    expect(h.world.newSessions).toHaveLength(1)
    expect(h.world.newSessions[0]!.directory).toBe("/worktrees/slice-73")
    expect(h.world.newSessions[0]!.seed).toMatch(/^#73\n/)
    expect(h.world.newSessions[0]!.seed).toContain("https://github.com/RoborewDev/blocshed/pull/77")
    expect(h.world.newSessions[0]!.seed).toContain("Cover the signed-out path")
    expect(h.record()!.sessionID).toBe("followup-73-1")
    expect(h.record()!.extraSessions).toEqual(["followup-73-1"])
    await h.tick()
    expect(h.world.newSessions).toHaveLength(1)
  })

  it("blocks instead of dispatching when the worktree is gone", async () => {
    const h = harness()
    h.world.sessions.delete("worker-73")
    h.world.worktrees.clear()
    h.world.prs.set(73, prView({ comments: [review(T0)] }))
    await h.tick()
    expect(h.world.newSessions).toEqual([])
    expect(h.world.blocked[0]!.reason).toContain("worktree")
  })

  it("keeps the round cap across sessions and blocks past it", async () => {
    const h = harness({ records: [slice(73, { rounds: 5, roundKeys: ["a", "b", "c", "d", "e"] })] })
    h.world.prs.set(73, prView({ checks: [{ name: "ci-ok", state: "fail" }, { name: "tests", state: "fail" }] }))
    await h.tick()
    expect(h.to("worker-73")).toEqual([])
    expect(h.world.blocked[0]!.reason).toContain("5 review rounds")
    expect(h.world.blocked[0]!.reason).toContain("post the contract response comment")
  })

  it("a new Claude review gets its own round budget (Blocshed #78: claude:rereview after 5 rounds)", async () => {
    const h = harness({ records: [slice(73, { rounds: 5, roundKeys: ["a", "b", "c", "d", "e"] })] })
    h.world.prs.set(73, prView({ comments: [review(T0)] }))
    await h.tick()
    expect(h.world.blocked).toEqual([])
    expect(h.to("worker-73")).toHaveLength(1)
    expect(h.record()!.rounds).toBe(1)
  })

  it("merging main to clear a conflict is not a review round", async () => {
    const h = harness({ records: [slice(73, { rounds: 5, roundKeys: ["a", "b", "c", "d", "e"] })] })
    h.world.prs.set(73, prView({ mergeable: "CONFLICTING" }))
    await h.tick()
    expect(h.world.blocked).toEqual([])
    expect(h.record()!.rounds).toBe(5)
  })
})

describe("reconciler: conflicts and missed feedback", () => {
  it("labels a conflicting PR and asks the worker to merge main, once per head", async () => {
    const h = harness()
    h.world.prs.set(73, prView({ mergeable: "CONFLICTING" }))
    await h.tick()
    await h.tick()
    // The issue is labelled once; the PR's own labels are re-checked each tick.
    expect(h.labelled(LABELS.conflict, "add").filter((l) => l.target === "issue")).toHaveLength(1)
    expect(h.labelled(LABELS.conflict, "add").some((l) => l.target === "pr")).toBe(true)
    const sent = h.to("worker-73")
    expect(sent).toHaveLength(1)
    expect(sent[0]!.text).toContain("git merge origin/main")
    expect(sent[0]!.text).toContain("never a rebase")
    expect(sent[0]!.text).toContain("slice_block")

    h.world.prs.set(73, prView({ mergeable: "MERGEABLE", head: NEXT, labels: [LABELS.conflict] }))
    await h.tick()
    expect(h.labelled(LABELS.conflict, "remove").length).toBeGreaterThan(0)
  })

  it("waits while GitHub is still computing mergeability", async () => {
    const h = harness()
    h.world.prs.set(73, prView({ mergeable: "UNKNOWN" }))
    await h.tick()
    expect(h.to("worker-73")).toEqual([])
    expect(h.labelled(LABELS.conflict, "add")).toEqual([])
  })

  it("sends failed CI the monitor missed, but not what the monitor already sent", async () => {
    const failing = prView({ checks: [{ name: "ci-ok", state: "fail" }, { name: "tests", state: "fail" }] })
    const dead = harness({ records: [slice(73, { monitorAt: T0 - HOUR })] })
    dead.world.prs.set(73, failing)
    await dead.tick()
    await dead.tick()
    expect(dead.to("worker-73")).toHaveLength(1)
    expect(dead.to("worker-73")[0]!.text).toContain("tests (fail)")

    const alive = harness({ records: [slice(73, { monitorAt: T0 - MINUTE })] })
    alive.world.prs.set(73, failing)
    await alive.tick()
    expect(alive.to("worker-73")).toEqual([])

    const sent = harness({ records: [slice(73, { monitorAt: T0 - HOUR, monitorSent: [feedbackKey(failing)!] })] })
    sent.world.prs.set(73, failing)
    await sent.tick()
    expect(sent.to("worker-73")).toEqual([])
  })

  it("does nothing for a PR GitHub could not read", async () => {
    const h = harness()
    h.world.prs.set(73, "error")
    const report = await h.tick()
    expect(h.world.prompts).toEqual([])
    expect(report.lines[0]).toContain("could not be read")
  })
})

describe("dispatcher", () => {
  const issue = (number: number, labels: string[] = ["status:ready"], body = ""): IssueInfo => ({ number, title: `Issue ${number}`, labels, state: "OPEN", body })

  it("picks priority:high first, then issue order, skipping unmerged dependencies", () => {
    const states = new Map([[70, "OPEN"], [71, "CLOSED"], [72, "MERGED"]])
    const { start, skipped } = pickIssues({
      issues: [issue(76), issue(75, ["status:ready"], "## Blocked by\n- #70\n"), issue(74), issue(78, ["status:ready", "priority:high"], "Blocked by #71 and #72")],
      records: [],
      prBranches: [],
      free: 4,
      itemState: (n) => states.get(n),
    })
    expect(start.map((i) => i.number)).toEqual([78, 74, 76])
    expect(skipped).toEqual([{ issue: 75, why: "blocked by #70" }])
  })

  it("treats a dependency it cannot read as unmerged", () => {
    const { start } = pickIssues({ issues: [issue(74, ["status:ready"], "Blocked by #99")], records: [], prBranches: [], free: 4, itemState: () => undefined })
    expect(start).toEqual([])
  })

  it("never starts an issue that already has a record, a slice PR or pending cleanup", () => {
    const { start } = pickIssues({
      issues: [issue(73), issue(74), issue(75, ["status:ready", "status:cleanup-pending"]), issue(76)],
      records: [slice(73)],
      prBranches: ["slice/74-other", "feature/76-not-a-slice"],
      free: 4,
      itemState: () => "CLOSED",
    })
    expect(start.map((i) => i.number)).toEqual([76])
  })

  it("frees a slot once the PR is open and the gate passed on its head", () => {
    const gate = (sha?: string) => (head: string) => head === sha
    expect(holdsSlot(slice(1, { state: "building" }), undefined, gate())).toBe(true)
    expect(holdsSlot(slice(1), prView(), gate())).toBe(true)
    expect(holdsSlot(slice(1), prView(), gate(HEAD))).toBe(false)
    expect(holdsSlot(slice(1, { state: "claude-review" }), prView(), gate(HEAD))).toBe(false)
    expect(holdsSlot(slice(1, { state: "ready" }), prView(), gate(HEAD))).toBe(false)
    expect(holdsSlot(slice(1, { state: "blocked" }), undefined, gate())).toBe(false)
    expect(holdsSlot(slice(1), prView({ state: "MERGED" }), gate())).toBe(false)
    expect(holdsSlot(slice(1), "error", gate(HEAD))).toBe(true)
  })

  it("fills free slots up to maxParallel and tells the coordinator", async () => {
    const h = harness({ records: [slice(73), slice(80, { state: "building" })] })
    h.world.prs.set(80, undefined)
    h.world.gate.set(73, HEAD) // #73 waits for Claude: no slot
    h.world.ready = [issue(74), issue(75), issue(76), issue(77)]
    const report = await h.tick()
    expect(h.world.started).toEqual([74, 75, 76])
    expect(report.lines).toContainEqual(expect.stringContaining("slots: 1/4 in use (#80)"))
    expect(h.world.notices.at(-1)).toContain("Started #74, #75, #76")

    h.world.prs.set(74, undefined)
    h.world.prs.set(75, undefined)
    h.world.prs.set(76, undefined)
    await h.tick()
    expect(h.world.started).toEqual([74, 75, 76])
  })
})

describe("merge-watch and cleanup", () => {
  it("notifies, tears down once and comments once when the PR merges", async () => {
    const h = harness({ records: [slice(73, { state: "ready" })] })
    h.world.prs.set(73, prView({ state: "MERGED" }))
    await h.tick()
    expect(h.world.finished).toEqual([73])
    expect(h.record()).toBeUndefined()
    expect(h.world.notices[0]).toContain("MERGED")
    expect(h.world.notices).toContainEqual(expect.stringContaining("merged and cleaned up"))
    expect(h.world.notices.at(-1)).toContain("Slots freed by #73")
    expect(h.world.comments.filter((c) => c.target === "issue")).toEqual([
      expect.objectContaining({ number: 73, body: expect.stringContaining("cleaned up: sandbox torn down") }),
    ])
    await h.tick()
    expect(h.world.finished).toEqual([73])
    expect(h.world.comments).toHaveLength(1)
  })

  it("leaves the MERGED notice to a monitor that has claimed it", async () => {
    const h = harness({ records: [slice(74, { state: "ready", terminal: { kind: "merged", claimedAt: Date.now() } })] })
    h.world.finishDone = false
    h.world.prs.set(74, prView({ state: "MERGED" }))
    await h.tick()
    expect(h.world.notices.filter((n) => n.includes("is MERGED"))).toHaveLength(0)
  })

  it("retries an unfinished teardown without repeating notices or comments", async () => {
    const h = harness({ records: [slice(73, { state: "ready" })] })
    h.world.finishDone = false
    h.world.prs.set(73, prView({ state: "MERGED" }))
    await h.tick()
    await h.tick()
    expect(h.world.finished).toEqual([73, 73])
    expect(h.world.notices.filter((n) => n.includes("is MERGED"))).toHaveLength(1)
    expect(h.world.comments).toHaveLength(1)
    expect(h.world.comments[0]!.body).toContain("cleanup not finished")
    h.world.finishDone = true
    await h.tick()
    expect(h.record()).toBeUndefined()
    expect(h.world.comments).toHaveLength(2)
  })

  it("blocks a slice whose PR was closed without merging, and leaves it in place", async () => {
    const h = harness()
    h.world.prs.set(73, prView({ state: "CLOSED" }))
    await h.tick()
    await h.tick()
    expect(h.world.finished).toEqual([])
    expect(h.record()!.state).toBe("blocked")
    expect(h.world.notices.filter((n) => n.includes("CLOSED"))).toHaveLength(1)
  })

  it("never touches another slice", async () => {
    const h = harness({ records: [slice(73, { state: "ready" }), slice(74)] })
    h.world.prs.set(73, prView({ state: "MERGED" }))
    h.world.prs.set(74, prView({ number: 78, headRefName: "slice/74-other" }))
    await h.tick()
    expect(h.world.finished).toEqual([73])
    expect(h.record(74)).toBeDefined()
  })
})

describe("restart resilience", () => {
  it("recovers a wake lost when the server died between claim and send", async () => {
    const h = harness()
    h.world.prs.set(73, prView({ comments: [review(T0)] }))
    h.world.failPrompt = 1
    const first = await runTick(h.deps())
    expect(first.lines).toContainEqual(expect.stringContaining("not sent"))
    expect(h.record()!.followUps).toHaveLength(1)
    expect(h.record()!.followUps![0]).toMatchObject({ kind: "claude" })
    expect(h.record()!.followUps![0]!.sentAt).toBeUndefined()

    // Restart: a new process with nothing in memory, the same slice store.
    await runTick(h.deps())
    await runTick(h.deps())
    expect(h.to("worker-73")).toHaveLength(1)
    expect(h.record()!.rounds).toBe(1)
  })

  it("acts on a review that landed while nothing was running", async () => {
    const h = harness()
    await runTick(h.deps())
    expect(h.record()!.state).toBe("claude-review")
    // The server is down for three hours; the review lands at hour two.
    h.world.prs.set(73, prView({ comments: [review(T0 + 2 * HOUR)] }))
    h.world.now = T0 + 3 * HOUR - MINUTE
    await runTick(h.deps())
    expect(h.to("worker-73")).toHaveLength(1)
    expect(h.world.comments.filter((c) => c.body.startsWith("READY"))).toEqual([])
  })

  it("lets one tick run per project at a time, and takes over a dead one's lock", () => {
    const canonical = mkdtempSync(join(tmpdir(), "repo-"))
    tempDirs.push(canonical)
    const release = tryTickLock(canonical)!
    expect(release).toBeTypeOf("function")
    expect(tryTickLock(canonical)).toBeUndefined()
    release()
    const again = tryTickLock(canonical)!
    expect(again).toBeTypeOf("function")
    // A tick this process is still running is never taken over, however old.
    expect(tryTickLock(canonical, Date.now() + 5 * HOUR)).toBeUndefined()
    again()
  })

  it("takes over a tick lock only when its owner has stopped", () => {
    const canonical = mkdtempSync(join(tmpdir(), "repo-"))
    tempDirs.push(canonical)
    tryTickLock(canonical)!() // creates the store
    const lock = join(canonical, ".git", "opencode", "tick.lock")
    // A dead process's lock.
    writeFileSync(lock, "999999999 0000-dead")
    const fromDead = tryTickLock(canonical)
    expect(fromDead).toBeTypeOf("function")
    fromDead!()
    // This pid, but a token no running tick holds: the server restarted.
    writeFileSync(lock, `${process.pid} from-before-a-restart`)
    const fromRestart = tryTickLock(canonical)
    expect(fromRestart).toBeTypeOf("function")
    fromRestart!()
    // A live other process: kept until it stops refreshing the lock.
    writeFileSync(lock, `${process.ppid} live-other`)
    expect(tryTickLock(canonical)).toBeUndefined()
    expect(tryTickLock(canonical, Date.now() + 11 * MINUTE)).toBeTypeOf("function")
  })
})

describe("heartbeat", () => {
  it("comments once when a building slice has not moved for stuckHours", async () => {
    const h = harness({ records: [slice(73, { state: "building" })] })
    h.world.prs.set(73, undefined)
    await h.tick()
    h.world.now += 2 * HOUR
    await h.tick()
    expect(h.world.comments).toEqual([])
    h.world.now += 2 * HOUR
    await h.tick()
    await h.tick()
    expect(h.world.comments).toHaveLength(1)
    expect(h.world.comments[0]!.body).toContain("No progress on this slice for 4 h")
    expect(h.world.notices.filter((n) => n.includes("looks stuck"))).toHaveLength(1)
  })

  it("tells a quiet worker to carry on, twice between pushes, then blocks with the reason (blocshed #87, #113)", async () => {
    const h = harness({ records: [slice(73, { state: "building" })] })
    h.world.prs.set(73, undefined)
    const stall = async () => {
      await h.tick()
      h.world.now += 4 * HOUR
      await h.tick()
    }
    await stall()
    expect(h.to("worker-73").map((p) => p.text)).toEqual([expect.stringContaining("Never stop to wait for a resume")])
    // The worker answered the nudge, then went quiet again.
    h.world.activity.set("worker-73", h.world.now)
    await stall()
    expect(h.to("worker-73")).toHaveLength(2)
    h.world.activity.set("worker-73", h.world.now)
    await stall()
    expect(h.to("worker-73")).toHaveLength(2)
    expect(h.world.blocked[0]?.reason).toMatch(/stopped 3 times without pushing/)
  })

  it("starts a new worker on the worktree when the quiet worker's session is gone", async () => {
    const h = harness({ records: [slice(73, { state: "building", sessionID: "gone" })] })
    h.world.prs.set(73, undefined)
    await h.tick()
    h.world.now += 4 * HOUR
    await h.tick()
    expect(h.world.newSessions).toHaveLength(1)
    expect(h.world.newSessions[0]!.seed).toContain("carry on now")
    expect(h.record()!.sessionID).toMatch(/^followup-73/)
  })

  it("does not call a slice stuck while it waits for the Claude review", async () => {
    const h = harness()
    await h.tick()
    h.world.now += 2 * HOUR + 59 * MINUTE
    await h.tick()
    expect(h.world.comments).toEqual([])
  })
})

describe("guards", () => {
  it("uses the shared feedback key shape", () => {
    expect(feedbackKey(prView())).toBeUndefined()
    const key = feedbackKey(prView({ threads: [{ id: "t1", resolved: false, lastBody: "x" }] }))
    expect(key).toMatch(new RegExp(`^feedback ${HEAD} `))
  })
})

describe("review fixes (CodeRabbit, PR 25)", () => {
  const ready = (number: number, body = ""): IssueInfo => ({ number, title: `Issue ${number}`, labels: ["status:ready"], state: "OPEN", body })
  const failing = () => prView({ checks: [{ name: "ci-ok", state: "fail" }, { name: "tests", state: "cancelled" }] })

  it("delivers feedback itself when the monitor polls but its worker session is gone", async () => {
    const h = harness({ records: [slice(73, { monitorAt: T0 - MINUTE })] })
    h.world.sessions.delete("worker-73")
    h.world.prs.set(73, failing())
    await h.tick()
    expect(h.world.newSessions).toHaveLength(1)
    expect(h.world.newSessions[0]!.seed).toContain("tests (cancelled)")
  })

  it("delivers new feedback itself while the monitor still prompts a session it replaced", async () => {
    // The tick moved the slice to followup-73-1; the old watch has not re-registered.
    const h = harness({ records: [slice(73, { sessionID: "followup-73-1", monitorAt: T0 - MINUTE, monitorSession: "worker-73" })] })
    h.world.sessions.add("followup-73-1")
    h.world.prs.set(73, failing())
    await h.tick()
    expect(h.to("followup-73-1")).toHaveLength(1)
  })

  it("does not send CI feedback while the worker merges main, and keys conflicts by main's tip", async () => {
    const h = harness({ records: [slice(73, { monitorAt: T0 - HOUR })] })
    h.world.prs.set(73, { ...failing(), mergeable: "CONFLICTING", baseRefOid: "aaa" })
    await h.tick()
    expect(h.to("worker-73")).toHaveLength(1)
    expect(h.to("worker-73")[0]!.text).toContain("conflicts with main")
    expect(h.record()!.followUps!.map((f) => f.key)).toEqual([`conflict ${HEAD} aaa`])
    // main moved on and conflicts again: new work for the same head.
    h.world.prs.set(73, { ...failing(), mergeable: "CONFLICTING", baseRefOid: "bbb" })
    await h.tick()
    expect(h.to("worker-73")).toHaveLength(2)
  })

  it("defers READY while mergeability is UNKNOWN", async () => {
    const h = harness({ config: parseReviewConfig("", REVIEW_DEFAULTS) })
    h.world.prs.set(73, prView({ mergeable: "UNKNOWN" }))
    await h.tick()
    expect(h.record()!.state).toBe("in-review")
    h.world.prs.set(73, prView())
    await h.tick()
    expect(h.record()!.state).toBe("ready")
  })

  it("withdraws READY when ci-ok goes back to pending, and announces the next READY again", async () => {
    const h = harness({ config: parseReviewConfig("", REVIEW_DEFAULTS) })
    await h.tick()
    expect(h.record()!.state).toBe("ready")
    h.world.prs.set(73, prView({ checks: [{ name: "ci-ok", state: "pending" }] }))
    await h.tick()
    expect(h.record()!.state).toBe("in-review")
    expect(h.world.notices.at(-1)).toContain("no longer READY")
    h.world.prs.set(73, prView())
    await h.tick()
    expect(h.world.notices.filter((n) => n.includes("is READY"))).toHaveLength(2)
  })

  it("claims READY again when a claim was never confirmed (the process died mid-send)", async () => {
    const h = harness({ config: parseReviewConfig("", REVIEW_DEFAULTS), records: [slice(73, { state: "ready" })] })
    h.deps().update(73, (r) => (r ? { ...r, announced: { pr: 77, head: HEAD, episode: 0, worker: true, comment: true, coordinator: T0 } } : r))
    await h.tick()
    expect(h.world.notices.filter((n) => n.includes("is READY"))).toHaveLength(0)
    h.world.now += 11 * MINUTE
    await h.tick()
    expect(h.world.notices.filter((n) => n.includes("is READY"))).toHaveLength(1)
    expect(h.record()!.announced!.coordinator).toBe(true)
  })

  it("keeps a merge summary it could not post and posts it on a later tick", async () => {
    const h = harness({ records: [slice(73, { state: "ready" })] })
    h.world.prs.set(73, prView({ state: "MERGED" }))
    h.world.failComment = 1
    await h.tick()
    expect(h.record()).toBeUndefined()
    expect(h.world.owed).toHaveLength(1)
    await h.tick()
    expect(h.world.owed).toEqual([])
    expect(h.world.comments.filter((c) => c.body.includes("cleaned up"))).toHaveLength(1)
  })

  it("closes a merged slice's issue after teardown and retries a failed closure (ADR 0038)", async () => {
    const h = harness({ records: [slice(73, { state: "ready" })] })
    h.world.prs.set(73, prView({ state: "MERGED" }))
    const closes: { issue: number; pr: number }[] = []
    let fail = 1
    const deps = () => ({
      ...h.deps(),
      closeDelivered: (issue: number, pr: number) => {
        closes.push({ issue, pr })
        if (fail-- > 0) return { ok: false as const, why: "HTTP 502" }
        return { ok: true as const, summary: `issue #${issue} closed` }
      },
    })
    const first = await runTick(deps())
    expect(closes).toEqual([{ issue: 73, pr: 77 }])
    expect(h.world.owed).toEqual([{ issue: 73, close: 77 }])
    expect(first.lines.some((l) => l.includes("issue #73 closed"))).toBe(false)
    const second = await runTick(deps())
    expect(closes).toHaveLength(2)
    expect(h.world.owed).toEqual([])
    expect(second.lines).toContain("#73: issue #73 closed")
  })

  it("owes no closure when no closer is wired (older hosts)", async () => {
    const h = harness({ records: [slice(73, { state: "ready" })] })
    h.world.prs.set(73, prView({ state: "MERGED" }))
    await h.tick()
    expect(h.world.owed).toEqual([])
  })

  it("reports a freed slot only when the merged slice still held one", async () => {
    const h = harness({ records: [slice(73, { state: "ready" })] })
    h.world.gate.set(73, HEAD)
    h.world.prs.set(73, prView({ state: "MERGED" }))
    const report = await h.tick()
    expect(report.freed).toEqual([])
  })

  it("skips an issue blocked by a PR closed without merging", () => {
    const picked = pickIssues({ issues: [ready(5, "Blocked by #4")], records: [], prBranches: [], free: 4, itemState: () => "UNMERGED" })
    expect(picked.start).toEqual([])
  })

  it("stops starting when paused mid-pass, and counts slots again before each start", async () => {
    const paused = harness({ records: [] })
    paused.world.ready = [ready(74), ready(75)]
    paused.world.paused = true
    await paused.tick()
    expect(paused.world.started).toEqual([])

    const h = harness({ records: [slice(80, { state: "building" }), slice(81, { state: "building" }), slice(82, { state: "building" })] })
    for (const n of [80, 81, 82]) h.world.prs.set(n, undefined)
    h.world.ready = [ready(74), ready(75)]
    const deps = h.deps()
    // A manual slice_start lands while the tick starts #74.
    const start = deps.start
    deps.start = async (n) => {
      const result = await start(n)
      writeSlice(h.canonical, slice(99, { state: "building" }))
      return result
    }
    await runTick(deps)
    expect(h.world.started).toEqual([74])
  })

  it("stops retrying half-finished starts once paused mid-pass", async () => {
    const h = harness({ records: [slice(90, { state: "building", dispatchPending: true }), slice(91, { state: "building", dispatchPending: true })] })
    h.world.prs.set(90, undefined)
    h.world.prs.set(91, undefined)
    const deps = h.deps()
    deps.start = async (n) => {
      h.world.started.push(n)
      h.world.paused = true // /autopilot pause lands while this start runs
      return `recovered #${n}`
    }
    await runTick(deps)
    expect(h.world.started).toEqual([90])
  })

  it("counts slots for a manual start like the tick: an unknown PR head holds the slot", () => {
    const contains = (passed: string, head: string) => passed === head
    expect(holdsSlotFromRecord(slice(1, { state: "building" }), HEAD, contains)).toBe(true)
    expect(holdsSlotFromRecord(slice(1), HEAD, contains)).toBe(true) // gate marker, no prHead yet
    expect(holdsSlotFromRecord(slice(1, { prHead: NEXT }), HEAD, contains)).toBe(true) // gate on an older head
    expect(holdsSlotFromRecord(slice(1, { prHead: HEAD }), HEAD, contains)).toBe(false)
    expect(holdsSlotFromRecord(slice(1, { prHead: HEAD }), undefined, contains)).toBe(true)
    expect(holdsSlotFromRecord(slice(1, { state: "blocked" }), undefined, contains)).toBe(false)
  })

  it("fences a tick that lost its lock: holds() turns false once another owner has it", () => {
    const canonical = mkdtempSync(join(tmpdir(), "repo-"))
    tempDirs.push(canonical)
    const lock = tryTickLock(canonical)!
    expect(lock.holds()).toBe(true)
    writeFileSync(join(canonical, ".git", "opencode", "tick.lock"), "1 someone-else")
    expect(lock.holds()).toBe(false)
    lock() // releasing never removes another owner's lock
    expect(tryTickLock(canonical)).toBeUndefined()
  })

  it("never lets the monitor overwrite a Claude stage the tick closed meanwhile", () => {
    const decidedFrom = { since: T0, phase: "verify" as const }
    // The tick closed the stage while the monitor was deciding to keep waiting.
    const closedByTick = { closedAt: T0 + HOUR, note: "verified" }
    const monitorWants = { since: T0, phase: "verify" as const }
    expect(casClaudeMemory(closedByTick, decidedFrom, monitorWants)).toEqual(closedByTick)
    // Nothing changed meanwhile: the monitor's update lands.
    expect(casClaudeMemory(decidedFrom, { phase: "verify", since: T0 }, { ...monitorWants, closedAt: T0 + 2 * HOUR })).toMatchObject({ closedAt: T0 + 2 * HOUR })
  })

  it("the monitor's late reopen only advances its reading when its write held (CodeRabbit, PR 54)", () => {
    const timedOut = { closedAt: T0 + 3 * HOUR, closedHead: "abc1234", note: "Claude review not received within 3 h" }
    const reopen = {}
    // Nothing changed meanwhile: the reopen lands, with when the hand-off cleared.
    const held = shareClaudeWrite(timedOut, timedOut, reopen, T0 + 4 * HOUR)
    expect(held.written).toEqual({ handoffClearedAt: T0 + 4 * HOUR })
    expect(held.claude).toEqual(held.written)
    // The tick reopened it first: the record keeps the tick's memory and the
    // monitor gets nothing to carry forward, so its next write can't overwrite it.
    const byTick = { handoffClearedAt: T0 + 3.5 * HOUR, wokenFor: "review k" }
    const lost = shareClaudeWrite(byTick, timedOut, reopen, T0 + 4 * HOUR)
    expect(lost.written).toBeUndefined()
    expect(lost.claude).toEqual(byTick)
    // A later write keeps a handoffClearedAt it does not set itself.
    expect(shareClaudeWrite(byTick, byTick, { since: T0 + 5 * HOUR, phase: "verify" }).written).toMatchObject({ handoffClearedAt: T0 + 3.5 * HOUR })
  })

  it("drops its Claude decision when the monitor closed the stage during the pass", async () => {
    const h = harness()
    const deps = h.deps()
    const read = deps.pr
    deps.pr = async (record) => {
      const view = await read(record)
      // The monitor closes the stage while the tick waits for GitHub.
      updateSlice<SliceRecord>(h.canonical, record.issue, (r) => (r ? { ...r, claude: { closedAt: T0, note: "verified" } } : r))
      return view
    }
    const report = await runTick(deps)
    expect(h.record()!.claude).toEqual({ closedAt: T0, note: "verified" })
    expect(report.lines).toContainEqual(expect.stringContaining("decided again next tick"))
    expect(h.labelled(LABELS.claudeReview, "add")).toEqual([])
  })

  it("tears down a slice delivered elsewhere without asking, then fills its slot", async () => {
    // blocshed #204: delivered by another PR, issue closed, its own branch empty.
    const h = harness({ records: [slice(204, { state: "building" })] })
    h.world.prs.set(204, undefined)
    h.world.ready = [74].map((number) => ({ number, title: `Issue ${number}`, labels: ["status:ready"], state: "OPEN", body: "" }))
    const report = await runTick({ ...h.deps(), delivered: () => ({ state: "delivered" }) })
    expect(h.world.finished).toEqual([204])
    expect(h.world.blocked).toEqual([])
    expect(h.record(204)).toBeUndefined()
    expect(h.world.comments.find((c) => c.number === 204)?.body).toMatch(/^Delivered elsewhere; cleaned up/)
    expect(h.world.notices.some((t) => t.includes("delivered elsewhere"))).toBe(true)
    expect(h.world.started).toEqual([74])
    expect(report.freed).toEqual([204])
  })

  it("asks (BLOCKED, nothing removed) when a closed issue's branch has commits not on main", async () => {
    const h = harness({ records: [slice(205, { state: "in-review" })] })
    h.world.prs.set(205, undefined)
    const why = "issue #205 is closed but slice/205-x has 2 commit(s) that are not on main"
    await runTick({ ...h.deps(), delivered: () => ({ state: "ahead", why }) })
    expect(h.world.finished).toEqual([])
    expect(h.world.blocked[0]?.reason).toContain(why)
    expect(h.record(205)?.state).toBe("blocked")
  })

  it("retries a delivered slice whose local cleanup finished, even if its issue reopened", async () => {
    const h = harness({ records: [slice(206, { state: "in-review", cleanupComplete: true, terminal: { kind: "delivered", freed: true, notified: true } })] })
    h.world.prs.set(206, undefined)
    await runTick({ ...h.deps(), delivered: () => ({ state: "open" }) })
    expect(h.world.finished).toEqual([206])
  })

  it("drops a provisional delivered mark once delivery no longer holds", async () => {
    const h = harness({ records: [slice(207, { state: "building", terminal: { kind: "delivered", freed: true, notified: true } })] })
    h.world.prs.set(207, undefined)
    await runTick({ ...h.deps(), delivered: () => ({ state: "open" }) })
    expect(h.world.finished).toEqual([])
    expect(h.record(207)?.terminal).toBeUndefined()
  })

  it("unblocks a slice whose blockers merged, starts it in the same pass, and never flips twice", async () => {
    // fatebox, 10 Dec: #117 merged but #164 stayed status:blocked; #159 waits on #156.
    const h = harness({ records: [] })
    const body = (...n: number[]) => `## Blocked by\n\n${n.map((x) => `- #${x}`).join("\n")}\n`
    const issues = new Map<number, IssueInfo>([
      [164, { number: 164, title: "A", labels: ["slice", "status:blocked"], state: "OPEN", body: body(117) }],
      [159, { number: 159, title: "B", labels: ["slice", "status:blocked"], state: "OPEN", body: body(156) }],
      [160, { number: 160, title: "C", labels: ["slice", "status:blocked"], state: "OPEN", body: "## Blocked by\n\n- External: vendor\n" }],
    ])
    h.world.items.set(117, "CLOSED")
    h.world.items.set(156, "OPEN")
    const flips: number[] = []
    const deps = () => ({
      ...h.deps(),
      blockedIssues: () => [...issues.values()].filter((i) => i.labels.includes("status:blocked")),
      unblock: (n: number) => {
        flips.push(n)
        const i = issues.get(n)!
        i.labels = ["slice", "status:ready"]
        return true
      },
      readyIssues: () => [...issues.values()].filter((i) => i.labels.includes("status:ready")),
    })
    const first = await runTick(deps())
    expect(flips).toEqual([164])
    expect(first.lines).toContain("unblocked: #164 (blockers #117 closed/merged)")
    expect(first.lines.find((l) => l.startsWith("still blocked:"))).toContain("#159 (blocked by #156)")
    expect(h.world.started).toEqual([164])

    await runTick(deps())
    expect(flips).toEqual([164])
    expect(h.world.started).toEqual([164])
    expect(h.world.comments.filter((c) => c.number === 164).map((c) => c.body)).toEqual(["Unblocked: blockers #117 are closed/merged (automated, slice tick)."])
  })

  it("owes an unblock comment that failed instead of flipping the label again", async () => {
    const h = harness({ records: [] })
    const i: IssueInfo = { number: 164, title: "A", labels: ["slice", "status:blocked"], state: "OPEN", body: "## Blocked by\n\n- #117\n" }
    h.world.items.set(117, "CLOSED")
    h.world.failComment = 1
    let flips = 0
    await runTick({ ...h.deps(), blockedIssues: () => (i.labels.includes("status:blocked") ? [i] : []), unblock: () => { flips++; i.labels = ["slice", "status:ready"]; return true } })
    expect(flips).toBe(1)
    expect(h.world.owed).toEqual([{ issue: 164, comment: "Unblocked: blockers #117 are closed/merged (automated, slice tick)." }])
  })

  it("never starts a ready issue with a free-text gate", async () => {
    const h = harness({ records: [] })
    h.world.ready = [{ number: 74, title: "Gated", labels: ["status:ready"], state: "OPEN", body: "## Blocked by\n\n- External: vendor sign-off\n" }]
    const report = await h.tick()
    expect(h.world.started).toEqual([])
    expect(report.lines).toContainEqual(expect.stringContaining("#74 waits: gate not checkable: External: vendor sign-off"))
  })

  it("starts nothing while there is no coordinator to report to", async () => {
    const h = harness({ records: [slice(73)] })
    h.world.ready = [74, 75].map((number) => ({ number, title: `Issue ${number}`, labels: ["status:ready"], state: "OPEN", body: "" }))
    const report = await runTick({ ...h.deps(), dispatchBlocked: () => "no coordinator session recorded" })
    expect(h.world.started).toEqual([])
    expect(report.lines).toContain("dispatch skipped: no coordinator session recorded")
  })

  it("retries a start that stopped before its worker was dispatched", async () => {
    const h = harness({ records: [slice(90, { state: "building", dispatchPending: true })] })
    h.world.prs.set(90, undefined)
    await h.tick()
    expect(h.world.started).toContain(90)
  })
})

describe("head drift after Claude's sign-off (ADR 0022)", () => {
  const LATER = "c0ffee0000000000000000000000000000000000"
  const verifyAt = (at: number, sha: string) => contract(
    { schema: "claude-review/v1", kind: "verify", review_sha: HEAD, verified_sha: sha, result: "all-verified", items: [{ id: "C1", check: "verified" }] },
    `claude-review v1 kind=verify review_sha=${HEAD} sha=${sha}`,
    at,
  )
  const signedOff = [review(T0 + MINUTE), response(T0 + 2 * MINUTE), verifyAt(T0 + 3 * MINUTE, NEXT)]

  it("sends a READY slice back to Claude when commits land after the verification, and withdraws READY", async () => {
    const h = harness()
    h.world.prs.set(73, prView({ head: NEXT, comments: signedOff }))
    await h.tick()
    expect(h.record()!.state).toBe("ready")
    h.world.prs.set(73, prView({ head: LATER, comments: signedOff }))
    await h.tick()
    expect(h.record()!.state).toBe("claude-review")
    expect(h.labelled(LABELS.claudeReview, "add").filter((l) => l.target === "pr").length).toBeGreaterThan(0)
    expect(h.world.notices.at(-1)).toContain("no longer READY")
    h.world.prs.set(73, prView({ head: LATER, comments: [...signedOff, verifyAt(T0 + HOUR, LATER)], labels: [LABELS.claudeReview] }))
    await h.tick()
    expect(h.record()!.state).toBe("ready")
    expect(h.world.notices.filter((n) => n.includes("is READY"))).toHaveLength(2)
  })

  it("moves the issue of a slice that went READY before this change from status:ready to status:in-review, once", async () => {
    const h = harness({ config: parseReviewConfig("", REVIEW_DEFAULTS), records: [slice(73, { state: "ready" })] })
    await h.tick()
    await h.tick()
    expect(h.world.labels.filter((l) => l.target === "issue" && l.remove.includes("status:ready"))).toEqual([
      { target: "issue", number: 73, add: ["status:in-review"], remove: ["status:ready"] },
    ])
    expect(h.record()!.readyLabelFixed).toBe(true)
  })
})

describe("stage labels on slice PRs (ADR 0023)", () => {
  const prLabels = (h: ReturnType<typeof harness>) => h.world.labels.filter((l) => l.target === "pr")
  const signedOff = [review(T0 + MINUTE), response(T0 + 2 * MINUTE), verify(T0 + 3 * MINUTE)]

  it("CI running → status:in-review on the PR only", async () => {
    const h = harness()
    h.world.prs.set(73, prView({ checks: [{ name: "ci-ok", state: "pending" }] }))
    await h.tick()
    expect(prLabels(h)).toContainEqual({ target: "pr", number: 77, add: ["status:in-review"], remove: [] })
    expect(h.world.labels.filter((l) => l.target === "issue" && l.add.includes("status:in-review"))).toEqual([])
  })

  it("Claude signed off this version → status:merge-gate replaces status:claude-review", async () => {
    const h = harness()
    h.world.prs.set(73, prView({ head: NEXT, comments: signedOff, labels: [LABELS.claudeReview] }))
    await h.tick()
    expect(h.record()!.state).toBe("ready")
    expect(prLabels(h)).toContainEqual({ target: "pr", number: 77, add: ["status:merge-gate"], remove: [LABELS.claudeReview] })
  })

  it("a Claude review that times out → claude:needs-human", async () => {
    const h = harness()
    await h.tick()
    expect(h.record()!.state).toBe("claude-review")
    h.world.now += 4 * HOUR
    h.world.prs.set(73, prView({ labels: [LABELS.claudeReview] }))
    await h.tick()
    expect(prLabels(h).some((l) => l.add.includes("claude:needs-human"))).toBe(true)
  })
})

describe("stage labels: CodeRabbit review of PR 31", () => {
  it("a blocked slice's PR still gets its stage label, and nothing else happens", async () => {
    const h = harness({ records: [slice(73, { state: "blocked" })] })
    h.world.prs.set(73, prView({ checks: [{ name: "ci-ok", state: "pending" }] }))
    await h.tick()
    expect(h.world.labels).toContainEqual({ target: "pr", number: 77, add: ["status:in-review"], remove: [] })
    expect(h.world.prompts).toEqual([])
  })
  it("a failed stage swap never leaves the PR without its old label", async () => {
    const h = harness()
    const signedOff = [review(T0 + MINUTE), response(T0 + 2 * MINUTE), verify(T0 + 3 * MINUTE)]
    h.world.prs.set(73, prView({ head: NEXT, comments: signedOff, labels: [LABELS.claudeReview] }))
    const deps = h.deps()
    const label = deps.label
    deps.label = (target, number, add, remove) => {
      if (target === "pr" && add.includes("status:merge-gate")) return false
      return label(target, number, add, remove)
    }
    await runTick(deps)
    expect(h.world.labels.filter((l) => l.target === "pr" && l.remove.includes(LABELS.claudeReview))).toEqual([])
  })
})

describe("infrastructure blockers clear once CI runs again (blocshed #149, #152)", () => {
  // 15 Dec: CI jobs on RoborewDev never started (spending limit, then no
  // runner for vars.CI_RUNNER). Both workers blocked; the runner came back at
  // 09:26 and PR #160 went green, but the slices stayed blocked.
  const BLOCKED_AT = T0 - HOUR
  const notStarted: WorkflowJob = { status: "completed", conclusion: "failure", startedAt: BLOCKED_AT - MINUTE, runner: false, steps: 0, name: "ci-ok" }
  const started = (at: number, conclusion: string | null = "success"): WorkflowJob => ({ status: "completed", conclusion, startedAt: at, runner: true, steps: 6 })
  const infra = (over: Partial<SliceRecord> = {}) =>
    slice(73, { state: "blocked", blockedKind: "infra", blockedAt: BLOCKED_AT, blockedRevision: "rev-1", blockedQuestion: "restore CI and re-run", blockedReason: "CI jobs never started", ...over })

  function infraHarness(record: SliceRecord) {
    const h = harness({ records: [record] })
    const ci = {
      head: [{ id: 1, createdAt: BLOCKED_AT - 2 * MINUTE, status: "completed", conclusion: "failure" }] as WorkflowRun[],
      repo: [] as WorkflowRun[],
      jobs: new Map<number, WorkflowJob[]>([[1, [notStarted]]]),
      reruns: [] as number[],
      resumed: [] as { issue: number; state: string; note: string }[],
      reads: 0,
    }
    const deps = (): TickDeps => ({
      ...h.deps(),
      workflowRuns: (query) => {
        ci.reads++
        return "head" in query ? ci.head : ci.repo
      },
      runJobs: (id) => ci.jobs.get(id) ?? [],
      rerunFailed: (id) => {
        ci.reruns.push(id)
        return true
      },
      resume: async (r, state, note) => {
        ci.resumed.push({ issue: r.issue, state, note })
        updateSlice<SliceRecord>(h.canonical, r.issue, (x) => (x ? { ...x, state, blockedKind: undefined, blockedAt: undefined, blockedReason: undefined, blockedQuestion: undefined, blockedRevision: undefined } : x))
        return { ok: true }
      },
    })
    return { ...h, ci, tick: () => runTick(deps()) }
  }

  it("CI jobs that never started do not use up a review round (blocshed #152)", async () => {
    const h = infraHarness(slice(73, { rounds: 5, roundKeys: ["a", "b", "c", "d", "e"] }))
    h.world.prs.set(73, prView({ checks: [{ name: "ci-ok", state: "fail" }] }))
    await h.tick()
    expect(h.world.blocked).toEqual([])
    expect(h.record()!.rounds).toBe(5)
    // Not recorded as counted: a failed send is classified again on retry.
    expect(h.record()!.roundKeys).toEqual(["a", "b", "c", "d", "e"])
    expect(h.to("worker-73")).toHaveLength(1)
  })

  it("a failing check that is not one of the jobs that never started counts as a round", async () => {
    const h = infraHarness(slice(73, { rounds: 5, roundKeys: ["a", "b", "c", "d", "e"] }))
    h.world.prs.set(73, prView({ checks: [{ name: "ci-ok", state: "fail" }, { name: "deploy/preview", state: "fail" }] }))
    await h.tick()
    expect(h.world.blocked[0]!.reason).toContain("5 review rounds")
  })

  it("a head with more runs than one pass inspects counts as a round", async () => {
    const h = infraHarness(slice(73, { rounds: 5, roundKeys: ["a", "b", "c", "d", "e"] }))
    h.ci.head = Array.from({ length: 6 }, (_, i) => ({ id: 1, createdAt: BLOCKED_AT - (i + 2) * MINUTE, status: "completed", conclusion: "failure" }))
    h.world.prs.set(73, prView({ checks: [{ name: "ci-ok", state: "fail" }] }))
    await h.tick()
    expect(h.world.blocked[0]!.reason).toContain("5 review rounds")
  })

  it("a real CI failure still counts as a round", async () => {
    const h = infraHarness(slice(73, { rounds: 5, roundKeys: ["a", "b", "c", "d", "e"] }))
    h.ci.jobs.set(1, [notStarted, started(T0 - 5 * MINUTE, "failure")])
    h.world.prs.set(73, prView({ checks: [{ name: "ci-ok", state: "fail" }] }))
    await h.tick()
    expect(h.world.blocked[0]!.reason).toContain("5 review rounds")
  })

  it("resumes an infra-blocked slice once a run on its PR head has started jobs", async () => {
    const h = infraHarness(infra())
    h.ci.jobs.set(1, [started(T0 - 5 * MINUTE)]) // the failed jobs were re-run after the runner came back
    const report = await h.tick()
    expect(h.ci.resumed).toEqual([{ issue: 73, state: "in-review", note: INFRA_RESUME_NOTE }])
    expect(INFRA_RESUME_NOTE).toBe("CI is running again; re-check the PR's checks and continue the normal flow")
    expect(h.record()!.state).not.toBe("blocked")
    expect(h.record()!.blockedKind).toBeUndefined()
    expect(report.lines).toContain("#73: CI is running again on PR #77; resumed")
    expect(h.ci.reruns).toEqual([])
  })

  it("stays blocked while the head shows only jobs that never started", async () => {
    const h = infraHarness(infra())
    const report = await h.tick()
    expect(h.ci.resumed).toEqual([])
    expect(h.ci.reruns).toEqual([])
    expect(h.record()!.state).toBe("blocked")
    expect(report.lines).toContain("#73: blocked on CI; no workflow run in the repo has started since the block")
  })

  it("a job that started before the block is not CI running again", async () => {
    const h = infraHarness(infra())
    h.ci.jobs.set(1, [started(BLOCKED_AT - 30 * MINUTE)])
    await h.tick()
    expect(h.ci.resumed).toEqual([])
    expect(h.record()!.state).toBe("blocked")
  })

  it("re-runs the head's not-started jobs once, when CI has started elsewhere in the repo", async () => {
    const h = infraHarness(infra())
    h.ci.repo = [{ id: 9, createdAt: T0 - 10 * MINUTE, status: "completed", conclusion: "success" }]
    h.ci.jobs.set(9, [started(T0 - 9 * MINUTE)])
    const first = await h.tick()
    expect(h.ci.reruns).toEqual([1])
    expect(first.lines).toContain("#73: CI runs again in the repo; re-ran the failed jobs of run 1 on PR #77")
    expect(h.record()!.infraRerun).toBe("rev-1")
    // The re-run has not started yet: later passes never repeat it.
    await h.tick()
    await h.tick()
    expect(h.ci.reruns).toEqual([1])
    expect(h.record()!.state).toBe("blocked")
    // A new block (a new revision) gets its own single re-run.
    updateSlice<SliceRecord>(h.canonical, 73, (r) => (r ? { ...r, blockedRevision: "rev-2" } : r))
    await h.tick()
    expect(h.ci.reruns).toEqual([1, 1])
  })

  it("a repo run created before the block whose jobs started after it counts (CodeRabbit, PR 50)", async () => {
    const h = infraHarness(infra())
    h.ci.repo = [{ id: 9, createdAt: BLOCKED_AT - 5 * MINUTE, status: "completed", conclusion: "success" }]
    h.ci.jobs.set(9, [started(BLOCKED_AT + 5 * MINUTE)])
    await h.tick()
    expect(h.ci.reruns).toEqual([1])
  })

  it("a re-run that brings ordinary test failures still resumes: the worker fixes them", async () => {
    const h = infraHarness(infra())
    h.ci.jobs.set(1, [started(T0 - 5 * MINUTE, "failure")])
    await h.tick()
    expect(h.ci.resumed.map((r) => r.state)).toEqual(["in-review"])
  })

  it("never auto-resumes a normal (non-infra) blocked slice", async () => {
    const h = infraHarness(infra({ blockedKind: undefined }))
    h.ci.jobs.set(1, [started(T0 - 5 * MINUTE)])
    h.ci.repo = [{ id: 9, createdAt: T0 - 10 * MINUTE, status: "completed", conclusion: "success" }]
    h.ci.jobs.set(9, [started(T0 - 9 * MINUTE)])
    await h.tick()
    await h.tick()
    expect(h.ci.reads).toBe(0)
    expect(h.ci.resumed).toEqual([])
    expect(h.ci.reruns).toEqual([])
    expect(h.record()!.state).toBe("blocked")
  })

  it("reads the not-started pattern from the jobs", () => {
    expect(jobNotStarted(notStarted)).toBe(true)
    expect(jobNotStarted({ ...notStarted, runner: true })).toBe(true) // a runner but no steps
    expect(jobNotStarted(started(T0, "failure"))).toBe(false)
    expect(runStarted([started(T0)], T0)).toBe(true)
    expect(runStarted([started(T0), notStarted], T0)).toBe(false)
    expect(failedOnlyNotStarted({ id: 1, createdAt: T0, status: "completed", conclusion: "failure" }, [notStarted, started(T0)])).toBe(true)
    expect(failedOnlyNotStarted({ id: 1, createdAt: T0, status: "completed", conclusion: "failure" }, [notStarted, started(T0, "failure")])).toBe(false)
  })
})

describe("the shared CodeRabbit queue is the only asker (ADR 0032)", () => {
  const RABBIT = parseReviewConfig(
    ["---", "review:", "  reviewers:", "    coderabbit:", "      kind: threads", '      authors: ["coderabbitai[bot]"]', '      request: "@coderabbitai review"', "    claude:", "      kind: claude-contract", "      authors: [roborew]", "---", ""].join("\n"),
    REVIEW_DEFAULTS,
  )
  const limited = (editedAt: number) => ({
    author: "coderabbitai[bot]",
    createdAt: new Date(T0).toISOString(),
    updatedAt: new Date(editedAt).toISOString(),
    body: "> ## Review limit reached\n> **Next included review available in 20 minutes.**",
  })

  it("the tick (monitor down) and the label pass post nothing; the drain asks once, after notBefore", async () => {
    const h = harness({ config: RABBIT })
    const dir = mkdtempSync(join(tmpdir(), "queue-"))
    tempDirs.push(dir)
    const file = join(dir, "coderabbit-queue.json")
    const asks: { repo: string; pr: number }[] = []
    const pipelineComments: number[] = []
    // The slice PR (#77) and a PR no record owns (#80), both bounced by CodeRabbit.
    const slicePR = prView({ comments: [limited(T0)] })
    const orphan = prView({ number: 80, headRefName: "feature/x", comments: [limited(T0)] })
    h.world.prs.set(73, slicePR)
    const prLabels = new Map<number, string[]>()
    const deps = () => {
      const d = h.deps()
      d.pipeline = {
        now: () => h.world.now,
        records: () => listSlices<SliceRecord>(h.canonical),
        openPRs: () => [slicePR, orphan].map((p) => ({ number: p.number, headRefName: p.headRefName, isDraft: false, labels: p.labels ?? [], author: "roborew", bot: false, body: "" })),
        prView: async (n) => (n === 80 ? orphan : slicePR),
        projectReviewConfig: () => RABBIT,
        issue: () => undefined,
        label: (_t, n, add, remove) => {
          prLabels.set(n, [...(prLabels.get(n) ?? []).filter((l) => !remove.includes(l)), ...add])
          return true
        },
        comment: (n) => {
          pipelineComments.push(n)
          return true
        },
        queue: {
          repo: "RoborewDev/blocshed",
          now: () => h.world.now,
          read: () => readQueue(file),
          update: (mutate) => updateQueue(file, mutate),
          post: (repo, pr) => {
            asks.push({ repo, pr })
            return true
          },
          label: (n, add, remove) => {
            const p = n === 80 ? orphan : slicePR
            p.labels = [...(p.labels ?? []).filter((l) => !remove.includes(l)), ...add]
            return true
          },
        },
      }
      return d
    }
    for (let i = 0; i < 6; i++) {
      await runTick(deps())
      h.world.now += 5 * MINUTE
    }
    expect(h.world.comments.filter((c) => c.body.includes("@coderabbitai"))).toEqual([])
    expect(pipelineComments).toEqual([])
    expect(asks).toEqual([{ repo: "RoborewDev/blocshed", pr: 77 }])
    expect(h.record()!.state).toBe("in-review")
    expect(h.record()!.waiting).toMatch(/coderabbit \(queued, asked at \d\d:\d\d UTC\)/)
    expect(h.labelled(LABELS.claudeReview, "add")).toEqual([])
  })
})

describe("owner feedback on the PR (ADR 0036)", () => {
  const owner = (body: string, at: number) => ({ author: "roborew", createdAt: new Date(at).toISOString(), body })
  const verified = [review(T0), response(T0 + MINUTE), verify(T0 + 2 * MINUTE)]

  it("starts counting from the first tick, so older owner comments are not replayed", async () => {
    const h = harness()
    h.world.prs.set(73, prView({ head: NEXT, comments: [...verified, owner("Owner decision on C1: rework it", T0 - HOUR)] }))
    await h.tick()
    expect(h.record()!.ownerFeedbackSince).toBe(T0)
    expect(h.to("worker-73").filter((p) => p.text.includes("the owner left feedback"))).toHaveLength(0)
    expect(h.record()!.state).toBe("ready")
  })

  it("sends an owner decision to the worker once, holds READY until it is answered, and spends no round", async () => {
    const h = harness({ records: [slice(73, { ownerFeedbackSince: T0, rounds: 2 })] })
    const c13 = owner("Owner decision (Robin, 18 Dec 2026) on C13: A, and show the label \"Surprise me\".", T0 + 10 * MINUTE)
    h.world.now = T0 + 20 * MINUTE
    h.world.prs.set(73, prView({ head: NEXT, comments: [...verified, c13] }))
    await h.tick()
    await h.tick()
    const sent = h.to("worker-73").filter((p) => p.text.includes("the owner left feedback"))
    expect(sent).toHaveLength(1)
    expect(sent[0]!.text).toContain("Surprise me")
    expect(sent[0]!.text).toContain(`<!-- oc-owner-feedback v1 answered=${c13.createdAt}@${c13.createdAt} -->`)
    expect(h.record()!.rounds).toBe(2)
    expect(h.record()!.state).not.toBe("ready")
    expect(h.record()!.waiting).toBe("the worker's answer to the owner's feedback")
    expect(h.world.comments.filter((c) => c.body.startsWith("READY"))).toHaveLength(0)
    expect(h.world.labels.some((l) => l.target === "pr" && l.add.includes(LABELS.changesRequested))).toBe(true)

    // The worker answers without needing a change: READY at last.
    h.world.now += 10 * MINUTE
    const answer = { author: "roborew", createdAt: new Date(h.world.now).toISOString(), body: `C13: done.\n\n<!-- oc-owner-feedback v1 answered=${c13.createdAt}@${c13.createdAt} -->` }
    h.world.prs.set(73, prView({ head: NEXT, comments: [...verified, c13, answer] }))
    await h.tick()
    expect(h.record()!.state).toBe("ready")
    expect(h.to("worker-73").filter((p) => p.text.includes("the owner left feedback"))).toHaveLength(1)
  })

  it("reaches a new session when the worker's session is gone", async () => {
    const h = harness({ records: [slice(73, { ownerFeedbackSince: T0, sessionID: "gone" })] })
    h.world.prs.set(73, prView({ head: NEXT, comments: [...verified, owner("Owner feedback: rename Anything to Surprise me", T0 + MINUTE)] }))
    await h.tick()
    expect(h.world.newSessions).toHaveLength(1)
    expect(h.world.newSessions[0]!.seed).toContain("rename Anything to Surprise me")
  })

  it("leaves owner sign-offs and the automation's own comments alone", async () => {
    const h = harness({ records: [slice(73, { ownerFeedbackSince: T0 })] })
    h.world.prs.set(73, prView({ head: NEXT, comments: [...verified, owner("Owner sign-off (Robin, 18 Dec 2026): approved to merge.", T0 + MINUTE), owner("@coderabbitai review", T0 + MINUTE)] }))
    await h.tick()
    expect(h.to("worker-73").filter((p) => p.text.includes("the owner left feedback"))).toHaveLength(0)
    expect(h.record()!.state).toBe("ready")
  })
})

describe("Blocked by notes and gates (ADR 0037)", () => {
  const body = (...lines: string[]) => `## Blocked by\n\n${lines.join("\n")}\n\n## Deferred requirements\n\nNone.\n`
  it("explains a free-text gate on the issue once, and starts nothing", async () => {
    const h = harness({ records: [] })
    let notices: Record<string, string> = {}
    h.world.ready = [{ number: 80, title: "Issue 80", labels: ["slice", "status:ready"], state: "OPEN", body: body("- #12", "- External: legal sign-off") }]
    h.world.items.set(12, "CLOSED")
    const deps = { ...h.deps(), gateNotices: () => notices, setGateNotices: (n: Record<string, string>) => { notices = n } }
    await runTick(deps)
    await runTick(deps)
    expect(h.world.started).toEqual([])
    const told = h.world.comments.filter((c) => c.number === 80)
    expect(told).toHaveLength(1)
    expect(told[0]!.body).toContain("> External: legal sign-off")
  })

  it("starts a slice whose Blocked by holds a note and a footer once its references are closed", async () => {
    const h = harness({ records: [] })
    h.world.ready = [{ number: 81, title: "Issue 81", labels: ["slice", "status:ready"], state: "OPEN", body: `## Blocked by\n\n- #12 — Trace SQL\n\nDocs approved by Robin on 2026-12-13 (PR #147); read them from that branch until it merges.\n\n---\n_Generated by [Claude Code](https://claude.ai/code)_\n` }]
    h.world.items.set(12, "CLOSED")
    h.world.items.set(147, "MERGED")
    await h.tick()
    expect(h.world.started).toEqual([81])
  })
})

describe("pausing workers (ADR 0037)", () => {
  it("time-stamps PAUSE and RESUME so a late pause cannot outlive the resume", async () => {
    const { workerPauseText } = await import("../../plugins/oc-worktree/tick")
    expect(workerPauseText("pause", T0)).toMatch(/^PAUSE \(autopilot off at 2026-12-10T01:00:00.000Z\).*later time.*ignore this pause/)
    expect(workerPauseText("resume", T0)).toMatch(/^RESUME \(autopilot on at 2026-12-10T01:00:00.000Z\).*earlier time is void/)
  })

  it("never nudges a quiet worker while the autopilot is paused", async () => {
    const h = harness({ records: [slice(73, { state: "building" })] })
    h.world.prs.set(73, undefined)
    await h.tick()
    h.world.now += 4 * HOUR
    h.world.paused = true
    await h.tick()
    expect(h.to("worker-73")).toEqual([])
  })
})

describe("review fixes (CodeRabbit, PR 57)", () => {
  it("sets the owner-feedback boundary on the first tick, before the slice has a PR", async () => {
    const h = harness({ records: [slice(73, { state: "building" })] })
    h.world.prs.set(73, undefined)
    await h.tick()
    expect(h.record()!.ownerFeedbackSince).toBe(T0)
  })

  it("takes owners from ownerLogins (the main checkout), not the slice's config", async () => {
    const h = harness({ records: [slice(73, { ownerFeedbackSince: T0 })] })
    h.world.prs.set(73, prView({ comments: [{ author: "roborew", createdAt: new Date(T0 + MINUTE).toISOString(), body: "Owner feedback: rename it" }] }))
    await runTick({ ...h.deps(), ownerLogins: () => ["someone-else"] })
    expect(h.to("worker-73").filter((p) => p.text.includes("the owner left feedback"))).toHaveLength(0)
  })

  it("nudges a slice whose old report-only stuck notice is already recorded", async () => {
    const h = harness({ records: [slice(73, { state: "building" })] })
    h.world.prs.set(73, undefined)
    await h.tick()
    updateSlice<SliceRecord>(h.canonical, 73, (r) => (r ? { ...r, progress: { ...r.progress!, stuckNoted: r.progress!.sig } } : r))
    h.world.now += 4 * HOUR
    await h.tick()
    expect(h.to("worker-73")).toHaveLength(1)
  })

  it("keeps status:changes-requested while owner feedback waits, even with CI pending", async () => {
    const { planPipeline } = await import("../../plugins/oc-worktree/pipeline")
    const plan = planPipeline(prView({ checks: [{ name: "ci-ok", state: "pending" }] }), CLAUDE, T0, {}, undefined, true)
    expect(plan.add).toEqual([LABELS.changesRequested])
  })
})

describe("review fixes, round 2 (CodeRabbit, PR 57)", () => {
  it("a conflicting PR with pending owner feedback is sent the merge but keeps status:changes-requested", async () => {
    const h = harness({ records: [slice(73, { ownerFeedbackSince: T0 })] })
    h.world.prs.set(73, prView({ mergeable: "CONFLICTING", comments: [{ author: "roborew", createdAt: new Date(T0 + MINUTE).toISOString(), body: "Owner feedback: rename it" }] }))
    await h.tick()
    expect(h.to("worker-73").some((p) => p.text.includes("conflicts with main"))).toBe(true)
    expect(h.labelled(LABELS.conflict, "add")).toEqual([])
    expect(h.world.labels.some((l) => l.target === "pr" && l.add.includes(LABELS.changesRequested))).toBe(true)
  })
})
