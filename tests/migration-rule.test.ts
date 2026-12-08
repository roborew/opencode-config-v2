import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

// Parallel slices cut from one base both added a migration on the same parent
// with the same hand-numbered ID; each passed CI on its own branch. The rule
// lives in the build gateway (every repo) and as an optional repo-setup add-on.
describe("migration revision rule", () => {
  const gateway = readFileSync("skills/oc/oc-build-gateway/SKILL.md", "utf8")
  const setup = readFileSync("skills/oc/repo-setup/SKILL.md", "utf8")
  const template = readFileSync("templates/repo/AGENTS.md", "utf8")

  it("the build gateway rebases, checks heads and generates IDs for any migration slice", () => {
    for (const phrase of [
      "Before creating a migration",
      "bring the branch up to date with the latest `origin/main`",
      "rebase only a branch that has never been pushed",
      "merge `origin/main` instead",
      "first migration",
      "`alembic heads`",
      "Generate every revision ID",
      "never write, reuse, or guess one",
      "Before marking the PR ready, and again after every rebase or merge of `origin/main`",
      "exactly one head",
      "re-run the migration up/down tests",
    ]) {
      expect(gateway).toContain(phrase)
    }
  })

  it("repo-setup offers the add-on only when the repo has migrations, on approval", () => {
    const section = setup.split("## Schema migrations (optional)")[1]?.split("\n## ")[0] ?? ""
    expect(section).toMatch(/with none, write nothing/i)
    expect(section).toMatch(/apply it only on approval/i)
    for (const word of ["20261208_021530_a1b2", "revision_environment = true", "process_revision_directives", "merge ref", "same revision ID", "Never\n  rename or re-ID"]) {
      expect(section).toContain(word)
    }
    expect(setup).toContain("The optional migration add-on")
  })

  it("the template ships the Migrations section commented out", () => {
    const comment = template.slice(template.indexOf("<!-- Optional: keep this section only when the repo has schema migrations"))
    const body = comment.slice(0, comment.indexOf("-->"))
    expect(body).toContain("## Migrations")
    expect(body).toContain("`alembic heads`")
    // Commented out: no live heading outside the comment.
    expect(template.split(body).join("")).not.toContain("## Migrations")
  })
})
