import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

// ADR 0029: Plan holds a new slice that changes the same files as in-flight work from another epic.
const read = (path: string) => readFileSync(path, "utf8")

describe("Plan checks new slices against in-flight work (ADR 0029)", () => {
  const plan = read("skills/oc/oc-plan-gateway/SKILL.md")

  it("the gateway reads in-flight issues and PRs over REST before showing the breakdown", () => {
    expect(plan).toContain("### Check new slices against in-flight work")
    expect(plan.indexOf("### Check new slices against in-flight work")).toBeLessThan(
      plan.indexOf("1. Show the numbered breakdown"),
    )
    expect(plan).toContain("`status:ready`, `status:in-progress` or `status:in-review`")
    expect(plan).toContain("open non-draft PRs not opened by Dependabot")
    expect(plan).toContain("pulls/<n>/files?per_page=100\" --paginate")
    expect(plan).toContain("Never use GraphQL")
    expect(plan).toContain("If there is no in-flight work, skip this check")
  })

  it("counts real overlaps but not lockfiles, manifests or docs", () => {
    expect(plan).toContain("the same source file (not merely the same directory)")
    expect(plan).toContain("both changing a contract (the generated API client or OpenAPI)")
    expect(plan).toContain("Lockfiles and manifests alone")
    expect(plan).toContain("nor are docs-only files")
  })

  it("holds the slice through Blocked by, names the issue, and shows each overlap", () => {
    expect(plan).toContain("add a bare `- #N` to the draft slice's \"Blocked by\"")
    expect(plan).not.toContain("add `- #N — <title>`")
    expect(plan).toContain("name the issue, not the PR")
    expect(plan).toContain("`Overlap: slice <n> ↔ #N (<files>) — held until #N merges`")
    expect(plan).toContain("safe to run in parallel, drop that blocker")
    expect(plan).toContain("existing slices are never re-checked or re-labelled")
  })

  it("the slice template and decision record mention it", () => {
    expect(read("skills/oc/oc-github/templates/slice.md")).toContain("in-flight work from another epic")
    expect(read("docs/adr/0029-plan-holds-slices-that-overlap-in-flight-work.md")).toContain("# 0029")
    expect(read("docs/plan/decisions.md")).toContain("| D42 |")
  })
})
