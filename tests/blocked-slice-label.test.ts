import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

// Issues #68, #74, #79 and #108 in a project repo were created with `slice` but neither
// `status:ready` nor `status:blocked`. The slice tick only unblocks issues that carry both
// `slice` and `status:blocked`, so they sat in the backlog after their blockers merged.
describe("slices with open blockers carry status:blocked", () => {
  const read = (p: string) => readFileSync(p, "utf8")

  it("Plan requires status:blocked, not a missing label, for a slice that waits on issues", () => {
    const plan = read("skills/oc/oc-plan-gateway/SKILL.md")
    expect(plan).toContain("must be created `status:blocked`")
    expect(plan).toContain("never with no status label")
    expect(plan).toContain("a held slice with no status label is never started")
    expect(plan).not.toContain("may be labelled `status:blocked` instead")
  })

  it("oc-github asks for exactly one status label on every slice", () => {
    const github = read("skills/oc/oc-github/SKILL.md")
    expect(github).toContain("exactly one status label")
    expect(github).toContain("`status:blocked` when the slice has an open blocker")
  })

  it("the slice template tells the author to label a blocked slice", () => {
    const slice = read("skills/oc/oc-github/templates/slice.md")
    expect(slice).toContain("A slice with any open blocker is labelled status:blocked")
  })
})
