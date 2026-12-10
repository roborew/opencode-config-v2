import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

// PR #190 (slice #167) reached 53 files. Slice size comes from Addy's
// planning-and-task-breakdown; the OC output conventions must not drop it.
describe("slice size", () => {
  const read = (p: string) => readFileSync(p, "utf8")
  const plan = read("skills/oc/oc-plan-gateway/SKILL.md")
  const github = read("skills/oc/oc-github/SKILL.md")
  const line = "Production: N lines / M files · Tests: N lines · Generated: N lines"

  it("Plan keeps Addy's task sizing for every slice", () => {
    for (const phrase of ["This replaces only where the tasks are recorded", "Task Sizing Guidelines", "a slice targets about **12 files**", "never exceeds **20 files**", "counts as one file", "**Files likely touched**", "**Estimated scope**", "not part of the digest"]) {
      expect(plan).toContain(phrase)
    }
  })

  it("the slice issue carries the estimate and the PR the measured size", () => {
    const slice = read("skills/oc/oc-github/templates/slice.md")
    expect(slice).toContain("## Files likely touched")
    expect(slice).toContain("## Estimated scope")
    expect(read("skills/oc/oc-github/templates/pr.md")).toContain(line)
    expect(github).toContain("origin/main...HEAD")
  })
})
