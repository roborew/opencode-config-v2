import { ownerDecisionPass, type DecisionApi } from "./owner-decision"
import { ownerFeedbackKey, ownerFeedbackText, ownerLogins, pendingOwnerFeedback } from "./owner-feedback"
import { createHash } from "node:crypto"
import type { ReviewConfig } from "../oc-pr-monitor/config"
import {
  claudeGate,
  claudeWakeText,
  diffSnapshot,
  isReady,
  readyComment,
  threadGate,
  wakeText,
  type ClaudeReview,
} from "../oc-pr-monitor/lib"
import type { PRView } from "../shared/pr-fetch"
import { OVERLAY_LABEL_SPECS, STAGE_LABEL_SPECS, planPipeline, pipelinePass, waitingText, type PipelineDeps } from "./pipeline"
import { NEEDS_PLANNING, triagePass } from "./triage"
import { queueSession, type QueueSession, type QueueView } from "../shared/coderabbit-queue"
import { blockerDone, claimNotice, settleNotice, isClaimed, parseBlockedBySection, parseBlockers, planUnblocks, prBlockers, sameClaudeMemory, type FollowUp, type IssueInfo, type NativeBlocker, type SliceRecord } from "./lib"

/**
 * The slice tick (ADR 0021): one idempotent pass over a project that keeps
 * slices moving without any session or timer staying alive.
 *
 *   1. merge-watch and teardown of merged or closed slice PRs
 *   2. reconcile each open slice PR: conflicts, missed CI and threads, the
 *      Claude stage, READY; then label the open PRs no slice record owns
 *      (pipeline.ts, ADR 0022)
 *   3. unblock: status:blocked slices whose blockers are all closed or merged
 *      go back to status:ready (the label is a cache of the dependency graph)
 *   4. dispatch ready issues into free slots
 *   5. heartbeat: note slices that stopped moving
 *
 * Everything is rebuilt from GitHub and the slice records on every run. Every
 * outward step is claimed in the slice record before it is sent, so a crash
 * between claim and send is retried and nothing is sent twice. All effects go
 * through `TickDeps`, which index.ts wires to gh and the OpenCode session API.
 */

export const LABELS = {
  claudeReview: "status:claude-review",
  changesRequested: "status:changes-requested",
  conflict: "status:conflict",
} as const

export const LABEL_SPECS: Record<string, { color: string; description: string }> = {
  ...STAGE_LABEL_SPECS,
  ...OVERLAY_LABEL_SPECS,
  [LABELS.changesRequested]: { color: "d93f0b", description: "Stage 3: opencode is answering the Claude review or the owner's feedback." },
  [NEEDS_PLANNING]: { color: "fbca04", description: "Made outside planning, not buildable yet: plan it, or add what the tick's comment lists." },
}

export type TickOptions = {
  maxParallel: number
  maxRounds: number
  stuckHours: number
  /** the monitor counts as dead when it has not polled for this long */
  monitorStaleMinutes: number
}

export const TICK_DEFAULTS: TickOptions = { maxParallel: 4, maxRounds: 5, stuckHours: 3, monitorStaleMinutes: 10 }

export interface TickDeps {
  now(): number
  options: TickOptions
  records(): SliceRecord[]
  update(issue: number, mutate: (current: SliceRecord | undefined) => SliceRecord | undefined): SliceRecord | undefined
  /** the slice's PR, open or not; undefined when none exists; "error" when GitHub could not be read */
  pr(record: SliceRecord): Promise<PRView | undefined | "error">
  reviewConfig(record: SliceRecord): ReviewConfig
  /** whether sandbox_gate passed on `head` or on a commit it contains */
  gatePassed(record: SliceRecord, head: string): boolean
  sessionAlive(sessionID: string): Promise<boolean>
  /** when the session last changed (a message or a tool call); undefined when unknown */
  sessionUpdated(sessionID: string): Promise<number | undefined>
  /** owner logins from the main checkout's AGENTS.md, never the slice's own (ADR 0036) */
  ownerLogins?(): string[]
  /** queue a prompt to a session; throws when it was not accepted */
  prompt(sessionID: string, text: string): Promise<void>
  /** a new worker session on the slice's own worktree, seeded with `seed`; throws on failure */
  newSession(record: SliceRecord, seed: string): Promise<string>
  worktreeExists(record: SliceRecord): boolean
  /** add and remove labels on an issue or PR; creates new labels first. false on failure */
  label(target: "issue" | "pr", number: number, add: string[], remove: string[]): boolean
  comment(target: "issue" | "pr", number: number, body: string): boolean
  /** move the slice state and its issue status label; false when refused */
  setState(record: SliceRecord, state: SliceRecord["state"]): Promise<boolean>
  /** tell the project's coordinator session; false when it could not be told */
  notify(text: string): Promise<boolean>
  /** the full teardown for a merged slice; returns its summary */
  finish(record: SliceRecord): Promise<{ done: boolean; summary: string }>
  /**
   * ADR 0038: close a merged slice's issue if it is still open (its QA lives on
   * the Trello QA card, never on the issue), clear its status labels, and close
   * its epic once no slice under it is open. Idempotent; ok:false is retried.
   */
  closeDelivered?(issue: number, pr: number): CloseResult
  block(record: SliceRecord, reason: string): Promise<void>
  /**
   * Delivered without its own PR merging: the issue is closed and nothing on
   * the branch is missing from main. "ahead" when the issue is closed but the
   * branch holds commits that are not on main; "open" while the issue is open.
   */
  delivered?(record: SliceRecord): { state: "delivered" } | { state: "ahead"; why: string } | { state: "open" } | { state: "error"; why: string }
  /** open issues labelled status:ready */
  readyIssues(): IssueInfo[] | "error"
  /** every open issue (not PRs), for the triage pass (ADR 0039) */
  openIssues?(): IssueInfo[] | "error"
  /** an issue's current labels, read just before triage labels it */
  issueLabels?(issue: number): string[] | "error"
  /** make `issue` a native sub-issue of `parent` when `parent` is an epic (no-op otherwise, or when it already is); false on failure */
  attachToEpic?(parent: number, issue: number): boolean
  /** open issues labelled slice and status:blocked */
  blockedIssues?(): IssueInfo[] | "error"
  /** GitHub's native blocked-by relationships of an issue */
  nativeBlockers?(issue: number): NativeBlocker[] | "error"
  /** status:blocked → status:ready; false when the label edit failed */
  unblock?(issue: number): boolean
  /** head branch names of the project's PRs in any state, or "error" */
  prBranches(): string[] | "error"
  /**
   * State of a number named as a blocker, undefined when unknown. A PR stands
   * for the ticket that owns it (readBlocker, ADR 0040): MERGED and UNMERGED
   * only come from a PR no ticket owns.
   */
  itemState(number: number): string | undefined
  /** the tickets owning a number `itemState` found to be a PR; undefined for a ticket or a number not read yet */
  blockerPR?(number: number): number[] | undefined
  /** the open tickets blocking `issue`, which hold its PR `pr` from merging */
  waitsFor?(issue: number, pr: number): string[] | "error"
  /** open slices with no record whose own PR has merged: their closure was missed */
  leftOpen?(): { issue: number; pr: number }[] | "error"
  start(issue: number): Promise<string>
  /** issue comments and coordinator notices still owed for slices whose record is gone */
  owed(): Owed[]
  setOwed(list: Owed[]): void
  /** true once /autopilot pause was asked for, even in the middle of a pass */
  paused(): boolean
  /** why new starts are not allowed right now (no coordinator to report to), or undefined */
  dispatchBlocked?(): Promise<string | undefined> | string | undefined
  log(message: string): void
  /** the pipeline label pass over open PRs without a slice record (pipeline.ts) */
  pipeline?: PipelineDeps
  // ---- infrastructure blockers (blockedKind "infra") ----
  /** workflow runs on a commit, or the repo's newest runs; newest first, or "error" */
  workflowRuns?(query: { head: string } | { repo: true }): WorkflowRun[] | "error"
  /** the jobs of a run's latest attempt, or "error" */
  runJobs?(runID: number): WorkflowJob[] | "error"
  /** re-run a run's failed jobs (gh run rerun --failed); false on failure */
  rerunFailed?(runID: number): boolean
  /** resume a BLOCKED slice the way slice_resume does, with `note` as the answer, and move it to `state` */
  resume?(record: SliceRecord, state: SliceRecord["state"], note: string): Promise<{ ok: true } | { ok: false; why: string }>
  /** decision issues for slices only the owner can unblock (ADR 0030) */
  decisions?: DecisionApi
  /** issue → the gate line already explained on it, so each is explained once (ADR 0037) */
  gateNotices?(): Record<string, string>
  setGateNotices?(notices: Record<string, string>): void
}

export type WorkflowRun = { id: number; createdAt: number; status: string; conclusion?: string | null }
export type WorkflowJob = {
  status: string
  conclusion?: string | null
  /** when GitHub says the job started (also set on a job that never got a runner) */
  startedAt: number
  /** a runner was assigned */
  runner: boolean
  /** steps the job ran */
  steps: number
  /** the job's name, which is the name of its check on the PR */
  name?: string
}

/** A merge summary that could not be posted yet; kept outside the slice record, which teardown removes. */
/**
 * What a slice whose record is gone still owes: its merge summary comment, the
 * coordinator notice, and (ADR 0038) closing its issue and epic. `close` is the
 * merged PR's number while the closure is still to do.
 */
export type Owed = { issue: number; comment?: string; notice?: string; close?: number }

/** The outcome of closing a delivered slice's issue and, when it is the last one, its epic. */
export type CloseResult = { ok: true; summary: string } | { ok: false; why: string }

export type TickReport = {
  paused?: boolean
  lines: string[]
  started: number[]
  freed: number[]
}

const HOUR = 3_600_000
const keep = <T>(list: T[] | undefined, item: T, max = 20): T[] => [...(list ?? []).filter((x) => x !== item), item].slice(-max)
const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 12)
/** Check states that need the worker, the same set diffSnapshot wakes on. */
const FAILED = ["fail", "error", "cancelled"]
const failed = (state: string) => FAILED.includes(state.toLowerCase())

/**
 * The key of the CI and thread feedback on a PR, shared with oc-pr-monitor so
 * the tick never repeats a wake the monitor already sent.
 */
export function feedbackKey(pr: Pick<PRView, "head" | "threads" | "checks">): string | undefined {
  const threads = pr.threads.filter((t) => !t.resolved).map((t) => `${t.id}:${hash(t.lastBody)}`).sort()
  const checks = pr.checks.filter((c) => failed(c.state)).map((c) => `${c.name}:${c.state.toLowerCase()}`).sort()
  if (!threads.length && !checks.length) return undefined
  return `feedback ${pr.head ?? ""} ${hash([...threads, "|", ...checks].join(","))}`
}

// ---------------------------------------------------------------- slots --

/**
 * A slice holds a slot while it is being built: from slice_start until its PR
 * is open and sandbox_gate passed on the PR's head. Waiting for CI, reviewers,
 * Claude or a merge never holds one, nor does a BLOCKED, merged or closed slice.
 */
export function holdsSlot(record: SliceRecord, pr: PRView | undefined | "error", gatePassed: (head: string) => boolean): boolean {
  if (record.state === "blocked" || record.cleanupComplete || record.terminal) return false
  if (pr === "error") return true // unknown: assume the slot is in use
  if (!pr) return true
  if (pr.state !== "OPEN") return false
  return !(pr.head && gatePassed(pr.head))
}

/** Ready issues to start, in priority order, skipping unmerged dependencies. */
export function pickIssues(input: {
  issues: IssueInfo[]
  records: SliceRecord[]
  prBranches: string[]
  free: number
  itemState: (n: number) => string | undefined
  /** GitHub's native blocked-by relationships, when they can be read */
  native?: (n: number) => NativeBlocker[] | "error"
}): { start: IssueInfo[]; skipped: { issue: number; why: string }[] } {
  const skipped: { issue: number; why: string }[] = []
  const known = new Set(input.records.map((r) => r.issue))
  const hasPR = (n: number) => input.prBranches.some((b) => b.startsWith(`slice/${n}-`))
  const candidates = input.issues
    .filter((i) => String(i.state).toUpperCase() === "OPEN")
    .filter((i) => !known.has(i.number) && !hasPR(i.number))
    .filter((i) => !i.labels.includes("status:cleanup-pending"))
    .sort((a, b) => {
      const high = (i: IssueInfo) => (i.labels.includes("priority:high") ? 0 : 1)
      return high(a) - high(b) || a.number - b.number
    })
  const start: IssueInfo[] = []
  for (const issue of candidates) {
    const unresolved = (n: number) => {
      const state = input.itemState(n)
      // Unknown counts as unmerged: never start on a dependency we can't see.
      // A closed issue or a merged PR is done; a PR closed unmerged is not.
      return !blockerDone(state)
    }
    const section = parseBlockedBySection(issue.body ?? "")
    if (section.gates.length) {
      // A free-text gate (an external sign-off, a date) is the user's call.
      skipped.push({ issue: issue.number, why: `gate not checkable: ${section.gates[0].slice(0, 80)}` })
      continue
    }
    const open = [...new Set([...parseBlockers(issue.body), ...section.numbers])].filter(unresolved).map((n) => `#${n}`)
    const native = input.native?.(issue.number) ?? []
    if (native === "error") open.push("blocked-by relationships unreadable")
    else for (const b of native) if (b.sameRepo ? unresolved(b.number) && !open.includes(`#${b.number}`) : !b.closed) open.push(b.sameRepo ? `#${b.number}` : `another repo's #${b.number}`)
    if (open.length) {
      skipped.push({ issue: issue.number, why: `blocked by ${open.join(", ")}` })
      continue
    }
    if (start.length >= input.free) break
    start.push(issue)
  }
  return { start, skipped }
}

// ----------------------------------------------------------- reconcile --

export type Decision =
  | { kind: "terminal"; state: "MERGED" | "CLOSED" }
  | { kind: "dispatch"; followUp: Omit<FollowUp, "claimedAt">; text: string; seed: string; overlays: { add: string[]; remove: string[] } }
  | { kind: "ready"; notes: string[] }
  | { kind: "labels"; add: string[]; remove: string[]; state?: SliceRecord["state"]; /** the PR's stage label only: not mirrored on the issue */ prOnly?: boolean }
  | { kind: "wait"; why: string }

/**
 * What one open slice PR needs, from GitHub alone. The Claude stage uses the
 * same gate table as the monitor (ADR 0018); its memory lives in the record.
 */
export function decide(input: {
  record: SliceRecord
  pr: PRView
  config: ReviewConfig
  now: number
  monitorAlive: boolean
  /** the shared CodeRabbit queue (ADR 0032): head times and places in line */
  queue?: QueueView
  /** whose PR comments are owner feedback; default: from `config` */
  owners?: string[]
  /** the open tickets blocking this one (ADR 0040) */
  waitsFor?: () => string[] | "error"
}): { decisions: Decision[]; claude?: SliceRecord["claude"] } {
  const { record, pr, config, now } = input
  if (pr.state === "MERGED" || pr.state === "CLOSED") return { decisions: [{ kind: "terminal", state: pr.state }] }
  const decisions: Decision[] = []
  const overlays = new Set(record.overlays ?? [])
  const prLabels = new Set(pr.labels ?? [])
  const has = (label: string) => overlays.has(label) || prLabels.has(label)
  // The PR's stage label (ADR 0023), from the same reading as the steps
  // below: every open PR carries exactly one, whatever else is decided.
  // The owner's PR comments the worker has not answered (ADR 0036). Only from
  // a complete read: a missing page could hide the answer.
  const owner = pr.complete && record.ownerFeedbackSince !== undefined
    ? pendingOwnerFeedback(pr, input.owners ?? ownerLogins(config), record.ownerFeedbackSince)
    : []
  const stage = planPipeline(pr, input.config, now, record.claude ?? {}, input.queue, owner.length > 0, input.waitsFor)
  if (pr.complete && (stage.add.length || stage.remove.length)) decisions.push({ kind: "labels", add: stage.add, remove: stage.remove, prOnly: true })

  // 1. Conflicts with main. UNKNOWN means GitHub is still computing: wait.
  if (pr.mergeable === "CONFLICTING") {
    decisions.push({
      kind: "dispatch",
      // One conflict per PR head and main tip: polls of the same conflict share
      // a key, and a newer main that conflicts again is new work.
      followUp: { kind: "conflict", key: `conflict ${pr.head ?? ""} ${pr.baseRefOid ?? ""}`.trim() },
      text: conflictText(record, pr),
      seed: conflictText(record, pr),
      // Pending owner feedback keeps its stage label on the PR (ADR 0036).
      overlays: { add: owner.length ? [] : [LABELS.conflict], remove: [] },
    })
  } else if (pr.mergeable === "MERGEABLE" && has(LABELS.conflict)) {
    decisions.push({ kind: "labels", add: [], remove: [LABELS.conflict] })
  }

  // 2. CI and thread feedback the monitor did not deliver (it may be dead).
  // Not while the worker merges main: that changes the head and its checks,
  // so the feedback is read again afterwards.
  const feedback = feedbackKey(pr)
  if (pr.mergeable !== "CONFLICTING" && feedback && !input.monitorAlive && !(record.monitorSent ?? []).includes(feedback)) {
    const diff = diffSnapshot(undefined, pr)
    const text = wakeText(record.issue, pr.number, diff, (record.rounds ?? 0) + 1)
    decisions.push({
      kind: "dispatch",
      followUp: { kind: "feedback", key: feedback },
      text,
      seed: text,
      overlays: { add: [], remove: [] },
    })
  }

  // 2b. The owner's feedback on the PR, whatever stage it is at: owner work is
  // never dropped, and it is not a review round (see dispatch).
  if (owner.length) {
    const text = ownerFeedbackText(record.issue, pr.number, owner)
    decisions.push({
      kind: "dispatch",
      followUp: { kind: "owner", key: ownerFeedbackKey(owner) },
      text,
      seed: text,
      overlays: { add: [], remove: [] },
    })
  }

  if (pr.mergeable !== "MERGEABLE" || !pr.complete) {
    const why = pr.mergeable === "CONFLICTING" ? "the merge of main" : !pr.complete ? "a complete read of the PR" : "GitHub to compute mergeability"
    decisions.push({ kind: "wait", why })
    return { decisions }
  }

  // 3. The human hand-off: threads, ci-ok, thread reviewers, then Claude.
  // Nothing here asks a reviewer: the shared CodeRabbit queue does (ADR 0032),
  // and a PR waiting in it stays here, at status:in-review.
  const reviewers = threadGate(pr, config.threads, now, Date.parse(pr.createdAt ?? "") || record.createdAt, [], input.queue?.headMovedAt(pr.number, pr.head) ?? 0)
  if (!isReady(pr) || reviewers.waiting.length) {
    const queue = input.queue
    const why = reviewers.waiting.length ? `a review from ${waitingText(reviewers, queue && { place: (n) => queue.place(n), pr: pr.number, now })}` : "CI and review threads"
    decisions.push({ kind: "wait", why })
    return { decisions }
  }
  let memory = { ...(record.claude ?? {}) }
  const notes = [...reviewers.notes]
  if (config.claude) {
    const gate = claudeGate({ snapshot: pr, reviewer: config.claude, pr: pr.number, now, memory })
    // A late Claude comment replaced a timeout hand-off: remember when, so the
    // claude:needs-human that hand-off put on comes off (pipeline staleHandoff).
    if (gate.reopened) memory = gate.late ? { handoffClearedAt: now } : {}
    if (gate.action === "wait") {
      if (memory.since === undefined || memory.phase !== gate.phase) memory = { ...memory, since: now, phase: gate.phase }
      // applyOverlays checks the PR and the issue separately. Pending owner
      // feedback keeps the changes label (ADR 0036).
      if (!owner.length) decisions.push({ kind: "labels", add: [LABELS.claudeReview], remove: [LABELS.changesRequested], state: "claude-review" })
      decisions.push({ kind: "wait", why: gate.phase === "review" ? "the Claude review" : "the Claude verification" })
      return { decisions, claude: memory }
    }
    if (gate.action === "wake") {
      const text = claudeWakeText(record.issue, pr.number, gate.review, (record.rounds ?? 0) + 1, gate.problems)
      decisions.push({
        kind: "dispatch",
        followUp: { kind: "claude", key: gate.key },
        text,
        seed: text,
        overlays: { add: [LABELS.changesRequested], remove: [LABELS.claudeReview] },
      })
      // wokenFor is recorded only once the wake is sent (see dispatch).
      return { decisions, claude: { ...memory, since: undefined } }
    }
    if (gate.action === "hold") {
      decisions.push({ kind: "wait", why: "the worker's answer to the Claude review" })
      return { decisions, claude: memory }
    }
    memory = { ...memory, since: undefined, closedAt: memory.closedAt ?? now, closedHead: pr.head ?? memory.closedHead, note: gate.note ?? memory.note }
    if (gate.note) notes.push(gate.note)
  }
  if (owner.length) {
    decisions.push({ kind: "wait", why: "the worker's answer to the owner's feedback" })
    return { decisions, claude: memory }
  }
  // An unknown stage (the blocking tickets could not be read) keeps its labels.
  const remove = stage.stage === "unknown" ? [] : [LABELS.claudeReview, LABELS.changesRequested].filter(has)
  if (remove.length) decisions.push({ kind: "labels", add: [], remove })
  decisions.push({ kind: "ready", notes })
  return { decisions, claude: memory }
}

function conflictText(record: SliceRecord, pr: PRView): string {
  return [
    `PR #${pr.number} (slice #${record.issue}) conflicts with main.`,
    `In this worktree (${record.directory}) on branch ${record.branch}:`,
    "1. `git fetch origin main` then `git merge origin/main` (a merge, never a rebase: force-push is denied and would overwrite others' commits).",
    "2. Resolve every conflict, keeping both sides' intent. Re-check migrations have a single head.",
    "3. Run sandbox_gate; fix anything the merge broke.",
    "4. Commit the merge and push the slice branch.",
    "If you cannot resolve a conflict confidently, call slice_block with the files and why, and go idle. Never merge the PR.",
  ].join("\n")
}

/** The seed for a new worker session when the old one is gone. */
export function seedText(record: SliceRecord, pr: PRView | undefined, work: string): string {
  return [
    `#${record.issue}`,
    "",
    `You are resuming slice #${record.issue} (${record.title}) in its existing worktree ${record.directory} on branch ${record.branch}.`,
    pr ? `Its PR is #${pr.number}: ${pr.url}. Read the issue and the PR (description, comments, review threads) before you change anything.` : "",
    "The previous worker session is gone; this session takes over the same worktree, branch, sandbox and PR. Never create another PR or worktree.",
    "",
    work,
    "",
    "When done, push, then call prmon_watch for this slice and PR and go idle.",
  ].filter((line) => line !== undefined).join("\n")
}

/** What a slice is waiting for, for slice_status. */
export function waitingFor(record: SliceRecord, decisions: Decision[]): string {
  const pending = (record.followUps ?? []).filter((f) => !f.sentAt)
  if (pending.length) return `sending ${pending.map((f) => f.kind).join(", ")} to the worker`
  const wait = decisions.find((d): d is Extract<Decision, { kind: "wait" }> => d.kind === "wait")
  if (wait) return wait.why
  if (decisions.some((d) => d.kind === "ready")) return "the user to review and merge"
  if (decisions.some((d) => d.kind === "dispatch")) return "the worker"
  return record.state
}

// --------------------------------------------------------------- the tick --

export async function runTick(deps: TickDeps): Promise<TickReport> {
  const report: TickReport = { lines: [], started: [], freed: [] }
  const now = deps.now()
  const { maxParallel, maxRounds, stuckHours, monitorStaleMinutes } = deps.options
  const views = new Map<number, PRView | undefined | "error">()
  // One read of the shared CodeRabbit queue for the whole pass; the slice PRs
  // are observed here, the rest in the label pass, which then flushes it.
  const queue: QueueSession | undefined = deps.pipeline?.queue ? queueSession(deps.pipeline.queue, now) : undefined
  await payOwed(deps, report)

  for (let record of deps.records()) {
    if (deps.paused()) {
      report.paused = true
      report.lines.push("paused during the pass: stopped before the remaining slices")
      return report
    }
    // Owner feedback counts from the first tick that sees the slice, PR or
    // not (ADR 0036). Only this field: the rest stays as read, so the stale
    // check below still works.
    if (record.ownerFeedbackSince === undefined) {
      deps.update(record.issue, (r) => (r && r.ownerFeedbackSince === undefined ? { ...r, ownerFeedbackSince: now } : r))
      record = { ...record, ownerFeedbackSince: now }
    }
    const pr = await deps.pr(record)
    views.set(record.issue, pr)
    if (pr === "error") {
      report.lines.push(`#${record.issue}: GitHub could not be read; nothing done`)
      continue
    }
    if (pr === undefined || pr.state !== "MERGED") {
      // A delivered slice whose local cleanup already finished only has the
      // rest to retry, whatever the issue says now.
      const delivered = record.cleanupComplete && record.terminal?.kind === "delivered"
        ? { state: "delivered" as const }
        : deps.delivered?.(record)
      if (delivered && delivered.state !== "delivered" && delivered.state !== "error" && record.terminal?.kind === "delivered" && !record.cleanupComplete) {
        // Delivery no longer holds (the issue reopened, or new commits): the
        // provisional mark goes, so the slice counts and is watched again.
        deps.update(record.issue, (r) => (r ? { ...r, terminal: undefined } : r))
        record = { ...record, terminal: undefined }
      }
      if (delivered?.state === "delivered") {
        try {
          await terminal(deps, record, pr, report, "delivered")
        } catch (error: any) {
          report.lines.push(`#${record.issue}: ${error?.message ?? error}`)
        }
        continue
      }
      if (delivered?.state === "ahead") {
        if (record.state !== "blocked") await deps.block(record, `${delivered.why}; nothing was removed — decide whether to keep that work or /abandon it`)
        report.lines.push(`#${record.issue}: ${delivered.why}; BLOCKED for a decision`)
        continue
      }
    }
    if (!pr) {
      await heartbeat(deps, record, undefined, now, stuckHours, report, record.state === "building" ? "the worker to open a PR" : record.state)
      continue
    }
    try {
      if (pr.state === "MERGED" || pr.state === "CLOSED") {
        await terminal(deps, record, pr, report)
        continue
      }
      if (pr.head && record.prHead !== pr.head) deps.update(record.issue, (r) => (r ? { ...r, prHead: pr.head } : r))
      if (record.state === "blocked" && record.blockedKind === "infra") {
        if (await infraRecovery(deps, record, pr, report)) record = deps.records().find((r) => r.issue === record.issue) ?? record
      }
      // Slices that went READY before READY kept its issue at status:in-review
      // (ADR 0022) still say status:ready there: move them once.
      if (record.state === "ready" && !record.readyLabelFixed && !record.pendingLabel) {
        if (deps.label("issue", record.issue, ["status:in-review"], ["status:ready"])) deps.update(record.issue, (r) => (r ? { ...r, readyLabelFixed: true } : r))
      }
      // A monitor that polls but cannot reach its worker (the session was
      // deleted) is no use: the tick then delivers, on a new session if needed.
      // The same goes for a monitor still prompting a session the tick replaced.
      const monitorAlive = record.monitorAt !== undefined && now - record.monitorAt < monitorStaleMinutes * 60_000 &&
        Boolean(record.sessionID) && (record.monitorSession === undefined || record.monitorSession === record.sessionID) &&
        await deps.sessionAlive(record.sessionID!)
      const config = deps.reviewConfig(record)
      if (pr.state === "OPEN" && pr.complete) queue?.observe(pr, config)
      const { decisions, claude } = decide({ record, pr, config, now, monitorAlive, queue, owners: deps.ownerLogins?.(), waitsFor: deps.waitsFor && (() => deps.waitsFor!(record.issue, pr.number)) })
      // Decided from the Claude memory read above; if the monitor changed it
      // during the awaits (say, it closed the stage), this decision is stale:
      // drop it and decide again next tick.
      let stale = false
      deps.update(record.issue, (r) => {
        if (!r) return r
        if (!sameClaudeMemory(r.claude, record.claude)) {
          stale = true
          return r
        }
        return claude ? { ...r, claude } : r
      })
      if (stale) {
        report.lines.push(`#${record.issue}: the Claude stage changed during this pass; decided again next tick`)
        continue
      }
      const fresh = () => deps.records().find((r) => r.issue === record.issue)
      // READY may be left for another state below (back to Claude after new
      // commits): the withdrawal is owed either way.
      const wasReady = fresh()?.state === "ready"
      let why = "nothing"
      for (const decision of decisions) {
        const current = fresh()
        if (!current) break
        if (current.state === "blocked") {
          // A blocked slice's PR still shows its stage; nothing else is done.
          if (decision.kind === "labels" && decision.prOnly) applyOverlays(deps, current, pr, decision.add, decision.remove, true)
          if (decision.kind === "labels" && decision.prOnly) continue
          break
        }
        if (decision.kind === "labels") {
          applyOverlays(deps, current, pr, decision.add, decision.remove, decision.prOnly)
          if (decision.state && current.state !== decision.state && current.state !== "building") await deps.setState(current, decision.state)
        } else if (decision.kind === "dispatch") {
          await dispatch(deps, current, pr, decision, maxRounds, report)
        } else if (decision.kind === "ready") {
          await announceReady(deps, current, pr, decision.notes, report)
        } else if (decision.kind === "wait") {
          why = decision.why
        }
      }
      const after = fresh()
      if (after && (after.state === "ready" || wasReady) && !decisions.some((d) => d.kind === "ready")) await withdrawReady(deps, after, pr, why)
      const latest = fresh()
      if (latest) {
        const waiting = waitingFor(latest, decisions) || why
        if (latest.waiting !== waiting) deps.update(record.issue, (r) => (r ? { ...r, waiting } : r))
        await heartbeat(deps, latest, pr, now, stuckHours, report, waiting)
      }
    } catch (error: any) {
      report.lines.push(`#${record.issue}: ${error?.message ?? error}`)
      deps.log(`tick failed for slice #${record.issue}: ${error?.message ?? error}`)
    }
  }

  // After the slices, so a block made in this pass is seen too.
  await ownerDecisionPass(deps, views, report)

  if (deps.paused()) {
    report.paused = true
    report.lines.push("paused during the pass: nothing started")
    return report
  }

  // Open PRs no slice record owns still need a review-stage label (ADR 0022).
  if (deps.pipeline) report.lines.push(...(await pipelinePass(deps.pipeline, { queue })))

  // Starts that stopped half-way (the worker session or its /build never got
  // going) are retried here: they already hold their slot and their worktree.
  for (const r of deps.records()) {
    if (r.state !== "building" || r.terminal || (!r.dispatchPending && r.sessionID)) continue
    if (deps.paused()) {
      report.paused = true
      report.lines.push("paused during the pass: no more starts")
      return report
    }
    const result = await deps.start(r.issue)
    report.lines.push(`#${r.issue}: ${result}`)
  }

  // Dispatch into free slots. Records may have changed above (teardown), and a
  // manual slice_start may land while this pass runs: count again before each
  // start, and count a slice without a PR read (a new one) as busy.
  closeLeftOpen(deps, report)
  await triagePass(deps, report)
  await unblockPass(deps, report)

  const busyNow = () => deps.records().filter((r) => holdsSlot(r, views.get(r.issue) ?? "error", (head) => deps.gatePassed(r, head)))
  const records = deps.records()
  const busy = busyNow()
  const free = Math.max(0, maxParallel - busy.length)
  report.lines.push(`slots: ${busy.length}/${maxParallel} in use${busy.length ? ` (${busy.map((r) => `#${r.issue}`).join(", ")})` : ""}`)
  const blocked = free > 0 ? await deps.dispatchBlocked?.() : undefined
  if (blocked) report.lines.push(`dispatch skipped: ${blocked}`)
  else if (free > 0) {
    const issues = deps.readyIssues()
    const branches = deps.prBranches()
    if (issues === "error" || branches === "error") {
      report.lines.push("dispatch skipped: GitHub could not be read")
    } else {
      const { start, skipped } = pickIssues({ issues, records, prBranches: branches, free, itemState: (n) => deps.itemState(n), native: deps.nativeBlockers ? (n) => deps.nativeBlockers!(n) : undefined })
      for (const s of skipped) report.lines.push(`#${s.issue} waits: ${s.why}`)
      explainGates(deps, skipped)
      flagPRBlockers(deps, report, issues)
      for (const issue of start) {
        if (deps.paused()) {
          report.lines.push("paused during the pass: no more starts")
          break
        }
        const inUse = busyNow()
        if (inUse.length >= maxParallel) {
          report.lines.push(`#${issue.number} waits: all ${maxParallel} slots are taken (${inUse.map((r) => `#${r.issue}`).join(", ")})`)
          break
        }
        const result = await deps.start(issue.number)
        report.lines.push(`#${issue.number}: ${result}`)
        if (!/^BLOCKED|^refused/i.test(result)) report.started.push(issue.number)
      }
    }
  }
  if (report.freed.length || report.started.length) {
    const freed = report.freed.length ? `Slots freed by ${report.freed.map((n) => `#${n}`).join(", ")}. ` : ""
    const started = report.started.length ? `Started ${report.started.map((n) => `#${n}`).join(", ")}.` : "Nothing was ready to start."
    await deps.notify(`${freed}${started} ${busyNow().length}/${maxParallel} slots in use.`)
  }
  return report
}

/**
 * Bring the overlay labels to `add` present and `remove` absent, on the PR and
 * on the issue separately: the PR's own labels say what it has; the record's
 * `overlays` remember what the issue was given. A failed call is retried on
 * the next tick.
 */
/** PRs whose stage-label swap failed this pass: no later edit may strip their old label. */
const stageSwapFailed = new WeakSet<PRView>()

function applyOverlays(deps: TickDeps, record: SliceRecord, pr: PRView, add: string[], remove: string[], prOnly = false) {
  const onPR = new Set(pr.labels ?? [])
  const prAdd = add.filter((l) => !onPR.has(l))
  // A failed swap left the old stage label as the only one: keep it.
  const prRemove = stageSwapFailed.has(pr) ? [] : remove.filter((l) => onPR.has(l))
  if (prAdd.length || prRemove.length) {
    if (deps.label("pr", pr.number, prAdd, prRemove)) {
      // Later decisions in this pass read the PR's labels: keep them current.
      pr.labels = [...[...onPR].filter((l) => !prRemove.includes(l)), ...prAdd]
    } else if (prOnly) {
      stageSwapFailed.add(pr)
    }
  }
  if (prOnly) return
  const onIssue = new Set(record.overlays ?? [])
  const issueAdd = add.filter((l) => !onIssue.has(l))
  const issueRemove = remove.filter((l) => onIssue.has(l))
  if (!issueAdd.length && !issueRemove.length) return
  if (deps.label("issue", record.issue, issueAdd, issueRemove)) {
    deps.update(record.issue, (r) => {
      if (!r) return r
      const overlays = new Set(r.overlays ?? [])
      for (const label of add) overlays.add(label)
      for (const label of remove) overlays.delete(label)
      return { ...r, overlays: [...overlays] }
    })
  }
}

async function dispatch(
  deps: TickDeps,
  record: SliceRecord,
  pr: PRView,
  decision: Extract<Decision, { kind: "dispatch" }>,
  maxRounds: number,
  report: TickReport,
) {
  const { key, kind } = decision.followUp
  // Labels are reconciled every tick, sent or not, so a failed label call heals.
  applyOverlays(deps, record, pr, decision.overlays.add, decision.overlays.remove)
  const known = (record.followUps ?? []).find((f) => f.key === key)
  if (known?.sentAt) return // sent once already

  // Count the round once per key, across sessions and restarts. A new Claude
  // review (a first review, or the owner's claude:rereview) starts its own
  // budget, and merging main to clear a conflict is not a review round.
  // CI that never started (an outage) is not a round either (ADR 0035).
  let rounds = record.rounds ?? 0
  const newReview = kind === "claude" && !key.endsWith(" correction")
  // The owner's own feedback is not churn either (ADR 0036).
  const free = kind === "conflict" || kind === "owner" || (kind === "feedback" && !(record.roundKeys ?? []).includes(key) && outageOnly(pr, deps))
  deps.update(record.issue, (r) => {
    if (!r) return r
    // A free key is not recorded as counted: if its send fails, the retry
    // classifies it again, so a real failure since then is charged.
    if (!free && !(r.roundKeys ?? []).includes(key)) {
      r.rounds = newReview ? 1 : (r.rounds ?? 0) + 1
      r.roundKeys = keep(r.roundKeys, key)
    }
    rounds = r.rounds ?? 0
    // Claim before sending, so a crash is retried, never repeated.
    if (!(r.followUps ?? []).some((f) => f.key === key)) r.followUps = [...(r.followUps ?? []), { kind, key, claimedAt: deps.now() }].slice(-20)
    return r
  })
  if (rounds > maxRounds) {
    const reason = `the PR did not converge within ${maxRounds} review rounds (last: ${kind}); if fixes for a Claude review are pushed but unanswered, post the contract response comment for it before going idle`
    report.lines.push(`#${record.issue}: BLOCKED, ${reason}`)
    await deps.block(record, reason)
    return
  }
  if (record.state === "ready" || record.state === "claude-review") await deps.setState(record, "in-review")

  let sessionID = record.sessionID
  const alive = sessionID ? await deps.sessionAlive(sessionID) : false
  try {
    if (alive && sessionID) {
      await deps.prompt(sessionID, decision.text)
    } else {
      if (!deps.worktreeExists(record)) {
        await deps.block(record, `its worktree ${record.directory} is gone, so the ${kind} follow-up cannot be dispatched`)
        report.lines.push(`#${record.issue}: BLOCKED, worktree gone`)
        return
      }
      sessionID = await deps.newSession(record, seedText(record, pr, decision.seed))
      deps.update(record.issue, (r) => (r ? { ...r, sessionID, extraSessions: keep(r.extraSessions, sessionID!) } : r))
    }
  } catch (error: any) {
    report.lines.push(`#${record.issue}: ${kind} follow-up not sent (${error?.message ?? error}); retried next tick`)
    return
  }
  deps.update(record.issue, (r) => {
    if (!r) return r
    r.followUps = (r.followUps ?? []).map((f) => (f.key === key ? { ...f, sessionID, sentAt: deps.now() } : f))
    if (kind === "claude") r.claude = { ...(r.claude ?? {}), wokenFor: key }
    return r
  })
  report.lines.push(`#${record.issue}: ${kind} follow-up sent to ${sessionID} (round ${rounds})`)
}

/**
 * READY through the same per-head ledger the monitor uses (`announced`): each
 * channel is claimed before it is sent, so the monitor and the tick never
 * both announce, and a failed send is released for a retry.
 */
async function announceReady(deps: TickDeps, record: SliceRecord, pr: PRView, notes: string[], report: TickReport) {
  if (record.state === "building" || record.syncClaim || record.pushPending) return
  const head = pr.head ?? ""
  if (record.state !== "ready" && !(await deps.setState(record, "ready"))) return
  type Channel = "worker" | "comment" | "coordinator"
  // A claim is a timestamp until the send is confirmed: one left behind by a
  // process that died mid-send expires and is claimed again (isClaimed).
  const claim = (channel: Channel) => {
    let entry: { head: string; episode: number } | undefined
    deps.update(record.issue, (r) => {
      if (!r) return r
      const known = r.announced?.pr === pr.number && r.announced.head === head ? r.announced : { pr: pr.number, head, episode: r.announced?.pr === pr.number ? r.announced.episode : 0 }
      if (isClaimed(known[channel], deps.now())) return r
      r.announced = { ...known, [channel]: deps.now() }
      entry = { head, episode: r.announced.episode }
      return r
    })
    return entry
  }
  const settle = (channel: Channel, sent: boolean) =>
    deps.update(record.issue, (r) => {
      if (r?.announced?.pr === pr.number && r.announced.head === head) r.announced = { ...r.announced, [channel]: sent }
      return r
    })
  const noted = notes.map((n) => ` ${n}.`).join("")
  if (record.sessionID && claim("worker")) {
    await deps.prompt(record.sessionID, `PR #${pr.number} is READY (all threads resolved, ci-ok green).${noted} Go idle.`)
      .then(() => settle("worker", true), () => settle("worker", false))
  }
  const posted = claim("comment")
  if (posted) settle("comment", deps.comment("pr", pr.number, readyComment(notes, posted)))
  if (claim("coordinator")) {
    const told = await deps.notify(`Slice #${record.issue} / PR #${pr.number} is READY for user review and testing: ${pr.url}. All review threads are resolved and ci-ok is green.${noted} If the user finds a problem, use slice_message; never merge.`)
    settle("coordinator", told)
    if (told) report.lines.push(`#${record.issue}: READY announced`)
  }
}

// ------------------------------------------------ infrastructure blockers --

/** The note a slice resumed after an infrastructure blocker gets, as slice_resume's answer. */
export const INFRA_RESUME_NOTE = "CI is running again; re-check the PR's checks and continue the normal flow"

/** A job that got a runner and ran steps, at or after `since`. */
export function jobStarted(job: WorkflowJob, since = 0): boolean {
  return job.runner && job.steps > 0 && job.startedAt >= since
}

/** A job that ended without ever starting: no runner or no steps (billing, spending limit, runner offline). */
export function jobNotStarted(job: WorkflowJob): boolean {
  return job.status.toLowerCase() === "completed" && !["success", "skipped", "neutral"].includes(String(job.conclusion ?? "").toLowerCase()) && (!job.runner || job.steps === 0)
}

/** CI is running again in this run: a job started since `since` and none ended without starting. */
export function runStarted(jobs: WorkflowJob[], since: number): boolean {
  return jobs.some((j) => jobStarted(j, since)) && !jobs.some(jobNotStarted)
}

/** A run that failed only because its jobs never started: re-running it is all it needs. */
export function failedOnlyNotStarted(run: WorkflowRun, jobs: WorkflowJob[]): boolean {
  if (run.status.toLowerCase() !== "completed" || run.conclusion === "success") return false
  const failed = jobs.filter((j) => j.status.toLowerCase() === "completed" && !["success", "skipped", "neutral"].includes(String(j.conclusion ?? "").toLowerCase()))
  return failed.length > 0 && failed.every(jobNotStarted)
}

/** Runs read per pass, so a busy repo costs a bounded number of API calls. */
const INFRA_RUNS = 5

/** `gh api …/actions/runs` output as runs, newest first; "error" when it cannot be read. */
export function parseWorkflowRuns(out: string): WorkflowRun[] | "error" {
  try {
    return ((JSON.parse(out || "{}").workflow_runs ?? []) as any[])
      .map((r) => ({ id: Number(r.id), createdAt: Date.parse(r.created_at) || 0, status: String(r.status ?? ""), conclusion: r.conclusion ?? null }))
      .sort((a, b) => b.createdAt - a.createdAt)
  } catch {
    return "error"
  }
}

/** `gh api …/actions/runs/<id>/jobs` output as jobs; "error" when it cannot be read or is partial. */
export function parseRunJobs(out: string): WorkflowJob[] | "error" {
  try {
    const page = JSON.parse(out || "{}")
    const jobs = (page.jobs ?? []) as any[]
    // A partial list could hide a job that never started: unknown, not started.
    if (Number(page.total_count ?? jobs.length) > jobs.length) return "error"
    return jobs.map((j) => ({
      status: String(j.status ?? ""),
      conclusion: j.conclusion ?? null,
      startedAt: Date.parse(j.started_at) || 0,
      runner: Boolean(j.runner_id) || Boolean(j.runner_name),
      steps: Array.isArray(j.steps) ? j.steps.length : 0,
      ...(j.name ? { name: String(j.name) } : {}),
    }))
  } catch {
    return "error"
  }
}

/**
 * Feedback that is only a CI outage: no open review threads, and every failed
 * workflow run on the head failed because its jobs never started (no runner,
 * billing, spending limit). That is not a review round, so it must not use up
 * the slice's round budget (blocshed #152, 15 Dec 2026: runner outage rounds
 * pushed it to the cap). Anything unreadable counts as a real round.
 */
export function outageOnly(
  pr: Pick<PRView, "head" | "threads"> & { checks?: { name: string; state: string }[] },
  read: { workflowRuns?: TickDeps["workflowRuns"]; runJobs?: TickDeps["runJobs"] },
): boolean {
  if (!pr.head || !read.workflowRuns || !read.runJobs) return false
  if (pr.threads.some((t) => !t.resolved)) return false
  const runs = read.workflowRuns({ head: pr.head })
  if (runs === "error") return false
  // Only a full inspection proves every failure was an outage.
  if (runs.length > INFRA_RUNS) return false
  const failedRuns = runs.filter((r) => r.status.toLowerCase() === "completed" && !["success", "skipped", "neutral"].includes(String(r.conclusion ?? "").toLowerCase()))
  if (!failedRuns.length) return false
  const notStarted = new Set<string>()
  for (const run of failedRuns) {
    const jobs = read.runJobs!(run.id)
    if (jobs === "error" || !failedOnlyNotStarted(run, jobs)) return false
    for (const job of jobs) if (job.name && jobNotStarted(job)) notStarted.add(job.name)
  }
  // Every failing check in the feedback must be one of those jobs: a failing
  // commit status, or a check outside the runs read, is real feedback.
  return (pr.checks ?? []).filter((c) => c.state === "fail").every((c) => notStarted.has(c.name))
}

/**
 * A slice blocked on infrastructure (CI that never started) resumes once CI
 * runs again: a run on the PR head whose jobs started since the block. If the
 * head's runs failed only because their jobs never started, and some other run
 * in the repo has started jobs since the block, the head's failed jobs are
 * re-run, once per block. Anything else leaves the slice blocked. Real check
 * failures are not infrastructure: the resumed worker handles them as usual.
 * Returns true when the slice was resumed.
 */
async function infraRecovery(deps: TickDeps, record: SliceRecord, pr: PRView, report: TickReport): Promise<boolean> {
  if (!deps.workflowRuns || !deps.runJobs || !deps.resume || !pr.head) return false
  const since = record.blockedAt ?? 0
  const runs = deps.workflowRuns({ head: pr.head })
  if (runs === "error") {
    report.lines.push(`#${record.issue}: blocked on CI; its workflow runs could not be read`)
    return false
  }
  const notStarted: WorkflowRun[] = []
  for (const run of runs.slice(0, INFRA_RUNS)) {
    const jobs = deps.runJobs(run.id)
    if (jobs === "error") continue
    if (runStarted(jobs, since)) {
      const resumed = await deps.resume(record, "in-review", INFRA_RESUME_NOTE)
      report.lines.push(resumed.ok ? `#${record.issue}: CI is running again on PR #${pr.number}; resumed` : `#${record.issue}: CI is running again, but the slice was not resumed (${resumed.why}); retried next tick`)
      return resumed.ok
    }
    if (failedOnlyNotStarted(run, jobs)) notStarted.push(run)
  }
  if (!notStarted.length || !record.blockedRevision || record.infraRerun === record.blockedRevision) {
    report.lines.push(`#${record.issue}: blocked on CI; no job has started on PR #${pr.number} since the block`)
    return false
  }
  // Not filtered by creation time: a run created before the block can start its jobs after it.
  const recent = deps.workflowRuns({ repo: true })
  const seen = new Set(runs.map((r) => r.id))
  const elsewhere = recent !== "error" && recent.filter((r) => !seen.has(r.id)).slice(0, INFRA_RUNS).some((run) => {
    const jobs = deps.runJobs!(run.id)
    return jobs !== "error" && jobs.some((j) => jobStarted(j, since))
  })
  if (!elsewhere) {
    report.lines.push(`#${record.issue}: blocked on CI; no workflow run in the repo has started since the block`)
    return false
  }
  // Claimed before it is sent: the re-run happens at most once per block.
  let claimed = false
  deps.update(record.issue, (r) => {
    if (!r || r.state !== "blocked" || r.blockedRevision !== record.blockedRevision || r.infraRerun === r.blockedRevision) return r
    claimed = true
    return { ...r, infraRerun: r.blockedRevision }
  })
  if (!claimed) return false
  const rerun = notStarted.filter((run) => deps.rerunFailed?.(run.id))
  report.lines.push(`#${record.issue}: CI runs again in the repo; re-ran the failed jobs of ${rerun.length ? rerun.map((r) => `run ${r.id}`).join(", ") : "no run (the re-run failed)"} on PR #${pr.number}`)
  return false
}

/**
 * Flip status:blocked slices whose recorded blockers are all closed or merged
 * back to status:ready, so the dispatch below can start them. Plan writes the
 * label once; nothing else recomputes it when a blocker lands.
 */
async function unblockPass(deps: TickDeps, report: TickReport) {
  if (!deps.blockedIssues || !deps.unblock) return
  const issues = deps.blockedIssues()
  if (issues === "error") {
    report.lines.push("unblock skipped: blocked issues could not be read")
    return
  }
  if (!issues.length) return
  const branches = deps.prBranches()
  if (branches === "error") {
    report.lines.push("unblock skipped: GitHub could not be read")
    return
  }
  const { flip, keep } = planUnblocks({
    issues,
    records: deps.records(),
    prBranches: branches,
    itemState: (n) => deps.itemState(n),
    native: (n) => (deps.nativeBlockers ? deps.nativeBlockers(n) : []),
  })
  for (const { issue, blockers } of flip) {
    if (deps.paused()) return
    const list = blockers.map((n) => `#${n}`).join(", ")
    if (!deps.unblock(issue)) {
      report.lines.push(`#${issue}: unblock failed (labels could not be changed); retried next tick`)
      continue
    }
    report.lines.push(`unblocked: #${issue}${list ? ` (blockers ${list} closed/merged)` : ""}`)
    const body = `Unblocked: ${list ? `blockers ${list} are closed/merged` : "every blocker is closed"} (automated, slice tick).`
    // The label moved, so this issue is no candidate next time: a comment
    // that failed is owed and retried, never the label change.
    if (!deps.comment("issue", issue, body)) deps.setOwed([...deps.owed(), { issue, comment: body }])
  }
  explainGates(deps, keep)
  flagPRBlockers(deps, report, issues)
  if (keep.length) {
    const shown = keep.slice(0, 10).map((k) => `#${k.issue} (${k.why})`).join(", ")
    report.lines.push(`still blocked: ${shown}${keep.length > 10 ? ` and ${keep.length - 10} more` : ""}`)
  }
}

const GATE_WHY = /^gate not checkable: /

/** The comment that tells the owner which "Blocked by" line holds a slice, and how to release it. */
export function gateNoticeText(gate: string): string {
  return [
    `This slice is held by a line under **Blocked by** that is not an issue reference:`,
    "",
    `> ${gate.replace(/\s+/g, " ").trim()}`,
    "",
    "The slice tick releases a slice only when every `#N` there is closed or merged; anything else is a gate it cannot check, so it waits for you.",
    "- If it is a note, move it under another heading (a `## Notes` section); the tick then goes by the issue references alone.",
    "- If it is a real gate, delete the line once it is met.",
    "",
    "(automated, slice tick; said once per line)",
  ].join("\n")
}

/**
 * Comment once on each issue a free-text "Blocked by" line holds, naming the
 * line (ADR 0037). Without this the only trace was "gate not checkable" in
 * the tick's report, which nobody reads.
 */
function explainGates(deps: TickDeps, held: { issue: number; why: string }[]) {
  if (!deps.gateNotices || !deps.setGateNotices) return
  const known = { ...deps.gateNotices() }
  let changed = false
  for (const { issue, why } of held) {
    if (!GATE_WHY.test(why)) continue
    const gate = why.replace(GATE_WHY, "")
    if (known[String(issue)] === gate) continue
    if (!deps.comment("issue", issue, gateNoticeText(gate))) continue
    known[String(issue)] = gate
    changed = true
  }
  if (changed) deps.setGateNotices(known)
}

/** The comment for a ticket whose "Blocked by" names PRs (ADR 0040). */
export function prBlockerText(found: { pr: number; tickets: number[] }[]): string {
  return [
    "**Blocked by** names a pull request here. Dependencies are between tickets: a ticket owns its PR, and closes when that PR merges.",
    "",
    ...found.map(({ pr, tickets }) => tickets.length
      ? `- #${pr} is read as its ticket, ${tickets.map((t) => `#${t}`).join(", ")}. Please list the ticket instead.`
      : `- #${pr} has no ticket, so only its merge counts. Remove it if it has merged; otherwise open a ticket for it and list that.`),
    "",
    "(automated, slice tick; said once per PR)",
  ].join("\n")
}

/** Report every PR named as a blocker, and comment once on the ticket that names it. */
function flagPRBlockers(deps: TickDeps, report: TickReport, issues: IssueInfo[]) {
  if (!deps.blockerPR) return
  const known = { ...deps.gateNotices?.() }
  let changed = false
  for (const issue of issues) {
    const found = prBlockers(issue.body ?? "", (n) => deps.blockerPR!(n))
    if (!found.length) continue
    report.lines.push(`#${issue.number} names a PR as a blocker: ${found.map(({ pr, tickets }) => `#${pr} (${tickets.length ? `read as its ticket ${tickets.map((t) => `#${t}`).join(", ")}` : "no ticket owns it"})`).join(", ")}`)
    const key = `pr:${issue.number}`
    const value = found.map((f) => f.pr).join(",")
    if (!deps.setGateNotices || known[key] === value || !deps.comment("issue", issue.number, prBlockerText(found))) continue
    known[key] = value
    changed = true
  }
  if (changed) deps.setGateNotices!(known)
}

/**
 * Close the slices whose PR merged with nothing left to close them: no record
 * for teardown to finish, and no `Closes #N` in the PR (ADR 0040). Until they
 * close, every ticket they block waits.
 */
function closeLeftOpen(deps: TickDeps, report: TickReport) {
  if (!deps.leftOpen || !deps.closeDelivered) return
  const found = deps.leftOpen()
  if (found === "error") {
    report.lines.push("merged PRs whose ticket is still open could not be checked")
    return
  }
  for (const { issue, pr } of found) {
    if (deps.paused()) return
    const closed = deps.closeDelivered(issue, pr)
    report.lines.push(`#${issue}: ${closed.ok ? closed.summary : `${closed.why}; retried next tick`}`)
    // The issue may be closed already with its labels or epic still to do, and
    // then `leftOpen` no longer lists it.
    if (!closed.ok) deps.setOwed([...deps.owed().filter((o) => o.issue !== issue), { ...deps.owed().find((o) => o.issue === issue), issue, close: pr }])
  }
}

/**
 * Merged, or delivered elsewhere (issue closed, nothing beyond main): notify,
 * tear down, comment. Closed unmerged: BLOCKED and notify. Each step once.
 */
async function terminal(deps: TickDeps, record: SliceRecord, pr: PRView | undefined, report: TickReport, as?: "delivered") {
  const kind = as ?? (pr?.state === "MERGED" ? "merged" : "closed")
  deps.update(record.issue, (r) => (r && r.terminal?.kind !== kind ? { ...r, terminal: { kind } } : r))
  let current = deps.records().find((r) => r.issue === record.issue) ?? record
  if (!current.terminal?.freed) {
    // Only a slice that still held its slot frees one: an open PR whose gate
    // passed gave its slot back already. Reported once, whatever happens next.
    const held = current.state !== "blocked" && !(pr?.head && deps.gatePassed(current, pr.head))
    if (held) report.freed.push(record.issue)
    deps.update(record.issue, (r) => (r?.terminal ? { ...r, terminal: { ...r.terminal, freed: true } } : r))
  }
  const claimedAt = Date.now()
  if (!current.terminal?.notified && claimNotice((m) => deps.update(record.issue, m), kind, claimedAt) === "mine") {
    const text = kind === "merged"
      ? `PR #${pr!.number} for slice #${record.issue} is MERGED: ${pr!.url}. The slice tick is tearing it down and will report what it removed.`
      : kind === "delivered"
        ? `Slice #${record.issue} was delivered elsewhere: its issue is closed and its branch has nothing that is not on main. The slice tick is tearing it down without asking and will report what it removed.`
        : `PR #${pr!.number} for slice #${record.issue} was CLOSED without merging. The slice is BLOCKED until you decide whether to reopen it or close the slice.`
    settleNotice((m) => deps.update(record.issue, m), await deps.notify(text), claimedAt)
  }
  if (kind === "closed") {
    if (current.state !== "blocked") await deps.block(current, `PR #${pr!.number} was closed without merging`)
    report.lines.push(`#${record.issue}: PR closed; BLOCKED`)
    return
  }
  const result = await deps.finish(current)
  report.lines.push(`#${record.issue}: ${result.summary}`)
  deps.log(`slice #${record.issue} teardown: ${result.summary}`)
  if (result.done) {
    // The record is gone now, so what is still owed is kept apart and retried
    // by later ticks until it is delivered.
    const owed: Owed = {
      issue: record.issue,
      comment: kind === "delivered" ? `Delivered elsewhere; cleaned up: ${result.summary}` : `Merged in #${pr!.number}; cleaned up: ${result.summary}`,
      notice: `Slice #${record.issue} is ${kind === "delivered" ? "delivered" : "merged"} and cleaned up: ${result.summary}`,
      ...(kind === "merged" && deps.closeDelivered ? { close: pr!.number } : {}),
    }
    deps.setOwed([...deps.owed().filter((o) => o.issue !== record.issue), owed])
    await payOwed(deps, report, record.issue)
    return
  }
  current = deps.records().find((r) => r.issue === record.issue) ?? current
  // One progress comment per outcome while cleanup is unfinished.
  const key = hash(result.summary)
  if (current.terminal?.commented !== key) {
    const body = `${kind === "delivered" ? "Delivered elsewhere" : `Merged in #${pr!.number}`}; cleanup not finished: ${result.summary} (the slice tick retries)`
    if (deps.comment("issue", record.issue, body)) {
      deps.update(record.issue, (r) => (r?.terminal ? { ...r, terminal: { ...r.terminal, commented: key } } : r))
    }
  }
}

/** Deliver merge summaries owed from earlier passes (or only `issue`'s). */
async function payOwed(deps: TickDeps, report: TickReport, issue?: number) {
  const owed = deps.owed()
  if (!owed.length) return
  const left: Owed[] = []
  for (const entry of owed) {
    if (issue !== undefined && entry.issue !== issue) {
      left.push(entry)
      continue
    }
    const next = { ...entry }
    if (next.comment && deps.comment("issue", next.issue, next.comment)) next.comment = undefined
    if (next.close !== undefined && deps.closeDelivered) {
      // ADR 0038: delivery closes the slice; QA never holds it open.
      const closed = deps.closeDelivered(next.issue, next.close)
      if (closed.ok) {
        report.lines.push(`#${next.issue}: ${closed.summary}`)
        next.close = undefined
      } else deps.log(`slice #${next.issue}: issue closure failed, retrying next tick: ${closed.why}`)
    }
    if (next.notice && await deps.notify(next.notice)) next.notice = undefined
    if (next.comment || next.notice || next.close !== undefined) left.push(next)
    else report.lines.push(`#${entry.issue}: merge summary delivered`)
  }
  deps.setOwed(left)
}

/**
 * The PR is no longer READY (a new commit, a ci-ok rerun, a new thread): back
 * to in-review, and a new READY episode, so the next READY is announced again.
 * The monitor does the same; whichever comes first does it, once.
 */
async function withdrawReady(deps: TickDeps, record: SliceRecord, pr: PRView, why: string) {
  // A slice that already left READY (for the Claude stage) keeps its new state.
  if (record.state === "ready" && !(await deps.setState(record, "in-review"))) return
  if (record.state === "blocked" || record.state === "building") return
  let withdrawn = false
  deps.update(record.issue, (r) => {
    const known = r?.announced
    if (!r || !known || known.pr !== pr.number) return r
    if (!known.worker && !known.comment && !known.coordinator) return r
    r.announced = { pr: known.pr, head: known.head, episode: known.episode + 1 }
    withdrawn = true
    return r
  })
  if (withdrawn) await deps.notify(`PR #${pr.number} for slice #${record.issue} is no longer READY: it is waiting for ${why}. The worker handles any feedback before it is presented again.`)
}

/** Note a slice that has stopped moving, once per stuck spell. */
async function heartbeat(
  deps: TickDeps,
  record: SliceRecord,
  pr: PRView | undefined,
  now: number,
  stuckHours: number,
  report: TickReport,
  waiting: string,
) {
  if (record.state === "blocked" || record.state === "ready" || record.terminal) return
  // Progress is the worker's: a push, its own comments, its session's
  // activity, a state change or a new follow-up. Other people's comments are not.
  const own = (pr?.comments ?? []).filter((c) => pr?.viewer && c.author.toLowerCase() === pr.viewer.toLowerCase())
  const active = record.sessionID ? await deps.sessionUpdated(record.sessionID) : undefined
  const sig = [pr?.head ?? "", record.state, own.at(-1)?.createdAt ?? "", (record.followUps ?? []).at(-1)?.key ?? "", record.sessionID ?? "", active ?? ""].join("|")
  const progress = record.progress
  if (!progress || progress.sig !== sig) {
    deps.update(record.issue, (r) => (r ? { ...r, progress: { sig, at: now } } : r))
    return
  }
  // Waiting on an outside reviewer is not stuck: its own timeout applies.
  if (/Claude|review from/.test(waiting) && !/answer/.test(waiting)) return
  if (now - progress.at < stuckHours * HOUR) return
  // A pause is the owner's: never nudged through (ADR 0037).
  if (deps.paused()) return
  const hours = Math.floor((now - progress.at) / HOUR)
  // A worker that went quiet is resumed, up to MAX_NUDGES times between
  // pushes; then the slice is BLOCKED with the reason, which goes to the
  // owner's board (ADR 0030). Nobody resumes slices by hand (ADR 0037).
  // Recovery has its own schedule: a report-only notice from before (an old
  // stuckNoted) never counts as an attempt, and each attempt is due
  // stuckHours after the last one, worker progress or not.
  const mark = `${pr?.head ?? ""}|${record.state}`
  const stall = record.stall?.mark === mark ? record.stall : undefined
  if (stall?.at !== undefined && now - stall.at < stuckHours * HOUR) return
  const nudges = stall?.nudges ?? 0
  if (nudges >= MAX_NUDGES) {
    const reason = `the worker stopped ${nudges + 1} times without pushing (no progress for ${hours} h, waiting for ${waiting}), even after being told to carry on; read its last message (slice_status) to see why`
    await deps.block(record, reason)
    report.lines.push(`#${record.issue}: BLOCKED, ${reason}`)
    return
  }
  const { ok, text: resumed } = await nudgeWorker(deps, record, pr, nudgeText(record, hours, waiting))
  // Not woken: no attempt is recorded, so the next tick tries again.
  if (!ok) {
    report.lines.push(`#${record.issue}: stuck for ${hours} h (${waiting}); ${resumed}`)
    return
  }
  deps.update(record.issue, (r) => (r ? { ...r, progress: r.progress && { ...r.progress, stuckNoted: sig }, stall: { mark, nudges: nudges + 1, at: now } } : r))
  deps.comment("issue", record.issue, `No progress on this slice for ${hours} h. It was waiting for ${waiting}.${record.sessionID ? ` Worker session: ${record.sessionID}.` : ""} ${resumed} (${nudges + 1} of ${MAX_NUDGES}; if it stops again, the slice is blocked with the reason.)`)
  await deps.notify(`Slice #${record.issue} looks stuck: no progress for ${hours} h, waiting for ${waiting}. ${resumed}`)
  report.lines.push(`#${record.issue}: stuck for ${hours} h (${waiting}); ${resumed}`)
}

/**
 * The message `/autopilot pause` and `/autopilot on` send to each running
 * worker (ADR 0037). Pausing is a project state, never a free-text message:
 * on 17 Dec a "PAUSE … stay idle until the coordinator resumes you" written
 * by the coordinator landed 8 minutes after the resume (blocshed #87, #113),
 * and nothing knew they were still waiting. Each message carries its time so
 * the worker can tell which one is newer.
 */
export function workerPauseText(action: "pause" | "resume", at: number): string {
  const stamp = new Date(at).toISOString()
  return action === "pause"
    ? `PAUSE (autopilot off at ${stamp}): finish the tool call you are in, commit nothing half-done, and go idle. If a RESUME with a later time has already reached you, ignore this pause.`
    : `RESUME (autopilot on at ${stamp}): the pause is over; carry on with your slice from where the worktree is. Any PAUSE with an earlier time is void. If you were not paused, ignore this.`
}

/** The message each worker a restart cut off gets, once per restart (ADR 0043). */
export function workerRestartText(at: number): string {
  return `RESUME (OpenCode restarted at ${new Date(at).toISOString()}): the restart may have cut you off mid-step. Check the worktree (git status, the last commit) and carry on with your slice from there, rerunning whatever was cut off. A PAUSE with a later time still holds. If you are already working or waiting for a review, ignore this.`
}

/** How many times a quiet worker is told to carry on between pushes before the slice is blocked. */
export const MAX_NUDGES = 2

export function nudgeText(record: SliceRecord, hours: number, waiting: string): string {
  return [
    `Slice #${record.issue} has made no progress for ${hours} h (waiting for ${waiting}).`,
    "If you paused or were interrupted, carry on now from where the worktree is: you do not need anyone's go-ahead to continue the slice through RED, GREEN, sandbox_gate, push and the PR. Never stop to wait for a resume.",
    "If a CI run or review is what you are waiting for, check it now and act on what it says.",
    "If something really stops you (a failing sandbox, missing disk space, a requirement you cannot settle), call slice_block with the exact error or question instead of going idle.",
  ].join("\n")
}

/** Wake the slice's worker, on a new session over its worktree if the old one is gone. */
async function nudgeWorker(deps: TickDeps, record: SliceRecord, pr: PRView | undefined, text: string): Promise<{ ok: boolean; text: string }> {
  try {
    if (record.sessionID && await deps.sessionAlive(record.sessionID)) {
      await deps.prompt(record.sessionID, text)
      return { ok: true, text: "The worker was told to carry on." }
    }
    if (!deps.worktreeExists(record)) {
      await deps.block(record, `its worker session and worktree ${record.directory} are gone, so it cannot be resumed`)
      return { ok: true, text: "Its worktree is gone, so it was blocked." }
    }
    const sessionID = await deps.newSession(record, seedText(record, pr, text))
    deps.update(record.issue, (r) => (r ? { ...r, sessionID, extraSessions: keep(r.extraSessions, sessionID) } : r))
    return { ok: true, text: "Its session was gone, so a new worker took over." }
  } catch (error: any) {
    return { ok: false, text: `The worker could not be woken (${error?.message ?? error}); retried next tick.` }
  }
}

export type { ClaudeReview }
