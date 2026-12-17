import { isAbsolute, resolve } from "node:path"

/**
 * The main-checkout guard. The project's main checkout always stays on an
 * up-to-date `main`: work that commits or opens a PR happens in a worktree
 * (`slice_start` for code, `docpr_publish` for planning documents). This
 * module reads a shell command and says whether it would move the main
 * checkout off `main`, commit in it, or write a file into its working tree.
 *
 * It is a best-effort reader of ordinary agent commands, not a full shell
 * parser: it splits on unquoted `&&`, `||`, `;`, `|`, `&` and newlines,
 * follows `cd`, `git -C` and `--work-tree`, skips here-document bodies and
 * leaves quoted text alone.
 */

export interface GuardOptions {
  /** Directory the command runs in. */
  cwd: string
  /** The project's main checkout. */
  canonical: string
  /** The slice worktree root; paths below it are never the main checkout. */
  worktreeRoot?: string
}

type Token = { text: string; op?: "sep" | "redirect" }

const SEPARATORS = ["&&", "||", ";", "|", "&", "\n"]

/** Splits a command into words and operators, honouring quotes and here-documents. */
export function tokenize(command: string): Token[] {
  const tokens: Token[] = []
  let cur = ""
  let has = false
  let quote: "'" | '"' | undefined
  const pendingHeredocs: string[] = []
  let wantHeredocWord = false
  const push = () => {
    if (has) {
      if (wantHeredocWord) {
        pendingHeredocs.push(cur)
        wantHeredocWord = false
      } else tokens.push({ text: cur })
    }
    cur = ""
    has = false
  }
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (quote) {
      if (c === quote) quote = undefined
      else if (c === "\\" && quote === '"' && i + 1 < command.length) cur += command[++i]
      else cur += c
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      has = true
      continue
    }
    if (c === "\\" && i + 1 < command.length) {
      if (command[i + 1] === "\n") {
        i++
        continue
      }
      cur += command[++i]
      has = true
      continue
    }
    if (c === "<" && command[i + 1] === "<" && command[i + 2] !== "<") {
      push()
      i += command[i + 2] === "-" ? 2 : 1
      wantHeredocWord = true
      continue
    }
    if (c === ">" || ((c === "&" || /[0-9]/.test(c)) && command[i + 1] === ">" && !has)) {
      push()
      let op = c
      if (c !== ">") op += command[++i]
      if (command[i + 1] === ">") op += command[++i]
      if (command[i + 1] === "&") {
        // 2>&1 and the like duplicate a descriptor: no file.
        i++
        while (i + 1 < command.length && /[0-9-]/.test(command[i + 1])) i++
        continue
      }
      if (command[i + 1] === "|") i++
      tokens.push({ text: op, op: "redirect" })
      continue
    }
    const sep = SEPARATORS.find((s) => command.startsWith(s, i))
    if (sep) {
      push()
      tokens.push({ text: sep, op: "sep" })
      i += sep.length - 1
      if (sep === "\n" && pendingHeredocs.length) {
        // Skip each here-document body up to its delimiter line.
        for (const word of pendingHeredocs.splice(0)) {
          let end = command.indexOf("\n", i + 1)
          while (true) {
            const line = command.slice(i + 1, end === -1 ? undefined : end)
            i = end === -1 ? command.length : end
            if (line.trim() === word || end === -1) break
            end = command.indexOf("\n", i + 1)
          }
        }
      }
      continue
    }
    if (/\s/.test(c)) {
      push()
      continue
    }
    cur += c
    has = true
  }
  push()
  return tokens
}

/** Is `dir` the main checkout (or inside it), and not a worktree below the slice root? */
export function inMainCheckout(dir: string, canonical: string, worktreeRoot?: string): boolean {
  const d = resolve(dir).replace(/\/+$/, "")
  const c = resolve(canonical).replace(/\/+$/, "")
  if (worktreeRoot) {
    const r = resolve(worktreeRoot).replace(/\/+$/, "")
    if (r && (d === r || d.startsWith(`${r}/`))) return false
  }
  return d === c || d.startsWith(`${c}/`)
}

const isMain = (ref: string) => ref === "main" || ref === "refs/heads/main"
const flags = (args: string[]) => args.filter((a) => a.startsWith("-"))
const positional = (args: string[]) => args.filter((a) => !a.startsWith("-"))

const BRANCH_READ_ONLY = new Set([
  "-a", "--all", "-r", "--remotes", "-l", "--list", "-v", "-vv", "--verbose", "--show-current", "--contains", "--no-contains",
  "--merged", "--no-merged", "--points-at", "--column", "--no-column", "--sort", "--format", "--color", "--no-color", "-i",
  "--ignore-case", "--abbrev", "--no-abbrev", "-q", "--quiet",
])

/** Why a git subcommand would leave main or commit in the main checkout, or undefined. */
function gitProblem(sub: string, args: string[]): string | undefined {
  const f = flags(args)
  const has = (...names: string[]) => f.some((a) => names.some((n) => a === n || a.startsWith(`${n}=`)))
  switch (sub) {
    case "checkout": {
      if (f.some((a) => /^-[bB]/.test(a)) || has("--orphan")) return "creates a branch"
      if (has("--detach")) return "detaches HEAD"
      const dash = args.indexOf("--")
      const before = dash === -1 ? args : args.slice(0, dash)
      const refs = positional(before)
      if (dash !== -1) return refs.length && !isMain(refs[0]) ? `checks out ${refs[0]}` : undefined
      if (!refs.length) return undefined
      if (refs.length === 1 && isMain(refs[0])) return undefined
      return `checks out ${refs.join(" ")} (to restore a file use \`git restore <path>\` or \`git checkout -- <path>\`)`
    }
    case "switch": {
      if (f.some((a) => /^-[cC]/.test(a)) || has("--create", "--force-create", "--orphan")) return "creates a branch"
      if (has("-d", "--detach")) return "detaches HEAD"
      const refs = positional(args)
      if (refs.length === 1 && isMain(refs[0])) return undefined
      return `switches to ${refs.join(" ") || "another branch"}`
    }
    case "branch": {
      if (has("-d", "-D", "--delete")) return undefined
      if (f.some((a) => /^-[mMcCf]$/.test(a)) || has("--move", "--copy", "--force")) return "renames, copies or force-moves a branch"
      if (has("-u", "--set-upstream-to", "--unset-upstream", "--edit-description")) return undefined
      if (f.some((a) => BRANCH_READ_ONLY.has(a.split("=")[0]))) return undefined
      const names = positional(args)
      return names.length ? `creates the branch ${names[0]}` : undefined
    }
    case "commit":
    case "cherry-pick":
    case "revert":
    case "am":
      return has("--abort", "--quit", "--skip") ? undefined : "commits"
    case "merge":
    case "pull":
      return has("--ff-only", "--abort", "--quit") ? undefined : "may create a merge commit (use `--ff-only`)"
    case "rebase":
      return has("--abort", "--quit") ? undefined : "rewrites the checked-out branch"
    default:
      return undefined
  }
}

const SAFE_TARGETS = /^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/

/**
 * Returns why `command` would move the main checkout off `main`, commit in it,
 * or write a file into its working tree; undefined when it is fine.
 */
export function mainCheckoutViolation(command: string, opts: GuardOptions): string | undefined {
  if (typeof command !== "string" || !command.trim()) return undefined
  const tokens = tokenize(command)
  let cwd = opts.cwd
  // A path that starts with a variable or command substitution cannot be
  // resolved here; it (and anything relative to it) is left alone.
  const UNKNOWN = "\0unknown"
  const inMain = (dir: string) => dir !== UNKNOWN && !dir.startsWith(`${UNKNOWN}/`) && inMainCheckout(dir, opts.canonical, opts.worktreeRoot)
  const abs = (dir: string, p: string) => {
    if (p.startsWith("$") || p.startsWith("`")) return UNKNOWN
    if (dir === UNKNOWN && !isAbsolute(p) && !p.startsWith("~")) return UNKNOWN
    return isAbsolute(p) ? p : resolve(dir, p.replace(/^~(?=$|\/)/, process.env.HOME ?? "~"))
  }

  let segment: Token[] = []
  const check = (): string | undefined => {
    const words = segment.filter((t) => !t.op).map((t) => t.text)
    // Redirections into the working tree.
    for (let i = 0; i < segment.length; i++) {
      if (segment[i].op !== "redirect") continue
      const target = segment[i + 1] && !segment[i + 1].op ? segment[i + 1].text : undefined
      if (!target || SAFE_TARGETS.test(target)) continue
      const path = abs(cwd, target)
      if (inMain(path)) return `writes ${target} into the main checkout; write scratch and diff files to a temp directory outside the repo (\`mktemp -d\`)`
    }
    let i = 0
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++
    while (["sudo", "command", "env", "nohup", "time"].includes(words[i] ?? "")) i++
    const cmd = words[i]
    if (!cmd) return undefined
    const rest = words.slice(i + 1)
    if (cmd === "cd" || cmd === "pushd") {
      const to = rest.find((w) => !w.startsWith("-"))
      cwd = to ? abs(cwd, to) : process.env.HOME ?? cwd
      return undefined
    }
    if (cmd === "tee") {
      for (const file of positional(rest)) {
        if (!SAFE_TARGETS.test(file) && inMain(abs(cwd, file))) return `writes ${file} into the main checkout; write scratch and diff files to a temp directory outside the repo (\`mktemp -d\`)`
      }
      return undefined
    }
    if (cmd === "gh" || cmd.endsWith("/gh")) {
      if (rest[0] === "pr" && rest[1] === "checkout" && inMain(cwd)) return "`gh pr checkout` switches the main checkout to the PR branch"
      return undefined
    }
    if (cmd !== "git" && !cmd.endsWith("/git")) return undefined
    let dir = cwd
    let j = 0
    for (; j < rest.length; j++) {
      const w = rest[j]
      if (w === "-C") dir = abs(dir, rest[++j] ?? ".")
      else if (w === "-c" || w === "--git-dir" || w === "--namespace") j++
      else if (w === "--work-tree") dir = abs(dir, rest[++j] ?? ".")
      else if (w.startsWith("--work-tree=")) dir = abs(dir, w.slice("--work-tree=".length))
      else if (w.startsWith("-")) continue
      else break
    }
    const sub = rest[j]
    if (!sub || !inMain(dir)) return undefined
    const problem = gitProblem(sub, rest.slice(j + 1))
    return problem ? `\`git ${sub}\` ${problem} in the main checkout` : undefined
  }

  for (const token of [...tokens, { text: "", op: "sep" as const }]) {
    if (token.op === "sep") {
      const problem = check()
      if (problem) return problem
      segment = []
    } else segment.push(token)
  }
  return undefined
}

export function guardMessage(problem: string, canonical: string): string {
  return (
    `oc-worktree refused this command: ${problem} (${canonical}). ` +
    "The main checkout always stays on an up-to-date main and is never committed in. " +
    "Use a worktree instead: docpr_publish for PRD, spec, roadmap, decision and doc-audit PRs; slice_start for code. " +
    "Scratch and diff files go in a temp directory outside the repo (mktemp -d)."
  )
}
