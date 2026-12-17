import { readFileSync, existsSync } from "node:fs"
import { parse } from "jsonc-parser"
import { describe, expect, it } from "vitest"

// ADR 0026: the planning hierarchy (roadmap → PRD → spec → ADR → epic → slice).
const read = (path: string) => readFileSync(path, "utf8")
const planGateway = read("skills/oc/oc-plan-gateway/SKILL.md")
const config = parse(read("opencode.jsonc"))
const planRules: { action: string; resource: string; effect: string }[] = config.agents.plan.permissions

describe("planning hierarchy (ADR 0026)", () => {
  it("ships the document templates Plan fills", () => {
    for (const t of ["roadmap.md", "prd-doc.md", "spec-links.md"]) {
      expect(existsSync(`skills/oc/oc-plan-gateway/templates/${t}`)).toBe(true)
    }
    expect(existsSync("skills/oc/oc-github/templates/epic.md")).toBe(true)
    expect(existsSync("skills/oc/oc-github/templates/prd.md")).toBe(false)
  })

  it("lets Plan change only the planning document folders, and only through docpr_publish", () => {
    // No file edits in the working tree: drafts would land in the main checkout.
    const allowed = planRules.filter((r) => r.action === "edit" && r.effect === "allow").map((r) => r.resource)
    expect(allowed).toEqual([])
    expect(planRules).toContainEqual({ action: "edit", resource: "*", effect: "deny" })
    const src = read("plugins/oc-worktree/doc-pr.ts")
    expect(src).toContain('["docs/prd/", "docs/spec/", "docs/roadmap/", "docs/decisions/"]')
  })

  it("plans from the roadmap by following links and stopping on a named gap", () => {
    expect(planGateway).toContain("## Plan from the roadmap")
    expect(planGateway).toContain("**Stop on a gap, and name it.**")
    expect(planGateway).toContain("never search `docs/` and guess")
  })

  it("creates one epic per module and labels it epic", () => {
    expect(planGateway).toContain("one epic issue per row of the spec's **Modules** table")
    expect(JSON.parse(read("skills/oc/oc-github/templates/labels.json"))).toHaveProperty("epic")
  })

  it("keeps the doc audit read-only until the spec approval", () => {
    const audit = read("skills/oc/oc-doc-audit/SKILL.md")
    expect(audit).toContain("Read-only until the `SPEC-APPROVED` read-back")
    expect(planRules).toContainEqual({ action: "skill", resource: "oc-doc-audit", effect: "allow" })
    expect(read("commands/doc-audit.md")).toContain("agent: plan")
  })
})
