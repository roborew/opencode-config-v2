import { execSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { join } from "node:path"
import { PIPELINE, STAGE_LABELS } from "./pipeline"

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
  /** The login that opened the issue, where the caller read it. */
  author?: string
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

/**
 * Whether a blocker is done, from `TickDeps.itemState`: a closed ticket. A PR
 * named as a blocker is read as the ticket that owns it (`readBlocker`, ADR
 * 0040), so MERGED only comes from a merged PR no ticket owns. An unknown
 * state and a PR closed unmerged are not done. The one rule for triage,
 * dispatch, the unblock pass, the merge hold and slice_start.
 */
export const blockerDone = (state: string | undefined): boolean => state === "CLOSED" || state === "MERGED"

/** What GitHub says of a number: a ticket, or a PR with what links it to its ticket. */
export type RepoItem =
  | { kind: "issue"; open: boolean }
  | { kind: "pr"; open: boolean; merged: boolean; headRefName: string; author: string; baseRefName: string; body: string }

/** `tickets` is set only when the number is a PR: the tickets that own it, maybe none. */
export type Blocker = { state: string; tickets?: number[] }

const CLOSING = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+#(\d+)\b/gi

/** The issues a PR body closes by keyword. */
export const closingRefs = (body: string): number[] => [...new Set([...(body ?? "").matchAll(CLOSING)].map((m) => Number(m[1])))].filter((n) => n > 0)

/** Whether a login is a dependency bot, in either of GitHub's spellings (`app/dependabot`, `dependabot[bot]`). */
export function dependencyBot(author: string): boolean {
  return /^(app\/)?(dependabot|renovate)(\[bot\])?$/i.test(author.trim())
}

/**
 * The tickets that own a PR: its slice branch's, else the ones its body
 * closes. A dependency bot's body quotes release notes, whose "fixes #N" is
 * another repo's, so none of those count.
 */
export function prTickets(pr: { headRefName: string; author: string; body: string }): number[] {
  const slice = Number(pr.headRefName.match(/^slice\/(\d+)-/)?.[1] ?? 0)
  if (slice) return [slice]
  return dependencyBot(pr.author) ? [] : closingRefs(pr.body)
}

/**
 * The state of a number named as a blocker (ADR 0040). Dependencies are
 * between tickets, so a PR stands for the tickets that own it: CLOSED once
 * they all are, else OPEN, whatever the PR's own state. A PR no ticket owns
 * has only its own state: OPEN, MERGED, or UNMERGED (closed without merging).
 */
export function readBlocker(n: number, read: (n: number) => RepoItem | undefined): Blocker | undefined {
  const item = read(n)
  if (!item) return undefined
  if (item.kind === "issue") return { state: item.open ? "OPEN" : "CLOSED" }
  const tickets: number[] = []
  let open = false
  for (const t of prTickets(item)) {
    const ticket = read(t)
    if (!ticket) return undefined
    if (ticket.kind !== "issue") continue
    tickets.push(t)
    open ||= ticket.open
  }
  if (tickets.length) return { state: open ? "OPEN" : "CLOSED", tickets }
  return { state: item.open ? "OPEN" : item.merged ? "MERGED" : "UNMERGED", tickets }
}

/** Every number an issue body names as a blocker. */
export const bodyBlockers = (body: string): number[] => [...new Set([...parseBlockers(body ?? ""), ...parseBlockedBySection(body ?? "").numbers])]

/** The PRs a body names as blockers. One whose ticket the body names too is only extra detail. */
export function prBlockers(body: string, blockerPR: (n: number) => number[] | undefined): { pr: number; tickets: number[] }[] {
  const named = bodyBlockers(body)
  return named.flatMap((pr) => {
    const tickets = blockerPR(pr)
    return !tickets || tickets.some((t) => named.includes(t)) ? [] : [{ pr, tickets }]
  })
}

/**
 * The tickets still blocking a slice whose PR could otherwise merge (ADR
 * 0040). `delivers` lists the issues that same PR closes, which cannot hold
 * it, by its own number or by a PR it owns; it is read only when something is
 * open. A blocker that can't be read is an error, never an open ticket.
 */
export function openBlockers(input: {
  issue: number
  body: string
  native: NativeBlocker[] | "error"
  itemState: (n: number) => string | undefined
  /** the tickets owning a number that is a PR; undefined for a ticket */
  blockerPR?: (n: number) => number[] | undefined
  delivers: () => number[] | "error"
}): string[] | "error" {
  if (input.native === "error") return "error"
  const elsewhere = input.native.filter((b) => !b.sameRepo && !b.closed).map((b) => `another repo's #${b.number}`)
  const here: number[] = []
  for (const n of new Set([...input.native.filter((b) => b.sameRepo).map((b) => b.number), ...bodyBlockers(input.body)])) {
    if (n === input.issue) continue
    const state = input.itemState(n)
    if (state === undefined) return "error"
    if (!blockerDone(state)) here.push(n)
  }
  if (!here.length) return elsewhere
  const delivers = input.delivers()
  if (delivers === "error") return "error"
  const own = new Set([input.issue, ...delivers])
  const waiting = here.filter((n) => {
    const tickets = input.blockerPR?.(n)
    return !(tickets?.length ? tickets : [n]).every((t) => own.has(t))
  })
  return [...elsewhere, ...waiting.map((n) => `#${n}`)]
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

/**
 * One compare-and-set write of the monitor's Claude memory: `next`, keeping the
 * record's handoffClearedAt unless `cleared` sets it. `written` is set only when
 * the write held; when another writer (the tick) changed the memory since
 * `observed`, the record keeps its memory and `written` is undefined, so the
 * caller drops a decision made on the old reading.
 */
export function shareClaudeWrite(current: ClaudeMemory | undefined, observed: ClaudeMemory | undefined, next: ClaudeMemory, cleared?: number): { claude: ClaudeMemory | undefined; written?: ClaudeMemory } {
  const keep = cleared ?? current?.handoffClearedAt
  const full = { ...next, ...(keep !== undefined ? { handoffClearedAt: keep } : {}) }
  const claude = casClaudeMemory(current, observed, full)
  return claude === full ? { claude, written: full } : { claude }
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
  /** parent epic issue (ADR 0026) */
  epic?: number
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
  /** "infra": CI never started (no runner, billing); the tick resumes the slice once CI runs again */
  blockedKind?: "infra"
  /** when the slice was blocked */
  blockedAt?: number
  /** the blockedRevision whose not-started CI the tick already re-ran, so it re-runs once per block */
  infraRerun?: string
  /** the owner-decision issue open for the current block (ADR 0030) */
  decision?: { number: number; key: string; heldPR?: number; settled?: boolean }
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
  claude?: { since?: number; phase?: "review" | "verify"; closedAt?: number; closedHead?: string; note?: string; wokenFor?: string; handoffClearedAt?: number }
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
  /** times the tick told a quiet worker to carry on since its last push (ADR 0037) */
  stall?: { mark: string; nudges: number; /** the last attempt */ at?: number }
  /** merge-watch claims, so a re-run never repeats a notice */
  terminal?: { kind: "merged" | "closed" | "delivered"; notified?: boolean; claimedAt?: number; commented?: string; freed?: boolean }
  /** what the slice waited for at the last slice tick, for /autopilot status */
  waiting?: string
  /** the worker session the live monitor prompts (with monitorAt) */
  monitorSession?: string
  /** the open PR's head at the last slice tick, for the manual slot count */
  prHead?: string
  /** the PR head GitHub merged, so finish deletes the remote branch only at that tip */
  mergedHead?: string
  /** a READY slice's issue was moved from status:ready to status:in-review (ADR 0022) */
  readyLabelFixed?: boolean
  /**
   * Owner feedback on the PR counts from this time on (ADR 0036): set by the
   * first slice tick that sees the record, so comments from before the
   * feature existed are never replayed.
   */
  ownerFeedbackSince?: number
}

/** One dispatch of follow-up work to a slice's worker. */
export type FollowUp = {
  kind: "claude" | "feedback" | "conflict" | "owner"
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
 * The status labels to remove when a slice issue is set to `status:<label>`:
 * every other status and pipeline stage label (STAGE_LABELS, ADR 0022/0023),
 * so the issue carries exactly one. `gh issue edit` fails outright on a label
 * the repo does not have, so a label is only named where it is known to exist:
 * the base statuses always; status:claude-review once the slice used that
 * stage; any other stage label once the tick put it on the issue (`overlays`).
 * claude:needs-human is an owner's hold, never a stage to clear.
 */
export function statusRemovalLabels(label: string, record: Pick<SliceRecord, "claudeStage" | "overlays"> | undefined): string[] {
  const set = `status:${label}`
  const known = new Set(record?.overlays ?? [])
  const stages = STAGE_LABELS.filter((l) => l !== PIPELINE.needsHuman)
    .filter((l) => l === PIPELINE.inReview || known.has(l) || (l === PIPELINE.claudeReview && record?.claudeStage))
  return ["status:in-progress", ...stages, "status:ready", "status:blocked"].filter((l) => l !== set)
}

/** The `gh issue edit` flags for statusRemovalLabels. */
export function statusRemovals(label: string, record: Pick<SliceRecord, "claudeStage" | "overlays"> | undefined): string {
  return statusRemovalLabels(label, record).map((name) => ` --remove-label ${name}`).join("")
}

/** The record's overlays once `removed` labels are off the issue. */
export function overlaysAfter(overlays: string[] | undefined, removed: string[]): string[] | undefined {
  return overlays?.filter((l) => !removed.includes(l))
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

/** Words that make a "Blocked by" entry a gate even after a dash. */
const GATE_WORDS = /\b(external|sign[- ]?off|approv\w*|after|until|wait\w*|release\w*|deadline|date|days?|weeks?|months?|manual\w*|launch\w*|legal|review(ed)?\s+by|requir\w*|confirm\w*|pending|vendor|third[- ]party)\b/i
const REF = /(?<![\w/])#(\d+)\b/g
/** How a gate that is not a list item starts: `External: legal sign-off`, `Gate: …`, `Until …`. */
const GATE_LABEL = /^[*_]*(?:external|gate|manual|human|owner|until|after|waiting on|wait for)\b/i

/**
 * One "Blocked by" entry: its issue references, and whether it is (or holds)
 * a gate. Every `#N` is recorded. An entry is references joined by "and",
 * "or", commas or "&", optionally followed by a title after a dash or colon
 * ("#117 — Auth flow"). Anything else, and a title that reads like a gate
 * ("#123 — external sign-off required"), is a gate this repo cannot check.
 */
function parseBlockedByEntry(text: string): { numbers: number[]; gate: boolean } {
  const entry = text.trim()
  const numbers = [...entry.matchAll(REF)].map((m) => Number(m[1]))
  if (/^(none|n\/a|nothing|-|—)?\.?$/i.test(entry)) return { numbers: [], gate: false }
  if (!numbers.length) return { numbers, gate: true }
  const refs = /^((?:(?<![\w/])#\d+\b|\s|,|;|&|\band\b|\bor\b)+)(.*)$/i.exec(entry)
  if (!refs) return { numbers, gate: true } // text before the first reference
  const rest = refs[2].trim()
  if (!rest || /^\.$/.test(rest)) return { numbers, gate: false }
  const title = /^(?:—|–|-|:)\s*(.+)$/.exec(rest)
  if (!title) return { numbers, gate: true }
  return { numbers, gate: /(?<![\w/])#\d+\b/.test(title[1]) || GATE_WORDS.test(title[1]) }
}

/**
 * The "Blocked by" section of an issue body, entry by entry (the heading line
 * itself and an inline "Blocked by …" sentence count as entries). `gates`
 * holds every entry the tick cannot check; `found` is false when the body has
 * no such section at all.
 */
/**
 * The parent epic a slice body names (ADR 0027): the first #N under its
 * "Parent epic" heading, else a line that starts "Part of #N". Undefined when neither is
 * present, e.g. a standalone maintenance slice.
 */
export function parseParentEpic(body: string): number | undefined {
  const text = body ?? ""
  const heading = text.match(/^#{1,6}\s*parent epic\s*$([\s\S]*?)(?=^#{1,6}\s|(?![\s\S]))/im)
  const fromHeading = heading?.[1].match(/#(\d+)/)?.[1]
  // Only an explicit "Part of #N" line, never prose that mentions an issue.
  const fromPartOf = text.match(/^[\s>*_-]*part of #(\d+)\b/im)?.[1]
  const n = Number(fromHeading ?? fromPartOf ?? 0)
  return n > 0 ? n : undefined
}

export function parseBlockedBySection(body: string): { found: boolean; numbers: number[]; gates: string[]; notes?: string[] } {
  const numbers: number[] = []
  const gates: string[] = []
  const notes: string[] = []
  const add = (list: number[]) => {
    for (const n of list) if (Number.isFinite(n) && !numbers.includes(n)) numbers.push(n)
  }
  const take = (text: string) => {
    const e = parseBlockedByEntry(text)
    add(e.numbers)
    if (e.gate) gates.push(text.trim())
  }
  const lines = body.replace(/<!--[\s\S]*?-->/g, "").split("\n")
  let found = false
  let collecting = false
  for (const raw of lines) {
    const line = raw.trim()
    const heading = /^#{1,6}\s+(.*)$/.exec(line)
    if (heading) {
      if (collecting) break // the next section starts
      const h = /^blocked by\b[:\s]*(.*)$/i.exec(heading[1])
      if (h) {
        found = true
        collecting = true
        if (h[1].trim()) take(h[1])
      }
      continue
    }
    if (!collecting) {
      // Inline form in prose: "Blocked by #7 and #8".
      const inline = /^(?:[-*]\s*)?blocked by\b[:\s]*(.*)$/i.exec(line)
      if (inline) {
        found = true
        take(inline[1])
      }
      continue
    }
    if (!line) continue
    // A rule ends the section: what follows is a footer, never a blocker.
    if (/^([-*_])(\s*\1){2,}$/.test(line)) break
    const item = /^([-*+]|\d+[.)])\s+/.test(line)
    const text = line.replace(/^([-*+]|\d+[.)])\s+/, "").replace(/^\[[ xX]\]\s+/, "")
    // A list item, a line that starts with a reference, `none` or a gate
    // label is an entry. Any other line is a note (ADR 0037): its references
    // still hold the slice, its words do not.
    if (item || /^[*_]*(?:#\d|none\b|n\/a\b)/i.test(text) || GATE_LABEL.test(text)) take(text)
    else {
      add([...text.matchAll(REF)].map((m) => Number(m[1])))
      notes.push(text)
    }
  }
  return { found, numbers, gates, ...(notes.length ? { notes } : {}) }
}

export interface NativeBlocker {
  number: number
  /** false for an issue in another repository */
  sameRepo: boolean
  closed: boolean
}

/** Page size and page cap for {@link readNativeBlockers}. */
export const NATIVE_PAGE_SIZE = 100
export const NATIVE_MAX_PAGES = 20

/**
 * Read GitHub's blocked-by relationships page by page. `fetchPage(n)` runs one
 * `gh api …?per_page=100&page=n` call and returns its exit code and output
 * (a JSON array on success). Only a 404 on the very first page means "this
 * GitHub has no dependency API" and yields []; any failure after a page was
 * read successfully (even an empty-looking one), a malformed page, or more
 * pages than the cap is "error", so a half-read list never unblocks an issue.
 */
export function readNativeBlockers(
  fetchPage: (page: number) => { code: number; out: string },
  repoPath: string,
): NativeBlocker[] | "error" {
  const repo = repoPath.toLowerCase()
  const out: NativeBlocker[] = []
  for (let page = 1; page <= NATIVE_MAX_PAGES; page++) {
    const res = fetchPage(page)
    if (res.code !== 0) return page === 1 && /HTTP 404|Not Found/i.test(res.out) ? [] : "error"
    let items: unknown
    try {
      // GitHub answers an empty list as "[]"; empty output is malformed.
      if (!res.out.trim()) return "error"
      items = JSON.parse(res.out)
    } catch {
      return "error"
    }
    if (!Array.isArray(items)) return "error"
    for (const raw of items as any[]) {
      if (!Number.isInteger(raw?.number)) return "error"
      const url = typeof raw.repository_url === "string" ? raw.repository_url : ""
      out.push({ number: raw.number, sameRepo: !url || url.toLowerCase().endsWith(repo), closed: String(raw.state).toLowerCase() === "closed" })
    }
    if (items.length < NATIVE_PAGE_SIZE) return out
  }
  return "error"
}

/**
 * Which `slice` + `status:blocked` issues can go back to `status:ready`: every
 * recorded blocker (the body's "Blocked by" section and GitHub's native
 * blocked-by relationships) is a closed issue or a merged PR. Conservative:
 * any free-text gate, unknown state, PR closed unmerged, or no recorded
 * blocker at all keeps the issue blocked. Issues a slice is working on (a
 * record or a slice PR) and `ops:manual` issues are never touched: their
 * `status:blocked` is not a planning gate.
 */
export function planUnblocks(input: {
  issues: IssueInfo[]
  records: { issue: number }[]
  prBranches: string[]
  itemState: (n: number) => string | undefined
  native: (n: number) => NativeBlocker[] | "error"
}): { flip: { issue: number; blockers: number[] }[]; keep: { issue: number; why: string }[] } {
  const flip: { issue: number; blockers: number[] }[] = []
  const keep: { issue: number; why: string }[] = []
  const known = new Set(input.records.map((r) => r.issue))
  for (const issue of [...input.issues].sort((a, b) => a.number - b.number)) {
    if (String(issue.state).toUpperCase() !== "OPEN") continue
    if (!issue.labels.includes("slice") || !issue.labels.includes("status:blocked")) continue
    if (issue.labels.includes("ops:manual")) continue
    if (known.has(issue.number) || input.prBranches.some((b) => b.startsWith(`slice/${issue.number}-`))) continue
    const section = parseBlockedBySection(issue.body ?? "")
    if (section.gates.length) {
      keep.push({ issue: issue.number, why: `gate not checkable: ${section.gates[0].slice(0, 80)}` })
      continue
    }
    const native = input.native(issue.number)
    if (native === "error") {
      keep.push({ issue: issue.number, why: "GitHub blocked-by relationships could not be read" })
      continue
    }
    const open: string[] = []
    const blockers: number[] = []
    for (const b of native) {
      if (!b.sameRepo) {
        if (!b.closed) open.push(`another repo's #${b.number}`)
        continue
      }
      if (!blockers.includes(b.number)) blockers.push(b.number)
    }
    for (const n of section.numbers) if (!blockers.includes(n)) blockers.push(n)
    if (!blockers.length && !native.length) {
      keep.push({ issue: issue.number, why: section.found ? "no blocker issue listed; the reason is elsewhere" : "no Blocked by section and no blocked-by relationship" })
      continue
    }
    for (const n of blockers) {
      if (n === issue.number) {
        open.push(`#${n} (itself)`)
        continue
      }
      const state = input.itemState(n)
      if (state === undefined) open.push(`#${n} (unknown)`)
      else if (state === "UNMERGED") open.push(`#${n} (PR closed unmerged)`)
      else if (!blockerDone(state)) open.push(`#${n}`)
    }
    if (open.length) keep.push({ issue: issue.number, why: `blocked by ${open.join(", ")}` })
    else flip.push({ issue: issue.number, blockers })
  }
  return { flip, keep }
}

/**
 * A "Blocked by" gate that is really an undecided owner question (ADR 0030).
 * The spec form the decision recorder handles ("PRD Open question 3") and
 * explicit external gates stay as they are.
 */
export function ownerDecisionGate(gate: string): boolean {
  if (/^external\b/i.test(gate) || /\b(?:PRD|spec)\s+open questions?\s+\d/i.test(gate)) return false
  return /\b(?:open|owner'?s?)\s+(?:owner\s+)?questions?\b|\b(?:decisions?|decides?|choice|choose|answers?)\b/i.test(gate)
}

/**
 * Plan the labels for a new slice issue. The status label is decided here, in
 * code, from the body's "Blocked by" section, so a slice can never leave
 * planning with no status (the slice tick only sees `slice` + `status:blocked`
 * to unblock and `status:ready` to start). Any status label the caller passes
 * is ignored. Conservative: a free-text gate, an unknown blocker, a PR closed
 * unmerged or a self reference keeps the slice blocked. A body with no
 * "Blocked by" section is refused: say `none` explicitly.
 */
export function planSliceCreate(input: {
  body: string
  labels?: string[]
  itemState: (n: number) => string | undefined
  /** the tickets that own a number that is a PR; undefined for a ticket */
  blockerPR?: (n: number) => number[] | undefined
}): { ok: true; status: "status:ready" | "status:blocked"; labels: string[]; why: string; epic?: number } | { ok: false; error: string } {
  const section = parseBlockedBySection(input.body ?? "")
  if (!section.found) {
    return { ok: false, error: 'the body has no "Blocked by" section; add one (write `none` when nothing blocks the slice) so the status label can be decided' }
  }
  const undecided = section.gates.find(ownerDecisionGate)
  if (undecided) {
    return { ok: false, error: `"${undecided.slice(0, 100)}" is a decision the owner still has to make, and neither his board nor the slice tick can read it there. Open an issue labelled \`question\` for it (question, background, 2 to 4 options with consequences, recommendation) and list it as "- #N" (ADR 0030)` }
  }
  const labels = [...new Set(["slice", ...(input.labels ?? []).map((l) => l.trim()).filter((l) => l && !l.startsWith("status:"))])]
  const waiting: string[] = section.gates.map((g) => `gate: ${g.slice(0, 80)}`)
  for (const n of section.numbers) {
    const state = input.itemState(n)
    if (state === undefined) waiting.push(`#${n} (unknown)`)
    else if (state === "UNMERGED") waiting.push(`#${n} (PR closed unmerged)`)
    else if (!blockerDone(state)) waiting.push(`#${n}`)
  }
  // Dependencies are between tickets (ADR 0040): a PR is refused by name.
  const prs = input.blockerPR ? prBlockers(input.body, input.blockerPR) : []
  if (prs.length) {
    const fix = prs.map(({ pr, tickets }) => tickets.length ? `list ${tickets.map((t) => `#${t}`).join(", ")} instead of PR #${pr}` : `PR #${pr} has no ticket: remove it if it has merged, else open a ticket for it and list that`)
    return { ok: false, error: `"Blocked by" names a pull request, and dependencies are only between tickets: ${fix.join("; ")} (ADR 0040)` }
  }
  const epic = parseParentEpic(input.body ?? "")
  if (waiting.length) return { ok: true, status: "status:blocked", labels: [...labels, "status:blocked"], why: `waiting on ${waiting.join(", ")}`, epic }
  return { ok: true, status: "status:ready", labels: [...labels, "status:ready"], why: "no open blocker", epic }
}

/** How long a terminal notice being sent stays claimed; an older claim was abandoned. */
export const NOTICE_CLAIM_MS = 5 * 60_000

/**
 * Claim the terminal notice for `kind` under the slice lock, so the monitor's
 * instances and the slice tick send it once between them. A claim on another
 * kind, or an abandoned one, is taken over.
 */
export function claimNotice(
  update: (mutate: (current: SliceRecord | undefined) => SliceRecord | undefined) => unknown,
  kind: NonNullable<SliceRecord["terminal"]>["kind"],
  now = Date.now(),
): "mine" | "sent" | "busy" {
  let claim: "mine" | "sent" | "busy" = "sent"
  update((current) => {
    if (!current) return current
    const terminal = current.terminal?.kind === kind ? current.terminal : { kind }
    if (terminal.notified) return current
    if (terminal.claimedAt !== undefined && now - terminal.claimedAt < NOTICE_CLAIM_MS) {
      claim = "busy"
      return current
    }
    claim = "mine"
    return { ...current, terminal: { ...terminal, claimedAt: now } }
  })
  return claim
}

/**
 * Settle the claim `claimNotice` took at `claimedAt`: notified when delivered,
 * released when not. A claim another sender took over since is left to it.
 */
export function settleNotice(
  update: (mutate: (current: SliceRecord | undefined) => SliceRecord | undefined) => unknown,
  delivered: boolean,
  claimedAt: number,
): void {
  update((current) => {
    if (!current?.terminal) return current
    const terminal = { ...current.terminal, ...(delivered ? { notified: true } : {}) }
    if (terminal.claimedAt === claimedAt) terminal.claimedAt = undefined
    return { ...current, terminal }
  })
}
