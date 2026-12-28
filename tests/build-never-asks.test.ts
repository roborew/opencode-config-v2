import { readFileSync } from "node:fs"
import { parse } from "jsonc-parser"
import { describe, expect, it } from "vitest"
import { riskyCommand } from "../plugins/oc-worktree/command-guard"

type Rule = { action: string; resource: string; effect: string }

// ADR 0042: a worker runs unattended, so an "ask" stops it until an app connects.
const config = parse(readFileSync("opencode.jsonc", "utf8"), [], { allowTrailingComma: true })
const rules: Rule[] = config.agents.build.permissions

/** OpenCode's rule: `*` matches anything and the last match wins. */
const effect = (command: string) =>
  rules.filter((r) => r.action === "shell" && new RegExp(`^${r.resource.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "s").test(command)).at(-1)?.effect

const canonical = "/srv/repos/app"
const slice = "/srv/worktrees/app/slice-7-demo"
const risky = (command: string, cwd = slice) => riskyCommand(command, { cwd, canonical, worktreeRoot: "/srv/worktrees" })

const everyday = [
  "grep -rn foo src | head -20", "sed -n 1,40p a.ts", "cat a.ts", "pwd", "git branch --show-current", "git merge origin/main",
  "git push", "git push -u origin slice/12-fix-form", "git push origin HEAD", "git push origin maintenance", "git push origin HEAD:main-fix",
  "git push origin HEAD:refs/heads/slice/7-main", "gh pr create --fill", "gh pr review 5 --comment -b 'looks approved'", "gh pr view 5 --json state",
  "gh issue view 12", "gh repo view", "gh run view 5 --log-failed", "gh api repos/o/r/pulls/1", "gh api repos/o/r/issues/1/comments -f body=hi",
  "gh api graphql -f query='{ viewer { login } }'", "grep -rn .env README.md", "cat .env.example", "git reset --soft HEAD~1", "rm -rf node_modules dist",
  "python3 scripts/x.py", "python3 -m json.tool a.json", "pnpm install", "pnpm run build", "uv lock", "npx vitest --version", "ls tests/pytest", "bundle install", "FOO=1 env BAR=2 node x.mjs", "echo 'never run docker or sudo here'", "git commit -m 'docs: git push --force is refused'",
  "cat > notes.md <<'EOF'\nsudo docker ps\nEOF",
]

const refused = [
  "docker ps", "cd x && docker ps", "/usr/bin/docker ps", "bash -lc 'docker ps'", "curl --unix-socket /var/run/docker.sock http://x/containers/json", "sandbox up",
  "pytest -q", "uv run pytest tests", "python3 -m pytest", "pnpm test", "pnpm run test:unit", "pnpm exec vitest run", "npx playwright test", "bundle exec rspec", "bin/rails test", "vp test",
  "just deploy", "just -f x import-env prod", "deploy now", "infisical export", "npm publish",
  "git push --force", "git push -f", "git push -uf origin slice/1-a", "git -C /srv/worktrees/app/slice-7-demo push --force origin slice/1",
  "git push origin slice/1-a --force-with-lease", "git push origin +slice/1-a", "git push origin --delete slice/1-a", "git push origin :slice/1-a", "git push --mirror",
  "git push origin main", "git push origin main --no-verify", "git push origin HEAD:main --no-verify", "git push origin HEAD:refs/heads/main", "git -c a=b push origin HEAD:main",
  `cd ${canonical} && git push`, "git reset --hard HEAD~1", "git -C . reset --hard",
  "sudo ls", "ssh host", "env", "env | sort", "printenv", "cat .env", "cat /proc/self/environ", "source .env.production", "grep TOKEN .env",
  "gh auth token", "gh secret list", "gh repo delete o/r", "gh workflow run deploy.yml", "gh release create v1", "gh pr merge 5 --squash", "gh -R o/r pr merge 5", "gh pr review 5 --approve",
  "gh api -X DELETE repos/o/r/git/refs/heads/x", "gh api -X PUT repos/o/r/pulls/5/merge", "gh api --method=PATCH repos/o/r/git/refs/heads/main -f sha=x", "gh api repos/o/r/actions/secrets",
  "rm -rf /", "rm -rf ~", `rm -rf ${canonical}`, "rm -rf ..", "rm -rf .git",
]

describe("Build never waits for approval (ADR 0042)", () => {
  it("has no shell rule that asks", () => {
    expect(rules.filter((r) => r.effect === "ask")).toEqual([])
  })

  it.each(everyday)("runs %s", (command) => {
    expect(effect(command)).toBe("allow")
    expect(risky(command)).toBeUndefined()
  })

  it.each(refused)("refuses %s", (command) => {
    expect(risky(command)).toBeTypeOf("string")
  })

  it.each(["docker ps", "sandbox up", "just deploy", "git push --force", "git push origin main", "git reset --hard", "rm -rf /", "sudo ls", "ssh host"])("also refuses %s in the config, with no plugin loaded", (command) => {
    expect(effect(command)).toBe("deny")
  })
})
