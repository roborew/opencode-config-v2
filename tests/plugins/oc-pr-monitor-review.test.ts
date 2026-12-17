import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { parseReviewConfig } from "../../plugins/oc-pr-monitor/config"
import {
  claudeGate,
  claudeWakeText,
  parseClaudeComment,
  parsePRGraphql,
  readyComment,
  threadGate,
  limitMinutes,
  type ClaudeDecision,
  type ClaudeReview,
  type PRComment,
  type PRSnapshot,
} from "../../plugins/oc-pr-monitor/lib"

const HEAD = "4d8edcc4b27be11e85d077fc61f232046babf1db"
const FIXED = "9f1e2ab000000000000000000000000000000000"
const T0 = Date.parse("2026-12-05T10:00:00Z")
const HOUR = 3_600_000
const at = (hours: number) => new Date(T0 + hours * HOUR).toISOString()

const frontMatter = (body: string) => `\napps:\n  app: { kind: fullstack }\n${body}\n`
const fullConfig = `review:
  reviewers:
    coderabbit:
      kind: threads                     # findings arrive as review threads
      authors: ["coderabbitai[bot]"]    # a PR review by one of these counts as "reviewed"
      request: "@coderabbitai review"   # optional: only the shared queue posts it
      timeout_hours: 1                  # carry on without it after this
    claude:
      kind: claude-contract             # findings arrive as a v1 contract comment
      authors: [owner-login]                # GitHub logins whose v1 comments are trusted
      timeout_hours: 3`

const item = (id: string, severity: string, extra: Record<string, unknown> = {}) => ({
  id,
  severity,
  category: "test",
  file: "apps/api/tests/test_entitlements.py",
  line: null,
  title: `Title ${id}`,
  problem: `Problem ${id}`,
  fix: `Fix ${id}`,
  done_when: `Done ${id}`,
  ...extra,
})

const body = (json: unknown, marker: string) =>
  `### heading\n\n<details><summary>Machine-readable</summary>\n\n\`\`\`json\n${JSON.stringify(json, null, 2)}\n\`\`\`\n</details>\n\n<!-- ${marker} -->`

const reviewJson = (verdict = "changes-needed", items = [item("C1", "required")]) => ({
  schema: "claude-review/v1",
  kind: "review",
  repo: "example/app",
  pr: 12,
  reviewed_sha: HEAD,
  score: 78,
  verdict,
  items,
})
const reviewComment = (hours = 1, verdict?: string, items?: any[], author = "owner-login"): PRComment => ({
  author,
  createdAt: at(hours),
  body: body(reviewJson(verdict, items), `claude-review v1 kind=review sha=${HEAD}`),
})
const responseComment = (hours = 2, author = "owner-login"): PRComment => ({
  author,
  createdAt: at(hours),
  body: body(
    {
      schema: "claude-review/v1",
      kind: "response",
      review_sha: HEAD,
      head_sha: FIXED,
      items: [{ id: "C1", status: "fixed", commits: ["9f1e2ab"], note: "covered" }],
    },
    `claude-review v1 kind=response review_sha=${HEAD} head=${FIXED}`,
  ),
})
const verifyComment = (hours = 3, result = "all-verified", checks = ["verified"]): PRComment => ({
  author: "owner-login",
  createdAt: at(hours),
  body: body(
    {
      schema: "claude-review/v1",
      kind: "verify",
      review_sha: HEAD,
      verified_sha: FIXED,
      result,
      items: checks.map((check, i) => ({ id: `C${i + 1}`, check, note: "n" })),
    },
    `claude-review v1 kind=verify review_sha=${HEAD} sha=${FIXED}`,
  ),
})

const snap = (extra: Partial<PRSnapshot> = {}): PRSnapshot => ({
  threads: [],
  checks: [{ name: "ci-ok", state: "pass" }],
  state: "OPEN",
  createdAt: at(0),
  comments: [],
  labels: [],
  labelEvents: [],
  reviews: [],
  ...extra,
})

const claude = parseReviewConfig(frontMatter(fullConfig)).claude!

describe("review config", () => {
  it("is empty with no review block or an empty one", () => {
    for (const text of ["", frontMatter(""), frontMatter("review:"), frontMatter("review: {}"), frontMatter("review:\n  reviewers: {}"), frontMatter("# review:\n#   reviewers:")]) {
      expect(parseReviewConfig(text)).toEqual({ threads: [], claude: undefined, errors: [] })
    }
  })

  it("reads the documented block, including comments and defaults", () => {
    const config = parseReviewConfig(frontMatter(fullConfig))
    expect(config.errors).toEqual([])
    expect(config.threads).toEqual([
      { name: "coderabbit", kind: "threads", authors: ["coderabbitai[bot]"], request: "@coderabbitai review", timeoutHours: 1, queueAskTimeoutMinutes: 15 },
    ])
    expect(config.claude).toEqual({ name: "claude", kind: "claude-contract", authors: ["owner-login"], timeoutHours: 3 })
  })

  it("applies plugin-option defaults and accepts flow and block-list forms", () => {
    const config = parseReviewConfig(
      frontMatter('review:\n  reviewers:\n    kilo: { kind: threads, authors: ["kilo-code[bot]"] }\n    claude:\n      kind: claude-contract\n      authors:\n        - owner-login\ntest_globs: ["tests/**"]'),
      { threadsTimeoutHours: 2, claudeTimeoutHours: 6 },
    )
    expect(config.errors).toEqual([])
    expect(config.threads[0]).toMatchObject({ timeoutHours: 2 })
    expect(config.claude).toMatchObject({ authors: ["owner-login"], timeoutHours: 6 })
  })

  it("accepts a flow map wrapped over several lines, as formatters write it", () => {
    const config = parseReviewConfig(
      frontMatter('review:\n  reviewers:\n    coderabbit:\n      {\n        kind: threads,\n        authors: ["coderabbitai[bot]"],\n        request: "@coderabbitai review",\n      }\n    claude: { kind: claude-contract,\n      authors: [owner-login] }'),
    )
    expect(config.errors).toEqual([])
    expect(config.threads[0]).toMatchObject({ name: "coderabbit", request: "@coderabbitai review" })
    expect(config.claude).toMatchObject({ authors: ["owner-login"] })
  })

  it("does not silently drop compact flow entries", () => {
    const config = parseReviewConfig('review: {"reviewers":{"bot":{"kind":"threads","authors":["a"]}}}')
    expect(config.errors).toEqual([])
    expect(config.threads.map((r) => r.name)).toEqual(["bot"])
    for (const broken of ['review:\n  reviewers:{bot: {}}', "review: { reviewers }"]) {
      expect(parseReviewConfig(broken).errors.length).toBeGreaterThan(0)
    }
  })

  it("keeps a reviewer named __proto__", () => {
    const config = parseReviewConfig("review:\n  reviewers:\n    __proto__: { kind: threads, authors: [a] }")
    expect(config.threads.map((r) => r.name)).toEqual(["__proto__"])
  })

  it.each([
    ["a map as an author", "    bot: { kind: threads, authors: [{}] }"],
    ["an empty author", '    bot: { kind: threads, authors: [a, ""] }'],
    ["unknown kind", "    bot: { kind: checks, authors: [a] }"],
    ["empty authors", "    bot: { kind: threads, authors: [] }"],
    ["missing authors", "    bot: { kind: threads }"],
    ["non-positive timeout", "    bot: { kind: threads, authors: [a], timeout_hours: 0 }"],
    ["non-numeric timeout", "    bot: { kind: claude-contract, authors: [a], timeout_hours: soon }"],
    ["non-positive queue ask timeout", "    bot: { kind: threads, authors: [a], queue_ask_timeout_minutes: -1 }"],
    ["two claude reviewers", "    a: { kind: claude-contract, authors: [a] }\n    b: { kind: claude-contract, authors: [b] }"],
    ["unsafe reviewer name", '    "bo$(t)": { kind: threads, authors: [a] }'],
  ])("treats %s as no gates and reports it", (_label, reviewers) => {
    const config = parseReviewConfig(frontMatter(`review:\n  reviewers:\n${reviewers}\n    fine: { kind: threads, authors: [ok] }`))
    expect(config.errors.length).toBeGreaterThan(0)
    expect(config.threads).toEqual([])
    expect(config.claude).toBeUndefined()
  })

  it("reports the retired review.required shape", () => {
    const config = parseReviewConfig(frontMatter('review:\n  required:\n    coderabbit: "CodeRabbit"'))
    expect(config.errors.join()).toContain("review.reviewers")
  })
})

describe("GraphQL fields", () => {
  it("normalises bot logins and reads reviews, comments and labels", () => {
    const parsed = parsePRGraphql({
      data: {
        repository: {
          pullRequest: {
            state: "OPEN",
            createdAt: at(0),
            reviews: { nodes: [{ state: "COMMENTED", author: { __typename: "Bot", login: "coderabbitai" } }] },
            comments: { nodes: [{ createdAt: at(1), body: "hi", author: { __typename: "User", login: "owner-login" } }] },
            labels: { nodes: [{ name: "claude:skip" }] },
            labelEvents: { nodes: [{ createdAt: at(2), label: { name: "claude:skip" } }] },
          },
        },
      },
    })
    expect(parsed.reviews).toEqual([{ author: "coderabbitai[bot]", state: "COMMENTED" }])
    expect(parsed.comments).toEqual([{ author: "owner-login", createdAt: at(1), body: "hi" }])
    expect(parsed.labels).toEqual(["claude:skip"])
    expect(parsed.labelEvents).toEqual([{ name: "claude:skip", createdAt: at(2) }])
    expect(parsed.createdAt).toBe(at(0))
  })
})

describe("thread-reviewer gate", () => {
  const reviewers = parseReviewConfig(frontMatter(fullConfig)).threads
  const run = (snapshot: PRSnapshot, minutes: number, reviewed: string[] = []) =>
    threadGate(snapshot, reviewers, T0 + minutes * 60_000, T0, reviewed)

  it("waits until a PR review from an allowed author exists", () => {
    expect(run(snap(), 1)).toMatchObject({ waiting: ["coderabbit"], reviewed: [], owed: [] })
    expect(run(snap({ reviews: [{ author: "coderabbitai[bot]", state: "CHANGES_REQUESTED" }] }), 1)).toMatchObject({ waiting: [], reviewed: ["coderabbit"] })
    expect(run(snap({ reviews: [{ author: "someone", state: "APPROVED" }] }), 1).waiting).toEqual(["coderabbit"])
  })

  it("does not count issue comments, a skipped check run or a pending review", () => {
    const snapshot = snap({
      comments: [{ author: "coderabbitai[bot]", createdAt: at(0), body: "Review skipped" }],
      checks: [{ name: "ci-ok", state: "pass" }, { name: "CodeRabbit", state: "skipping" }],
      reviews: [{ author: "coderabbitai[bot]", state: "PENDING" }],
    })
    expect(run(snapshot, 1).waiting).toEqual(["coderabbit"])
  })

  it("never asks: nothing is owed to the queue before the timeout", () => {
    expect(run(snap(), 15)).toMatchObject({ waiting: ["coderabbit"], owed: [] })
  })

  it("owes the queue a review when nothing at all arrived within the timeout, and holds the PR", () => {
    const gate = run(snap(), 61)
    expect(gate).toMatchObject({ waiting: ["coderabbit"], owed: [{ name: "coderabbit", why: "missing" }], notes: [] })
  })

  it("gives up at the timeout when CodeRabbit posted something but no review", () => {
    const gate = run(snap({ comments: [{ author: "coderabbitai[bot]", createdAt: at(0.1), body: "Review skipped" }] }), 61)
    expect(gate).toMatchObject({ waiting: [], owed: [], notes: ["coderabbit did not review within 1 h"] })
  })

  it("times a missing review from the head's last move, after an earlier review", () => {
    const reviews = [{ author: "coderabbitai[bot]", state: "COMMENTED", submittedAt: at(0.2) }]
    const moved = T0 + 2 * HOUR
    const gate = (minutes: number) => threadGate(snap({ reviews }), reviewers, T0 + minutes * 60_000, T0, [], moved)
    expect(gate(150)).toMatchObject({ waiting: [], reviewed: ["coderabbit"] })
    expect(gate(181)).toMatchObject({ waiting: ["coderabbit"], owed: [{ name: "coderabbit", why: "missing" }] })
  })

  it("holds a PR carrying coderabbit:queued until a review lands after the label", () => {
    const labelled = { labels: ["coderabbit:queued"], labelEvents: [{ name: "coderabbit:queued", createdAt: at(1) }] }
    const old = [{ author: "coderabbitai[bot]", state: "COMMENTED", submittedAt: at(0.2) }]
    expect(run(snap({ ...labelled, reviews: old }), 70)).toMatchObject({ waiting: ["coderabbit"], queued: ["coderabbit"] })
    const fresh = [...old, { author: "coderabbitai[bot]", state: "COMMENTED", submittedAt: at(1.5) }]
    expect(run(snap({ ...labelled, reviews: fresh }), 100)).toMatchObject({ waiting: [], reviewed: ["coderabbit"] })
  })

  it("remembers a review that has dropped out of the fetched window", () => {
    expect(run(snap(), 90, ["coderabbit"])).toMatchObject({ waiting: [], notes: [] })
  })
})

describe("a rate-limited thread reviewer (ADR 0023)", () => {
  const reviewers = parseReviewConfig(frontMatter(fullConfig)).threads
  const run = (snapshot: PRSnapshot, minutes: number, reviewed: string[] = []) =>
    threadGate(snapshot, reviewers, T0 + minutes * 60_000, T0, reviewed)
  const min = (m: number) => new Date(T0 + m * 60_000).toISOString()
  // opencode-config-v2 #31, 22:49: CodeRabbit edited its summary in place.
  const limited = (editedAt: number, wait = "20 minutes") => ({
    author: "coderabbitai[bot]",
    createdAt: min(0),
    updatedAt: min(editedAt),
    body: `<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\n> ## Review limit reached\n> **Next included review available in ${wait}.**`,
  })
  const asked = (minute: number) => ({ author: "roborew", createdAt: min(minute), body: "@coderabbitai review" })

  it("reads the wait from the notice", () => {
    expect(limitMinutes("Next included review available in 20 minutes.")).toBe(20)
    expect(limitMinutes("available in 1 hour and 5 minutes")).toBe(65)
    expect(limitMinutes("available in 2 hours")).toBe(120)
    expect(limitMinutes("no time given")).toBeUndefined()
  })

  it("holds the PR for the queue instead of giving up at the usual timeout", () => {
    const gate = run(snap({ comments: [asked(15), limited(16, "90 minutes")] }), 70)
    expect(gate).toMatchObject({ waiting: ["coderabbit"], owed: [{ name: "coderabbit", why: "limited" }], notes: [] })
    expect(gate.limited).toEqual([{ name: "coderabbit", until: T0 + 106 * 60_000 }])
  })

  it("a review after the notice ends the wait", () => {
    const reviews = [{ author: "coderabbitai[bot]", state: "COMMENTED", submittedAt: min(40) }]
    expect(run(snap({ comments: [limited(16)], reviews }), 41)).toMatchObject({ waiting: [], reviewed: ["coderabbit"], limited: [] })
  })

  it("a notice after an earlier review means the new commits wait for CodeRabbit", () => {
    const reviews = [{ author: "coderabbitai[bot]", state: "COMMENTED", submittedAt: min(10) }]
    expect(run(snap({ comments: [limited(100)], reviews }), 105, ["coderabbit"])).toMatchObject({ waiting: ["coderabbit"], reviewed: [] })
  })

  it("never gives up on a queued reviewer (no rate_limit_max_hours, no lift timeout)", () => {
    expect(run(snap({ comments: [limited(300, "90 minutes")] }), 2000)).toMatchObject({ waiting: ["coderabbit"], notes: [] })
    expect(run(snap({ comments: [limited(16)] }), 97)).toMatchObject({ waiting: ["coderabbit"], notes: [] })
  })

  it("a reviewer outside the queue (no request) is still given up on after its limit lifts", () => {
    const kilo = parseReviewConfig(frontMatter("review:\n  reviewers:\n    kilo: { kind: threads, authors: [\"coderabbitai[bot]\"] }")).threads
    expect(threadGate(snap({ comments: [limited(16)] }), kilo, T0 + 97 * 60_000, T0).notes).toEqual(["kilo did not review within 1 h of its rate limit lifting"])
  })
})

describe("contract comments", () => {
  const authors = ["owner-login"]

  it("parses a valid review, response and verify", () => {
    expect(parseClaudeComment(reviewComment(), authors, 12)).toMatchObject({ kind: "review", reviewSha: HEAD, verdict: "changes-needed" })
    expect(parseClaudeComment(responseComment(), authors, 12)).toMatchObject({ kind: "response", reviewSha: HEAD })
    expect(parseClaudeComment(verifyComment(), authors, 12)).toMatchObject({ kind: "verify", reviewSha: HEAD, result: "all-verified" })
  })

  it("accepts CRLF bodies", () => {
    const c = reviewComment()
    expect(parseClaudeComment({ ...c, body: c.body.replace(/\n/g, "\r\n") }, authors, 12)).toMatchObject({ kind: "review" })
  })

  it("ignores malformed JSON, a missing marker, other authors and the legacy marker", () => {
    const good = reviewComment()
    const marker = `<!-- claude-review v1 kind=review sha=${HEAD} -->`
    expect(parseClaudeComment({ ...good, body: good.body.replace('"schema"', "schema") }, authors, 12)).toMatchObject({ kind: "invalid" })
    expect(parseClaudeComment({ ...good, body: good.body.replace(marker, "") }, authors, 12)).toBeUndefined()
    expect(parseClaudeComment({ ...good, author: "mallory" }, authors, 12)).toBeUndefined()
    expect(parseClaudeComment({ ...good, body: good.body.replace(marker, `<!-- claude-adversarial-review sha=${HEAD} -->`) }, authors, 12)).toBeUndefined()
  })

  it("rejects an all-verified result that has open items", () => {
    expect(parseClaudeComment(verifyComment(3, "all-verified", ["not-addressed"]), authors, 12)).toMatchObject({ kind: "invalid" })
  })

  it.each([
    ["an unknown verdict", reviewJson("maybe")],
    ["clear with required items", reviewJson("clear")],
    ["changes-needed with nothing to change", reviewJson("changes-needed", [item("C1", "fyi")])],
    ["an unknown severity", reviewJson("changes-needed", [item("C1", "blocker")])],
    ["another PR's number", { ...reviewJson(), pr: 99 }],
    ["a sha that differs from the marker", { ...reviewJson(), reviewed_sha: FIXED }],
  ])("rejects a review with %s", (_label, json) => {
    const c: PRComment = { author: "owner-login", createdAt: at(1), body: body(json, `claude-review v1 kind=review sha=${HEAD}`) }
    expect(parseClaudeComment(c, authors, 12)).toMatchObject({ kind: "invalid" })
  })
})

describe("Claude gate table", () => {
  const gate = (snapshot: PRSnapshot, hours: number, memory: Parameters<typeof claudeGate>[0]["memory"] = {}) =>
    claudeGate({ snapshot, reviewer: claude, pr: 12, now: T0 + hours * HOUR, memory })

  it("row 1: claude:skip goes to ready", () => {
    expect(gate(snap({ labels: ["claude:skip"] }), 1)).toEqual({ action: "ready" })
  })

  it("row 2: no v1 review waits for it", () => {
    expect(gate(snap(), 1)).toMatchObject({ action: "wait" })
  })

  it("row 2: claude:rereview newer than the latest review waits", () => {
    const snapshot = snap({
      comments: [reviewComment(1, "clear", [])],
      labels: ["claude:rereview"],
      labelEvents: [{ name: "claude:rereview", createdAt: at(2) }],
    })
    expect(gate(snapshot, 2.1)).toMatchObject({ action: "wait" })
    const reReviewed = { ...snapshot, comments: [...snapshot.comments!, reviewComment(2.5, "clear", [])] }
    expect(gate(reReviewed, 2.6)).toMatchObject({ action: "ready" })
  })

  it("row 3: a clear verdict goes to ready", () => {
    expect(gate(snap({ comments: [reviewComment(1, "clear", [item("C1", "human")])] }), 2)).toEqual({ action: "ready" })
  })

  it("row 4: changes-needed with no response wakes the worker once", () => {
    const snapshot = snap({ comments: [reviewComment()] })
    const first = gate(snapshot, 2)
    expect(first).toMatchObject({ action: "wake" })
    if (first.action !== "wake") return
    expect(gate(snapshot, 2, { wokenFor: first.review.key })).toEqual({ action: "hold" })
  })

  it("row 5: a posted response waits for the verification", () => {
    expect(gate(snap({ comments: [reviewComment(), responseComment()] }), 2.5)).toMatchObject({ action: "wait" })
  })

  it("row 6: a verify comment goes to ready and reports the result", () => {
    expect(gate(snap({ comments: [reviewComment(), responseComment(), verifyComment()] }), 4)).toEqual({ action: "ready", note: "Claude verification: all verified" })
    const open = verifyComment(3, "open-items", ["verified", "not-addressed", "decline-disputed"])
    expect(gate(snap({ comments: [reviewComment(), responseComment(), open] }), 4)).toEqual({ action: "ready", note: "Claude verification: 2 items open, see comment" })
  })

  it("row 7: the timeout goes to ready and says so", () => {
    expect(gate(snap(), 3.9, { since: T0 + HOUR })).toMatchObject({ action: "wait" })
    expect(gate(snap(), 4, { since: T0 + HOUR })).toEqual({ action: "ready", note: "Claude review not received within 3 h" })
    expect(gate(snap({ comments: [reviewComment(), responseComment()] }), 6, { since: T0 + 2 * HOUR })).toEqual({ action: "ready", note: "Claude verification not received within 3 h" })
  })

  it("treats an invalid review as no review and lets the timeout apply", () => {
    const bad = snap({ comments: [{ author: "owner-login", createdAt: at(1), body: body({ nope: true }, `claude-review v1 kind=review sha=${HEAD}`) }] })
    expect(gate(bad, 2, { since: T0 + HOUR })).toMatchObject({ action: "wait" })
    expect(gate(bad, 5, { since: T0 + HOUR })).toMatchObject({ action: "ready" })
  })

  it("stays closed after a Claude-backed READY until claude:rereview is added", () => {
    const memory = { closedAt: T0 + 4 * HOUR, note: "Claude verification: all verified" }
    const done = snap({ comments: [reviewComment(1), responseComment(2), verifyComment(3)] })
    expect(gate(done, 6, memory)).toEqual({ action: "ready", note: memory.note })
    const rereview = { ...done, labels: ["claude:rereview"], labelEvents: [{ name: "claude:rereview", createdAt: at(6) }] }
    expect(gate(rereview, 6.1, memory)).toMatchObject({ action: "wait", reopened: true })
  })

  it("a review that arrives after the timeout reopens the stage and wakes the worker (blocshed #161)", () => {
    const memory = { closedAt: T0 + 4 * HOUR, closedHead: HEAD, note: "Claude review not received within 3 h" }
    expect(gate(snap(), 5, memory)).toEqual({ action: "ready", note: memory.note })
    const late = snap({ comments: [reviewComment(5)] })
    expect(gate(late, 6, memory)).toMatchObject({ action: "wake", reopened: true, late: true })
    // Once woken (the tick cleared the close), it holds for the worker's answer.
    const woken = gate(late, 6, memory) as Extract<ClaudeDecision, { action: "wake" }>
    expect(gate(late, 6.2, { wokenFor: woken.key, handoffClearedAt: T0 + 6 * HOUR })).toEqual({ action: "hold" })
  })

  it("a verification that arrives after its timeout is read, not the timeout note", () => {
    const memory = { closedAt: T0 + 6 * HOUR, closedHead: HEAD, note: "Claude verification not received within 3 h" }
    const late = snap({ comments: [reviewComment(1), responseComment(2), verifyComment(7, "open-items", ["not-addressed"])] })
    expect(gate(late, 7.5, memory)).toMatchObject({ action: "ready", reopened: true, late: true, note: "Claude verification: 1 items open, see comment" })
  })

  it("a late verification of an older head leaves the timeout with the owner", () => {
    const memory = { closedAt: T0 + 6 * HOUR, closedHead: "9999999aaaaaaa", note: "Claude verification not received within 3 h" }
    const late = snap({ head: "9999999aaaaaaa", comments: [reviewComment(1), responseComment(2), verifyComment(7)] })
    expect(gate(late, 7.5, memory)).toEqual({ action: "ready", note: memory.note })
  })

  it("a review older than the timeout does not reopen it", () => {
    const memory = { closedAt: T0 + 4 * HOUR, closedHead: HEAD, note: "Claude review not received within 3 h" }
    expect(gate(snap({ comments: [reviewComment(3)] }), 6, memory)).toEqual({ action: "ready", note: memory.note })
  })

  it("ignores a response or verify that predates the current review", () => {
    expect(gate(snap({ comments: [responseComment(1), verifyComment(1.5), reviewComment(2)] }), 3)).toMatchObject({ action: "wake" })
  })
})

describe("response coverage", () => {
  const items = [item("C1", "required"), item("C2", "recommended"), item("C3", "human")]
  const answer = (entries: unknown[]): PRComment => ({
    author: "owner-login",
    createdAt: at(2),
    body: body(
      { schema: "claude-review/v1", kind: "response", review_sha: HEAD, head_sha: FIXED, items: entries },
      `claude-review v1 kind=response review_sha=${HEAD} head=${FIXED}`,
    ),
  })
  const gate = (response: PRComment, memory = {}) =>
    claudeGate({ snapshot: snap({ comments: [reviewComment(1, undefined, items), response] }), reviewer: claude, pr: 12, now: T0 + 3 * HOUR, memory })
  const c1 = { id: "C1", status: "fixed", commits: ["9f1e2ab"] }
  const c2 = { id: "C2", status: "declined", reason: "not worth it" }

  it("waits for verification once every actionable item is answered with evidence", () => {
    expect(gate(answer([c1, c2]))).toMatchObject({ action: "wait", phase: "verify" })
    expect(gate(answer([{ id: "C1", status: "deferred", issue: 140, reason: "r" }, c2]))).toMatchObject({ action: "wait" })
  })

  it.each([
    ["a missing item", [c1]],
    ["fixed without commits", [{ id: "C1", status: "fixed" }, c2]],
    ["a declined required item", [{ id: "C1", status: "declined", reason: "no" }, c2]],
    ["declined without a reason", [c1, { id: "C2", status: "declined" }]],
    ["deferred without an issue", [{ id: "C1", status: "deferred", reason: "r" }, c2]],
  ])("asks the worker once to correct a response with %s", (_label, entries) => {
    const first = gate(answer(entries))
    expect(first).toMatchObject({ action: "wake" })
    if (first.action !== "wake") return
    expect(first.problems?.length).toBeGreaterThan(0)
    expect(gate(answer(entries), { wokenFor: first.key })).toEqual({ action: "hold" })
    expect(claudeWakeText(7, 12, first.review, 2, first.problems)).toContain("--edit-last")
  })

  it("also asks when the response JSON does not parse", () => {
    const good = answer([c1, c2])
    expect(gate({ ...good, body: good.body.replace('"schema"', "schema") })).toMatchObject({ action: "wake" })
  })
})

describe("claudeWakeText", () => {
  const review: ClaudeReview = {
    kind: "review",
    key: "k",
    createdAt: at(1),
    reviewSha: HEAD,
    verdict: "changes-needed",
    items: [
      item("C10", "required"),
      item("C3", "recommended", { line: 12 }),
      item("C4", "human"),
      item("C2", "fyi"),
      item("C1", "required"),
    ] as any,
  }

  it("lists only required and recommended items, in id order", () => {
    const text = claudeWakeText(7, 12, review, 2)
    expect([...text.matchAll(/^(C\d+) \[/gm)].map((m) => m[1])).toEqual(["C1", "C3", "C10"])
    expect(text).not.toContain("Title C4")
    expect(text).not.toContain("Title C2")
    expect(text).toContain("apps/api/tests/test_entitlements.py:12")
    expect(text).not.toContain("second response for the same review_sha")
    expect(text).toContain("claude:rereview")
    for (const field of ["Problem C1", "Fix C1", "Done C1", "round 2", "gh pr comment 12", `review_sha=${HEAD}`, "Never merge", "deferred", "issue"]) {
      expect(text).toContain(field)
    }
  })
})

describe("READY comment", () => {
  it("is unchanged without notes and appends notes", () => {
    expect(readyComment([])).toBe("READY: all review threads resolved and ci-ok green. The user reviews, tests and merges.")
    expect(readyComment(["coderabbit did not review within 1 h", "Claude verification: all verified"])).toBe(
      "READY: all review threads resolved and ci-ok green. coderabbit did not review within 1 h. Claude verification: all verified. The user reviews, tests and merges.",
    )
  })
})

describe("repo-setup, labels, templates and worker skill", () => {
  const setup = readFileSync("skills/oc/repo-setup/SKILL.md", "utf8")

  it("the runbook removes claude:skip before a re-run, and the readiness spec splits by kind", () => {
    expect(readFileSync("docs/runbook.md", "utf8")).toMatch(/remove `claude:skip`/i)
    expect(readFileSync("docs/plan/spec-delivery-readiness.md", "utf8")).toContain("`kind: claude-contract` reviewer")
  })

  it("repo-setup asks which reviewers are used and writes only on approval", () => {
    const section = setup.split("## PR reviewers")[1]?.split("\n## ")[0] ?? ""
    expect(section).toMatch(/ask which PR reviewers/i)
    expect(section).toMatch(/none \(the default\)/i)
    expect(section).toMatch(/only (add|propose).*confirm/i)
    expect(section).toMatch(/approv/i)
    for (const word of ["CodeRabbit", "Kilo", "kilo-code-bot[bot]", "claude-contract", "@coderabbitai review", "login", "status:claude-review", "claude:skip", "claude:rereview", "scheduled task"]) {
      expect(section).toContain(word)
    }
  })

  it("the health check reports review problems", () => {
    const health = setup.split("## Project health check")[1]?.split("\n## ")[0] ?? ""
    for (const word of ["review.reviewers", "unknown `kind`", "authors", "timeout", "label", "last 5 merged PRs"]) {
      expect(health).toContain(word)
    }
    expect(readFileSync("skills/oc/oc-plan-gateway/SKILL.md", "utf8")).toContain("review.reviewers")
  })

  it("ships the labels", () => {
    const labels = JSON.parse(readFileSync("skills/oc/oc-github/templates/labels.json", "utf8"))
    for (const name of ["status:claude-review", "claude:skip", "claude:rereview"]) expect(labels[name]).toBeTruthy()
  })

  it("ships the template example commented out, and it parses when uncommented", () => {
    const template = readFileSync("templates/repo/AGENTS.md", "utf8")
    const front = template.slice(3, template.indexOf("\n---", 3))
    expect(parseReviewConfig(front)).toEqual({ threads: [], claude: undefined, errors: [] })
    expect(front).not.toContain("required:")
    const example = front.slice(front.indexOf("# review:")).split("\n").filter((l) => l.startsWith("#")).map((l) => l.slice(2)).join("\n")
    const config = parseReviewConfig(example)
    expect(config.errors).toEqual([])
    expect(config.threads.map((r) => [r.name, r.authors])).toEqual([
      ["coderabbit", ["coderabbitai[bot]"]],
      ["kilo", ["kilo-code-bot[bot]"]],
    ])
    expect(config.claude).toBeDefined()
  })

  it("the worker skill documents the response format from the contract", () => {
    const skill = readFileSync("skills/oc/oc-pr-monitor/SKILL.md", "utf8")
    for (const word of ["claude-review v1 kind=response", '"schema": "claude-review/v1"', "docs/plan/claude-review-contract.md", "claude:rereview", "status:claude-review"]) {
      expect(skill).toContain(word)
    }
  })
})
