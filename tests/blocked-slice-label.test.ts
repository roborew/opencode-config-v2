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

import { planSliceCreate } from "../plugins/oc-worktree/lib"

describe("planSliceCreate", () => {
  const body = (...lines: string[]) => `## What to build\n\nx\n\n## Blocked by\n\n${lines.join("\n")}\n`
  const states: Record<number, string> = { 1: "CLOSED", 2: "MERGED", 3: "OPEN", 4: "UNMERGED" }
  const plan = (b: string, labels: string[] = []) => planSliceCreate({ body: b, labels, itemState: (n) => states[n] })

  it("ready when none or all blockers are done", () => {
    expect(plan(body("none"), ["area:api"])).toMatchObject({ ok: true, status: "status:ready", labels: ["slice", "area:api", "status:ready"] })
    expect(plan(body("- #1", "- #2"))).toMatchObject({ ok: true, status: "status:ready" })
  })
  it("blocked for open, unmerged, unknown blockers and gates", () => {
    for (const b of [body("- #3"), body("- #4"), body("- #99"), body("- External: sign-off")]) {
      expect(plan(b)).toMatchObject({ ok: true, status: "status:blocked" })
    }
  })
  it("ignores caller status labels and always adds slice", () => {
    const r = plan(body("- #3"), ["status:ready", "slice"])
    expect(r).toMatchObject({ ok: true, labels: ["slice", "status:blocked"] })
  })
  it("refuses a body with no Blocked by section", () => {
    expect(plan("## What\n\nx\n")).toMatchObject({ ok: false })
  })
  it("is registered as a slice tool and referenced by the planner", async () => {
    const { readFileSync } = await import("node:fs")
    expect(readFileSync("plugins/oc-worktree/index.ts", "utf8")).toContain('"create"')
    expect(readFileSync("skills/oc/oc-plan-gateway/SKILL.md", "utf8")).toContain("slice_create")
    expect(readFileSync("skills/oc/oc-github/SKILL.md", "utf8")).toContain("slice_create")
  })
})
