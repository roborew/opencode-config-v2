import { describe, expect, it } from "vitest"
import { closeDeliveredSlice, epicOf, mergedButOpen, type GhRun } from "../../plugins/oc-worktree/closure"

type Issue = { state: string; labels: string[]; body: string }

function fakeGh(issues: Record<number, Issue>, subs: Record<number, { number: number; state: string }[] | "error"> = {}, failClose = new Set<number>(), failEdit = false) {
  const calls: string[] = []
  const run: GhRun = (args) => {
    calls.push(args)
    let m = args.match(/^issue view (\d+)/)
    if (m) {
      const i = issues[Number(m[1])]
      return i ? { code: 0, out: JSON.stringify({ state: i.state, labels: i.labels.map((name) => ({ name })), body: i.body }) } : { code: 1, out: "not found" }
    }
    m = args.match(/^issue close (\d+)/)
    if (m) {
      if (failClose.has(Number(m[1]))) return { code: 1, out: "HTTP 502" }
      issues[Number(m[1])].state = "CLOSED"
      return { code: 0, out: "" }
    }
    if (failEdit && args.startsWith("issue edit")) return { code: 1, out: "HTTP 502" }
    m = args.match(/issues\/(\d+)\/sub_issues/)
    if (m) {
      const s = subs[Number(m[1])]
      return s === "error" || !s ? { code: 1, out: "error" } : { code: 0, out: JSON.stringify(s) }
    }
    return { code: 0, out: "" }
  }
  return { run, calls }
}

const SLUG = { owner: "RoborewDev", name: "fatebox" }

describe("closeDeliveredSlice (ADR 0038)", () => {
  it("reads the epic the way slice_start does, and from the template's Parent epic heading", () => {
    expect(epicOf("Part of #198\n\n## What to build")).toBe(198)
    expect(epicOf("## Parent epic\n\n#57\n\n## What to build")).toBe(57)
    expect(epicOf("no parent")).toBeUndefined()
  })

  it("closes a merged slice left open for QA, clears its stage labels, and keeps an epic with open slices", () => {
    const gh = fakeGh(
      { 199: { state: "OPEN", labels: ["slice", "status:in-review", "priority:high"], body: "Part of #198" }, 198: { state: "OPEN", labels: ["epic"], body: "" } },
      { 198: [{ number: 199, state: "open" }, { number: 201, state: "open" }] },
    )
    const result = closeDeliveredSlice(gh.run, SLUG, 199, 215)
    expect(result).toEqual({ ok: true, summary: "issue #199 closed" })
    expect(gh.calls.some((c) => c.startsWith("issue close 199") && c.includes("Delivered in #215") && c.includes("Trello QA card"))).toBe(true)
    expect(gh.calls).toContain("issue edit 199 --remove-label 'status:in-review'")
    expect(gh.calls.some((c) => c.startsWith("issue close 198"))).toBe(false)
  })

  it("closes the epic once its last slice is closed", () => {
    const gh = fakeGh(
      { 280: { state: "CLOSED", labels: ["slice"], body: "Part of #221" }, 221: { state: "OPEN", labels: ["epic"], body: "" } },
      { 221: [{ number: 279, state: "closed" }, { number: 280, state: "closed" }] },
    )
    expect(closeDeliveredSlice(gh.run, SLUG, 280, 330)).toEqual({ ok: true, summary: "issue #280 already closed; epic #221 closed" })
  })

  it("leaves the epic open when its sub-issues cannot be read", () => {
    const gh = fakeGh({ 5: { state: "OPEN", labels: ["slice"], body: "Part of #4" }, 4: { state: "OPEN", labels: ["epic"], body: "" } }, { 4: "error" })
    expect(closeDeliveredSlice(gh.run, SLUG, 5, 6)).toEqual({ ok: true, summary: "issue #5 closed; epic #4 left open (sub-issues unreadable)" })
  })

  it("never closes a parent that is not an epic", () => {
    const gh = fakeGh({ 5: { state: "OPEN", labels: ["slice"], body: "Part of #4" }, 4: { state: "OPEN", labels: ["prd"], body: "" } }, { 4: [] })
    closeDeliveredSlice(gh.run, SLUG, 5, 6)
    expect(gh.calls.some((c) => c.startsWith("issue close 4"))).toBe(false)
  })

  it("reports a failed close so the tick retries it", () => {
    const gh = fakeGh({ 5: { state: "OPEN", labels: ["slice"], body: "" } }, {}, new Set([5]))
    const result = closeDeliveredSlice(gh.run, SLUG, 5, 6)
    expect(result.ok).toBe(false)
  })

  it("reports ok:false when a step after closing fails, so the tick retries it", () => {
    const labels = fakeGh({ 5: { state: "OPEN", labels: ["slice", "status:in-review"], body: "" } }, {}, new Set(), true)
    expect(closeDeliveredSlice(labels.run, SLUG, 5, 6).ok).toBe(false)
    const epicRead = fakeGh({ 5: { state: "CLOSED", labels: ["slice"], body: "Part of #4" } })
    expect(closeDeliveredSlice(epicRead.run, SLUG, 5, 6)).toEqual({ ok: false, why: "issue #5 already closed; could not read epic #4" })
    const epicClose = fakeGh({ 5: { state: "CLOSED", labels: ["slice"], body: "Part of #4" }, 4: { state: "OPEN", labels: ["epic"], body: "" } }, { 4: [] }, new Set([4]))
    expect(closeDeliveredSlice(epicClose.run, SLUG, 5, 6)).toEqual({ ok: false, why: "issue #5 already closed; could not close epic #4" })
  })
})

describe("mergedButOpen (ADR 0040)", () => {
  const pr = (number: number, headRefName: string, mergedAt?: string, state = mergedAt ? "MERGED" : "CLOSED") => ({ number, headRefName, state, mergedAt })
  it("finds an open slice whose PR merged and that no record will close", () => {
    const prs = [pr(20, "slice/10-a", "2026-12-20T10:00:00Z"), pr(21, "slice/10-a-2", "2026-12-21T10:00:00Z"), pr(22, "slice/11-b", "2026-12-21T10:00:00Z")]
    expect(mergedButOpen({ openSlices: [10, 11], records: [{ issue: 11 }], prs })).toEqual([{ issue: 10, pr: 21, mergedAt: "2026-12-21T10:00:00Z" }])
  })
  it("leaves one with another PR open, an unmerged PR, or only a similar branch", () => {
    const prs = [pr(20, "slice/10-a", "2026-12-20T10:00:00Z"), pr(21, "slice/10-b", undefined, "OPEN"), pr(22, "slice/11-b"), pr(23, "slice/123-c", "2026-12-20T10:00:00Z")]
    expect(mergedButOpen({ openSlices: [10, 11, 12], records: [], prs })).toEqual([])
    const successor = [pr(20, "slice/10-a", "2026-12-20T10:00:00Z"), { ...pr(24, "fix/rest", undefined, "OPEN"), body: "Closes #10" }]
    expect(mergedButOpen({ openSlices: [10], records: [], prs: successor })).toEqual([])
  })
})
