import { execSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { join } from "node:path"

/**
 * oc-worktree — slice worktrees and sessions (blueprint §7.1).
 *
 * Pure helpers, unit-tested in tests/plugins/oc-worktree.test.ts. index.ts
 * registers the tools and the custom worktree strategy.
 *
 * One slice = one issue = one worktree off origin/main on branch
 * slice/<N>-<slug>, with its own session already running /build #N. Worktrees
 * are created ONLY from tool calls in the canonical checkout (anti-cascade
 * rule, ADR 0009), and the slice record is written to the worktree's git
 * directory (oc-slice.json) where oc-skills reads it.
 */

export interface IssueInfo {
  number: number
  title: string
  labels: string[]
  state: string
  body: string
}

/** A short, filesystem-safe slug from an issue title. */
export function slugify(title: string, max = 30): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "")
  return slug || "slice"
}

/** The issue numbers this issue is blocked by (a "Blocked by" heading followed by list items, or inline). */
export function parseBlockers(body: string): number[] {
  const numbers: number[] = []
  const push = (text: string) => {
    for (const m of text.matchAll(/#(\d+)/g)) {
      const n = Number(m[1])
      if (Number.isFinite(n) && !numbers.includes(n)) numbers.push(n)
    }
  }
  const lines = body.split("\n")
  let collecting = false
  let blank = 0
  for (const line of lines) {
    if (/^\s*#{0,4}\s*blocked by/i.test(line)) {
      collecting = true
      push(line) // inline form: "blocked by #7 in a sentence"
      continue
    }
    if (!collecting) continue
    if (line.trim() === "") {
      blank++
      if (blank > 1) break
      continue
    }
    if (/^\s*([-*]|\d+\.)\s/.test(line)) {
      push(line)
      blank = 0
      continue
    }
    break // first prose after the list ends the section
  }
  return numbers
}

/**
 * The device/inode guard: a worktree may only be removed when its directory is
 * a strict descendant of the worktree root on the same device — a bind-mounted
 * root (same inode as the worktree dir, or the root itself) can never be removed.
 */
export function removalGuard(root: string, worktree: string): { ok: true } | { ok: false; refused: string } {
  const rootStat = safeStat(root)
  const wtStat = safeStat(worktree)
  if (!rootStat || !wtStat) return { ok: false, refused: `cannot stat ${!rootStat ? root : worktree}` }
  if (rootStat.dev === wtStat.dev && rootStat.ino === wtStat.ino) {
    return { ok: false, refused: `${worktree} IS the worktree root — refusing to remove it` }
  }
  const rel = relativePath(root, worktree)
  if (!rel || rel.startsWith("..") || rel === ".") {
    return { ok: false, refused: `${worktree} is not under the worktree root ${root}` }
  }
  if (statSync(dirname(worktree)).dev !== wtStat.dev) {
    return { ok: false, refused: `${worktree} sits on a different device than its parent — possible bind mount, refusing` }
  }
  return { ok: true }
}

function safeStat(p: string) {
  try {
    return statSync(p)
  } catch {
    return undefined
  }
}
function relativePath(from: string, to: string): string {
  const f = from.replace(/\/+$/, "").split("/")
  const t = to.replace(/\/+$/, "").split("/")
  let i = 0
  while (i < f.length && i < t.length && f[i] === t[i]) i++
  return t.slice(i).join("/")
}
function dirname(p: string): string {
  const parts = p.replace(/\/+$/, "").split("/")
  parts.pop()
  return parts.join("/") || "/"
}

/** The .env files copied into a worktree for convenience (never .env.example, never printed). */
export function envFilesToCopy(source: string): string[] {
  if (!existsSync(source)) return []
  return readdirSync(source).filter((f) => f.startsWith(".env") && f !== ".env.example")
}

/**
 * Which READY announcements oc-pr-monitor has made. Kept in the slice record
 * because its lock is the only claim shared by every plugin instance.
 */
export type ReadyAnnouncement = {
  pr: number
  head: string
  /** counts the times an announced PR stopped being ready */
  episode: number
  /** true: sent. A number: claimed at that time and not yet confirmed (see isClaimed). */
  worker?: boolean | number
  comment?: boolean | number
  coordinator?: boolean | number
}

/**
 * The slot rule for a direct slice_start, from the record alone (the tick
 * reads the PR itself): a slice holds its slot until sandbox_gate passed on
 * the PR head the last tick saw. An unknown head holds it.
 */
export function holdsSlotFromRecord(record: SliceRecord, gatePassed: string | undefined, contains: (passed: string, head: string) => boolean): boolean {
  if (record.state === "blocked" || record.terminal || record.cleanupComplete) return false
  if (record.state === "building") return true
  if (!gatePassed || !record.prHead) return true
  return !contains(gatePassed, record.prHead)
}

export type ClaudeMemory = NonNullable<SliceRecord["claude"]>

/**
 * Compare-and-set for the Claude memory the monitor and the tick share: the
 * monitor's update lands only if the record still holds the memory it decided
 * from. Otherwise the record keeps what the other writer stored meanwhile
 * (say, the tick closing the stage), and the monitor decides again next poll.
 */
export function casClaudeMemory(current: ClaudeMemory | undefined, observed: ClaudeMemory | undefined, next: ClaudeMemory): ClaudeMemory | undefined {
  return sameClaudeMemory(current, observed) ? next : current
}

/** Equal Claude memories, ignoring key order and unset fields. */
export function sameClaudeMemory(a: ClaudeMemory | undefined, b: ClaudeMemory | undefined): boolean {
  const norm = (m: ClaudeMemory | undefined) =>
    JSON.stringify(Object.entries(m ?? {}).filter(([, v]) => v !== undefined).sort(([x], [y]) => x.localeCompare(y)))
  return norm(a) === norm(b)
}

/** A claim not confirmed within this long is taken to have died with its process. */
export const CLAIM_PENDING_MS = 10 * 60_000

/** Whether a READY channel is sent, or claimed by a send that may still be running. */
export function isClaimed(value: boolean | number | undefined, now = Date.now()): boolean {
  return value === true || (typeof value === "number" && now - value < CLAIM_PENDING_MS)
}

export type SliceRecord = {
  announced?: ReadyAnnouncement
  issue: number
  title: string
  labels: string[]
  prd?: number
  branch: string
  directory: string
  sessionID?: string
  sessionStarting?: string
  sessionStartingPID?: number
  dispatchPending?: boolean
  coordinatorSessionID?: string
  state: "building" | "in-review" | "claude-review" | "ready" | "blocked"
  /** set once the slice has used the Claude stage, so its label gets cleaned up */
  claudeStage?: boolean
  prURL?: string
  pendingLabel?: string
  blockedReason?: string
  blockedQuestion?: string
  blockedRevision?: string
  syncPending?: boolean
  syncClaim?: string
  syncClaimPID?: number
  pushPending?: boolean
  pushCommit?: string
  cleanupComplete?: boolean
  createdAt: number
  // ---- the slice tick (ADR 0021) ----
  /** review rounds used, counted across sessions by the monitor and the tick */
  rounds?: number
  /** keys whose round has been counted, newest last (bounded) */
  roundKeys?: string[]
  /** follow-up work the tick dispatched, by key: claimed first, then confirmed sent */
  followUps?: FollowUp[]
  /** the tick's memory of the Claude stage (the monitor keeps its own) */
  claude?: { since?: number; phase?: "review" | "verify"; closedAt?: number; closedHead?: string; note?: string; wokenFor?: string }
  /** overlay labels the tick applied, so it only removes labels it knows exist */
  overlays?: string[]
  /** sessions the tick created for this slice when the worker was gone */
  extraSessions?: string[]
  /** last time the in-session monitor polled this slice */
  monitorAt?: number
  /** feedback keys the monitor already sent to the worker */
  monitorSent?: string[]
  /** what the tick last saw, to tell a stuck slice from a moving one */
  progress?: { sig: string; at: number; stuckNoted?: string }
  /** merge-watch claims, so a re-run never repeats a notice */
  terminal?: { kind: "merged" | "closed" | "delivered"; notified?: boolean; commented?: string; freed?: boolean }
  /** what the slice waited for at the last slice tick, for /autopilot status */
  waiting?: string
  /** the worker session the live monitor prompts (with monitorAt) */
  monitorSession?: string
  /** the open PR's head at the last slice tick, for the manual slot count */
  prHead?: string
  /** the PR head GitHub merged, so finish deletes the remote branch only at that tip */
  mergedHead?: string
}

/** One dispatch of follow-up work to a slice's worker. */
export type FollowUp = {
  kind: "claude" | "feedback" | "conflict"
  key: string
  sessionID?: string
  claimedAt: number
  /** set once the prompt was accepted; an unsent claim is retried */
  sentAt?: number
}

/**
 * The status label a slice's issue carries for a slice state. An open PR keeps
 * its issue at status:in-review, READY included: status:ready on an issue
 * means "ready to start", which the dispatcher and the owner's board read.
 */
export function issueStatus(state: SliceRecord["state"]): string {
  if (state === "building") return "in-progress"
  if (state === "ready") return "in-review"
  return state
}

/**
 * The `gh issue edit` flags removing every status label except `label`.
 * status:claude-review is only touched on slices that used it: repos without
 * that stage may not have the label at all.
 */
export function statusRemovals(label: string, record: Pick<SliceRecord, "claudeStage"> | undefined): string {
  return ["in-progress", "in-review", ...(record?.claudeStage ? ["claude-review"] : []), "ready", "blocked"]
    .filter((name) => name !== label)
    .map((name) => ` --remove-label status:${name}`)
    .join("")
}

/** A live writer owns its claim; a claim left by a dead process is reclaimable. */
export function processIsAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error: any) {
    // EPERM means the process exists but belongs to another user.
    return error?.code === "EPERM"
  }
}

/** Reads the oc-slice.json a worktree carries in its git directory. */
export function readSliceRecordFile(worktree: string): SliceRecord | undefined {
  try {
    const gitDir = execSync("git rev-parse --git-dir", {
      cwd: worktree,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    })
      .toString()
      .trim()
    const p = gitDir.startsWith("/") ? join(gitDir, "oc-slice.json") : join(worktree, gitDir, "oc-slice.json")
    if (!existsSync(p)) return undefined
    return JSON.parse(readFileSync(p, "utf8")) as SliceRecord
  } catch {
    return undefined
  }
}

/** git worktree list --porcelain, parsed (paths normalized through realpath — git may print /private/… on macOS). */
export function listWorktrees(directory: string): { directory: string; type: "root" | "worktree" }[] {
  const out = execSync("git worktree list --porcelain", { cwd: directory, stdio: ["ignore", "pipe", "ignore"] })
    .toString()
    .trim()
  const root = realpathSync(directory)
  return out
    .split("\n\n")
    .filter(Boolean)
    .map((blk) => {
      const dir = realpathSync(blk.split("\n").find((l) => l.startsWith("worktree "))!.slice(9))
      return { directory: dir, type: dir === root ? ("root" as const) : ("worktree" as const) }
    })
}

/** Error classification: "server unreachable" (restart) vs "not a git worktree" (prune + retry once). */
export function classifyWorktreeError(error: unknown): { kind: "server-unreachable" | "not-a-worktree"; hint: string } {
  const message = error instanceof Error ? error.message : String(error)
  if (/not a working tree|is not a git worktree|invalid.*worktree/i.test(message)) {
    return { kind: "not-a-worktree", hint: "recoverable: run git worktree prune and retry once" }
  }
  return { kind: "server-unreachable", hint: "the OpenCode server needs a restart" }
}
