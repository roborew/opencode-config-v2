import { basename, resolve } from "node:path"
import { inMainCheckout, tokenize, type GuardOptions } from "./main-guard"

/**
 * The risky-command guard (ADR 0042). Build runs every shell command without
 * asking, so the few that must never run unattended are refused here, whatever
 * way they are spelled. Permission patterns only match the start of the text:
 * `git -C dir push -uf` or `bash -c "docker …"` slip past them.
 *
 * Like the main-checkout guard it is a best-effort reader of ordinary agent
 * commands: it catches mistakes, not a determined bypass. A script file or
 * `python -c` can still do anything the container can.
 */

const WRAPPERS = new Set(["command", "env", "nohup", "time", "exec", "builtin", "nice", "stdbuf", "timeout", "xargs", "then", "do", "else", "if", "while", "until", "!", "{", "("])
const SHELLS = new Set(["sh", "bash", "zsh", "dash"])
const READERS = new Set(["cat", "head", "tail", "less", "more", "sed", "awk", "grep", "egrep", "rg", "cut", "sort", "strings", "xxd", "base64", "cp", "source", ".", "tee", "bat", "nl", "tac"])
const HOST_ADMIN = new Set(["sudo", "su", "doas", "ssh", "scp", "sftp", "nsenter", "chroot"])

const RUNNERS = new Set(["pytest", "vitest", "jest", "rspec", "playwright", "mypy", "tox", "nox"])
/** `uv run pytest`, `pnpm exec vitest`, `bundle exec rspec`, `python -m pytest`, `npm test`: the tool that really runs. */
function runsTests(cmd: string, rest: string[]): boolean {
  if (RUNNERS.has(cmd)) return !rest.some((a) => a === "--version" || a === "--help")
  const words = rest.filter((a) => !a.startsWith("-"))
  if (/^python[\d.]*$/.test(cmd)) return rest[0] === "-m" && (RUNNERS.has(rest[1] ?? "") || rest[1] === "unittest")
  if (["npm", "pnpm", "yarn", "bun"].includes(cmd) && (/^(test|t)(:|$)/.test(words[0] ?? "") || (words[0] === "run" && /^test(:|$)/.test(words[1] ?? "")))) return true
  if (["rails", "rake", "vp"].includes(cmd) && /^test(:|$)/.test(words[0] ?? "")) return true
  if (["uv", "uvx", "npx", "bunx", "npm", "pnpm", "yarn", "bun", "bundle", "poetry"].includes(cmd)) {
    const [next, ...more] = ["run", "exec", "x", "dlx"].includes(words[0] ?? "") ? words.slice(1) : words
    return next !== undefined && next !== cmd && runsTests(basename(next), [...more, ...rest.filter((a) => a === "--version" || a === "--help")])
  }
  return false
}

const mainRef = (ref: string) => /^(refs\/heads\/)?(main|master)$/.test(ref)
const short = (arg: string, letter: string) => new RegExp(`^-[A-Za-z]*${letter}[A-Za-z]*$`).test(arg)
const envFile = (word: string) => /^\.env(\..+)?$/.test(basename(word)) && !/\.(example|sample|template|dist)$/.test(word)

function pushProblem(args: string[], inMain: boolean): string | undefined {
  const refs: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === "-o" || a === "--push-option" || a === "--receive-pack" || a === "--repo") i++
    else if (a.startsWith("--force") || short(a, "f")) return "force-pushes"
    else if (a === "--delete" || short(a, "d")) return "deletes a remote branch"
    else if (a === "--mirror" || a === "--all" || a === "--branches" || a === "--prune") return "pushes or deletes more than this slice's branch"
    else if (!a.startsWith("-")) refs.push(a)
  }
  for (const ref of refs.slice(1)) {
    if (ref.startsWith("+")) return "force-pushes"
    if (ref.startsWith(":")) return "deletes a remote branch"
    if (mainRef(ref.split(":").at(-1) ?? "")) return "pushes to main; open a PR instead"
  }
  const implicit = refs.length < 2 || refs.slice(1).some((r) => r === "HEAD" || r === "@")
  if (implicit && inMain) return "pushes main; open a PR from a worktree instead"
  return undefined
}

function ghProblem(given: string[]): string | undefined {
  const rest = given.filter((a, i) => !/^(-R|--repo)$/.test(a) && !/^(-R|--repo)$/.test(given[i - 1] ?? ""))
  const [area, verb] = rest.filter((a) => !a.startsWith("-"))
  if (area === "pr" && verb === "merge") return "merges a PR; the merge gate does that"
  if (area === "pr" && verb === "review" && rest.some((a) => a === "--approve" || short(a, "a"))) return "approves a PR; that is the owner's"
  if (area === "auth" || area === "secret" || area === "variable" || area === "ssh-key" || area === "gpg-key") return "touches GitHub credentials or secrets"
  if (area === "repo" && !["view", "list", "clone"].includes(verb ?? "")) return "changes the repository itself"
  if (area === "release" && !["view", "list", "download"].includes(verb ?? "")) return "changes a release"
  if (area === "workflow" && !["view", "list"].includes(verb ?? "")) return "runs or changes a workflow by hand"
  if (area === "issue" && (verb === "delete" || verb === "transfer")) return "removes an issue"
  if (area === "api") {
    const text = rest.join(" ")
    const at = rest.findIndex((a) => a === "-X" || a === "--method")
    const named = at >= 0 ? rest[at + 1] : rest.find((a) => /^(-X|--method=)\w/.test(a))?.replace(/^(-X|--method=)/, "")
    const method = (named ?? (rest.some((a) => /^(-f|-F|--field|--raw-field|--input)/.test(a)) ? "POST" : "GET")).toUpperCase()
    if (/\b(mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest|deleteRef|updateRef)\b/.test(text)) return "merges a PR or moves a branch through the API"
    if (/\/(secrets|variables)\b/.test(text)) return "touches GitHub credentials or secrets"
    if (method === "GET") return undefined
    if (method === "DELETE") return "deletes something on GitHub"
    if (/\/(merge|merges|git\/refs|rulesets|protection|dispatches|collaborators|hooks|keys)(\/|\s|$)/.test(text)) return "merges a PR or changes the repository's settings through the API"
  }
  return undefined
}

function segmentProblem(words: string[], cwd: string, opts: GuardOptions, depth: number): string | undefined {
  let i = 0
  let wrapped = ""
  for (;;) {
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++
    if (!WRAPPERS.has(words[i] ?? "")) break
    wrapped = words[i++]
    while (i < words.length && (words[i].startsWith("-") || (["timeout", "nice"].includes(wrapped) && /^\d/.test(words[i])))) i++
  }
  if (i >= words.length) return wrapped === "env" ? "prints every secret in the environment" : undefined
  const cmd = basename(words[i])
  const rest = words.slice(i + 1)

  if (SHELLS.has(cmd)) {
    const at = rest.findIndex((a) => /^-[a-z]*c$/.test(a))
    return at >= 0 && depth < 3 ? riskyCommand(rest[at + 1] ?? "", { ...opts, cwd }, depth + 1) : undefined
  }
  if (cmd === "eval") return depth < 3 ? riskyCommand(rest.join(" "), { ...opts, cwd }, depth + 1) : undefined
  if (HOST_ADMIN.has(cmd)) return `uses ${cmd}, which no slice needs`
  if (/^(docker|docker-compose|podman|sandbox)$/.test(cmd)) return "drives Docker directly; use the sandbox_* tools"
  if (rest.some((a) => a.includes("docker.sock"))) return "drives Docker directly; use the sandbox_* tools"
  if (cmd === "deploy" || cmd.startsWith("deploy.") || cmd.startsWith("deploy-")) return "deploys; the owner does that"
  if (cmd === "just" && rest.some((a) => /^(deploy|import-env)/.test(a))) return "deploys or imports secrets; the owner does that"
  if (["npm", "pnpm", "yarn", "bun"].includes(cmd) && rest.find((a) => !a.startsWith("-")) === "publish") return "publishes a package"
  if (runsTests(cmd, rest)) return "runs tests or checks outside the sandbox, next to the server's own secrets; use sandbox_test, sandbox_check or sandbox_gate"
  if (cmd === "infisical") return "reads secrets"
  if (cmd === "printenv" || (cmd === "export" && rest.every((a) => a === "-p"))) return "prints every secret in the environment"
  // The first word after grep, sed or awk is a pattern, not a file.
  const files = /^(grep|egrep|rg|sed|awk)$/.test(cmd) ? rest.filter((a) => !a.startsWith("-")).slice(1) : rest
  if (READERS.has(cmd) && files.some((a) => envFile(a) || /\/proc\/[^/]+\/environ$/.test(a))) return "reads a secrets file"
  if (cmd === "gh") return ghProblem(rest)
  if (cmd === "rm" && rest.some((a) => a === "--recursive" || /^-[a-zA-Z]*[rR]/.test(a))) {
    for (const target of rest.filter((a) => !a.startsWith("-"))) {
      const path = resolve(cwd, target.replace(/^(~|\$HOME|\$\{HOME\})(?=$|\/)/, process.env.HOME ?? "/root").replace(/\/\*$/, "/"))
      const roots = ["/", process.env.HOME ?? "/", opts.canonical, opts.cwd, ...(opts.worktreeRoot ? [opts.worktreeRoot] : [])].map((p) => resolve(p))
      if (basename(path) === ".git" || roots.some((r) => r === path || r.startsWith(path === "/" ? "/" : `${path}/`))) return `deletes ${target}`
    }
  }
  if (cmd !== "git") return undefined

  let dir = cwd
  let j = 0
  for (; j < rest.length; j++) {
    if (rest[j] === "-C") dir = resolve(dir, rest[++j] ?? ".")
    else if (["-c", "--git-dir", "--namespace", "--work-tree"].includes(rest[j])) j++
    else if (!rest[j].startsWith("-")) break
  }
  const args = rest.slice(j + 1)
  if (rest[j] === "push") return pushProblem(args, inMainCheckout(dir, opts.canonical, opts.worktreeRoot))
  if (rest[j] === "reset" && args.includes("--hard")) return "throws away work with a hard reset; commit first, or restore single files with `git restore <path>`"
  return undefined
}

/** Why `command` must not run unattended, or undefined when it is fine. */
export function riskyCommand(command: string, opts: GuardOptions, depth = 0): string | undefined {
  if (typeof command !== "string" || !command.trim()) return undefined
  let cwd = opts.cwd
  let words: string[] = []
  let skip = false
  const check = () => {
    const problem = segmentProblem(words, cwd, opts, depth)
    const to = words[0] === "cd" || words[0] === "pushd" ? words.slice(1).find((w) => !w.startsWith("-")) : undefined
    if (to && !/^[$`]/.test(to)) cwd = resolve(cwd, to.replace(/^~(?=$|\/)/, process.env.HOME ?? "~"))
    words = []
    return problem
  }
  for (const token of [...tokenize(command), { text: "", op: "sep" as const }]) {
    if (token.op === "sep") {
      const problem = check()
      if (problem) return problem
    } else if (token.op === "redirect") skip = true
    else if (skip) skip = false
    else words.push(token.text)
  }
  return undefined
}

export function riskyMessage(problem: string): string {
  return (
    `oc-worktree refused this command: it ${problem}. Nobody is asked to approve it, so do not retry it or look for another way round. ` +
    "Find a way that does not need it. If the slice cannot be finished without it, say exactly why: a worker calls slice_block, the coordinator calls slice_ask_owner."
  )
}
