import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { parseParentEpic, planSliceCreate } from "../plugins/oc-worktree/lib"

// ADR 0027: each roadmap item is a GitHub milestone; epics and their slices carry it.
const read = (path: string) => readFileSync(path, "utf8")

describe("roadmap items are milestones (ADR 0027)", () => {
  it("records the decision", () => {
    expect(read("docs/adr/0027-roadmap-items-are-milestones.md")).toContain("Amends [0026]")
    expect(read("docs/plan/decisions.md")).toContain("| D41 |")
    expect(read("docs/CONTEXT.md")).toContain("- **Milestone:**")
  })

  it("gives roadmap items a Target date that feeds the milestone", () => {
    const roadmap = read("skills/oc/oc-plan-gateway/templates/roadmap.md")
    expect(roadmap).toContain("- **Target:** {{target_date}}")
    expect(roadmap).toContain("### {{item_id}}\n")
    expect(roadmap).toContain("title of\n     the item's GitHub milestone")
  })

  it("Plan keeps the milestone in step and sets it on every epic", () => {
    const plan = read("skills/oc/oc-plan-gateway/SKILL.md")
    expect(plan).toContain("Keep the item's GitHub **milestone** in step (ADR 0027)")
    expect(plan).toContain("Epics carry the `epic` label and the milestone of the roadmap item")
    expect(plan).toContain("carry `maintenance` and no milestone")
    expect(plan).toContain("Whenever an epic closes, check its milestone again")
  })

  it("oc-github creates epics with --milestone and maintenance epics without one", () => {
    const github = read("skills/oc/oc-github/SKILL.md")
    expect(github).toContain('--milestone <item-id>')
    expect(github).toContain("gets `--label maintenance` instead of a milestone")
    expect(read("skills/oc/oc-github/templates/epic.md")).toContain("--milestone <item-id>")
    const labels = JSON.parse(read("skills/oc/oc-github/templates/labels.json"))
    expect(labels).toHaveProperty("maintenance")
    expect(labels.maintenance.length).toBeLessThanOrEqual(100) // GitHub's label description limit
  })

  it("the doc audit only reports missing milestones; no backfill logic", () => {
    const audit = read("skills/oc/oc-doc-audit/SKILL.md")
    expect(audit).toContain("**Milestones (ADR 0027):**")
    expect(audit).not.toContain("set each open epic's")
  })

  it("slice_create copies the parent epic's milestone", () => {
    const index = read("plugins/oc-worktree/index.ts")
    expect(index).toContain("--json milestone")
    expect(index).toContain("--milestone ${shellQuote(milestone)}")
    expect(index).toContain('includes("maintenance")')
  })
})

describe("parseParentEpic", () => {
  it("reads the Parent epic section of the slice template", () => {
    expect(parseParentEpic("## Parent epic\n\n#57\n\n## What to build\n\nsee #99\n")).toBe(57)
  })
  it("falls back to a Part of line", () => {
    expect(parseParentEpic("Part of #219\n\n## Blocked by\n\n- #200\n")).toBe(219)
  })
  it("ignores prose that mentions part of an issue", () => {
    expect(parseParentEpic("## Parent epic\n\nNone\n\n## What to build\n\nThis is part of the migration described in #12.\n")).toBeUndefined()
  })
  it("ignores numbers outside the parent section", () => {
    expect(parseParentEpic("## What to build\n\nfixes #12\n\n## Blocked by\n\n- #13\n")).toBeUndefined()
  })
  it("is passed through by planSliceCreate", () => {
    const body = "## Parent epic\n\n#103\n\n## Blocked by\n\nnone\n"
    expect(planSliceCreate({ body, itemState: () => undefined })).toMatchObject({ ok: true, status: "status:ready", epic: 103 })
  })
})
