import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

// PR #190 (slice #167) reached 53 files. Size is decided at planning: every
// slice is t-shirt sized conservatively and only S slices are approved.
describe("slice size", () => {
  const read = (p: string) => readFileSync(p, "utf8")
  const github = read("skills/oc/oc-github/SKILL.md")
  const plan = read("skills/oc/oc-plan-gateway/SKILL.md")
  const line = "Size: S · Production: N lines / M files · Tests: N lines · Generated: N lines"

  it("oc-github defines S/M/L, what counts, and how to measure", () => {
    for (const phrase of ["## Slice size", "**S**: up to about 300 production lines across about 20 production files", "Split it into two S slices", "Split it into several S slices", "count regenerated code in the estimate", "`test_globs`", "origin/main...HEAD", line]) {
      expect(github).toContain(phrase)
    }
  })

  it("Plan only approves S slices and can re-size open ones", () => {
    for (const phrase of ["**Every slice is a small.**", "Only S slices go into the breakdown", "the **size line**", "not part of the digest", "**Re-size open slices**"]) {
      expect(plan).toContain(phrase)
    }
  })

  it("the slice and PR templates carry the size line", () => {
    expect(read("skills/oc/oc-github/templates/slice.md")).toContain("Size: S · Production: ~N lines / M files")
    expect(read("skills/oc/oc-github/templates/pr.md")).toContain(line)
  })
})
