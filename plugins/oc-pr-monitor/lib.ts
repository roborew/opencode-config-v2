import { createHash } from "node:crypto"
/**
 * oc-pr-monitor — the zero-token PR wait loop (blueprint §7.3).
 *
 * Pure helpers, unit-tested in tests/plugins/oc-pr-monitor.test.ts. index.ts
 * registers prmon_watch/prmon_status and runs the timer loop.
 *
 * While a watch is active the plugin polls GitHub on a plain timer — no model
 * calls happen between wakes. A wake lists only the NEW unresolved threads and
 * the failed checks; the slice session answers each with a fix commit+push or
 * a "Won't fix, because…" reply. READY = every thread resolved and ci-ok (the
 * required check aggregate) passed. The round cap is 5.
 *
 * Repos may add two gates in AGENTS.md (ADR 0018): wait for named thread
 * reviewers, then a one-off Claude review stage whose comments follow
 * docs/plan/claude-review-contract.md.
 */

import type { ClaudeReviewer, ThreadsReviewer } from "./config"

/**
 * Where a watch is stored. Plugin storage is shared by every project's
 * instance, so the key carries the project (ADR 0021).
 */
export function watchStorageKey(canonical: string, slice: number): string {
  return `watches/${createHash("sha256").update(canonical).digest("hex").slice(0, 12)}/${slice}`
}

export type ThreadSnapshot = {
  id: string
  resolved: boolean
  lastBody: string
}

export type CheckSnapshot = {
  name: string
  state: string // pass | fail | pending | skipping | cancelled | neutral
}

export type PRComment = { author: string; createdAt: string; body: string; /** last edit (CodeRabbit edits its summary comment in place) */ updatedAt?: string }

export type PRSnapshot = {
  threads: ThreadSnapshot[]
  checks: CheckSnapshot[]
  state: string // OPEN | MERGED | CLOSED
  checkPage?: { hasNextPage: boolean; endCursor?: string }
  /** set when older comments exist than the ones fetched */
  commentCursor?: string
  /** the PR head commit, and the login the monitor posts as */
  head?: string
  viewer?: string
  createdAt?: string
  reviews?: { author: string; state: string; submittedAt?: string }[]
  comments?: PRComment[]
  labels?: string[]
  labelEvents?: { name: string; createdAt: string }[]
}

export type WakeSummary = {
  newUnresolvedThreads: { id: string; body: string }[]
  failedChecks: { name: string; state: string }[]
  threadsOpen: number
}

/** Only the new unresolved threads (new or changed since the last snapshot) and the failed checks. */
export function diffSnapshot(prev: PRSnapshot | undefined, next: PRSnapshot): WakeSummary {
  const known = new Map((prev?.threads ?? []).map((t) => [t.id, t]))
  const newUnresolvedThreads = next.threads
    .filter((t) => !t.resolved)
    .filter((t) => {
      const before = known.get(t.id)
      return !before || before.lastBody !== t.lastBody || (before.resolved && !t.resolved)
    })
    .map((t) => ({ id: t.id, body: t.lastBody }))
  const failedChecks = next.checks
    .filter((c) => ["fail", "error", "cancelled"].includes(c.state.toLowerCase()))
    .filter((c) => !(prev?.checks ?? []).some((p) => p.name === c.name && p.state === c.state))
    .map((c) => ({ name: c.name, state: c.state }))
  return {
    newUnresolvedThreads,
    failedChecks,
    threadsOpen: next.threads.filter((t) => !t.resolved).length,
  }
}

/** READY requires every thread resolved and the required check aggregate (ci-ok) passed. */
export function isReady(snapshot: PRSnapshot): boolean {
  if (snapshot.threads.some((t) => !t.resolved)) return false
  const ciOk = snapshot.checks.find((c) => c.name.toLowerCase() === "ci-ok")
  if (!ciOk) return false
  return ciOk.state.toLowerCase() === "pass"
}

/** The compact wake text sent to the slice session. */
export function wakeText(slice: number, pr: number, summary: WakeSummary, round: number): string {
  const parts: string[] = [`PR #${pr} (slice #${slice}) changed — round ${round}.`]
  if (summary.newUnresolvedThreads.length > 0) {
    parts.push("New unresolved review threads:")
    for (const t of summary.newUnresolvedThreads) parts.push(`  - ${t.body.slice(0, 300)}`)
  }
  if (summary.failedChecks.length > 0) {
    parts.push("Failed checks:")
    for (const c of summary.failedChecks) parts.push(`  - ${c.name} (${c.state}) — fix it or report why it can't be fixed`)
  }
  if (summary.newUnresolvedThreads.length === 0 && summary.failedChecks.length === 0) {
    parts.push(`No new unresolved threads and no failed checks (${summary.threadsOpen} threads still open).`)
  }
  parts.push("Fix each item (commit, push) or reply \"Won't fix, because…\" and resolve it. Never merge; the user merges.")
  return parts.join("\n")
}

/**
 * Normalize GitHub CheckRun conclusions and StatusContext states at the API
 * boundary, so all monitor decisions use the same internal vocabulary.
 * Sources: https://docs.github.com/en/rest/checks/runs?apiVersion=2022-11-28#create-a-check-run
 * https://docs.github.com/en/rest/commits/statuses?apiVersion=2022-11-28#create-a-commit-status
 */
function normalizeCheckState(value: unknown): string {
  const state = String(value ?? "pending").toLowerCase()
  if (state === "success") return "pass"
  if (["failure", "error", "timed_out", "action_required", "stale"].includes(state)) return "fail"
  if (state === "skipped") return "skipping"
  return state
}

/** GraphQL drops the "[bot]" suffix that REST and the repo config use. */
function login(author: any): string {
  const name = String(author?.login ?? "")
  return name && author?.__typename === "Bot" && !name.endsWith("[bot]") ? `${name}[bot]` : name
}

/** Extract the snapshot from a GitHub graphql response for a PR. */
export function parsePRGraphql(json: any): PRSnapshot {
  const pr = json?.data?.repository?.pullRequest
  const threads: ThreadSnapshot[] = (pr?.reviewThreads?.nodes ?? []).map((t: any, i: number) => ({
    id: String(t?.id ?? `thread-${i}`),
    resolved: t?.isResolved === true,
    lastBody: String(t?.comments?.nodes?.at(-1)?.body ?? "").trim(),
  }))
  const rawChecks: any[] = pr?.statusCheckRollup?.contexts?.nodes ?? []
  const checks: CheckSnapshot[] = rawChecks.map((c: any) => ({
    name: String(c?.name ?? c?.context ?? "check"),
    state: normalizeCheckState(c?.conclusion ?? c?.state),
  }))
  const page = pr?.statusCheckRollup?.contexts?.pageInfo
  const nodes = (connection: any): any[] => (connection?.nodes ?? []).filter(Boolean)
  return {
    head: pr?.headRefOid ? String(pr.headRefOid) : undefined,
    viewer: json?.data?.viewer?.login ? String(json.data.viewer.login) : undefined,
    createdAt: pr?.createdAt ? String(pr.createdAt) : undefined,
    commentCursor: pr?.comments?.pageInfo?.hasPreviousPage ? String(pr.comments.pageInfo.startCursor ?? "") || undefined : undefined,
    reviews: nodes(pr?.reviews).map((r) => ({ author: login(r.author), state: String(r.state ?? ""), ...(r.submittedAt ? { submittedAt: String(r.submittedAt) } : {}) })),
    comments: nodes(pr?.comments).map((c) => ({ author: login(c.author), createdAt: String(c.createdAt ?? ""), body: String(c.body ?? ""), ...(c.updatedAt ? { updatedAt: String(c.updatedAt) } : {}) })),
    labels: nodes(pr?.labels).map((l) => String(l.name)),
    labelEvents: nodes(pr?.labelEvents)
      .filter((e) => e.label?.name)
      .map((e) => ({ name: String(e.label.name), createdAt: String(e.createdAt ?? "") })),
    threads,
    checks,
    state: String(pr?.state ?? "OPEN").toUpperCase(),
    checkPage: page ? { hasNextPage: page.hasNextPage === true, endCursor: page.endCursor ?? undefined } : undefined,
  }
}

const HOUR = 3_600_000
const time = (iso: string | undefined): number => Date.parse(iso ?? "") || 0
const byAuthor = (authors: string[]) => {
  const allowed = new Set(authors.map((a) => a.toLowerCase()))
  return (author: string) => allowed.has(author.toLowerCase())
}

export type ThreadGate = {
  /** reviewers READY still waits for */
  waiting: string[]
  /** reviewers that have submitted a PR review, now or earlier */
  reviewed: string[]
  /**
   * Queue reviewers (those with a `request`) whose review the shared queue
   * must fetch (ADR 0032): their notice is newer than their last review, or
   * nothing at all arrived within `timeout_hours`. Never asked from here.
   */
  owed: { name: string; why: "limited" | "missing" }[]
  /** queue reviewers held for the queue: owed, or the PR carries coderabbit:queued */
  queued: string[]
  /** reviewers given up on */
  notes: string[]
  /** reviewers whose bot said it is rate-limited, and when it can review again */
  limited: { name: string; until: number }[]
}

/** The overlay a PR carries while it waits in the shared CodeRabbit queue (ADR 0032). */
export const QUEUED_LABEL = "coderabbit:queued"

const LIMIT_NOTICE = /review limit reached|rate limited by coderabbit|rate limit exceeded/i

/** Minutes until the bot can review again, from its notice ("available in 1 hour and 20 minutes"). */
export function limitMinutes(body: string): number | undefined {
  const m = body.match(/available in\s+(?:(\d+)\s*hours?)?\s*(?:and\s*)?(?:(\d+)\s*minutes?)?/i)
  if (!m || (m[1] === undefined && m[2] === undefined)) return undefined
  return Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)
}

/** When an allowed author last submitted a review (0 when never). */
export function lastReviewAt(snapshot: PRSnapshot, authors: string[]): number {
  const allowed = byAuthor(authors)
  return Math.max(0, ...(snapshot.reviews ?? []).filter((r) => allowed(r.author) && r.state.toUpperCase() !== "PENDING").map((r) => time(r.submittedAt)))
}

/**
 * A reviewer's rate-limit notice that is newer than its last review: the
 * review it owes is held back, not refused (ADR 0023). Its time is the
 * notice's last edit, since CodeRabbit edits its summary comment in place;
 * `until` is when the notice says it can review again.
 */
export function limitNotice(snapshot: PRSnapshot, reviewer: Pick<ThreadsReviewer, "authors">): { at: number; until: number } | undefined {
  const allowed = byAuthor(reviewer.authors)
  const notice = (snapshot.comments ?? [])
    .filter((c) => allowed(c.author) && LIMIT_NOTICE.test(c.body))
    .map((c) => ({ at: time(c.updatedAt ?? c.createdAt), body: c.body }))
    .sort((x, y) => x.at - y.at)
    .at(-1)
  if (!notice) return undefined
  if (lastReviewAt(snapshot, reviewer.authors) >= notice.at) return undefined
  return { at: notice.at, until: notice.at + (limitMinutes(notice.body) ?? 60) * 60_000 }
}

/** Whether the bot did anything after `since`: a review, or a comment it posted or edited. */
function activeSince(snapshot: PRSnapshot, authors: string[], since: number): boolean {
  const allowed = byAuthor(authors)
  if (lastReviewAt(snapshot, authors) > since) return true
  // A review with no time on it (an older read) counts as fresh.
  if ((snapshot.reviews ?? []).some((r) => allowed(r.author) && r.state.toUpperCase() !== "PENDING" && !r.submittedAt)) return true
  return (snapshot.comments ?? []).some((c) => allowed(c.author) && time(c.updatedAt ?? c.createdAt) > since)
}

/** When the queue label was last added, if the PR carries it; undefined otherwise. */
export function queuedLabelAt(snapshot: PRSnapshot): number | undefined {
  if (!(snapshot.labels ?? []).includes(QUEUED_LABEL)) return undefined
  return Math.max(0, ...(snapshot.labelEvents ?? []).filter((e) => e.name === QUEUED_LABEL).map((e) => time(e.createdAt)))
}

/**
 * Reviewed means a submitted PR review by an allowed author, on any head,
 * unless the reviewer has since said it is rate-limited.
 *
 * A reviewer with a `request` is fetched through the shared CodeRabbit queue
 * (ADR 0032), and nothing here asks it. It is waited for, never given up on,
 * while its rate-limit notice is newer than its last review, while the PR
 * carries `coderabbit:queued` and no review has landed since, and when
 * nothing at all came from it within `timeout_hours` of `since` (the PR
 * opening or its head last moving): those are `owed`, and the queue asks.
 * If it posted something (say "Review skipped") but no review, it is given
 * up on at the timeout as before.
 *
 * Only the first reviewer with a `request` is the queue's; every other
 * reviewer keeps the plain wait: its timeout, or the time its notice gives
 * plus its timeout.
 */
export function threadGate(
  snapshot: PRSnapshot,
  reviewers: ThreadsReviewer[],
  now: number,
  openedAt: number,
  alreadyReviewed: string[] = [],
  /** when the head last moved, when known (the queue file records it) */
  headMovedAt = 0,
): ThreadGate {
  const gate: ThreadGate = { waiting: [], reviewed: [], owed: [], queued: [], notes: [], limited: [] }
  const since = Math.max(openedAt, headMovedAt)
  const labelAt = queuedLabelAt(snapshot)
  // The queue asks for one reviewer, the first with a `request` (CodeRabbit);
  // any other keeps the plain wait.
  const queueReviewer = reviewers.find((r) => r.request)
  for (const reviewer of reviewers) {
    const limit = limitNotice(snapshot, reviewer)
    const last = lastReviewAt(snapshot, reviewer.authors)
    const allowed = byAuthor(reviewer.authors)
    const reviewed = alreadyReviewed.includes(reviewer.name) || (snapshot.reviews ?? []).some((r) => allowed(r.author) && r.state.toUpperCase() !== "PENDING")
    const timedOut = now - since >= reviewer.timeoutHours * HOUR
    if (reviewer === queueReviewer) {
      if (limit) {
        gate.waiting.push(reviewer.name)
        gate.limited.push({ name: reviewer.name, until: limit.until })
        gate.owed.push({ name: reviewer.name, why: "limited" })
        gate.queued.push(reviewer.name)
      } else if (labelAt !== undefined && last <= labelAt) {
        gate.waiting.push(reviewer.name) // queued: held until a review lands
        gate.queued.push(reviewer.name)
      } else if (timedOut && !activeSince(snapshot, reviewer.authors, since) && !(alreadyReviewed.includes(reviewer.name) && since === openedAt)) {
        gate.waiting.push(reviewer.name)
        gate.owed.push({ name: reviewer.name, why: "missing" })
        gate.queued.push(reviewer.name)
      } else if (reviewed) {
        gate.reviewed.push(reviewer.name)
      } else if (timedOut) {
        gate.notes.push(`${reviewer.name} did not review within ${reviewer.timeoutHours} h`)
      } else {
        gate.waiting.push(reviewer.name)
      }
    } else if (limit) {
      if (now >= limit.until + reviewer.timeoutHours * HOUR) {
        gate.notes.push(`${reviewer.name} did not review within ${reviewer.timeoutHours} h of its rate limit lifting`)
      } else {
        gate.waiting.push(reviewer.name)
        gate.limited.push({ name: reviewer.name, until: limit.until })
      }
    } else if (reviewed) {
      gate.reviewed.push(reviewer.name)
    } else if (now - openedAt >= reviewer.timeoutHours * HOUR) {
      gate.notes.push(`${reviewer.name} did not review within ${reviewer.timeoutHours} h`)
    } else {
      gate.waiting.push(reviewer.name)
    }
  }
  return gate
}

export type ClaudeItem = {
  id: string
  severity: "required" | "recommended" | "human" | "fyi"
  title: string
  file?: string | null
  line?: number | null
  problem?: string
  fix?: string
  done_when?: string
}

type CommentBase = { key: string; createdAt: string; reviewSha: string }
export type ClaudeReview = CommentBase & { kind: "review"; verdict: "clear" | "changes-needed"; items: ClaudeItem[] }
export type ClaudeAnswer = { id: string; status: "fixed" | "declined" | "deferred"; commits?: unknown; issue?: unknown; reason?: unknown }
export type ClaudeResponse = CommentBase & { kind: "response"; items: ClaudeAnswer[] }
/** `verifiedSha`: the head this verification covers (marker `sha=`, JSON `verified_sha`), when it names one. */
export type ClaudeVerify = CommentBase & { kind: "verify"; result: "all-verified" | "open-items"; openItems: number; verifiedSha?: string }
export type InvalidComment = { kind: "invalid"; of: "review" | "response" | "verify"; createdAt: string; reason: string }
export type ClaudeComment = ClaudeReview | ClaudeResponse | ClaudeVerify | InvalidComment

const MARKER = /^<!-- claude-review v1 kind=(review|response|verify)((?: [a-z_]+=\S+)*) -->$/

/** Contract SHAs may be abbreviated in places; compare by prefix. */
export const sameSha = (a: unknown, b: unknown): boolean => {
  const x = String(a ?? "").toLowerCase()
  const y = String(b ?? "").toLowerCase()
  return x.length >= 7 && y.length >= 7 && (x.startsWith(y) || y.startsWith(x))
}

/**
 * Read one PR comment against the v1 contract. Returns undefined for anything
 * that is not a trusted v1 comment (other authors, no marker, legacy marker),
 * and kind "invalid" for a trusted one whose JSON cannot be relied on.
 */
export function parseClaudeComment(comment: PRComment, authors: string[], pr: number): ClaudeComment | undefined {
  if (!byAuthor(authors)(comment.author)) return undefined
  const text = comment.body.replace(/\r\n/g, "\n").trimEnd()
  const marker = text.slice(text.lastIndexOf("\n") + 1).trim().match(MARKER)
  if (!marker) return undefined
  const kind = marker[1] as "review" | "response" | "verify"
  const attributes = Object.fromEntries(marker[2]!.trim().split(" ").map((pair) => pair.split("=")))
  const invalid = (reason: string): ClaudeComment => ({
    kind: "invalid",
    of: kind,
    createdAt: comment.createdAt,
    reason: `${kind} by ${comment.author} at ${comment.createdAt}: ${reason}`,
  })

  let json: any
  try {
    json = JSON.parse([...text.matchAll(/^```json[ \t]*\n([\s\S]*?)\n```[ \t]*$/gm)].at(-1)?.[1] ?? "")
  } catch {
    return invalid("the JSON block is missing or does not parse")
  }
  if (json?.schema !== "claude-review/v1" || json.kind !== kind) return invalid("wrong schema or kind")
  if (!Array.isArray(json.items)) return invalid("items must be a list")
  const items: any[] = json.items
  const every = (field: string, values: string[]) => items.every((i) => typeof i?.id === "string" && values.includes(i[field]))
  const base = { key: `${comment.createdAt} ${marker[2]!.trim()}`, createdAt: comment.createdAt }

  if (kind === "review") {
    const sha = json.reviewed_sha
    if (!sameSha(sha, attributes.sha)) return invalid("reviewed_sha does not match the marker")
    if (json.pr !== undefined && json.pr !== pr) return invalid(`it is for PR ${json.pr}`)
    if (!every("severity", ["required", "recommended", "human", "fyi"])) return invalid("unknown severity or missing id")
    if (!items.every((i) => /^C\d+$/.test(i.id) && typeof i.title === "string")) return invalid("items need a C<n> id and a title")
    if (new Set(items.map((i) => i.id)).size !== items.length) return invalid("duplicate item ids")
    const actionable = items.some((i) => i.severity === "required" || i.severity === "recommended")
    if (json.verdict !== (actionable ? "changes-needed" : "clear")) return invalid("verdict does not match the items")
    return { ...base, kind, reviewSha: sha, verdict: json.verdict, items }
  }

  if (!sameSha(json.review_sha, attributes.review_sha)) return invalid("review_sha does not match the marker")
  if (kind === "response") {
    if (!every("status", ["fixed", "declined", "deferred"])) return invalid("unknown status or missing id")
    return { ...base, kind, reviewSha: json.review_sha, items }
  }
  const checks = ["verified", "not-addressed", "regressed", "decline-accepted", "decline-disputed"]
  if (!every("check", checks)) return invalid("unknown check or missing id")
  if (json.result !== "all-verified" && json.result !== "open-items") return invalid("unknown result")
  const openItems = items.filter((i) => ["not-addressed", "regressed", "decline-disputed"].includes(i.check)).length
  if (json.result === "all-verified" && openItems > 0) return invalid("all-verified with open items")
  const verified = json.verified_sha ?? attributes.sha
  if (json.verified_sha !== undefined && attributes.sha !== undefined && !sameSha(json.verified_sha, attributes.sha)) return invalid("verified_sha does not match the marker")
  return { ...base, kind, reviewSha: json.review_sha, result: json.result, openItems, ...(verified ? { verifiedSha: String(verified) } : {}) }
}

/** Where a response falls short of the contract for the review it answers. */
function responseProblems(review: ClaudeReview, response: ClaudeResponse): string[] {
  const text = (value: unknown) => typeof value === "string" && value.trim() !== ""
  return review.items
    .filter((i) => i.severity === "required" || i.severity === "recommended")
    .flatMap((item) => {
      const answer = response.items.find((a) => a.id === item.id)
      if (!answer) return [`${item.id} is not answered`]
      if (answer.status === "fixed") {
        return Array.isArray(answer.commits) && answer.commits.length ? [] : [`${item.id} is fixed but lists no commits`]
      }
      if (!text(answer.reason)) return [`${item.id} is ${answer.status} without a reason`]
      if (answer.status === "deferred") return Number(answer.issue) > 0 ? [] : [`${item.id} is deferred without an issue`]
      return item.severity === "required" ? [`${item.id} is required, so it cannot be declined`] : []
    })
}

type ClaudePhase = "review" | "verify"

/** What the monitor remembers about the Claude stage of one PR. */
export type ClaudeMemory = {
  /** when status:claude-review was set, and what was being waited for */
  since?: number
  phase?: ClaudePhase
  /** when the stage let the PR go to the human; claude:rereview, or new commits after Claude's sign-off, reopen it */
  closedAt?: number
  /** the PR head when the stage closed: a close that Claude's sign-off does not cover (a timeout) holds for this head only */
  closedHead?: string
  /** the note that READY carried */
  note?: string
  /** key of the last wake sent to the worker */
  wokenFor?: string
  /** when a late Claude review or verification replaced a timeout hand-off: a claude:needs-human put on before this is that hand-off's, not the owner's hold */
  handoffClearedAt?: number
}

/** A close that was a timeout (no Claude comment arrived in time), not a Claude-backed READY. */
export const isTimeoutClose = (memory: ClaudeMemory): boolean =>
  memory.closedAt !== undefined && /not received within/.test(memory.note ?? "")

/**
 * A Claude review or verification posted after a timeout handed the PR to the
 * owner. The timeout only stood in for the missing comment, so once it
 * arrives the stage reopens and the comment is acted on (blocshed #161,
 * 17 Dec 2026: the review came after the 3 h timeout and was ignored, and the
 * PR kept going back to the owner).
 */
export function lateClaudeComment(parsed: ClaudeComment[], memory: ClaudeMemory, since = 0, head?: string): boolean {
  if (!isTimeoutClose(memory)) return false
  return parsed.some((c) => {
    if (time(c.createdAt) <= memory.closedAt! || time(c.createdAt) < since) return false
    if (c.kind === "review") return true
    // A verification only answers the timeout if it covers the head that timed
    // out; one for an earlier head leaves the hand-off with the owner.
    return c.kind === "verify" && (!c.verifiedSha || !head || sameSha(c.verifiedSha, head))
  })
}

export type ClaudeDecision = { reopened?: boolean; /** reopened by a Claude comment that came after a timeout */ late?: boolean } & (
  | { action: "ready"; note?: string }
  | { action: "wait"; phase: ClaudePhase }
  | { action: "wake"; review: ClaudeReview; key: string; problems?: string[] }
  | { action: "hold" } // the worker is answering; nothing to do
)

/** The gate table (ADR 0018), applied once threads are resolved and ci-ok passed. */
export function claudeGate(input: {
  snapshot: PRSnapshot
  reviewer: ClaudeReviewer
  pr: number
  now: number
  memory: ClaudeMemory
  log?: (message: string) => void
}): ClaudeDecision {
  const { snapshot, reviewer, pr, now, memory, log } = input
  const labels = snapshot.labels ?? []
  const head = snapshot.head
  const rereviewAt = rereviewTime(snapshot)
  const parsed = (snapshot.comments ?? [])
    .map((c) => parseClaudeComment(c, reviewer.authors, pr))
    .filter((c): c is ClaudeComment => c !== undefined)
  const late = lateClaudeComment(parsed, memory, rereviewAt, head)
  const reopened = memory.closedAt !== undefined && (rereviewAt > memory.closedAt || late)
  const newest = <T extends ClaudeComment["kind"]>(kind: T, match: (c: Extract<ClaudeComment, { kind: T }>) => boolean) =>
    parsed
      .filter((c): c is Extract<ClaudeComment, { kind: T }> => c.kind === kind)
      .filter(match)
      .sort((a: any, b: any) => time(a.createdAt) - time(b.createdAt))
      .at(-1)
  // Claude's sign-off covers one head. Commits after it (even an empty
  // retrigger) leave the merge gate nothing it may act on, so the stage
  // reopens for a verification of the new head.
  const covered = signedOffSha(parsed, rereviewAt)
  const drifted = Boolean(head && covered && !sameSha(head, covered))
  // A close holds for the head it was made at. One recorded before closedHead
  // existed holds only when there is no sign-off to read (a timeout): with a
  // sign-off the result is read again, so its note is never a stale one.
  const heldHere = !head || (memory.closedHead !== undefined ? sameSha(memory.closedHead, head) : covered === undefined)
  if (memory.closedAt !== undefined && !reopened && heldHere) return { action: "ready", ...(memory.note ? { note: memory.note } : {}) }
  const state = reopened ? { reopened, ...(late ? { late } : {}) } : {}
  if (labels.includes("claude:skip")) return { ...state, action: "ready" }
  for (const c of parsed) if (c.kind === "invalid") log?.(`ignoring an invalid Claude comment — ${c.reason}`)

  const since = reopened || memory.since === undefined ? undefined : Math.max(memory.since, rereviewAt)
  const waitFor = (phase: ClaudePhase): ClaudeDecision => {
    const timedOut = since !== undefined && (memory.phase ?? phase) === phase && now - since >= reviewer.timeoutHours * HOUR
    if (!timedOut) return { ...state, action: "wait", phase }
    const what = phase === "review" ? "review" : "verification"
    return { ...state, action: "ready", note: `Claude ${what} not received within ${reviewer.timeoutHours} h` }
  }

  const review = newest("review", (c) => time(c.createdAt) >= rereviewAt)
  if (!review) return waitFor("review")
  // Only answers newer than this review count: a re-review may reuse its SHA.
  const answers = (c: CommentBase) => time(c.createdAt) >= time(review.createdAt) && sameSha(c.reviewSha, review.reviewSha)
  // A verification answers a clear review too (head drift after it).
  const verify = newest("verify", answers)
  if (verify) {
    if (drifted && verify.verifiedSha) return waitFor("verify")
    const summary =
      verify.result === "all-verified" ? "all verified" : `${verify.openItems} items open, see comment`
    return { ...state, action: "ready", note: `Claude verification: ${summary}` }
  }
  if (review.verdict === "clear") return drifted ? waitFor("verify") : { ...state, action: "ready" }
  const answered = newest("response", answers)
  const broken = newest("invalid", (c) => c.of === "response" && time(c.createdAt) >= time(review.createdAt))
  const latestIsBroken = broken && (!answered || time(broken.createdAt) > time(answered.createdAt))
  const problems = latestIsBroken ? [broken.reason] : answered ? responseProblems(review, answered) : []
  if (answered && !latestIsBroken && problems.length === 0) return waitFor("verify")

  // One wake for the review, and one more if the response needs correcting.
  const correction = `${review.key} correction`
  const key = problems.length ? correction : review.key
  const woken = memory.wokenFor === key || memory.wokenFor === correction
  if (woken && !reopened) return { ...state, action: "hold" }
  return { ...state, action: "wake", review, key, ...(problems.length ? { problems } : {}) }
}

/**
 * The head Claude last signed off: a verification of the newest review (its
 * verified sha), or a clear review (its reviewed sha). Undefined when there
 * is no sign-off yet, or the sign-off names no head (then it is taken to cover
 * whatever head there is, as before).
 */
export function signedOffSha(parsed: ClaudeComment[], since = 0): string | undefined {
  const { review, verify } = currentClaudeRound(parsed, since)
  if (!review) return undefined
  if (verify) return verify.verifiedSha
  return review.verdict === "clear" ? review.reviewSha : undefined
}

/** The newest review since `since` (a claude:rereview), and the newest verification answering it. */
export function currentClaudeRound(parsed: ClaudeComment[], since = 0): { review?: ClaudeReview; verify?: ClaudeVerify } {
  const sorted = parsed.filter((c) => c.kind !== "invalid" && time(c.createdAt) >= since).sort((a, b) => time(a.createdAt) - time(b.createdAt))
  const review = sorted.filter((c): c is ClaudeReview => c.kind === "review").at(-1)
  if (!review) return {}
  const verify = sorted
    .filter((c): c is ClaudeVerify => c.kind === "verify" && time(c.createdAt) >= time(review.createdAt) && sameSha(c.reviewSha, review.reviewSha))
    .at(-1)
  return { review, verify }
}

/** When claude:rereview was last added, if it is on the PR; 0 otherwise. */
export function rereviewTime(snapshot: PRSnapshot): number {
  if (!(snapshot.labels ?? []).includes("claude:rereview")) return 0
  return Math.max(0, ...(snapshot.labelEvents ?? []).filter((e) => e.name === "claude:rereview").map((e) => time(e.createdAt)))
}

/** The wake text carrying the Claude items the worker must act on. */
export function claudeWakeText(slice: number, pr: number, review: ClaudeReview, round: number, problems: string[] = []): string {
  const items = review.items
    .filter((i) => i.severity === "required" || i.severity === "recommended")
    .sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)))
  const sha = review.reviewSha
  return [
    ...(problems.length
      ? [
          `PR #${pr} (slice #${slice}): your response to the Claude review is not valid — round ${round}.`,
          ...problems.map((p) => `  - ${p}`),
          `Finish what is missing, then correct that same comment: \`gh pr comment ${pr} --edit-last --body-file <file>\`. First check that this account's last comment is your response; if not, edit the response by its id with \`gh api\`.`,
        ]
      : [`PR #${pr} (slice #${slice}): the Claude review asks for changes — round ${round}.`]),
    "Items:",
    ...items.map((i) =>
      [
        `${i.id} [${i.severity}] ${i.title}`,
        i.file ? `  Where: ${i.file}${i.line ? `:${i.line}` : ""}` : "",
        `  Problem: ${i.problem ?? "-"}`,
        `  Fix: ${i.fix ?? "-"}`,
        `  Done when: ${i.done_when ?? "-"}`,
      ]
        .filter(Boolean)
        .join("\n"),
    ),
    "Rules:",
    "- Fix every required item (commit, then push to the slice branch only). A required item may be deferred only by opening an issue for it.",
    "- Fix each recommended item, or decline or defer it with a one-line reason (deferred needs a new issue).",
    "- Do not act on human or fyi items.",
    `- When all are handled and pushed, post exactly ONE response comment with \`gh pr comment ${pr} --body-file <file>\` in the contract's format (see the oc-pr-monitor skill): a table, the JSON block, then the marker \`<!-- claude-review v1 kind=response review_sha=${sha} head=<head sha after fixes> -->\` as the last line. Then go idle.`,
    "- Never merge, never edit Claude's comment, never post a second response to the same review. A claude:rereview brings a new review, even for the same SHA, and that one needs its own response.",
  ].join("\n")
}

/** The READY PR comment; the hidden marker names the head it was posted for. */
export function readyComment(notes: string[], posted?: { head: string; episode: number }): string {
  const extra = notes.map((n) => ` ${n}.`).join("")
  const marker = posted?.head ? ` <!-- oc-pr-monitor ready head=${posted.head} n=${posted.episode} -->` : ""
  return `READY: all review threads resolved and ci-ok green.${extra} The user reviews, tests and merges.${marker}`
}

const READY_MARKER = /<!-- oc-pr-monitor ready head=(\S+) n=(\d+) -->$/

/**
 * The READY comments the monitor's own account already posted for this head, as
 * their episode numbers (an episode ends when the PR stops being ready).
 */
export function readyEpisodes(snapshot: PRSnapshot): number[] {
  const account = (name: string) => name.toLowerCase().replace(/\[bot\]$/, "")
  const { head, viewer } = snapshot
  if (!head || !viewer) return []
  return (snapshot.comments ?? [])
    .filter((c) => account(c.author) === account(viewer))
    .map((c) => c.body.trimEnd().match(READY_MARKER))
    .filter((m) => m?.[1] === head)
    .map((m) => Number(m![2]))
}
