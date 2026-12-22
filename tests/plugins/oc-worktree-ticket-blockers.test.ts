import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { parseReviewConfig, REVIEW_DEFAULTS } from "../../plugins/oc-pr-monitor/config"
import { closingRefs, openBlockers, planSliceCreate, prBlockers, prTickets, readBlocker, type IssueInfo, type NativeBlocker, type RepoItem, type SliceRecord } from "../../plugins/oc-worktree/lib"
import { pipelinePass, planPipeline, type OpenPR, type PipelineDeps } from "../../plugins/oc-worktree/pipeline"
import { decide, runTick, TICK_DEFAULTS, type TickDeps } from "../../plugins/oc-worktree/tick"
import { listSlices, updateSlice } from "../../plugins/shared/slice-store"
import type { PRView } from "../../plugins/shared/pr-fetch"

// ADR 0040: dependencies are between tickets, never between PRs.

const ticket = (open: boolean): RepoItem => ({ kind: "issue", open })
const pull = (over: Partial<Extract<RepoItem, { kind: "pr" }>> = {}): RepoItem => ({ kind: "pr", open: false, merged: true, headRefName: "slice/267-notes", baseRefName: "main", author: "roborew", body: "", ...over })
const reader = (items: Record<number, RepoItem>) => (n: number) => items[n]
const blockedBy = (...lines: string[]) => `## What to build\n\nx\n\n## Blocked by\n\n${lines.join("\n")}\n`

describe("the ticket behind a PR", () => {
  it("is its slice branch's, else the ones its body closes", () => {
    expect(prTickets({ headRefName: "slice/267-notes", author: "roborew", body: "Closes #5" })).toEqual([267])
    expect(prTickets({ headRefName: "fix/x", author: "roborew", body: "Closes #5, fixes #6. Part of #7" })).toEqual([5, 6])
    expect(prTickets({ headRefName: "fix/x", author: "roborew", body: "Part of #7" })).toEqual([])
    expect(closingRefs("Closes #5\ncloses: #5")).toEqual([5])
  })
})

describe("readBlocker", () => {
  it("takes no ticket from a dependency bot's quoted release notes", () => {
    const bot = pull({ open: true, merged: false, headRefName: "dependabot/npm/vite", author: "dependabot[bot]", body: "fixes #5" })
    expect(readBlocker(283, reader({ 283: bot, 5: ticket(false) }))).toEqual({ state: "OPEN", tickets: [] })
  })
  it("reads a ticket's own state", () => {
    expect(readBlocker(1, reader({ 1: ticket(true) }))).toEqual({ state: "OPEN" })
    expect(readBlocker(1, reader({ 1: ticket(false) }))).toEqual({ state: "CLOSED" })
  })
  it("reads a PR as its ticket, whatever the PR's own state", () => {
    expect(readBlocker(283, reader({ 283: pull(), 267: ticket(true) }))).toEqual({ state: "OPEN", tickets: [267] })
    expect(readBlocker(283, reader({ 283: pull(), 267: ticket(false) }))).toEqual({ state: "CLOSED", tickets: [267] })
    expect(readBlocker(283, reader({ 283: pull({ open: true, merged: false }), 267: ticket(false) }))).toEqual({ state: "CLOSED", tickets: [267] })
  })
  it("waits for every ticket a PR closes", () => {
    const pr = pull({ headRefName: "fix/x", body: "Closes #5\nCloses #6" })
    expect(readBlocker(283, reader({ 283: pr, 5: ticket(false), 6: ticket(true) }))).toEqual({ state: "OPEN", tickets: [5, 6] })
  })
  it("falls back to the PR's own state when no ticket owns it", () => {
    const none = { headRefName: "docs/x" }
    expect(readBlocker(283, reader({ 283: pull(none) }))).toEqual({ state: "MERGED", tickets: [] })
    expect(readBlocker(283, reader({ 283: pull({ ...none, open: true, merged: false }) }))).toEqual({ state: "OPEN", tickets: [] })
    expect(readBlocker(283, reader({ 283: pull({ ...none, merged: false }) }))).toEqual({ state: "UNMERGED", tickets: [] })
  })
  it("is unknown when the number or its ticket can't be read", () => {
    expect(readBlocker(283, reader({}))).toBeUndefined()
    expect(readBlocker(283, reader({ 283: pull() }))).toBeUndefined()
  })
})

describe("prBlockers", () => {
  const owner = (n: number) => (({ 283: [267], 284: [] }) as Record<number, number[]>)[n]
  it("lists the PRs a body names, not one whose ticket it names too", () => {
    expect(prBlockers(blockedBy("- #283", "- #284", "- #9"), owner)).toEqual([{ pr: 283, tickets: [267] }, { pr: 284, tickets: [] }])
    expect(prBlockers(blockedBy("- #267", "- #283"), owner)).toEqual([])
  })
})

describe("openBlockers: what holds a PR that could merge", () => {
  const native = (number: number, closed: boolean, sameRepo = true): NativeBlocker => ({ number, closed, sameRepo })
  const states: Record<number, string> = { 1: "CLOSED", 2: "OPEN", 3: "OPEN" }
  const open = (over: Partial<Parameters<typeof openBlockers>[0]> = {}) =>
    openBlockers({ issue: 10, body: blockedBy("- #1"), native: [], itemState: (n) => states[n], delivers: () => [], ...over })

  it("is empty once every ticket is closed, and never reads the PR then", () => {
    expect(open({ delivers: () => { throw new Error("not needed") } })).toEqual([])
  })
  it("lists open tickets from the body and from GitHub's relationships, once each", () => {
    expect(open({ body: blockedBy("- #1", "- #2"), native: [native(2, false), native(3, false)] })).toEqual(["#2", "#3"])
    expect(open({ native: [native(8, false, false), native(9, true, false)] })).toEqual(["another repo's #8"])
  })
  it("ignores a ticket the same PR closes, which would otherwise hold it for ever", () => {
    expect(open({ body: blockedBy("- #2", "- #3"), delivers: () => [2, 10] })).toEqual(["#3"])
  })
  it("ignores a PR alias of a ticket the same PR closes, or of the ticket itself", () => {
    const blockerPR = (n: number) => (({ 283: [2], 284: [10], 285: [2, 3] }) as Record<number, number[]>)[n]
    const body = blockedBy("- #283", "- #284", "- #285")
    expect(open({ body, itemState: () => "OPEN", blockerPR, delivers: () => [2] })).toEqual(["#285"])
  })
  it("is an error when a blocker, the relationships or the PR can't be read", () => {
    expect(open({ body: blockedBy("- #99") })).toBe("error")
    expect(open({ native: "error" })).toBe("error")
    expect(open({ body: blockedBy("- #2"), delivers: () => "error" })).toBe("error")
  })
})

describe("slice_create refuses a PR as a blocker", () => {
  const owners: Record<number, number[]> = { 283: [267], 284: [] }
  const plan = (body: string) => planSliceCreate({ body, itemState: () => "CLOSED", blockerPR: (n) => owners[n] })
  it("names the ticket to list instead", () => {
    const refused = plan(blockedBy("- #283"))
    expect(refused).toMatchObject({ ok: false })
    expect((refused as { error: string }).error).toContain("list #267 instead of PR #283")
  })
  it("says what to do when the PR has no ticket", () => {
    expect((plan(blockedBy("- #284")) as { error: string }).error).toContain("PR #284 has no ticket")
  })
  it("takes tickets as before", () => {
    expect(plan(blockedBy("- #267"))).toMatchObject({ ok: true, status: "status:ready" })
  })
})

const HEAD = "ceb1b22000000000000000000000000000000000"
const T0 = Date.parse("2026-12-10T17:00:00Z")
const config = parseReviewConfig(
  ["---", "review:", "  reviewers:", "    claude:", "      kind: claude-contract", "      authors: [roborew]", "      timeout_hours: 3", "---", ""].join("\n"),
  REVIEW_DEFAULTS,
)
const clear = {
  author: "roborew",
  createdAt: new Date(T0).toISOString(),
  body: `### Review\n\n\`\`\`json\n${JSON.stringify({ schema: "claude-review/v1", kind: "review", pr: 171, reviewed_sha: HEAD, verdict: "clear", items: [] })}\n\`\`\`\n\n<!-- claude-review v1 kind=review sha=${HEAD} -->`,
}
const view = (over: Partial<PRView> = {}): PRView => ({
  threads: [],
  checks: [{ name: "ci-ok", state: "pass" }],
  state: "OPEN",
  createdAt: new Date(T0).toISOString(),
  head: HEAD,
  comments: [clear],
  labels: [],
  number: 171,
  url: "https://github.com/o/app/pull/171",
  headRefName: "slice/156-thing",
  mergeable: "MERGEABLE",
  complete: true,
  ...over,
})
const NOW = T0 + 3_600_000

describe("a PR merges only once the tickets blocking its ticket are closed", () => {
  const plan = (waitsFor?: () => string[] | "error", over: Partial<PRView> = {}) => planPipeline(view(over), config, NOW, {}, undefined, false, waitsFor)

  it("holds a signed-off PR out of the merge gate, then lets it in", () => {
    const held = plan(() => ["#150"], { labels: ["status:merge-gate"] })
    expect(held).toMatchObject({ stage: "blocked", add: ["status:in-review"], remove: ["status:merge-gate"] })
    expect(held.why).toContain("#150")
    expect(plan(() => [], { labels: ["status:in-review"] })).toMatchObject({ stage: "merge-gate", add: ["status:merge-gate"], remove: ["status:in-review"] })
  })
  it("holds a PR the owner would merge too", () => {
    expect(plan(() => ["#150"], { labels: ["claude:skip"] })).toMatchObject({ stage: "blocked" })
  })
  it("changes no label when the tickets can't be read", () => {
    expect(plan(() => "error")).toMatchObject({ stage: "unknown", add: [], remove: [] })
  })
  it("reads the tickets only for a PR that could merge", () => {
    const pending = plan(() => { throw new Error("not needed") }, { checks: [{ name: "ci-ok", state: "pending" }] })
    expect(pending).toMatchObject({ stage: "ci" })
  })

  it("leaves a slice's labels alone when the tickets can't be read, and takes the stage off otherwise", () => {
    const record = { issue: 156, branch: "slice/156-thing", state: "claude-review" } as SliceRecord
    const labels = (waitsFor: () => string[] | "error") =>
      decide({ record, pr: view({ labels: ["status:claude-review"] }), config, now: NOW, monitorAlive: true, waitsFor }).decisions.filter((d) => d.kind === "labels")
    expect(labels(() => "error")).toEqual([])
    expect(labels(() => []).length).toBeGreaterThan(0)
  })

  const pass = async (pr: Partial<OpenPR>, records: Partial<SliceRecord>[] = []) => {
    const asked: [number, number][] = []
    const labels: { target: string; add: string[] }[] = []
    const deps: PipelineDeps = {
      now: () => NOW,
      records: () => records as SliceRecord[],
      openPRs: () => [{ number: 171, headRefName: "slice/156-thing", isDraft: false, labels: [], author: "roborew", bot: false, body: "", ...pr } as OpenPR],
      prView: async () => view({ headRefName: pr.headRefName ?? "slice/156-thing" }),
      projectReviewConfig: () => config,
      issue: () => undefined,
      waitsFor: (issue, number) => {
        asked.push([issue, number])
        return issue === 156 ? ["#150"] : []
      },
      label: (target, _number, add) => {
        labels.push({ target, add })
        return true
      },
    }
    await pipelinePass(deps, { includeOwned: true })
    return { asked, labels: labels.filter((l) => l.target === "pr").flatMap((l) => l.add) }
  }

  it("asks about the ticket that owns the PR: by record, branch or closing keyword", async () => {
    expect(await pass({})).toEqual({ asked: [[156, 171]], labels: ["status:in-review"] })
    expect(await pass({ headRefName: "fix/x", body: "Closes #156" })).toEqual({ asked: [[156, 171]], labels: ["status:in-review"] })
    expect(await pass({ headRefName: "slice/156-thing" }, [{ issue: 156, branch: "slice/156-thing" }])).toEqual({ asked: [[156, 171]], labels: ["status:in-review"] })
  })
  it("reads no ticket from a dependency bot's quoted release notes", async () => {
    const bot = await pass({ headRefName: "dependabot/npm_and_yarn/vite-7.1.2", author: "app/dependabot", bot: true, body: "Release notes: fixes #156" })
    expect(bot).toEqual({ asked: [], labels: ["status:merge-gate"] })
  })
  it("lets a PR with no ticket through", async () => {
    expect(await pass({ headRefName: "fix/x" })).toEqual({ asked: [], labels: ["status:merge-gate"] })
  })
})

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A tick over a project with no slices running. */
function tickWorld(over: Partial<TickDeps>) {
  const canonical = mkdtempSync(join(tmpdir(), "repo-"))
  tempDirs.push(canonical)
  const comments: { number: number; body: string }[] = []
  const started: number[] = []
  const events: string[] = []
  let notices: Record<string, string> = {}
  const deps: TickDeps = {
    now: () => NOW,
    options: { ...TICK_DEFAULTS },
    records: () => listSlices<SliceRecord>(canonical),
    update: (issue, mutate) => updateSlice<SliceRecord>(canonical, issue, mutate),
    pr: async () => undefined,
    reviewConfig: () => config,
    gatePassed: () => false,
    sessionAlive: async () => true,
    sessionUpdated: async () => undefined,
    prompt: async () => undefined,
    newSession: async () => "session",
    worktreeExists: () => true,
    label: () => true,
    comment: (_target, number, body) => {
      comments.push({ number, body })
      return true
    },
    setState: async () => true,
    notify: async () => true,
    finish: async () => ({ done: true, summary: "" }),
    block: async () => undefined,
    readyIssues: () => [],
    prBranches: () => [],
    itemState: () => undefined,
    start: async (issue) => {
      started.push(issue)
      events.push(`start ${issue}`)
      return `slice #${issue} started`
    },
    owed: () => [],
    setOwed: () => undefined,
    paused: () => false,
    log: () => undefined,
    gateNotices: () => notices,
    setGateNotices: (n) => {
      notices = n
    },
    ...over,
  } as TickDeps
  return { comments, started, events, tick: () => runTick(deps) }
}

describe("the tick flags a PR named as a blocker", () => {
  const issue: IssueInfo = { number: 293, title: "Note count", labels: ["slice", "status:ready"], state: "OPEN", body: blockedBy("- #283") }

  it("waits on its ticket, reports it every tick and comments once", async () => {
    const w = tickWorld({ readyIssues: () => [issue], itemState: () => "OPEN", blockerPR: (n) => (n === 283 ? [267] : undefined) })
    const first = await w.tick()
    const second = await w.tick()
    expect(w.started).toEqual([])
    for (const report of [first, second]) {
      expect(report.lines).toContain("#293 names a PR as a blocker: #283 (read as its ticket #267)")
    }
    expect(w.comments).toHaveLength(1)
    expect(w.comments[0]).toMatchObject({ number: 293 })
    expect(w.comments[0]!.body).toContain("#283 is read as its ticket, #267")
  })

  it("starts it once the ticket is closed: an old ticket that names a PR is not stuck", async () => {
    const w = tickWorld({ readyIssues: () => [issue], itemState: () => "CLOSED", blockerPR: () => [267] })
    await w.tick()
    expect(w.started).toEqual([293])
  })

  it("flags one still labelled status:blocked", async () => {
    const w = tickWorld({ blockedIssues: () => [{ ...issue, labels: ["slice", "status:blocked"] }], unblock: () => true, itemState: () => "OPEN", blockerPR: (n) => (n === 283 ? [] : undefined) })
    const report = await w.tick()
    expect(report.lines).toContain("#293 names a PR as a blocker: #283 (no ticket owns it)")
    expect(w.comments[0]!.body).toContain("#283 has no ticket")
  })

  it("says nothing about tickets", async () => {
    const w = tickWorld({ readyIssues: () => [issue], itemState: () => "OPEN", blockerPR: () => undefined })
    const report = await w.tick()
    expect(report.lines.join("\n")).not.toContain("names a PR")
    expect(w.comments).toEqual([])
  })
})

describe("the tick closes a ticket whose merged PR left it open", () => {
  it("does so before dispatch, so the tickets it blocks start in the same pass", async () => {
    let open = true
    const issue: IssueInfo = { number: 11, title: "Next", labels: ["slice", "status:ready"], state: "OPEN", body: blockedBy("- #10") }
    const w = tickWorld({
      readyIssues: () => [issue],
      itemState: () => (open ? "OPEN" : "CLOSED"),
      leftOpen: () => (open ? [{ issue: 10, pr: 20 }] : []),
      closeDelivered: (n, pr) => {
        open = false
        return { ok: true, summary: `issue #${n} closed (PR #${pr})` }
      },
    })
    const report = await w.tick()
    expect(report.lines).toContain("#10: issue #10 closed (PR #20)")
    expect(w.started).toEqual([11])
  })
  it("reports a failure and an unreadable list", async () => {
    let owed: { issue: number; close?: number }[] = []
    const failed = await tickWorld({ owed: () => owed, setOwed: (list) => { owed = list }, leftOpen: () => [{ issue: 10, pr: 20 }], closeDelivered: () => ({ ok: false, why: "HTTP 502" }) }).tick()
    expect(failed.lines).toContain("#10: HTTP 502; retried next tick")
    // Owed, because a half-done closure leaves the issue closed and out of the next scan.
    expect(owed).toEqual([{ issue: 10, close: 20 }])
    const unread = await tickWorld({ leftOpen: () => "error", closeDelivered: () => ({ ok: true, summary: "" }) }).tick()
    expect(unread.lines).toContain("merged PRs whose ticket is still open could not be checked")
  })
})
