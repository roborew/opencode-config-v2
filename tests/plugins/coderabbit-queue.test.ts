import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { parseReviewConfig, REVIEW_DEFAULTS } from "../../plugins/oc-pr-monitor/config"
import type { PRComment } from "../../plugins/oc-pr-monitor/lib"
import {
  QUEUED_LABEL,
  drainStep,
  emptyQueue,
  queuePath,
  queueSession,
  readQueue,
  updateQueue,
  type QueueDeps,
  type QueueState,
} from "../../plugins/shared/coderabbit-queue"
import { pipelinePass, planPipeline, type OpenPR, type PipelineDeps } from "../../plugins/oc-worktree/pipeline"
import type { PRView } from "../../plugins/shared/pr-fetch"

const T0 = Date.parse("2026-12-15T10:35:00Z")
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const CONFIG = parseReviewConfig(
  [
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
    "      authors: [roborew]",
    "---",
    "",
  ].join("\n"),
  REVIEW_DEFAULTS,
)

const iso = (at: number) => new Date(at).toISOString()
/** CodeRabbit's summary comment, edited in place each time it answers "still limited". */
const notice = (createdAt: number, editedAt: number, wait = "20 minutes"): PRComment => ({
  author: "coderabbitai[bot]",
  createdAt: iso(createdAt),
  updatedAt: iso(editedAt),
  body: `<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\n> ## Review limit reached\n> **Next included review available in ${wait}.**`,
})
const review = (at: number) => ({ author: "coderabbitai[bot]", state: "COMMENTED", submittedAt: iso(at) })

type FakePR = PRView & { repo: string }

/**
 * Two repos on one machine sharing one queue file. Each "tick" runs the label
 * pass for one repo, as the slice tick does; the label pass ends with the
 * queue's sync and drain.
 */
function machine() {
  const dir = mkdtempSync(join(tmpdir(), "oc-queue-"))
  tempDirs.push(dir)
  const file = join(dir, "opencode", "coderabbit-queue.json")
  const world = {
    now: T0,
    prs: new Map<string, FakePR>(),
    asks: [] as { repo: string; pr: number; body: string; at: number }[],
    comments: [] as { repo: string; pr: number; body: string }[],
    stageLabels: [] as { repo: string; pr: number; add: string[] }[],
  }
  const id = (repo: string, pr: number) => `${repo}#${pr}`
  const add = (repo: string, number: number, over: Partial<PRView> = {}) => {
    const pr: FakePR = {
      repo,
      number,
      url: `https://github.com/${repo}/pull/${number}`,
      headRefName: `feature/${number}`,
      state: "OPEN",
      mergeable: "MERGEABLE",
      head: `head-${number}-1`,
      createdAt: iso(T0 - 2 * HOUR),
      threads: [],
      checks: [{ name: "ci-ok", state: "pass" }],
      comments: [],
      labels: [],
      labelEvents: [],
      reviews: [],
      complete: true,
      ...over,
    }
    world.prs.set(id(repo, number), pr)
    return pr
  }
  const setLabels = (pr: FakePR, add: string[], remove: string[]) => {
    for (const l of add) {
      if (!pr.labels!.includes(l)) {
        pr.labels = [...pr.labels!, l]
        pr.labelEvents = [...(pr.labelEvents ?? []), { name: l, createdAt: iso(world.now) }]
      }
    }
    pr.labels = pr.labels!.filter((l) => !remove.includes(l))
  }
  const queueDeps = (repo: string): QueueDeps => ({
    repo,
    now: () => world.now,
    read: () => readQueue(file),
    update: (mutate) => updateQueue(file, mutate),
    post: (r, n, body) => {
      world.asks.push({ repo: r, pr: n, body, at: world.now })
      return true
    },
    label: (n, a, r) => {
      setLabels(world.prs.get(id(repo, n))!, a, r)
      return true
    },
  })
  const pipelineDeps = (repo: string): PipelineDeps => ({
    now: () => world.now,
    records: () => [],
    openPRs: () =>
      [...world.prs.values()]
        .filter((p) => p.repo === repo && p.state === "OPEN")
        .map((p): OpenPR => ({ number: p.number, headRefName: p.headRefName, isDraft: false, labels: p.labels!, author: "roborew", bot: false, body: "" })),
    prView: async (n) => structuredClone(world.prs.get(id(repo, n))),
    projectReviewConfig: () => CONFIG,
    issue: () => undefined,
    label: (target, n, a, r) => {
      if (target === "pr") {
        setLabels(world.prs.get(id(repo, n))!, a, r)
        world.stageLabels.push({ repo, pr: n, add: a })
      }
      return true
    },
    comment: (n, body) => {
      world.comments.push({ repo, pr: n, body })
      return true
    },
    queue: queueDeps(repo),
  })
  const tick = (repo: string) => pipelinePass(pipelineDeps(repo))
  /** Every repo ticks once, as the scheduler does every 10 minutes. */
  const round = async (minutes = 10) => {
    world.now += minutes * MINUTE
    const lines = [...(await tick("acme/api")), ...(await tick("acme/web"))]
    return lines
  }
  const state = () => readQueue(file)!
  return { file, world, add, tick, round, state, queueDeps, pipelineDeps, setLabels }
}

describe("the shared queue file", () => {
  it("lives in the opencode data directory, one per machine", () => {
    expect(queuePath({ XDG_DATA_HOME: "/var/opencode-xdg" })).toBe("/var/opencode-xdg/opencode/coderabbit-queue.json")
    expect(queuePath({ OC_CODERABBIT_QUEUE: "/tmp/q.json", XDG_DATA_HOME: "/x" })).toBe("/tmp/q.json")
  })

  it("stores the entries oldest first, the ask in flight and notBefore", async () => {
    const m = machine()
    m.add("acme/api", 1, { comments: [notice(T0, T0)] })
    await m.round(0)
    const state = m.state()
    expect(state.entries).toEqual([{ repo: "acme/api", pr: 1, queuedAt: T0, since: T0, request: "@coderabbitai review" }])
    expect(state.notBefore).toBe(T0 + 20 * MINUTE)
    expect(state.inFlight).toBeNull()
  })

  it("keeps an unreadable file aside and starts again", () => {
    const m = machine()
    updateQueue(m.file, () => emptyQueue())
    writeFileSync(m.file, "{ not json")
    expect(readQueue(m.file)).toBeUndefined()
    const next = updateQueue(m.file, (s) => s)
    expect(next).toEqual(emptyQueue())
    expect(readFileSync(m.file, "utf8")).toContain('"entries"')
  })
})

describe("the #291 case: repeated edits of one notice", () => {
  it("make no new ask and no re-queue", async () => {
    const m = machine()
    // CodeRabbit answered the grouped update with a limit notice at 10:35.
    const pr = m.add("acme/api", 291, { comments: [notice(T0, T0)] })
    await m.round(0)
    expect(m.state().entries).toHaveLength(1)
    expect(pr.labels).toContain(QUEUED_LABEL)
    await m.round(10)
    expect(m.world.asks).toEqual([])
    await m.round(15) // 11:00, the limit has lifted
    expect(m.world.asks).toHaveLength(1)
    const askedAt = m.world.now
    // CodeRabbit answers "still limited" by editing the same comment, several
    // times; each edit looks like a new notice by its updatedAt.
    for (const minutes of [1, 2, 4]) pr.comments = [notice(T0, askedAt + minutes * MINUTE)]
    await m.round(5)
    expect(m.state().notBefore).toBe(askedAt + 24 * MINUTE)
    for (const minutes of [6, 8, 12]) {
      pr.comments = [notice(T0, askedAt + minutes * MINUTE)]
      await m.round(2)
    }
    // The edits after the bounce only move notBefore; no ask while it is in force.
    expect(m.world.asks).toHaveLength(1)
    expect(m.state().entries).toEqual([expect.objectContaining({ pr: 291, queuedAt: T0 })])
    expect(m.world.stageLabels.filter((l) => l.add.includes(QUEUED_LABEL))).toHaveLength(0)
    expect(pr.labelEvents!.filter((e) => e.name === QUEUED_LABEL)).toHaveLength(1)
    expect(m.world.comments).toEqual([])
    // One ask once the last notice's time has passed, and only one.
    await m.round(30)
    await m.round(5)
    expect(m.world.asks).toHaveLength(2)
  })
})

describe("three PRs in two repos rate-limited at once", () => {
  it("asks exactly once after notBefore, and the next only after the first review lands", async () => {
    const m = machine()
    const a = m.add("acme/api", 1, { comments: [notice(T0, T0, "30 minutes")] })
    const b = m.add("acme/web", 2, { comments: [notice(T0, T0 + MINUTE, "30 minutes")] })
    const c = m.add("acme/api", 3, { comments: [notice(T0, T0 + 2 * MINUTE, "30 minutes")] })
    await m.round(5)
    expect(m.state().entries.map((e) => `${e.repo}#${e.pr}`)).toEqual(["acme/api#1", "acme/api#3", "acme/web#2"])
    expect(m.state().notBefore).toBe(T0 + 32 * MINUTE)
    for (const pr of [a, b, c]) expect(pr.labels).toContain(QUEUED_LABEL)
    await m.round(10)
    await m.round(10)
    expect(m.world.asks).toEqual([]) // 10:55: the limit is still in force
    await m.round(10) // 11:05
    expect(m.world.asks).toEqual([{ repo: "acme/api", pr: 1, body: "@coderabbitai review", at: T0 + 35 * MINUTE }])
    expect(m.state().inFlight).toEqual({ repo: "acme/api", pr: 1, askedAt: T0 + 35 * MINUTE })
    await m.round(5)
    expect(m.world.asks).toHaveLength(1)
    // CodeRabbit reviews #1: it leaves the queue, and #3 is asked next.
    a.reviews = [review(m.world.now + MINUTE)]
    await m.round(5)
    expect(a.labels).not.toContain(QUEUED_LABEL)
    expect(m.world.asks.map((x) => `${x.repo}#${x.pr}`)).toEqual(["acme/api#1", "acme/api#3"])
    expect(m.state().entries.map((e) => e.pr)).toEqual([3, 2])
    expect(m.world.comments).toEqual([])
  })
})

describe("a bounced ask", () => {
  it("sets a new notBefore and keeps the PR at the front", async () => {
    const m = machine()
    const a = m.add("acme/api", 1, { comments: [notice(T0, T0, "5 minutes")] })
    m.add("acme/web", 2, { comments: [notice(T0, T0 + MINUTE, "5 minutes")] })
    await m.round(10)
    expect(m.world.asks.map((x) => x.pr)).toEqual([1])
    // CodeRabbit edits its notice: still limited for 40 minutes.
    a.comments = [notice(T0, m.world.now + MINUTE, "40 minutes")]
    await m.round(5)
    const state = m.state()
    expect(state.inFlight).toBeNull()
    expect(state.notBefore).toBe(m.world.now - 4 * MINUTE + 40 * MINUTE)
    expect(state.entries.map((e) => e.pr)).toEqual([1, 2])
    await m.round(10)
    await m.round(10)
    expect(m.world.asks).toHaveLength(1)
    await m.round(20)
    expect(m.world.asks.map((x) => x.pr)).toEqual([1, 1])
  })
})

describe("an ask with no answer", () => {
  it("times out after 15 minutes and moves on to the next PR", async () => {
    const m = machine()
    m.add("acme/api", 1, { comments: [notice(T0, T0, "5 minutes")] })
    m.add("acme/web", 2, { comments: [notice(T0, T0 + MINUTE, "5 minutes")] })
    await m.round(10)
    expect(m.world.asks.map((x) => x.pr)).toEqual([1])
    await m.round(10) // 10 minutes: still waiting
    expect(m.world.asks).toHaveLength(1)
    await m.round(10) // 20 minutes: timed out, #2 asked
    expect(m.world.asks.map((x) => x.pr)).toEqual([1, 2])
    expect(m.state().entries.map((e) => e.pr)).toEqual([2, 1])
  })

  it("is a pure step: no ask while one is out, or before notBefore", () => {
    const base: QueueState = { ...emptyQueue(), entries: [{ repo: "a/b", pr: 1, queuedAt: T0, request: "@coderabbitai review" }] }
    expect(drainStep({ ...base, notBefore: T0 + HOUR }, T0).ask).toBeUndefined()
    expect(drainStep({ ...base, inFlight: { repo: "a/b", pr: 1, askedAt: T0 } }, T0 + 14 * MINUTE).ask).toBeUndefined()
    expect(drainStep(base, T0).ask).toMatchObject({ pr: 1 })
  })
})

describe("a review that never arrives", () => {
  it("joins the queue timeout_hours after the PR opened, with no notice at all", async () => {
    const m = machine()
    const pr = m.add("acme/api", 5, { createdAt: iso(T0) })
    await m.round(50)
    expect(m.state().entries).toEqual([])
    await m.round(20)
    expect(m.state().entries.map((e) => e.pr)).toEqual([5])
    expect(pr.labels).toContain(QUEUED_LABEL)
    expect(m.world.asks.map((x) => x.pr)).toEqual([5])
  })

  it("keeps its place across new pushes", async () => {
    const m = machine()
    const a = m.add("acme/api", 1, { comments: [notice(T0, T0, "60 minutes")] })
    m.add("acme/api", 2, { comments: [notice(T0, T0 + MINUTE, "60 minutes")] })
    await m.round(0)
    a.head = "head-1-2"
    await m.round(10)
    expect(m.state().entries.map((e) => e.pr)).toEqual([1, 2])
  })
})

describe("the hold", () => {
  it("a queued PR stays status:in-review and never reaches status:claude-review or status:merge-gate", async () => {
    const m = machine()
    const pr = m.add("acme/api", 1, { comments: [notice(T0, T0, "20 minutes")] })
    for (let i = 0; i < 40; i++) await m.round(10)
    const added = m.world.stageLabels.filter((l) => l.pr === 1).flatMap((l) => l.add)
    expect(added).toContain("status:in-review")
    expect(added).not.toContain("status:claude-review")
    expect(added).not.toContain("status:merge-gate")
    expect(pr.labels).toContain(QUEUED_LABEL)
    // Once CodeRabbit reviews, it goes on to the Claude stage.
    pr.reviews = [review(m.world.now + MINUTE)]
    await m.round(5)
    await m.round(5)
    expect(pr.labels).toContain("status:claude-review")
    expect(pr.labels).not.toContain(QUEUED_LABEL)
  })

  it("says where the PR is in line", async () => {
    const m = machine()
    m.add("acme/api", 1, { comments: [notice(T0, T0, "60 minutes")] })
    const b = m.add("acme/api", 2, { comments: [notice(T0, T0 + MINUTE, "60 minutes")] })
    await m.round(0)
    const session = queueSession(m.queueDeps("acme/api"), m.world.now)
    expect(planPipeline(b, CONFIG, m.world.now, {}, session).why).toBe("waiting for a review from coderabbit (queued, position 2, next ask after 11:36 UTC)")
  })
})

describe("recovery", () => {
  it("rebuilds the queue from the labels when the file is deleted", async () => {
    const m = machine()
    m.add("acme/api", 1, { comments: [notice(T0, T0, "60 minutes")] })
    await m.round(0)
    m.add("acme/web", 2, { comments: [notice(T0, T0 + MINUTE, "60 minutes")] })
    await m.round(5)
    m.add("acme/api", 3, { comments: [notice(T0, T0 + 2 * MINUTE, "60 minutes")] })
    await m.round(5)
    const before = m.state().entries.map((e) => `${e.repo}#${e.pr}`)
    expect(before).toEqual(["acme/api#1", "acme/web#2", "acme/api#3"])
    unlinkSync(m.file)
    expect(existsSync(m.file)).toBe(false)
    await m.round(1)
    expect(m.state().entries.map((e) => `${e.repo}#${e.pr}`)).toEqual(before)
    expect(m.world.asks).toEqual([])
  })
})

describe("review findings on PR 52", () => {
  it("a review of a new head posted before the tick saw it is not treated as missing", async () => {
    const m = machine()
    const pr = m.add("acme/api", 9, { createdAt: iso(T0), reviews: [review(T0 + 5 * MINUTE)] })
    await m.round(10) // head 1 seen at 10:45
    pr.head = "head-9-2" // pushed at 10:50, reviewed at 10:51
    pr.reviews = [review(T0 + 5 * MINUTE), review(T0 + 16 * MINUTE)]
    await m.round(10) // first seen at 10:55
    for (let i = 0; i < 8; i++) await m.round(10)
    expect(m.state().entries).toEqual([])
    expect(pr.labels).not.toContain(QUEUED_LABEL)
  })

  it("a review that lands after its ask timed out still ends the entry", async () => {
    const m = machine()
    const a = m.add("acme/api", 1, { comments: [notice(T0, T0, "5 minutes")] })
    m.add("acme/web", 2, { comments: [notice(T0, T0 + MINUTE, "5 minutes")] })
    await m.round(10)
    expect(m.state().inFlight).toMatchObject({ pr: 1 })
    // Only acme/web ticks for a while: #1's ask times out, and #2 is asked.
    m.world.now += 20 * MINUTE
    await m.tick("acme/web")
    expect(m.state().entries.map((e) => e.pr)).toEqual([2, 1])
    // CodeRabbit had reviewed #1 at minute 12, before acme/api saw it.
    a.reviews = [review(T0 + 12 * MINUTE)]
    await m.tick("acme/api")
    expect(m.state().entries.map((e) => e.pr)).toEqual([2])
    expect(a.labels).not.toContain(QUEUED_LABEL)
  })

  it("a failed post leaves no claim, and the next tick asks again", async () => {
    const m = machine()
    m.add("acme/api", 1, { comments: [notice(T0, T0, "5 minutes")] })
    const deps = m.pipelineDeps("acme/api")
    let fail = true
    deps.queue = { ...deps.queue!, post: (r, n, body) => (fail ? false : (m.world.asks.push({ repo: r, pr: n, body, at: m.world.now }), true)) }
    m.world.now += 10 * MINUTE
    const lines = await pipelinePass(deps)
    expect(lines.join("\n")).toContain("could not be posted")
    expect(m.state().inFlight).toBeNull()
    fail = false
    m.world.now += 10 * MINUTE
    await pipelinePass(deps)
    expect(m.world.asks.map((x) => x.pr)).toEqual([1])
  })

  it("the ask's deadline starts when it is posted, not when the pass began", () => {
    const m = machine()
    let clock = T0
    const session = queueSession({ ...m.queueDeps("acme/api"), now: () => clock }, T0)
    updateQueue(m.file, () => ({ ...emptyQueue(), entries: [{ repo: "acme/api", pr: 1, queuedAt: T0, since: T0, request: "@coderabbitai review" }] }))
    clock = T0 + 7 * MINUTE
    session.flush(undefined)
    expect(m.state().inFlight).toEqual({ repo: "acme/api", pr: 1, askedAt: T0 + 7 * MINUTE })
  })

  it("does not prune the queue from a full page of open PRs", async () => {
    const m = machine()
    updateQueue(m.file, () => ({ ...emptyQueue(), notBefore: T0 + HOUR, entries: [{ repo: "acme/api", pr: 999, queuedAt: T0, since: T0, request: "@coderabbitai review" }] }))
    for (let n = 1; n <= 200; n++) m.add("acme/api", n, { reviews: [review(T0 - HOUR)] })
    await m.tick("acme/api")
    expect(m.state().entries.map((e) => e.pr)).toEqual([999])
  })

  it("queues only the first reviewer with a request; a second keeps the plain timeout", async () => {
    const two = parseReviewConfig("review:\n  reviewers:\n    coderabbit: { kind: threads, authors: [\"coderabbitai[bot]\"], request: \"@coderabbitai review\" }\n    other: { kind: threads, authors: [other-bot], request: \"@other review\" }")
    const { threadGate } = await import("../../plugins/oc-pr-monitor/lib")
    const pr = { threads: [], checks: [], state: "OPEN", createdAt: iso(T0), reviews: [review(T0 + MINUTE)], comments: [] }
    const gate = threadGate(pr, two.threads, T0 + 2 * HOUR, T0)
    expect(gate).toMatchObject({ reviewed: ["coderabbit"], waiting: [], owed: [], notes: ["other did not review within 1 h"] })
  })
})
