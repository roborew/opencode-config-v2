import { readFileSync } from "node:fs"
import { parse } from "jsonc-parser"
import { describe, expect, it } from "vitest"

type Rule = { action: string; resource: string; effect: string }

// ADR 0042: a worker runs unattended, so an "ask" stops it until an app connects.
describe("Build shell permissions (ADR 0042)", () => {
  const config = parse(readFileSync("opencode.jsonc", "utf8"), [], { allowTrailingComma: true })
  const rules: Rule[] = config.agents.build.permissions

  /** OpenCode's rule: `*` matches anything and the last match wins. */
  const effect = (command: string) =>
    rules.filter((r) => r.action === "shell" && new RegExp(`^${r.resource.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "s").test(command)).at(-1)?.effect

  it("never asks", () => {
    expect(rules.filter((r) => r.effect === "ask")).toEqual([])
  })

  it.each(["grep -rn foo src", "sed -n 1,40p a.ts", "cat a.ts", "pwd", "git branch --show-current", "git merge origin/main", "git push", "git push -u origin slice/12-fix-form", "git push origin slice/12-maintain-list", "gh pr create --fill", "gh issue view 12", "gh api repos/o/r/pulls/1"])("allows %s", (command) => {
    expect(effect(command)).toBe("allow")
  })

  it.each(["docker ps", "sandbox up", "just deploy", "just import-env prod", "deploy now", "git push --force", "git push -f", "git push origin slice/1-a --force-with-lease", "git push origin slice/1-a -f", "git push origin +slice/1-a", "git push origin main", "git push origin HEAD:main", "git reset --hard HEAD~1", "rm -rf /", "sudo ls", "ssh host", "gh auth token", "gh secret list", "gh repo delete o/r", "gh workflow run deploy.yml", "gh release create v1"])("refuses %s", (command) => {
    expect(effect(command)).toBe("deny")
  })
})
