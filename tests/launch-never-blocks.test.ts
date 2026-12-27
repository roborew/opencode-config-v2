import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { parseBlockedBySection } from "../plugins/oc-worktree/lib"

// ADR 0041: launch, go-live and roadmap order never hold a roadmap item or a slice.
const read = (path: string) => readFileSync(path, "utf8")

describe("Launch never blocks a ticket (ADR 0041)", () => {
  const plan = read("skills/oc/oc-plan-gateway/SKILL.md")

  it("Plan ignores launch timing when it picks a roadmap item", () => {
    const pick = plan.split("\n").find((line) => line.startsWith("2. Pick the item:"))
    expect(pick).toContain("Launch, go-live and roadmap order are not dependencies (ADR 0041)")
    expect(pick).toContain("correct the line on the item's next doc PR")
  })

  it("a slice's blockers are only what it needs, except the switch-on itself", () => {
    const blockers = plan.split("\n").find((line) => line.startsWith("- blockers and dependency order"))
    expect(blockers).toContain("code or decision this slice needs")
    expect(blockers).toContain("are never blockers (ADR 0041)")
    expect(blockers).toContain("live payments")
  })

  it("the switch-on slice is held by a gate line the tick reads", () => {
    for (const path of ["skills/oc/oc-plan-gateway/SKILL.md", "skills/oc/oc-github/SKILL.md", "skills/oc/oc-github/templates/slice.md"]) {
      expect(read(path)).toContain("`- External: launch`")
    }
    expect(parseBlockedBySection("## Blocked by\n\n- External: launch\n").gates).toEqual(["External: launch"])
  })

  it("the templates, the GitHub skill and the records say the same", () => {
    expect(read("skills/oc/oc-plan-gateway/templates/roadmap.md")).toContain("(ADR 0041)")
    expect(read("skills/oc/oc-github/templates/slice.md")).toContain("Never launch, go-live or roadmap order (ADR 0041)")
    expect(read("skills/oc/oc-github/SKILL.md").match(/ADR 0041/g)).toHaveLength(2)
    expect(read("docs/adr/0041-launch-never-blocks-a-ticket.md")).toContain("# 0041")
    expect(read("docs/plan/decisions.md")).toContain("| D51 |")
    expect(read("docs/runbook.md")).toContain("**Launch never blocks a ticket** (ADR 0041)")
  })
})
