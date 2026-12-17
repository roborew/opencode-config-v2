import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parse } from "jsonc-parser"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ execSync: vi.fn() }))
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>()
  return { ...actual, execSync: mocks.execSync }
})

import worktreePlugin from "../../plugins/oc-worktree/index"
import { ownerDecisionGate, planSliceCreate, type SliceRecord } from "../../plugins/oc-worktree/lib"
import { blockKey, choosesReplan, decisionBody, reviewSummary, decisionGuide, decisionMarker, HOLD_LABEL, OWNER_GRACE_MS, ownerAnswer, ownerDecisionPass, requestFromBlock, validateRequest, type DecisionComment, type DecisionRequest } from "../../plugins/oc-worktree/owner-decision"
import type { TickDeps, TickReport } from "../../plugins/oc-worktree/tick"
import type { PRView } from "../../plugins/shared/pr-fetch"
import { readSlice, writeSlice } from "../../plugins/shared/slice-store"

const NOW = 10 * OWNER_GRACE_MS
const request: DecisionRequest = {
  context: "The web app should report page views to PostHog without cookies. Five review rounds each found a new gap in the browser test, so the worker stopped.",
  question: "Should we keep fixing this PR or split the browser test out?",
  options: [
    { label: "Keep fixing", consequence: "another round or two on the same PR" },
    { label: "Split the test out", consequence: "the PR can finish; the test follows as its own slice" },
  ],
  recommended: 2,
  why: "the feature itself is reviewed and only the test keeps changing",
}
const blocked = (over: Partial<SliceRecord> = {}): SliceRecord => ({
  issue: 7, title: "Load PostHog", labels: ["slice"], branch: "slice/7-x", directory: "/worktrees/7", sessionID: "worker-7", coordinatorSessionID: "coordinator",
  state: "blocked", blockedReason: "did not converge", blockedRevision: "rev-1", blockedAt: 0, rounds: 6, createdAt: 1, prURL: "https://github.com/o/r/pull/12", ...over,
})

function world(record: SliceRecord) {
  let current: SliceRecord = record
  const w = {
    issue: { open: true, comments: [] as DecisionComment[] } as { open: boolean; comments: DecisionComment[] } | "error",
    opened: [] as DecisionRequest[], closed: [] as number[], labels: [] as { number: number; add: string[]; remove: string[] }[],
    notes: [] as string[], notices: [] as string[], sessions: [] as string[], alive: true, resumeOk: true, ahead: false, labelOk: true,
  }
  const deps = {
    now: () => NOW,
    records: () => [current],
    update: (_: number, f: any) => (current = f(current)),
    label: (_: string, number: number, add: string[], remove: string[]) => { w.labels.push({ number, add, remove }); return w.labelOk },
    notify: async (t: string) => { w.notices.push(t); return true },
    sessionAlive: async () => w.alive,
    worktreeExists: () => true,
    newSession: async (_: SliceRecord, seed: string) => { w.sessions.push(seed); w.alive = true; return "worker-new" },
    delivered: () => ({ state: w.ahead ? "ahead" : "open", why: "" }),
    resume: async (_: SliceRecord, state: SliceRecord["state"], note: string) => {
      if (!w.resumeOk) return { ok: false, why: "server went away" }
      w.notes.push(note)
      current = { ...current, state, blockedRevision: undefined, blockedReason: undefined }
      return { ok: true }
    },
    decisions: {
      open: (r: SliceRecord, q: DecisionRequest) => { w.opened.push(q); current = { ...current, decision: { number: 90, key: blockKey(r) } }; return 90 },
      read: () => w.issue,
      close: (n: number) => { w.closed.push(n); return true },
    },
  } as unknown as TickDeps
  const pass = async (view?: Partial<PRView>) => {
    const report: TickReport = { lines: [], started: [], freed: [] }
    await ownerDecisionPass(deps, new Map(view ? [[7, { number: 12, state: "OPEN", labels: [], ...view } as PRView]] : []), report)
    return report
  }
  return { w, pass, record: () => current }
}
const answered = (body = "Decision: B. Split the test out") => ({ open: false, comments: [{ body, mine: true }, { body: "Recorded ✅ <!-- decision-recorder v1 comments=1 questions= -->", mine: true }] })

describe("the tick and owner decisions", () => {
  it("asks once for a blocked slice nobody escalated, and only after the grace period", async () => {
    const early = world(blocked({ blockedAt: NOW - OWNER_GRACE_MS + 1 }))
    await early.pass()
    expect(early.w.opened).toHaveLength(0)
    const h = world(blocked())
    await h.pass()
    await h.pass()
    expect(h.w.opened).toEqual([requestFromBlock(blocked())])
  })

  it("leaves infrastructure blocks and unblocked slices alone", async () => {
    for (const r of [blocked({ blockedKind: "infra" }), blocked({ state: "in-review" })]) {
      const h = world(r)
      await h.pass()
      expect(h.w.opened).toHaveLength(0)
    }
  })

  it("holds the PR out of the merge gate once, and never claims a hold the owner put on", async () => {
    const h = world(blocked({ decision: { number: 90, key: "rev-1" } }))
    await h.pass({})
    await h.pass({ labels: [HOLD_LABEL] })
    expect(h.w.labels).toEqual([{ number: 12, add: [HOLD_LABEL], remove: [] }])
    const owners = world(blocked({ decision: { number: 90, key: "rev-1" } }))
    await owners.pass({ labels: [HOLD_LABEL] })
    owners.w.issue = answered()
    await owners.pass({ labels: [HOLD_LABEL] })
    expect(owners.w.labels).toEqual([])
  })

  it("wakes the worker with the answer, lifts the hold and gives a fresh round budget", async () => {
    const h = world(blocked({ decision: { number: 90, key: "rev-1", heldPR: 12 } }))
    h.w.issue = answered()
    await h.pass({})
    expect(h.w.notes[0]).toContain("B. Split the test out")
    expect(h.w.labels).toEqual([{ number: 12, add: [], remove: [HOLD_LABEL] }])
    expect(h.record()).toMatchObject({ state: "building", rounds: 0, decision: undefined })
  })

  it("starts a new worker session when the old one is gone", async () => {
    const h = world(blocked({ decision: { number: 90, key: "rev-1" } }))
    h.w.alive = false
    h.w.issue = answered()
    await h.pass()
    expect(h.w.sessions[0]).toContain("Split the test out")
    expect(h.record().sessionID).toBe("worker-new")
  })

  it("keeps the decision when the worker cannot be woken or GitHub cannot be read", async () => {
    const h = world(blocked({ decision: { number: 90, key: "rev-1" } }))
    h.w.issue = "error"
    await h.pass()
    h.w.issue = answered()
    h.w.resumeOk = false
    await h.pass()
    expect(h.record().decision?.number).toBe(90)
    h.w.resumeOk = true
    await h.pass()
    expect(h.w.notes).toHaveLength(1)
  })

  it("sends a stop-and-re-plan answer to the coordinator, not the worker", async () => {
    for (const body of ["Decision: B", "Decision: Stop and re-plan"]) {
      const h = world(blocked({ decision: { number: 90, key: "rev-1" } }))
      const guide = decisionGuide(90, requestFromBlock(blocked()))!
      h.w.issue = { open: false, comments: [{ body: guide, mine: true }, ...answered(body).comments] }
      await h.pass()
      expect(h.w.notes).toHaveLength(0)
      expect(h.w.notices).toHaveLength(1)
      expect(h.w.notices[0]).toContain("slice_abandon")
    }
  })

  it("tells the coordinator, once, when no worker can act or nobody answered", async () => {
    for (const set of [(h: ReturnType<typeof world>) => { h.w.ahead = true; h.w.issue = answered() }, (h: ReturnType<typeof world>) => { h.w.issue = { open: false, comments: [] } }]) {
      const h = world(blocked({ decision: { number: 90, key: "rev-1" } }))
      set(h)
      await h.pass()
      await h.pass()
      expect(h.w.notices).toHaveLength(1)
      expect(h.w.notes).toHaveLength(0)
      expect(h.record().state).toBe("blocked")
      expect(h.w.opened).toHaveLength(0)
    }
  })

  it("closes a stale question when the slice moved on, and asks again for a new block", async () => {
    const moved = world(blocked({ state: "building", decision: { number: 90, key: "rev-1", heldPR: 12 } }))
    await moved.pass()
    expect(moved.w.closed).toEqual([90])
    expect(moved.record().decision).toBeUndefined()
    const again = world(blocked({ blockedRevision: "rev-2", decision: { number: 80, key: "rev-1" } }))
    await again.pass()
    expect(again.w.closed).toEqual([80])
    expect(again.w.opened).toHaveLength(1)
  })
})

describe("what the owner reads", () => {
  it("writes a guide the live board can parse", () => {
    const guide = decisionGuide(90, request)!
    // The board's own patterns.
    expect(guide).toMatch(/<!--\s*decision-guide v1\s*-->/)
    const options = guide.split("\n").map((l) => /^- \*\*([A-Z])\.\s+(.+?)\*\*(\s+_\(recommended\)_)?\s*(?:—|-)\s*(.*)$/.exec(l.trim())).filter(Boolean)
    expect(options.map((m) => [m![1], m![2], Boolean(m![3])])).toEqual([["A", "Keep fixing", false], ["B", "Split the test out", true]])
  })

  it("a question the tick opens itself always has options and a recommendation (blocshed #169)", () => {
    for (const reason of ["The PR did not converge within 5 review rounds: each fix led to more feedback.", "needs a schema decision", ""]) {
      const request = requestFromBlock(blocked({ blockedReason: reason }))
      expect(request.question).not.toBe("How should this slice continue?")
      expect(request.options!.length).toBeGreaterThanOrEqual(2)
      expect(request.recommended).toBe(1)
      expect(request.why).toBeTruthy()
      expect(decisionGuide(90, request)).toMatch(/_\(recommended\)_/)
    }
  })

  it("a round-cap question names the PR and summarises the newest Claude review", () => {
    const review = {
      kind: "review" as const, key: "k", createdAt: "2026-12-17T21:03:37Z", reviewSha: "efce52073cefbf28f19f777fe23fd563b9aa1ec2", verdict: "changes-needed" as const,
      items: [
        { id: "C1", severity: "required" as const, title: "No test shows a production 500 reaching PostHog" },
        { id: "C2", severity: "recommended" as const, title: "Real job errors carry no user id" },
        { id: "C3", severity: "human" as const, title: "Staging evidence after merge" },
        { id: "C4", severity: "fyi" as const, title: "Noted" },
      ],
    }
    const request = requestFromBlock(blocked({ blockedReason: "The PR did not converge within 5 review rounds: each fix led to more feedback." }), review)
    expect(request.question).toContain("#12 hit the review-round limit")
    expect(request.context).toContain("efce520")
    expect(request.context).toContain("C1 (required): No test shows a production 500 reaching PostHog")
    expect(request.context).toContain("C3 (for the owner)")
    expect(request.context).toContain("C3 is a question for you")
    expect(request.context).not.toContain("C4")
    expect(request.options!.map((o) => o.label)).toEqual(["Carry on", "Stop and re-plan"])
  })

  it("lists every owner item, says when a review was set aside, and reads the re-plan letter from the guide", () => {
    const items = [
      ...Array.from({ length: 9 }, (_, i) => ({ id: `C${i + 1}`, severity: "required" as const, title: `fix ${i + 1}` })),
      { id: "C10", severity: "human" as const, title: "Which plan tier?" },
    ]
    const review = { kind: "review" as const, key: "k", createdAt: "2026-12-17T21:03:37Z", reviewSha: "efce52073cefbf28f19f777fe23fd563b9aa1ec2", verdict: "changes-needed" as const, items }
    const cap = blocked({ blockedReason: "The PR did not converge within 5 review rounds." })
    const context = requestFromBlock(cap, review).context
    expect(context).toContain("C10 (for the owner): Which plan tier?")
    expect(context).not.toContain("C9 (required)")
    expect(context).toContain("and 1 more")
    expect(requestFromBlock(cap, undefined, true).context).toContain("set aside by claude:rereview")
    expect(requestFromBlock(cap).context).toContain("no Claude review on the PR yet")
    const guide = [{ body: decisionGuide(90, requestFromBlock(cap))!, mine: true }]
    expect(choosesReplan("B", guide)).toBe(true)
    expect(choosesReplan("**B.** please", guide)).toBe(true)
    expect(choosesReplan("A", guide)).toBe(false)
    expect(choosesReplan("B", [])).toBe(false)
    expect(choosesReplan("But wait", guide)).toBe(false)
    expect(choosesReplan("B. Split the test out", [{ body: decisionGuide(90, request)!, mine: true }])).toBe(false)
  })

  it("says when the review it summarises is verified or of an older commit", () => {
    const review = { kind: "review" as const, key: "k", createdAt: "2026-12-17T21:03:37Z", reviewSha: "efce52073cefbf28f19f777fe23fd563b9aa1ec2", verdict: "changes-needed" as const, items: [{ id: "C1", severity: "required" as const, title: "fix it" }] }
    const verify = (result: "all-verified" | "open-items", openItems = 0) => ({ kind: "verify" as const, key: "v", createdAt: "2026-12-17T22:00:00Z", reviewSha: review.reviewSha, result, openItems, verifiedSha: "1234567890abcdef" })
    expect(reviewSummary(review, { verify: verify("all-verified") })).toContain("verified as all done at 1234567")
    expect(reviewSummary(review, { verify: verify("open-items", 1) })).toContain("1 of them still open")
    expect(reviewSummary(review, { head: "fedcba9876543210" })).toContain("older commit than the PR head (fedcba9)")
    expect(reviewSummary(review, { head: review.reviewSha })).not.toContain("older commit")
  })

  it("lists the lettered options in the issue body", () => {
    const body = decisionBody(blocked(), requestFromBlock(blocked()), "rev-1")
    expect(body).toContain("## Options")
    expect(body).toMatch(/^B\. Stop and re-plan — /m)
  })

  it("puts the question, background, recommendation and PR in the issue", () => {
    const body = decisionBody(blocked(), request, "rev-1")
    for (const part of ["## Question", request.question, request.context, "Split the test out:", "pull/12", decisionMarker(7, "rev-1")]) expect(body).toContain(part)
  })

  it("refuses a thin or one-sided request", () => {
    expect(validateRequest(request)).toBeUndefined()
    expect(validateRequest({ ...request, context: "gate 6" })).toContain("thin")
    expect(validateRequest({ ...request, options: request.options!.slice(0, 1) })).toContain("2 to 4")
    expect(validateRequest({ ...request, recommended: 3 })).toContain("recommended")
  })

  it("reads only the owner's own Decision comment", () => {
    expect(ownerAnswer([{ body: "Decision: A", mine: true }, { body: "**Decision:** B. Split\n\nand soon", mine: true }])).toBe("B. Split\n\nand soon")
    expect(ownerAnswer([{ body: "Decision: A", mine: false }, { body: "Decision: A <!-- x -->", mine: true }, { body: "A decision is needed", mine: true }])).toBeUndefined()
  })
})

describe("no pop-ups", () => {
  it("denies the question tool in Build and keeps it in Plan", () => {
    const { agents } = parse(readFileSync("opencode.jsonc", "utf8"))
    const deny = (a: any) => a.permissions.some((p: any) => p.action === "question" && p.effect === "deny")
    expect(deny(agents.build)).toBe(true)
    expect(deny(agents.plan)).toBe(false)
    for (const c of ["abandon", "cleanup"]) expect(readFileSync(`commands/${c}.md`, "utf8")).not.toMatch(/with the `question` tool/)
  })

  it("makes slice_create refuse an owner decision hidden in Blocked by", () => {
    for (const gate of ["Robin's choice of PostHog US or EU cloud (Trello card)", "The open owner question in #112 item 7, which also applies here", "Robin's answers to the open questions below are still needed"]) {
      expect(ownerDecisionGate(gate)).toBe(true)
      expect(planSliceCreate({ body: `## Blocked by\n\n- ${gate}\n`, itemState: () => "OPEN" })).toMatchObject({ ok: false })
    }
    for (const gate of ["External: legal sign-off decision", "spec Open question 6: cadence", "#168 reaching production"]) expect(ownerDecisionGate(gate)).toBe(false)
    expect(planSliceCreate({ body: "## Blocked by\n\n- #90\n", itemState: () => "OPEN" })).toMatchObject({ ok: true, status: "status:blocked" })
  })
})

describe("slice_ask_owner", () => {
  beforeEach(() => mocks.execSync.mockReset())
  async function setup(record: SliceRecord) {
    const canonical = mkdtempSync(join(tmpdir(), "repo-"))
    writeSlice(canonical, record)
    const tools = new Map<string, any>()
    const ran: string[] = []
    mocks.execSync.mockImplementation((input?: string) => {
      const command = String(input ?? "")
      ran.push(command)
      if (command.includes("issue list")) return Buffer.from("[]")
      if (command.includes("issue create")) return Buffer.from("https://github.com/o/r/issues/90\n")
      return Buffer.from("")
    })
    await worktreePlugin.setup({
      options: { worktreeRoot: "/tmp" },
      location: { directory: canonical, project: { id: "p", canonical } },
      storage: { get: vi.fn(), set: vi.fn(), remove: vi.fn(), scan: vi.fn(async () => ({ entries: [] })) },
      worktree: { transform: async (cb: any) => cb({ add: vi.fn() }) },
      tool: { transform: async (cb: any) => cb({ namespace: vi.fn(), add: (t: any) => tools.set(t.name, t) }) },
      session: { get: vi.fn(async ({ sessionID }: any) => ({ location: { directory: sessionID === "coordinator" ? canonical : record.directory } })), prompt: vi.fn() },
    } as any)
    return { ask: (over = {}, sessionID = "coordinator") => tools.get("ask_owner").execute({ issue: 7, ...request, ...over }, { sessionID }), ran, saved: () => readSlice<SliceRecord>(canonical, 7)! }
  }

  it("opens one question issue with its options and remembers it", async () => {
    const h = await setup(blocked())
    expect((await h.ask()).content).toContain("#90")
    expect((await h.ask()).content).toContain("already asked")
    expect(h.ran.filter((c) => c.includes("issue create"))).toHaveLength(1)
    expect(h.ran.some((c) => c.includes("issue comment 90") && c.includes("decision-guide v1"))).toBe(true)
    expect(h.saved().decision).toEqual({ number: 90, key: "rev-1" })
  })

  it("is for the coordinator, for BLOCKED slices, with real context", async () => {
    const h = await setup(blocked())
    expect((await h.ask({}, "worker-7")).content).toContain("main checkout")
    expect((await h.ask({ context: "gate 6" })).content).toContain("thin")
    expect((await (await setup(blocked({ state: "ready" }))).ask()).content).toContain("not BLOCKED")
    expect(h.ran.filter((c) => c.includes("issue create"))).toHaveLength(0)
  })
})
