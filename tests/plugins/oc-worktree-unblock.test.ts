import { describe, expect, it } from "vitest"
import { NATIVE_PAGE_SIZE, parseBlockedBySection, planUnblocks, readNativeBlockers, type IssueInfo, type NativeBlocker } from "../../plugins/oc-worktree/lib"

const issue = (number: number, body: string, labels: string[] = ["slice", "status:blocked"]): IssueInfo => ({ number, title: `Issue ${number}`, labels, state: "OPEN", body })
const section = (...lines: string[]) => `## What to build\n\nThings.\n\n## Blocked by\n\n${lines.join("\n")}\n\n## Deferred requirements\n\nnone\n`

const plan = (issues: IssueInfo[], opts: { states?: Record<number, string>; native?: Record<number, NativeBlocker[] | "error">; records?: number[]; branches?: string[] } = {}) =>
  planUnblocks({
    issues,
    records: (opts.records ?? []).map((issue) => ({ issue })),
    prBranches: opts.branches ?? [],
    itemState: (n) => opts.states?.[n],
    native: (n) => opts.native?.[n] ?? [],
  })

describe("parseBlockedBySection", () => {
  it("reads list entries, titles after the reference, none and template comments", () => {
    expect(parseBlockedBySection(section("- #117 — Auth flow", "- #118"))).toEqual({ found: true, numbers: [117, 118], gates: [] })
    expect(parseBlockedBySection(section("none"))).toEqual({ found: true, numbers: [], gates: [] })
    expect(parseBlockedBySection(section("<!-- none, or the slice issue numbers -->", "- #9"))).toEqual({ found: true, numbers: [9], gates: [] })
    expect(parseBlockedBySection("## What\n\nx\n")).toEqual({ found: false, numbers: [], gates: [] })
  })

  it("treats free text and other repositories as gates", () => {
    expect(parseBlockedBySection(section("- External: payment provider sign-off")).gates).toEqual(["External: payment provider sign-off"])
    expect(parseBlockedBySection(section("- 30 days after launch")).gates).toHaveLength(1)
    expect(parseBlockedBySection(section("- acme/other#5")).gates).toHaveLength(1)
  })

  it("records every reference in an entry and keeps gate text after one", () => {
    expect(parseBlockedBySection(section("- #117 and #156"))).toEqual({ found: true, numbers: [117, 156], gates: [] })
    expect(parseBlockedBySection(section("- #123 — external sign-off required")).gates).toEqual(["#123 — external sign-off required"])
    expect(parseBlockedBySection(section("- #123 waits for the vendor")).gates).toHaveLength(1)
    expect(parseBlockedBySection(section("- see #123")).gates).toHaveLength(1)
  })

  it("keeps a gate written on the heading line", () => {
    const body = "## Blocked by: External: legal approval\n\n- #117\n"
    expect(parseBlockedBySection(body)).toEqual({ found: true, numbers: [117], gates: ["External: legal approval"] })
    expect(parseBlockedBySection("## Blocked by #117\n")).toEqual({ found: true, numbers: [117], gates: [] })
    expect(planUnblocks({ issues: [issue(9, body)], records: [], prBranches: [], itemState: () => "CLOSED", native: () => [] }).flip).toEqual([])
  })

  it("reads the inline form", () => {
    expect(parseBlockedBySection("Blocked by #7 and #8.")).toEqual({ found: true, numbers: [7, 8], gates: [] })
    expect(parseBlockedBySection("Blocked by the production release").gates).toHaveLength(1)
  })
})

describe("planUnblocks", () => {
  it("flips when every blocker is closed or merged", () => {
    const { flip } = plan([issue(164, section("- #117")), issue(165, section("- #117", "- #172"))], { states: { 117: "CLOSED", 172: "MERGED" } })
    expect(flip).toEqual([{ issue: 164, blockers: [117] }, { issue: 165, blockers: [117, 172] }])
  })

  it("keeps when one blocker is still open", () => {
    const r = plan([issue(159, section("- #156", "- #117"))], { states: { 117: "CLOSED", 156: "OPEN" } })
    expect(r.flip).toEqual([])
    expect(r.keep).toEqual([{ issue: 159, why: "blocked by #156" }])
  })

  it("keeps an External: gate even when the numbered blockers are done", () => {
    const r = plan([issue(160, section("- #117", "- External: legal review"))], { states: { 117: "CLOSED" } })
    expect(r.flip).toEqual([])
    expect(r.keep[0].why).toMatch(/^gate not checkable: External: legal review/)
  })

  it("keeps when a blocker PR was closed unmerged, or its state is unknown", () => {
    expect(plan([issue(161, section("- #170"))], { states: { 170: "UNMERGED" } }).keep[0].why).toBe("blocked by #170 (PR closed unmerged)")
    expect(plan([issue(161, section("- #171"))]).keep[0].why).toBe("blocked by #171 (unknown)")
  })

  it("never touches ops:manual, worked-on or non-slice issues", () => {
    const done = { states: { 117: "CLOSED" } }
    expect(plan([issue(1, section("- #117"), ["slice", "status:blocked", "ops:manual"])], done)).toEqual({ flip: [], keep: [] })
    expect(plan([issue(2, section("- #117"))], { ...done, records: [2] })).toEqual({ flip: [], keep: [] })
    expect(plan([issue(3, section("- #117"))], { ...done, branches: ["slice/3-thing"] })).toEqual({ flip: [], keep: [] })
    expect(plan([issue(4, section("- #117"), ["status:blocked"])], done)).toEqual({ flip: [], keep: [] })
  })

  it("keeps and reports a blocked issue with no recorded blocker", () => {
    expect(plan([issue(5, "## What\n\nx\n")]).keep[0].why).toBe("no Blocked by section and no blocked-by relationship")
    expect(plan([issue(6, section("none"))]).keep[0].why).toBe("no blocker issue listed; the reason is elsewhere")
  })

  it("uses GitHub's native blocked-by relationships too", () => {
    const native = { 7: [{ number: 156, sameRepo: true, closed: false }], 8: [{ number: 3, sameRepo: false, closed: true }], 9: "error" as const }
    const r = plan([issue(7, ""), issue(8, ""), issue(9, section("- #117"))], { states: { 156: "MERGED", 117: "CLOSED" }, native })
    expect(r.flip).toEqual([{ issue: 7, blockers: [156] }, { issue: 8, blockers: [] }])
    expect(r.keep).toEqual([{ issue: 9, why: "GitHub blocked-by relationships could not be read" }])
  })
})

describe("readNativeBlockers", () => {
  const repo = "/repos/o/r"
  const item = (n: number, state = "closed", url = "https://api.github.com/repos/o/r") => ({ number: n, state, repository_url: url })
  const pages = (...responses: { code: number; out: string }[]) => {
    const asked: number[] = []
    return { asked, fetch: (page: number) => (asked.push(page), responses[page - 1] ?? { code: 1, out: "no such page" }) }
  }
  const ok = (items: unknown[]) => ({ code: 0, out: JSON.stringify(items) })
  const full = (from: number) => Array.from({ length: NATIVE_PAGE_SIZE }, (_, i) => item(from + i))

  it("reads one short page", () => {
    const p = pages(ok([item(117), item(9, "open", "https://api.github.com/repos/x/y")]))
    expect(readNativeBlockers(p.fetch, repo)).toEqual([
      { number: 117, sameRepo: true, closed: true },
      { number: 9, sameRepo: false, closed: false },
    ])
    expect(p.asked).toEqual([1])
  })

  it("treats a 404 on the first page as no dependency API", () => {
    expect(readNativeBlockers(pages({ code: 1, out: "gh: Not Found (HTTP 404)" }).fetch, repo)).toEqual([])
  })

  it("is an error when a later page fails, even with a 404", () => {
    expect(readNativeBlockers(pages(ok(full(1)), { code: 1, out: "gh: Not Found (HTTP 404)" }).fetch, repo)).toBe("error")
  })

  it("is an error when a later page fails after a page that matched nothing useful", () => {
    // A full first page counts as read even if every blocker on it is closed.
    expect(readNativeBlockers(pages(ok(full(1)), { code: 1, out: "HTTP 502" }).fetch, repo)).toBe("error")
  })

  it("reads every page until a short one", () => {
    const p = pages(ok(full(1)), ok([item(500, "open")]))
    const out = readNativeBlockers(p.fetch, repo)
    expect(out === "error" ? 0 : out.length).toBe(NATIVE_PAGE_SIZE + 1)
    expect(p.asked).toEqual([1, 2])
  })

  it("is an error on other first-page failures and malformed pages", () => {
    expect(readNativeBlockers(pages({ code: 1, out: "HTTP 500" }).fetch, repo)).toBe("error")
    expect(readNativeBlockers(pages({ code: 0, out: "not json" }).fetch, repo)).toBe("error")
    expect(readNativeBlockers(pages({ code: 0, out: "{}" }).fetch, repo)).toBe("error")
    expect(readNativeBlockers(pages(ok([{ number: "x" }])).fetch, repo)).toBe("error")
    expect(readNativeBlockers(pages({ code: 0, out: "" }).fetch, repo)).toBe("error")
    expect(readNativeBlockers(pages(ok(full(1)), { code: 0, out: "  " }).fetch, repo)).toBe("error")
  })
})

describe("gate-like titles", () => {
  it("treats a vendor-confirmation title as a gate", () => {
    const parsed = parseBlockedBySection(section("- #123 — vendor confirmation required"))
    expect(parsed.numbers).toContain(123)
    expect(parsed.gates.length).toBe(1)
  })

  it("keeps a plain title non-gating", () => {
    const parsed = parseBlockedBySection(section("- #123 — Add the export button"))
    expect(parsed.numbers).toEqual([123])
    expect(parsed.gates).toEqual([])
  })
})
