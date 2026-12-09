import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createApprovalHook, handleChatApproval, type Gh } from "../../plugins/oc-plan-approval/index"
import {
  approvalRecord,
  breakdownDigest,
  parseChatApproval,
  parseRequest,
  pendingRequests,
  selectRequest,
  type IssueComment,
} from "../../plugins/oc-plan-approval/lib"

const REPO = "acme/app"
const SPEC_SHA = "a".repeat(40)
const LINES = ["1 | Add login form | - | area:web", "2 | Session API | 1 | area:api"]
const DIGEST = breakdownDigest(LINES)

let nextId = 1
const comment = (issue: number, body: string, at: string): IssueComment => ({
  id: nextId++,
  body,
  created_at: at,
  issue_url: `https://api.github.com/repos/${REPO}/issues/${issue}`,
})
const specRequest = (issue = 5, sha = SPEC_SHA, at = "2026-12-09T10:00:00Z") =>
  comment(issue, `SPEC-APPROVAL-REQUEST: docs/spec/login.md @ ${sha}\n\nPlease review.`, at)
const breakdownRequest = (issue = 6, lines = LINES, digest = DIGEST, at = "2026-12-09T11:00:00Z") =>
  comment(issue, `BREAKDOWN-APPROVAL-REQUEST: ${digest} @ ${SPEC_SHA}\n\n\`\`\`text\n${lines.join("\n")}\n\`\`\``, at)

function fakeGh(comments: IssueComment[], prHead = `open ${SPEC_SHA}`) {
  const posted: { path: string; body: string }[] = []
  const gh: Gh = vi.fn(async (args: string[]) => {
    if (args[0] === "repo") return `${REPO}\n`
    if (args[1] === "user") return "roborew\n"
    if (args[1].startsWith(`repos/${REPO}/issues/comments`)) return JSON.stringify(comments)
    if (args[1].startsWith(`repos/${REPO}/pulls/`)) return `${prHead}\n`
    if (args[1].endsWith("/comments") && args[2] === "-f") {
      posted.push({ path: args[1], body: args[3].slice("body=".length) })
      return "{}"
    }
    throw new Error(`unexpected gh ${args.join(" ")}`)
  })
  return { gh, posted }
}

describe("parseChatApproval", () => {
  it.each([
    ["approve", { gate: null, number: null }],
    ["Approved.", { gate: null, number: null }],
    ["approve PRD", { gate: "breakdown", number: null }],
    ["approve the PR", { gate: "spec", number: null }],
    ["approve spec", { gate: "spec", number: null }],
    ["yes, approve the breakdown!", { gate: "breakdown", number: null }],
    ["approve #12", { gate: null, number: 12 }],
    ["lgtm approve", { gate: null, number: null }],
  ])("accepts %j", (text, expected) => {
    expect(parseChatApproval(text)).toEqual(expected)
  })

  it.each([
    "approve?",
    "approve but rename slice 2",
    "approve if the tests pass",
    "I don't approve",
    "can you approve it",
    "approve spec and breakdown",
    "looks fine",
    "approve #1 #2",
    "approve\nand also do x",
    "",
  ])("rejects %j", (text) => {
    expect(parseChatApproval(text)).toBeNull()
  })
})

describe("requests and pending selection", () => {
  it("parses both request formats", () => {
    expect(parseRequest(specRequest().body)).toEqual({ gate: "spec", subject: "docs/spec/login.md", sha: SPEC_SHA })
    expect(parseRequest(breakdownRequest().body)).toMatchObject({ gate: "breakdown", subject: DIGEST, sha: SPEC_SHA, lines: LINES })
    expect(parseRequest("SPEC-APPROVED: docs/spec/login.md @ " + SPEC_SHA)).toBeNull()
  })

  it("builds records in the lifecycle-policy format", () => {
    expect(approvalRecord({ gate: "breakdown", subject: DIGEST, sha: SPEC_SHA }, "roborew")).toBe(
      `BREAKDOWN-APPROVED: ${DIGEST} @ ${SPEC_SHA} — roborew`,
    )
  })

  it("drops approved and superseded requests", () => {
    const old = specRequest(5, "b".repeat(40), "2026-12-09T09:00:00Z")
    const current = specRequest(5)
    const approvedBreakdown = breakdownRequest(6)
    const approval = comment(6, `BREAKDOWN-APPROVED: ${DIGEST} @ ${SPEC_SHA} — roborew`, "2026-12-09T12:00:00Z")
    const pending = pendingRequests([approval, approvedBreakdown, current, old])
    expect(pending.map((r) => [r.number, r.gate, r.sha])).toEqual([[5, "spec", SPEC_SHA]])
  })

  it("asks the user to name a gate when several are open", () => {
    const pending = pendingRequests([specRequest(5), breakdownRequest(9)])
    expect(selectRequest(pending, { gate: null, number: null })).toMatchObject({ reason: expect.stringContaining("approve #") })
    expect(selectRequest(pending, { gate: "breakdown", number: null })).toMatchObject({ request: { number: 9 } })
    expect(selectRequest(pending, { gate: null, number: 5 })).toMatchObject({ request: { number: 5 } })
  })
})

describe("handleChatApproval", () => {
  it("posts the breakdown record with the user's login", async () => {
    const { gh, posted } = fakeGh([breakdownRequest()])
    const note = await handleChatApproval("approve PRD", "/repo", gh)
    expect(posted).toHaveLength(1)
    expect(posted[0].path).toBe(`repos/${REPO}/issues/6/comments`)
    expect(posted[0].body.split("\n")[0]).toBe(`BREAKDOWN-APPROVED: ${DIGEST} @ ${SPEC_SHA} — roborew`)
    expect(note).toContain("Posted `BREAKDOWN-APPROVED")
    expect(note).toContain("read-back")
  })

  it("posts the spec record only while the PR head matches", async () => {
    const ok = fakeGh([specRequest()])
    expect(await handleChatApproval("approve", "/repo", ok.gh)).toContain("Posted `SPEC-APPROVED: docs/spec/login.md")
    expect(ok.posted).toHaveLength(1)

    const stale = fakeGh([specRequest()], `open ${"c".repeat(40)}`)
    expect(await handleChatApproval("approve", "/repo", stale.gh)).toContain("NOT recorded")
    expect(stale.posted).toHaveLength(0)
  })

  it("refuses a breakdown whose lines do not hash to its digest", async () => {
    const { gh, posted } = fakeGh([breakdownRequest(6, [...LINES, "3 | Sneaky extra | - | area:web"])])
    expect(await handleChatApproval("approve", "/repo", gh)).toContain("do not hash")
    expect(posted).toHaveLength(0)
  })

  it("stays silent when nothing awaits approval or the text is not an approval", async () => {
    const empty = fakeGh([])
    expect(await handleChatApproval("approve", "/repo", empty.gh)).toBeNull()
    const busy = fakeGh([breakdownRequest()])
    expect(await handleChatApproval("approve but split slice 2", "/repo", busy.gh)).toBeNull()
    expect(busy.gh).not.toHaveBeenCalled()
  })

  it("reports a gh failure as not recorded", async () => {
    const gh: Gh = vi.fn(async () => {
      throw new Error("gh: HTTP 401")
    })
    expect(await handleChatApproval("approve", "/repo", gh)).toContain("NOT recorded: gh: HTTP 401")
  })
})

describe("prompt hook provenance", () => {
  let log: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    log = vi.spyOn(console, "log").mockImplementation(() => { })
  })
  afterEach(() => log.mockRestore())

  const hookFor = (session: Record<string, unknown>, gh: Gh) =>
    createApprovalHook(
      { location: { directory: "/fallback" }, session: { get: vi.fn(async () => ({ location: { directory: "/repo" }, ...session })) } },
      gh,
    )

  it("posts from a primary Plan session and tells the agent", async () => {
    const { gh, posted } = fakeGh([breakdownRequest()])
    const event = { sessionID: "s1", prompt: { text: "approve" } }
    await hookFor({ agent: "plan" }, gh)(event)
    expect(posted).toHaveLength(1)
    expect(event.prompt.text).toMatch(/^approve\n\n\[oc-plan-approval\] The user approved in chat/)
  })

  it.each([
    ["a Build session", { agent: "build" }],
    ["a subagent session", { agent: "plan", parentID: "parent" }],
  ])("ignores %s", async (_label, session) => {
    const { gh, posted } = fakeGh([breakdownRequest()])
    const event = { sessionID: "s1", prompt: { text: "approve" } }
    await hookFor(session, gh)(event)
    expect(posted).toHaveLength(0)
    expect(event.prompt.text).toBe("approve")
  })
})

describe("chat approval wiring", async () => {
  const { readFileSync } = await import("node:fs")
  const { parse } = await import("jsonc-parser")
  const { PLAN_APPROVAL_GATES } = await import("../../plugins/shared/lifecycle-policy")
  const config = parse(readFileSync("opencode.jsonc", "utf8"))
  const gateway = readFileSync("skills/oc/oc-plan-gateway/SKILL.md", "utf8")

  it("registers the plugin and denies agent shell commands naming either record", () => {
    expect(config.plugins.map((p: any) => p.package)).toContain("./plugins/oc-plan-approval")
    for (const gate of PLAN_APPROVAL_GATES) {
      expect(config.policies).toContainEqual({ action: "tool.use", resource: `shell:*${gate.keyword}*`, effect: "deny" })
    }
  })

  it("documents parseable request formats and a watcher that does not trip the policy", () => {
    for (const gate of PLAN_APPROVAL_GATES) {
      expect(gate.requestFormat.startsWith(`${gate.requestLabel}: `)).toBe(true)
      expect(parseRequest(gate.requestFormat)).toBeNull() // placeholders, not a real request
    }
    const watcher = gateway.split("## Gate watcher")[1].split("Rules:")[0]
    for (const gate of PLAN_APPROVAL_GATES) expect(watcher).not.toContain(gate.keyword)
    expect(gateway).toContain("## Chat approval")
  })
})
