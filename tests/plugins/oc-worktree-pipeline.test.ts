import { describe, expect, it } from "vitest"
import { parseReviewConfig, REVIEW_DEFAULTS } from "../../plugins/oc-pr-monitor/config"
import { claudeGate, parseClaudeComment, type PRComment, type PRSnapshot } from "../../plugins/oc-pr-monitor/lib"
import { issueStatus, overlaysAfter, statusRemovalLabels, statusRemovals, type SliceRecord } from "../../plugins/oc-worktree/lib"
import { adoptedPR, closedIssues, dependencyBot, issueMoves, needsWork, pipelinePass, planPipeline, STAGE_LABELS, type OpenPR, type PipelineDeps } from "../../plugins/oc-worktree/pipeline"
import type { PRView } from "../../plugins/shared/pr-fetch"

const REVIEWED = "4bef202000000000000000000000000000000000"
const RETRIGGER = "aaaaaaa000000000000000000000000000000000"
const HEAD = "ceb1b22000000000000000000000000000000000"
const T0 = Date.parse("2026-12-10T17:00:00Z")
const HOUR = 3_600_000
const at = (hours: number) => new Date(T0 + hours * HOUR).toISOString()

const config = parseReviewConfig(
  ["---", "review:", "  reviewers:", "    claude:", "      kind: claude-contract", "      authors: [roborew]", "      timeout_hours: 3", "---", ""].join("\n"),
  REVIEW_DEFAULTS,
)
const claude = config.claude!

const body = (json: unknown, marker: string) => `### heading\n\n\`\`\`json\n${JSON.stringify(json)}\n\`\`\`\n\n<!-- ${marker} -->`
const required = { id: "C1", severity: "required", title: "t", problem: "p", fix: "f", done_when: "d" }
const review = (hours: number, sha = REVIEWED, verdict = "changes-needed"): PRComment => ({
  author: "roborew",
  createdAt: at(hours),
  body: body({ schema: "claude-review/v1", kind: "review", pr: 171, reviewed_sha: sha, verdict, items: verdict === "clear" ? [] : [required] }, `claude-review v1 kind=review sha=${sha}`),
})
const response = (hours: number, head = REVIEWED): PRComment => ({
  author: "roborew",
  createdAt: at(hours),
  body: body(
    { schema: "claude-review/v1", kind: "response", review_sha: REVIEWED, head_sha: head, items: [{ id: "C1", status: "fixed", commits: [head] }] },
    `claude-review v1 kind=response review_sha=${REVIEWED} head=${head}`,
  ),
})
const verify = (hours: number, sha: string, result = "all-verified"): PRComment => ({
  author: "roborew",
  createdAt: at(hours),
  body: body(
    { schema: "claude-review/v1", kind: "verify", review_sha: REVIEWED, verified_sha: sha, result, items: [{ id: "C1", check: result === "all-verified" ? "verified" : "not-addressed" }] },
    `claude-review v1 kind=verify review_sha=${REVIEWED} sha=${sha}`,
  ),
})

const snap = (head: string, comments: PRComment[], extra: Partial<PRSnapshot> = {}): PRSnapshot => ({
  threads: [],
  checks: [{ name: "ci-ok", state: "pass" }],
  state: "OPEN",
  createdAt: at(0),
  head,
  comments,
  labels: [],
  ...extra,
})
const view = (head: string, comments: PRComment[], extra: Partial<PRView> = {}): PRView => ({
  ...snap(head, comments),
  number: 171,
  url: "https://github.com/o/fatebox/pull/171",
  headRefName: "slice/156-thing",
  mergeable: "MERGEABLE",
  complete: true,
  ...extra,
})
const gate = (s: PRSnapshot, hours: number, memory = {}) => claudeGate({ snapshot: s, reviewer: claude, pr: 171, now: T0 + hours * HOUR, memory })

// Fatebox #171: verified at 4bef202, then four more commits.
const fatebox = [review(0.1), response(0.5), verify(2.5, REVIEWED)]

describe("verify comments name the head they cover", () => {
  it("reads verified_sha", () => {
    expect(parseClaudeComment(verify(1, HEAD), ["roborew"], 171)).toMatchObject({ kind: "verify", verifiedSha: HEAD })
  })
  it("rejects a verified_sha that disagrees with the marker", () => {
    const c = verify(1, HEAD)
    expect(parseClaudeComment({ ...c, body: c.body.replace(`sha=${HEAD} -->`, `sha=${RETRIGGER} -->`) }, ["roborew"], 171)).toMatchObject({ kind: "invalid" })
  })
})

describe("Claude gate: sign-off covers one head", () => {
  it("a verification of the head goes to ready", () => {
    expect(gate(snap(REVIEWED, fatebox), 3)).toMatchObject({ action: "ready" })
  })

  it("commits after the verification (an empty retrigger included) wait for a new verification", () => {
    expect(gate(snap(RETRIGGER, fatebox), 3)).toMatchObject({ action: "wait", phase: "verify" })
    expect(gate(snap(HEAD, fatebox), 3)).toMatchObject({ action: "wait", phase: "verify" })
  })

  it("a new verification of the moved head goes to ready again", () => {
    expect(gate(snap(HEAD, [...fatebox, verify(4, HEAD)]), 4.1)).toMatchObject({ action: "ready" })
  })

  it("commits after a clear review wait for a verification", () => {
    expect(gate(snap(REVIEWED, [review(1, REVIEWED, "clear")]), 2)).toEqual({ action: "ready" })
    expect(gate(snap(HEAD, [review(1, REVIEWED, "clear")]), 2)).toMatchObject({ action: "wait", phase: "verify" })
  })

  it("a stage closed before the commits reopens (a record written before closedHead existed, too)", () => {
    expect(gate(snap(HEAD, fatebox), 3, { closedAt: T0 + 2.5 * HOUR, closedHead: REVIEWED })).toMatchObject({ action: "wait", phase: "verify" })
    expect(gate(snap(HEAD, fatebox), 3, { closedAt: T0 + 2.5 * HOUR })).toMatchObject({ action: "wait", phase: "verify" })
  })

  it("a timeout at the moved head holds for that head only", () => {
    const timedOut = gate(snap(HEAD, fatebox), 7, { since: T0 + 3 * HOUR, phase: "verify", closedAt: T0 + 2.5 * HOUR })
    expect(timedOut).toEqual({ action: "ready", note: "Claude verification not received within 3 h" })
    const closed = { closedAt: T0 + 7 * HOUR, closedHead: HEAD, note: "Claude verification not received within 3 h" }
    expect(gate(snap(HEAD, fatebox), 8, closed)).toEqual({ action: "ready", note: closed.note })
    expect(gate(snap(RETRIGGER, fatebox), 8, closed)).toMatchObject({ action: "wait", phase: "verify" })
  })

  it("a timeout with no sign-off holds for its head only (CodeRabbit, PR 31)", () => {
    const closed = { closedAt: T0 + 4 * HOUR, closedHead: REVIEWED, note: "Claude review not received within 3 h" }
    expect(gate(snap(REVIEWED, []), 5, closed)).toEqual({ action: "ready", note: closed.note })
    expect(gate(snap(HEAD, []), 5, closed)).toMatchObject({ action: "wait", phase: "review" })
  })

  it("a new verification of the moved head reports its own result, not the cached note", () => {
    const closed = { closedAt: T0 + 2.5 * HOUR, closedHead: REVIEWED, note: "Claude verification: all verified" }
    const later = [...fatebox, verify(4, HEAD, "open-items")]
    expect(gate(snap(HEAD, later), 4.1, closed)).toEqual({ action: "ready", note: "Claude verification: 1 items open, see comment" })
  })

  it("a record closed before closedHead existed reads the newest verification, not its cached note", () => {
    const legacy = { closedAt: T0 + 2.5 * HOUR, note: "Claude verification: all verified" }
    const later = [...fatebox, verify(4, HEAD, "open-items")]
    expect(gate(snap(HEAD, later), 4.1, legacy)).toEqual({ action: "ready", note: "Claude verification: 1 items open, see comment" })
    // A legacy timeout close (no sign-off to read) still holds.
    const timedOut = { closedAt: T0 + 4 * HOUR, note: "Claude review not received within 3 h" }
    expect(gate(snap(HEAD, []), 5, timedOut)).toEqual({ action: "ready", note: timedOut.note })
  })

  it("reports a verification that answers a clear review", () => {
    const clearThenVerify = [review(1, REVIEWED, "clear"), { ...verify(2, HEAD, "open-items") }]
    expect(gate(snap(HEAD, clearThenVerify), 3)).toEqual({ action: "ready", note: "Claude verification: 1 items open, see comment" })
  })

  it("a verification that names no head is taken to cover the head, as before", () => {
    const legacy = verify(2.5, REVIEWED)
    const noSha = { ...legacy, body: legacy.body.replace(/"verified_sha":"[0-9a-f]+",/, "").replace(` sha=${REVIEWED} -->`, " -->") }
    expect(gate(snap(HEAD, [review(0.1), response(0.5), noSha]), 3)).toMatchObject({ action: "ready" })
  })
})

describe("planPipeline: every stage has a label", () => {
  const now = T0 + 3 * HOUR
  it("Fatebox #171: verified behind head and no labels → status:claude-review", () => {
    expect(planPipeline(view(HEAD, fatebox), config, now)).toMatchObject({ stage: "verify", add: ["status:claude-review"], remove: [] })
  })
  it("verified at head with no new commits → status:merge-gate, the merge gate decides", () => {
    expect(planPipeline(view(REVIEWED, fatebox, { labels: ["status:claude-review"] }), config, now)).toMatchObject({
      stage: "merge-gate",
      add: ["status:merge-gate"],
      remove: ["status:claude-review"],
    })
  })
  it("no Claude review yet → status:claude-review", () => {
    expect(planPipeline(view(HEAD, []), config, now)).toMatchObject({ stage: "review", add: ["status:claude-review"] })
  })
  it("changes asked for and no response → status:changes-requested", () => {
    expect(planPipeline(view(REVIEWED, [review(1)], { labels: ["status:claude-review"] }), config, now)).toMatchObject({
      stage: "changes",
      add: ["status:changes-requested"],
      remove: ["status:claude-review"],
    })
  })
  it("verified at head with open items → claude:needs-human", () => {
    expect(planPipeline(view(REVIEWED, [review(0.1), response(0.5), verify(2.5, REVIEWED, "open-items")]), config, now)).toMatchObject({ stage: "owner", add: ["claude:needs-human"] })
  })
  it("a clear re-review after open items is signed off, not open-items", () => {
    const rereview = view(REVIEWED, [review(0.1), response(0.5), verify(1, REVIEWED, "open-items"), review(2, REVIEWED, "clear")], {
      labels: ["claude:rereview"],
      labelEvents: [{ name: "claude:rereview", createdAt: at(1.5) }],
    })
    expect(planPipeline(rereview, config, now).stage).toBe("merge-gate")
  })
  it("CI or threads pending → status:in-review", () => {
    expect(planPipeline(view(HEAD, fatebox, { checks: [{ name: "ci-ok", state: "pending" }] }), config, now)).toMatchObject({ stage: "ci", add: ["status:in-review"], remove: [] })
    const threads = view(HEAD, fatebox, { threads: [{ id: "t", resolved: false, body: "b" }] as any, labels: ["status:merge-gate"] })
    expect(planPipeline(threads, config, now)).toMatchObject({ stage: "ci", add: ["status:in-review"], remove: ["status:merge-gate"] })
  })
  it("no Claude stage in the repo, or claude:skip → claude:needs-human (no sign-off, so the owner merges)", () => {
    expect(planPipeline(view(HEAD, []), parseReviewConfig("", REVIEW_DEFAULTS), now)).toMatchObject({ stage: "owner", add: ["claude:needs-human"] })
    expect(planPipeline(view(HEAD, [], { labels: ["claude:skip"] }), config, now)).toMatchObject({ stage: "owner", add: ["claude:needs-human"] })
  })
  it("conflicts → status:conflict, in place of the stage label", () => {
    expect(planPipeline(view(REVIEWED, fatebox, { mergeable: "CONFLICTING", labels: ["status:merge-gate"] }), config, now)).toMatchObject({
      stage: "conflict",
      add: ["status:conflict"],
      remove: ["status:merge-gate"],
    })
  })
  it("mergeability still computing: labels left as they are", () => {
    expect(planPipeline(view(REVIEWED, fatebox, { mergeable: "UNKNOWN", labels: ["status:merge-gate"] }), config, now)).toMatchObject({ stage: "unknown", add: [], remove: [] })
  })
  it("a clear review with items for the owner still goes to the merge gate (Rekalled #209): the merge gate decides", () => {
    const owner = { id: "C3", severity: "human", title: "confirm retention", problem: "p", fix: "f", done_when: "d" }
    const clear: PRComment = {
      author: "roborew",
      createdAt: at(1),
      body: body({ schema: "claude-review/v1", kind: "review", pr: 171, reviewed_sha: REVIEWED, verdict: "clear", items: [owner] }, `claude-review v1 kind=review sha=${REVIEWED}`),
    }
    expect(planPipeline(view(REVIEWED, [clear]), config, now)).toMatchObject({ stage: "merge-gate", add: ["status:merge-gate"] })
  })
  it("a Claude review that times out → claude:needs-human (no sign-off for the merge gate)", () => {
    const memory = { since: T0, phase: "review" as const }
    expect(planPipeline(view(HEAD, []), config, T0 + 4 * HOUR, memory)).toMatchObject({ stage: "owner", add: ["claude:needs-human"] })
  })
})

const gateComment = (hours: number, decision: "merge" | "human", sha: string): PRComment => ({
  author: "roborew",
  createdAt: at(hours),
  body: `### 🟠 Claude merge gate · needs your review\n\n**Why:** x\n<!-- claude-merge-gate v1 decision=${decision} sha=${sha} -->`,
})

describe("planPipeline: the merge gate's hand-off", () => {
  const now = T0 + 5 * HOUR
  it("the merge gate handed this version over → claude:needs-human replaces status:merge-gate", () => {
    const pr = view(REVIEWED, [...fatebox, gateComment(3.6, "human", REVIEWED)], { labels: ["status:merge-gate"] })
    expect(planPipeline(pr, config, now)).toMatchObject({ stage: "owner", add: ["claude:needs-human"], remove: ["status:merge-gate"] })
  })
  it("the merge gate already swapped the labels: nothing to do", () => {
    const pr = view(REVIEWED, [...fatebox, gateComment(3.6, "human", REVIEWED)], { labels: ["claude:needs-human"] })
    expect(planPipeline(pr, config, now)).toMatchObject({ add: [], remove: [] })
  })
  it("new commits after the hand-off: back to Claude, and the old claude:needs-human comes off", () => {
    const pr = view(HEAD, [...fatebox, gateComment(3.6, "human", REVIEWED)], { labels: ["claude:needs-human"] })
    expect(planPipeline(pr, config, now)).toMatchObject({ stage: "verify", add: ["status:claude-review"], remove: ["claude:needs-human"] })
  })
  it("new commits after Claude left items open: the old claude:needs-human comes off too", () => {
    const pr = view(HEAD, [review(0.1), response(0.5), verify(2.5, REVIEWED, "open-items")], { labels: ["claude:needs-human"] })
    expect(planPipeline(pr, config, now)).toMatchObject({ stage: "verify", add: ["status:claude-review"], remove: ["claude:needs-human"] })
  })
  it("claude:needs-human with no hand-off on record is the owner's hold: kept beside the stage label", () => {
    const pr = view(HEAD, [], { labels: ["claude:needs-human"] })
    expect(planPipeline(pr, config, now)).toMatchObject({ stage: "review", add: ["status:claude-review"], remove: [] })
    const signed = view(REVIEWED, fatebox, { labels: ["claude:needs-human"] })
    expect(planPipeline(signed, config, now)).toMatchObject({ add: ["status:merge-gate"], remove: [] })
  })
})

describe("planPipeline: never unlabelled", () => {
  const now = T0 + 3 * HOUR
  const cases: [string, PRView, object?][] = [
    ["new PR, CI running", view(HEAD, [], { checks: [{ name: "ci-ok", state: "pending" }] })],
    ["conflict", view(HEAD, [], { mergeable: "CONFLICTING" })],
    ["waiting for review", view(HEAD, [])],
    ["changes asked for", view(REVIEWED, [review(1)])],
    ["response posted", view(REVIEWED, [review(0.1), response(0.5)])],
    ["signed off", view(REVIEWED, fatebox)],
    ["commits after sign-off", view(HEAD, fatebox)],
    ["open items", view(REVIEWED, [review(0.1), response(0.5), verify(2.5, REVIEWED, "open-items")])],
    ["handed over", view(REVIEWED, [...fatebox, gateComment(2.8, "human", REVIEWED)])],
    ["claude:skip", view(HEAD, [], { labels: ["claude:skip"] })],
  ]
  for (const [name, pr, memory] of cases) {
    it(`${name}: exactly one stage label after the change`, () => {
      const plan = planPipeline(pr, config, now, memory)
      const after = new Set([...(pr.labels ?? []).filter((l) => !plan.remove.includes(l)), ...plan.add])
      expect(STAGE_LABELS.filter((l) => after.has(l))).toHaveLength(1)
      // Applying the plan again changes nothing.
      expect(planPipeline({ ...pr, labels: [...after] }, config, now, memory)).toMatchObject({ add: [], remove: [] })
    })
  }
})

describe("slice issues follow their PR", () => {
  it("reads closing keywords and the slice branch", () => {
    expect(closedIssues({ body: "Closes #156\nfixes: #3 and Resolves #9", headRefName: "slice/156-x" })).toEqual([156, 3, 9])
  })
  it("Fatebox #156: status:ready with an open PR → status:in-review", () => {
    const read = (n: number) => (n === 156 ? { number: 156, state: "OPEN", labels: ["slice", "status:ready"] } : undefined)
    expect(issueMoves({ body: "Closes #156", headRefName: "feature/x" }, read)).toEqual([{ issue: 156, remove: ["status:ready"] }])
  })
  it("leaves non-slice, closed, blocked and already in-review issues alone", () => {
    const issues: Record<number, { state: string; labels: string[] }> = {
      1: { state: "OPEN", labels: ["bug", "status:ready"] },
      2: { state: "CLOSED", labels: ["slice", "status:ready"] },
      3: { state: "OPEN", labels: ["slice", "status:blocked"] },
      4: { state: "OPEN", labels: ["slice", "status:in-review"] },
    }
    const read = (n: number) => (issues[n] ? { number: n, ...issues[n] } : undefined)
    expect(issueMoves({ body: "Closes #1 closes #2 closes #3 closes #4", headRefName: "x" }, read)).toEqual([])
  })
  it("Rekalled #259: a slice moving to in-review drops status:changes-requested, leaving one stage label", () => {
    // 15 Dec: the Claude review asked for changes (overlay status:changes-requested),
    // the worker fixed things and the slice went building → in-review.
    const record = { claudeStage: true, overlays: ["status:changes-requested"] }
    const labels = new Set(["slice", "status:in-progress", "status:changes-requested", "claude:needs-human"])
    const remove = statusRemovalLabels("in-review", record)
    for (const l of remove) labels.delete(l)
    labels.add("status:in-review")
    expect([...labels].filter((l) => l.startsWith("status:"))).toEqual(["status:in-review"])
    expect(labels.has("claude:needs-human")).toBe(true) // an owner's hold, not a stage
    expect(statusRemovals("in-review", record)).toContain(" --remove-label status:changes-requested")
    expect(overlaysAfter(record.overlays, remove)).toEqual([])
  })
  it("names only stage labels the repo is known to have (gh fails on an unknown label)", () => {
    expect(statusRemovalLabels("in-progress", undefined)).toEqual(["status:in-review", "status:ready", "status:blocked"])
    expect(statusRemovalLabels("in-review", { claudeStage: true })).toEqual(["status:in-progress", "status:claude-review", "status:ready", "status:blocked"])
    expect(statusRemovalLabels("claude-review", { overlays: ["status:conflict", "status:claude-review"] })).toEqual(["status:in-progress", "status:in-review", "status:conflict", "status:ready", "status:blocked"])
    for (const label of ["in-progress", "in-review", "blocked"]) expect(statusRemovalLabels(label, { overlays: [...STAGE_LABELS] })).not.toContain("claude:needs-human")
  })
  it("issueMoves: an issue moved to status:in-review also drops status:changes-requested and status:claude-review", () => {
    const issues: Record<number, string[]> = {
      259: ["slice", "status:in-progress", "status:changes-requested", "status:claude-review", "claude:needs-human"],
      262: ["slice", "status:in-review", "status:changes-requested"],
      263: ["slice", "status:in-review", "claude:needs-human"],
    }
    const read = (n: number) => (issues[n] ? { number: n, state: "OPEN", labels: issues[n] } : undefined)
    expect(issueMoves({ body: "Closes #259 closes #262 closes #263", headRefName: "x" }, read)).toEqual([
      { issue: 259, remove: ["status:in-progress", "status:claude-review", "status:changes-requested"] },
      { issue: 262, remove: ["status:changes-requested"] },
    ])
  })
  it("a READY slice keeps its issue at status:in-review, not status:ready", () => {
    expect(issueStatus("ready")).toBe("in-review")
    expect(issueStatus("building")).toBe("in-progress")
    expect(issueStatus("claude-review")).toBe("claude-review")
  })
})

describe("pipelinePass", () => {
  const listed = (number: number, extra: Partial<OpenPR> = {}): OpenPR => ({
    number,
    headRefName: `feature/${number}`,
    isDraft: false,
    labels: [],
    author: "roborew",
    bot: false,
    body: "",
    ...extra,
  })
  const run = async (prs: OpenPR[], records: Partial<SliceRecord>[] = [], options: { includeOwned?: boolean } = {}) => {
    const calls: { target: string; number: number; add: string[]; remove: string[] }[] = []
    const fetched: number[] = []
    const deps: PipelineDeps = {
      now: () => T0 + 3 * HOUR,
      records: () => records as SliceRecord[],
      openPRs: () => prs,
      prView: async (n) => {
        fetched.push(n)
        return view(HEAD, fatebox, { number: n, labels: prs.find((p) => p.number === n)?.labels ?? [] })
      },
      projectReviewConfig: () => config,
      issue: (n) => ({ number: n, state: "OPEN", labels: n === 156 ? ["slice", "status:ready"] : ["slice", "status:in-review"] }),
      label: (target, number, add, remove) => {
        calls.push({ target, number, add, remove })
        return true
      },
    }
    const lines = await pipelinePass(deps, options)
    return { calls, fetched, lines }
  }

  it("labels an orphaned PR and moves the issue it closes", async () => {
    const { calls, lines } = await run([listed(171, { body: "Closes #156" })])
    expect(calls).toEqual([
      { target: "issue", number: 156, add: ["status:in-review"], remove: ["status:ready"] },
      { target: "pr", number: 171, add: ["status:claude-review"], remove: [] },
    ])
    expect(lines.join("\n")).toContain("PR #171 (no slice record): +status:claude-review")
  })

  it("leaves an issue a slice record owns alone, even when another PR closes it (CodeRabbit, PR 50)", async () => {
    const { calls } = await run([listed(171, { body: "Closes #156" })], [{ issue: 156, branch: "slice/156-x" }])
    expect(calls.filter((c) => c.target === "issue")).toEqual([])
  })

  it("labels claude:skip PRs for the owner (no Claude sign-off, so no merge gate)", async () => {
    const { calls } = await run([listed(5, { labels: ["claude:skip"], body: "Closes #156" })])
    expect(calls).toContainEqual({ target: "pr", number: 5, add: ["claude:needs-human"], remove: [] })
  })

  it("with the autopilot off, labels PRs a slice record owns too, without touching their issues", async () => {
    const { calls } = await run([listed(3, { headRefName: "slice/3-x", body: "Closes #156" })], [{ issue: 3, branch: "slice/3-x" }], { includeOwned: true })
    expect(calls).toEqual([{ target: "pr", number: 3, add: ["status:claude-review"], remove: [] }])
  })

  it("skips drafts, bots and (autopilot on) PRs a slice record owns", async () => {
    const { calls, fetched } = await run(
      [listed(1, { isDraft: true }), listed(2, { bot: true }), listed(3, { headRefName: "slice/3-x" })],
      [{ issue: 3, branch: "slice/3-x" }],
    )
    expect(calls).toEqual([])
    expect(fetched).toEqual([])
  })

  it("is idempotent: a PR already labelled is left alone", async () => {
    const { calls } = await run([listed(171, { labels: ["status:claude-review"] })])
    expect(calls).toEqual([])
  })
})

describe("a rate-limited CodeRabbit on a PR no record owns (ADR 0023)", () => {
  const withRabbit = parseReviewConfig(
    ["---", "review:", "  reviewers:", "    coderabbit:", "      kind: threads", '      authors: ["coderabbitai[bot]"]', '      request: "@coderabbitai review"', "    claude:", "      kind: claude-contract", "      authors: [roborew]", "---", ""].join("\n"),
    REVIEW_DEFAULTS,
  )
  const notice: PRComment = { author: "coderabbitai[bot]", createdAt: at(0), updatedAt: at(0.5), body: "> ## Review limit reached\n> **Next included review available in 20 minutes.**" }
  it("stays status:in-review with the time it can review again, and long after it lifted (the queue asks, ADR 0032)", () => {
    const pr = view(HEAD, [notice])
    const waiting = planPipeline(pr, withRabbit, T0 + 0.6 * HOUR)
    expect(waiting).toMatchObject({ stage: "ci", add: ["status:in-review"] })
    expect(waiting.why).toContain("rate-limited until 17:50 UTC")
    expect(planPipeline(pr, withRabbit, T0 + 9 * HOUR)).toMatchObject({ stage: "ci", add: ["status:in-review"] })
  })
})

describe("CodeRabbit review of PR 31: hand-offs and timeouts", () => {
  const now = T0 + 9 * HOUR
  it("a timeout whose sign-off is for an older head goes to the owner, not the merge gate", () => {
    // Verified REVIEWED; HEAD pushed; the verification of HEAD timed out.
    const memory = { since: T0 + 3 * HOUR, phase: "verify" as const }
    expect(planPipeline(view(HEAD, fatebox), config, T0 + 7 * HOUR, memory)).toMatchObject({ stage: "owner", add: ["claude:needs-human"] })
  })
  it("the newest hand-off decides: an open-items verification of the head outlives an older merge-gate decision", () => {
    const comments = [review(0.1), response(0.5), gateComment(1, "human", RETRIGGER), verify(2.5, HEAD, "open-items")]
    const pr = view(HEAD, comments, { labels: ["claude:needs-human"], checks: [{ name: "ci-ok", state: "pending" }] })
    expect(planPipeline(pr, config, now)).toMatchObject({ stage: "ci", add: ["status:in-review"], remove: [] })
  })
  it("a review that lands after the timeout takes the hand-off's claude:needs-human off and goes to opencode (blocshed #161)", () => {
    const memory = { closedAt: T0 + 4 * HOUR, closedHead: REVIEWED, note: "Claude review not received within 3 h" }
    const handedOver = { labels: ["claude:needs-human"], labelEvents: [{ name: "claude:needs-human", createdAt: at(4) }] }
    expect(planPipeline(view(REVIEWED, [], handedOver), config, now, memory)).toMatchObject({ stage: "owner" })
    const late = view(REVIEWED, [review(5)], handedOver)
    expect(planPipeline(late, config, now, memory)).toMatchObject({ stage: "changes", add: ["status:changes-requested"], remove: ["claude:needs-human"] })
    // After the tick reopened the stage, its memory only says when: a label
    // the timeout put on before then (or re-added while the review was ignored) comes off.
    const reopened = { handoffClearedAt: T0 + 6 * HOUR }
    const readded = view(REVIEWED, [review(5)], { labels: ["claude:needs-human"], labelEvents: [{ name: "claude:needs-human", createdAt: at(5.5) }] })
    expect(planPipeline(readded, config, now, reopened)).toMatchObject({ stage: "changes", remove: ["claude:needs-human"] })
    // One the owner adds afterwards is his hold.
    const ownerHold = view(REVIEWED, [review(5)], { labels: ["claude:needs-human"], labelEvents: [{ name: "claude:needs-human", createdAt: at(7) }] })
    const kept = planPipeline(ownerHold, config, now, reopened)
    expect(kept).toMatchObject({ stage: "changes" })
    expect(kept.remove).not.toContain("claude:needs-human")
    // A label whose event isn't in the history read is kept too.
    const unknown = planPipeline(view(REVIEWED, [review(5)], { labels: ["claude:needs-human"], labelEvents: [] }), config, now, reopened)
    expect(unknown.remove).not.toContain("claude:needs-human")
  })
  it("a timeout hand-off is cleared by new commits, from the slice's memory", () => {
    const memory = { closedAt: T0 + 4 * HOUR, closedHead: REVIEWED, note: "Claude review not received within 3 h" }
    const pr = view(HEAD, [], { labels: ["claude:needs-human"] })
    expect(planPipeline(pr, config, now, memory)).toMatchObject({ stage: "review", add: ["status:claude-review"], remove: ["claude:needs-human"] })
  })
})

describe("dependency-bot PRs go through the pipeline (ADR 0024)", () => {
  const bot = (number: number, extra: Partial<OpenPR> = {}): OpenPR => ({
    number,
    headRefName: `dependabot/npm_and_yarn/vite-7.1.2`,
    isDraft: false,
    labels: [],
    author: "app/dependabot",
    bot: true,
    body: "Bumps vite from 7.1.1 to 7.1.2.",
    title: "Bump vite from 7.1.1 to 7.1.2",
    ...extra,
  })
  const run = async (
    prs: OpenPR[],
    prView: (n: number) => PRView,
    opts: { adoptions?: Map<number, number> | "error"; created?: number | undefined } = {},
  ) => {
    const labels: { target: string; number: number; add: string[]; remove: string[] }[] = []
    const issues: { title: string; body: string; labels: string[] }[] = []
    const comments: { number: number; body: string }[] = []
    const deps: PipelineDeps = {
      now: () => T0 + 3 * HOUR,
      records: () => [],
      openPRs: () => prs,
      prView: async (n) => prView(n),
      projectReviewConfig: () => config,
      issue: () => undefined,
      label: (target, number, add, remove) => {
        labels.push({ target, number, add, remove })
        return true
      },
      comment: (number, body) => {
        comments.push({ number, body })
        return true
      },
      adoptions: () => opts.adoptions ?? new Map(),
      createIssue: (title, body, l) => {
        issues.push({ title, body, labels: l })
        return "created" in opts ? opts.created : 300
      },
    }
    const lines = await pipelinePass(deps)
    return { labels, issues, comments, lines }
  }
  const green = (n: number) => view(HEAD, [], { number: n, headRefName: "dependabot/npm_and_yarn/vite-7.1.2" })
  const failing = (n: number) => view(HEAD, [], { number: n, headRefName: "dependabot/npm_and_yarn/vite-7.1.2", checks: [{ name: "ci-ok", state: "fail" }, { name: "test", state: "fail" }] })

  it("knows the dependency bots, and only those", () => {
    for (const a of ["app/dependabot", "dependabot[bot]", "dependabot", "app/renovate", "renovate[bot]"]) expect(dependencyBot(a)).toBe(true)
    for (const a of ["app/release-please", "github-actions[bot]", "roborew", "dependabot-fan"]) expect(dependencyBot(a)).toBe(false)
  })

  it("a passing Dependabot PR is labelled like any other and goes on to the Claude review; nothing is taken over", async () => {
    const { labels, issues, comments } = await run([bot(40)], green)
    expect(labels).toEqual([{ target: "pr", number: 40, add: ["status:claude-review"], remove: [] }])
    expect(issues).toEqual([])
    expect(comments).toEqual([])
  })

  it("other bots stay out of the pipeline", async () => {
    const { labels } = await run([bot(41, { author: "app/release-please" })], green)
    expect(labels).toEqual([])
  })

  it("failing checks: opencode takes it over in a slice issue, says so on the PR, and labels it status:changes-requested", async () => {
    const { labels, issues, comments, lines } = await run([bot(42, { labels: ["status:in-review"] })], (n) => ({ ...failing(n), labels: ["status:in-review"] }))
    expect(issues).toHaveLength(1)
    expect(issues[0]!.labels).toEqual(["slice", "status:ready", "dependencies"])
    expect(issues[0]!.title).toBe("Land dependency update #42: Bump vite from 7.1.1 to 7.1.2")
    expect(issues[0]!.body).toContain("git fetch origin dependabot/npm_and_yarn/vite-7.1.2")
    expect(issues[0]!.body).toContain("failing checks: ci-ok, test")
    expect(adoptedPR(issues[0]!.body)).toBe(42)
    expect(comments).toEqual([{ number: 42, body: expect.stringContaining("<!-- oc-adopt v1 issue=300 -->") }])
    expect(labels).toEqual([{ target: "pr", number: 42, add: ["status:changes-requested"], remove: ["status:in-review"] }])
    expect(lines.join("\n")).toContain("opencode takes it over in #300")
  })

  it("Claude asking for changes on a Dependabot PR is taken over too", async () => {
    // The review fixture is for PR 171.
    const changes = (n: number) => view(REVIEWED, [review(0.1)], { number: n, headRefName: "dependabot/x" })
    expect(planPipeline(changes(171), config, T0 + 3 * HOUR)).toMatchObject({ stage: "changes" })
    const { issues } = await run([bot(171, { headRefName: "dependabot/x" })], changes)
    expect(issues).toHaveLength(1)
    expect(issues[0]!.body).toContain("Claude asked for changes")
  })

  it("a PR already taken over is never taken over twice, and keeps status:changes-requested", async () => {
    const posted = { author: "roborew", createdAt: at(1), body: "opencode is taking this update over in #300.\n\n<!-- oc-adopt v1 issue=300 -->" }
    const { labels, issues, comments } = await run(
      [bot(42, { labels: ["status:changes-requested"] })],
      (n) => ({ ...failing(n), labels: ["status:changes-requested"], comments: [posted] }),
      { adoptions: new Map([[42, 300]]) },
    )
    expect(issues).toEqual([])
    expect(comments).toEqual([])
    expect(labels).toEqual([])
  })

  it("a take-over comment that failed is posted on a later tick, without a second issue (CodeRabbit, PR 33)", async () => {
    const { issues, comments } = await run([bot(42, { labels: ["status:changes-requested"] })], (n) => ({ ...failing(n), labels: ["status:changes-requested"] }), { adoptions: new Map([[42, 300]]) })
    expect(issues).toEqual([])
    expect(comments).toEqual([{ number: 42, body: expect.stringContaining("<!-- oc-adopt v1 issue=300 -->") }])
  })

  it("a dependency PR the owner labelled claude:skip is never taken over (CodeRabbit, PR 33)", async () => {
    const { issues, labels } = await run([bot(49, { labels: ["claude:skip"] })], (n) => ({ ...failing(n), labels: ["claude:skip"] }))
    expect(issues).toEqual([])
    expect(labels).toEqual([{ target: "pr", number: 49, add: ["status:in-review"], remove: [] }])
  })

  it("the take-over issue cherry-picks the bot's commits and records the RED first", async () => {
    const { issues } = await run([bot(42)], failing)
    expect(issues[0]!.body).toContain("git cherry-pick $(git merge-base HEAD FETCH_HEAD)..FETCH_HEAD")
    expect(issues[0]!.body).toContain("Run sandbox_test before any fix")
    expect(issues[0]!.body).not.toContain("git merge --no-edit")
  })

  it("a conflict, or a PR still waiting on CI or a reviewer, is not taken over: the bot rebases its own branch", async () => {
    const conflict = (n: number) => view(HEAD, [], { number: n, mergeable: "CONFLICTING" })
    const pending = (n: number) => view(HEAD, [], { number: n, checks: [{ name: "ci-ok", state: "pending" }] })
    for (const pr of [conflict, pending]) expect((await run([bot(44)], pr)).issues).toEqual([])
  })

  it("open review threads once the reviewers are done are taken over", async () => {
    const threads = (n: number) => view(HEAD, [], { number: n, threads: [{ id: "t1", resolved: false, lastBody: "use the new API" }] })
    const { issues } = await run([bot(45)], threads)
    expect(issues[0]!.body).toContain("review threads are open")
  })

  it("a failed issue create posts nothing and is retried next tick; unreadable take-overs fall back to the usual label", async () => {
    const failed = await run([bot(46)], failing, { created: undefined })
    expect(failed.comments).toEqual([])
    expect(failed.labels).toEqual([{ target: "pr", number: 46, add: ["status:in-review"], remove: [] }])
    expect(failed.lines.join("\n")).toContain("retried next tick")
    const unreadable = await run([bot(47)], failing, { adoptions: "error" })
    expect(unreadable.issues).toEqual([])
    expect(unreadable.labels).toEqual([{ target: "pr", number: 47, add: ["status:in-review"], remove: [] }])
  })

  it("needsWork reads the plan", () => {
    const pr = failing(48)
    expect(needsWork(pr, planPipeline(pr, config, T0 + 3 * HOUR))).toBe("failing checks: ci-ok, test")
    const ok = green(48)
    expect(needsWork(ok, planPipeline(ok, config, T0 + 3 * HOUR))).toBeUndefined()
  })
})
