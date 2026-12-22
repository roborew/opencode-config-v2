import { ownerLogins, pendingOwnerFeedback } from "./owner-feedback"
import type { ReviewConfig } from "../oc-pr-monitor/config"
import {
  claudeGate,
  currentClaudeRound,
  isReady,
  lateClaudeComment,
  parseClaudeComment,
  rereviewTime,
  signedOffSha,
  threadGate,
  type ClaudeComment,
  type ClaudeDecision,
  type ClaudeMemory,
  type ThreadGate,
} from "../oc-pr-monitor/lib"
import type { PRView } from "../shared/pr-fetch"
import { QUEUED_LABEL, placeText, queueSession, type QueueDeps, type QueueSession, type QueueView } from "../shared/coderabbit-queue"
import { closingRefs, prTickets, type SliceRecord } from "./lib"

/**
 * The stage label pass (ADR 0022, ADR 0023): every tick, every open non-draft
 * PR carries exactly one stage label saying where it is and who acts next, so
 * a PR is never unlabelled and a sitrep can read the stage off GitHub.
 *
 * The ticker owns the stage labels. It decides nothing: it reads the stage
 * from GitHub (mergeability, CI, threads, the Claude comments, the merge
 * gate's comments) and labels it. The Claude merge gate is the only thing that
 * decides merge-or-owner for a PR Claude signed off; the ticker marks the
 * owner directly only where no automated decider exists.
 *
 * Slice PRs with a record are labelled by `decide` in tick.ts while the
 * autopilot is on (same `planPipeline`, with the slice's Claude memory). This
 * pass labels the rest, and every PR when the autopilot is off. It reads only
 * GitHub, writes only labels, wakes no worker and posts no review request:
 * at its end the shared CodeRabbit queue (ADR 0032) syncs this repo's PRs
 * and drains, and that queue is the only thing that asks CodeRabbit.
 */

export const PIPELINE = {
  inReview: "status:in-review",
  conflict: "status:conflict",
  claudeReview: "status:claude-review",
  changesRequested: "status:changes-requested",
  mergeGate: "status:merge-gate",
  needsHuman: "claude:needs-human",
} as const

/** The stage labels, in pipeline order. A PR carries exactly one (claude:needs-human may also be an owner's hold). */
export const STAGE_LABELS: readonly string[] = [
  PIPELINE.inReview,
  PIPELINE.conflict,
  PIPELINE.claudeReview,
  PIPELINE.changesRequested,
  PIPELINE.mergeGate,
  PIPELINE.needsHuman,
]

/** Colour and plain-English meaning of each stage label, shown on GitHub. */
export const STAGE_LABEL_SPECS: Record<string, { color: string; description: string }> = {
  [PIPELINE.inReview]: { color: "c5def5", description: "Stage 1: CI, bot reviews and review threads are running or being fixed." },
  [PIPELINE.conflict]: { color: "b60205", description: "Conflicts with main: main is being merged in." },
  [PIPELINE.claudeReview]: { color: "5319e7", description: "Stage 2: waiting for the Claude review, or Claude's check of new commits." },
  [PIPELINE.changesRequested]: { color: "d93f0b", description: "Stage 3: opencode is answering review or owner feedback, or fixing a dependency update in a slice." },
  [PIPELINE.mergeGate]: { color: "0e8a16", description: "Stage 4: Claude signed off; the merge gate (hourly at :34) merges it or hands it to the owner." },
  [PIPELINE.needsHuman]: { color: "fbca04", description: "Waiting on the owner: handed over by the merge gate, open Claude items, or no Claude stage." },
}

/** Overlays beside the stage label (like status:conflict on an issue): never a stage of their own. */
export const OVERLAY_LABEL_SPECS: Record<string, { color: string; description: string }> = {
  [QUEUED_LABEL]: { color: "bfd4f2", description: "In the shared CodeRabbit queue; the merge gate holds this PR until CodeRabbit has reviewed it." },
}

/** How many open PRs `openPRs` lists at most (`gh pr list --limit`). */
export const OPEN_PR_LIMIT = 200

/** One open PR as `gh pr list` gives it. */
export type OpenPR = {
  number: number
  headRefName: string
  isDraft: boolean
  labels: string[]
  author: string
  /** true when GitHub says the author is a bot (Dependabot, Renovate) */
  bot: boolean
  body: string
  title?: string
}

export type IssueState = { number: number; state: string; labels: string[] }

export interface PipelineDeps {
  now(): number
  records(): SliceRecord[]
  openPRs(): OpenPR[] | "error"
  prView(number: number): Promise<PRView | undefined>
  /** the project's review block (AGENTS.md front matter in the main checkout) */
  projectReviewConfig(): ReviewConfig
  issue(number: number): IssueState | undefined
  /** the open tickets blocking `issue`, which hold its PR `pr` from merging (ADR 0040) */
  waitsFor?(issue: number, pr: number): string[] | "error"
  label(target: "issue" | "pr", number: number, add: string[], remove: string[]): boolean
  /** post a PR comment (the take-over note on a dependency PR) */
  comment?(number: number, body: string): boolean
  /** the shared CodeRabbit queue (ADR 0032); absent: no queue */
  queue?: QueueDeps
  /**
   * The issues that took over a dependency-bot PR, keyed by the PR (their
   * `oc-adopt` marker, ADR 0024), or "error". Absent: no take-overs.
   */
  adoptions?(): Map<number, number> | "error"
  /** open an issue with these labels; its number, or undefined on failure */
  createIssue?(title: string, body: string, labels: string[]): number | undefined
}

export type PipelineStage =
  | "unknown" // GitHub is still computing mergeability: labels left as they are
  | "conflict" // conflicts with main
  | "ci" // CI, threads or thread reviewers still pending
  | "review" // waiting for Claude's review
  | "verify" // waiting for Claude's verification (also: new commits after sign-off)
  | "changes" // Claude asked for changes and the worker is answering
  | "blocked" // could merge, but a ticket blocking its ticket is still open (ADR 0040)
  | "merge-gate" // Claude's sign-off covers the head: the merge gate decides
  | "owner" // the owner acts: merge gate handed it over, items open, timeout, no Claude stage, or an owner hold

export type PipelinePlan = {
  stage: PipelineStage
  label?: string
  add: string[]
  remove: string[]
  why: string
}

/**
 * The reviewers still awaited: "coderabbit (queued, position 3, next ask
 * after 19:40 UTC)" for one in the shared queue (ADR 0032), "kilo
 * (rate-limited until 23:09 UTC)" for a limited one outside it.
 */
export function waitingText(gate: ThreadGate, queue?: { place: QueueView["place"]; pr: number; now: number }): string {
  return gate.waiting
    .map((name) => {
      const place = queue && gate.queued.includes(name) ? queue.place(queue.pr) : undefined
      if (place && queue) return placeText(name, place, queue.now)
      const limited = gate.limited.find((l) => l.name === name)
      return limited ? `${name} (rate-limited until ${new Date(limited.until).toISOString().slice(11, 16)} UTC)` : name
    })
    .join(", ")
}

/** The issues a PR closes: closing keywords in its body, and a slice/<n>- branch. */
export function closedIssues(pr: Pick<OpenPR, "body" | "headRefName">): number[] {
  const found = closingRefs(pr.body)
  const slice = pr.headRefName.match(/^slice\/(\d+)-/)
  if (slice) found.push(Number(slice[1]))
  return [...new Set(found)].filter((n) => n > 0)
}

/**
 * Where one PR stands in the pipeline, and the label change that says so.
 * `memory` is the slice's shared Claude memory when there is one (timeouts,
 * a closed stage); an orphaned PR has none, so it never times out.
 */
export function planPipeline(pr: PRView, config: ReviewConfig, now: number, memory: ClaudeMemory = {}, queue?: QueueView, ownerPending = false, waitsFor?: () => string[] | "error"): PipelinePlan {
  const labels = new Set(pr.labels ?? [])
  const target = (stage: PipelineStage, label: string, why: string): PipelinePlan => {
    const hold = labels.has(PIPELINE.needsHuman) && label !== PIPELINE.needsHuman && !staleHandoff(pr, config, memory)
    const remove = STAGE_LABELS.filter((l) => l !== label && labels.has(l) && !(l === PIPELINE.needsHuman && hold))
    return { stage, label, add: labels.has(label) ? [] : [label], remove, why: hold ? `${why} (claude:needs-human kept: an owner hold)` : why }
  }
  // The owner's feedback is with the worker (ADR 0036): its stage holds
  // whatever else is pending, so nothing reaches the merge gate meanwhile.
  if (ownerPending) return target("changes", PIPELINE.changesRequested, "opencode is answering the owner's feedback")
  if (pr.mergeable === "CONFLICTING") return target("conflict", PIPELINE.conflict, "conflicts with main")
  if (pr.mergeable !== "MERGEABLE") return { stage: "unknown", add: [], remove: [], why: "GitHub is still computing mergeability" }
  const reviewers = threadGate(pr, config.threads, now, Date.parse(pr.createdAt ?? "") || now, [], queue?.headMovedAt(pr.number, pr.head) ?? 0)
  if (!isReady(pr) || reviewers.waiting.length) {
    const text = waitingText(reviewers, queue && { place: (n) => queue.place(n), pr: pr.number, now })
    return target("ci", PIPELINE.inReview, reviewers.waiting.length ? `waiting for a review from ${text}` : "waiting for CI and review threads")
  }
  // A ticket's PR goes in only once the tickets blocking it are closed (ADR
  // 0040). Read last, so only a PR that could merge now costs the reads.
  const last = (stage: PipelineStage, label: string, why: string): PipelinePlan => {
    const open = waitsFor?.() ?? []
    if (open === "error") return { stage: "unknown", add: [], remove: [], why: "the tickets blocking this one could not be read" }
    return open.length ? target("blocked", PIPELINE.inReview, `ready, but held until its blocking tickets close: ${open.join(", ")}`) : target(stage, label, why)
  }
  if (!config.claude) return last("owner", PIPELINE.needsHuman, "this repo has no Claude stage, so the owner merges")
  if (labels.has("claude:skip")) return last("owner", PIPELINE.needsHuman, "claude:skip: no Claude sign-off, so the owner merges")
  const gate = claudeGate({ snapshot: pr, reviewer: config.claude, pr: pr.number, now, memory })
  if (gate.action === "wait") {
    return target(gate.phase === "review" ? "review" : "verify", PIPELINE.claudeReview, gate.phase === "review" ? "waiting for the Claude review" : "waiting for Claude's check of the head")
  }
  if (gate.action === "wake" || gate.action === "hold") return target("changes", PIPELINE.changesRequested, "opencode is answering the Claude review")
  const handoff = afterClaude(pr, config, gate)
  return last(handoff.stage, handoff.label, handoff.why)
}

/**
 * Who acts once the Claude stage has let the PR go. The merge gate decides
 * for every PR it can take (Claude's clear review, or an all-verified
 * verification, at the head); the owner gets the rest.
 */
function afterClaude(pr: PRView, config: ReviewConfig, gate: Extract<ClaudeDecision, { action: "ready" }>): { stage: PipelineStage; label: string; why: string } {
  const owner = (why: string) => ({ stage: "owner" as const, label: PIPELINE.needsHuman, why })
  const decided = mergeGateDecision(pr, config)
  if (decided?.decision === "human" && sameHead(decided.sha, pr.head)) return owner("the merge gate handed this version to the owner")
  const parsed = claudeComments(pr, config)
  const round = currentClaudeRound(parsed, rereviewTime(pr))
  // A timeout can let a PR go whose sign-off is for an older head: the merge
  // gate cannot take it, so it is the owner's.
  const covered = signedOffSha(parsed, rereviewTime(pr))
  if (covered && pr.head && !sameHead(covered, pr.head)) return owner(gate.note ? `${gate.note}; Claude's sign-off is for an older version` : "Claude's sign-off is for an older version")
  if (!round.review) return owner(gate.note ? `${gate.note}; no Claude sign-off, so the owner merges` : "no Claude sign-off, so the owner merges")
  if (round.verify?.result === "open-items") return owner("Claude's check left items open; the merge gate only takes all-verified")
  if (!round.verify && round.review.verdict !== "clear") return owner(gate.note ? `${gate.note}; the owner decides` : "Claude's review was never verified; the owner decides")
  return { stage: "merge-gate", label: PIPELINE.mergeGate, why: "Claude signed off this version; the merge gate decides" }
}

function claudeComments(pr: PRView, config: ReviewConfig): ClaudeComment[] {
  if (!config.claude) return []
  return (pr.comments ?? []).map((c) => parseClaudeComment(c, config.claude!.authors, pr.number)).filter((c): c is ClaudeComment => c !== undefined)
}

const MERGE_GATE = /<!-- claude-merge-gate v1 decision=(merge|human) sha=([0-9a-f]{7,40}) -->\s*$/

/** The merge gate's newest decision on this PR (a comment by a Claude author). */
export function mergeGateDecision(pr: PRView, config: ReviewConfig): { decision: "merge" | "human"; sha: string; at: number } | undefined {
  const authors = config.claude?.authors ?? []
  const found = (pr.comments ?? [])
    .filter((c) => authors.length === 0 || authors.includes(c.author))
    .map((c) => ({ at: Date.parse(c.createdAt) || 0, m: c.body.trim().match(MERGE_GATE) }))
    .filter((x) => x.m)
    .sort((a, b) => a.at - b.at)
    .at(-1)
  return found?.m ? { decision: found.m[1] as "merge" | "human", sha: found.m[2], at: found.at } : undefined
}

/**
 * claude:needs-human put on for an older version: the newest hand-off on
 * record (the merge gate's, a verification that left items open, or a Claude
 * timeout in the slice's memory) names a head the PR has moved past. A label
 * with no hand-off on record is the owner's own hold and is never stale.
 */
function staleHandoff(pr: PRView, config: ReviewConfig, memory: ClaudeMemory = {}): boolean {
  // A timeout hand-off that a late Claude review or verification replaced
  // (ADR 0034): the label put on before the late comment was the timeout's.
  // One the owner adds afterwards is his hold again.
  const parsed = claudeComments(pr, config)
  if (lateClaudeComment(parsed, memory, rereviewTime(pr), pr.head)) return true
  if (memory.handoffClearedAt !== undefined) {
    // Only a label added at a known time before the reopen is the timeout's;
    // with no event to read (history is the last 50), it is kept as a hold.
    const times = (pr.labelEvents ?? []).filter((e) => e.name === PIPELINE.needsHuman).map((e) => Date.parse(e.createdAt) || 0).filter((t) => t > 0)
    if (times.length && Math.max(...times) <= memory.handoffClearedAt) return true
  }
  if (!pr.head) return false
  const handoffs: { sha: string; at: number }[] = []
  const decided = mergeGateDecision(pr, config)
  if (decided?.decision === "human") handoffs.push({ sha: decided.sha, at: decided.at })
  const round = currentClaudeRound(claudeComments(pr, config), rereviewTime(pr))
  if (round.verify?.result === "open-items" && round.verify.verifiedSha) handoffs.push({ sha: round.verify.verifiedSha, at: Date.parse(round.verify.createdAt) || 0 })
  if (memory.closedHead && /not received within/.test(memory.note ?? "")) handoffs.push({ sha: memory.closedHead, at: memory.closedAt ?? 0 })
  const newest = handoffs.sort((a, b) => a.at - b.at).at(-1)
  return Boolean(newest && !sameHead(newest.sha, pr.head))
}

function sameHead(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false
  const [x, y] = [a.toLowerCase(), b.toLowerCase()]
  return x.startsWith(y) || y.startsWith(x)
}

/**
 * Keep the issues a PR closes at status:in-review while it is open: a slice
 * issue still at status:ready or status:in-progress, or carrying another stage
 * label (status:changes-requested, status:claude-review and the rest), is
 * moved, so it carries exactly one stage label. claude:needs-human is an
 * owner's hold and stays. Other issues (no `slice` label and not named by a
 * slice branch) are left alone.
 */
export function issueMoves(pr: Pick<OpenPR, "body" | "headRefName">, read: (n: number) => IssueState | undefined): { issue: number; remove: string[] }[] {
  const branchIssue = Number(pr.headRefName.match(/^slice\/(\d+)-/)?.[1] ?? 0)
  const moves: { issue: number; remove: string[] }[] = []
  for (const n of closedIssues(pr)) {
    const issue = read(n)
    if (!issue || issue.state.toUpperCase() !== "OPEN") continue
    if (n !== branchIssue && !issue.labels.includes("slice")) continue
    if (issue.labels.includes("status:blocked")) continue
    const others = STAGE_LABELS.filter((l) => l !== PIPELINE.inReview && l !== PIPELINE.needsHuman)
    const stale = ["status:ready", "status:in-progress", ...others].filter((l) => issue.labels.includes(l))
    if (!stale.length) continue
    moves.push({ issue: n, remove: stale })
  }
  return moves
}

// ------------------------------------------------ dependency bots (ADR 0024) --

/** Dependency bots whose PRs go through the pipeline like any other PR. */
export function dependencyBot(author: string): boolean {
  return /^(app\/)?(dependabot|renovate)(\[bot\])?$/i.test(author.trim())
}

/** The label a take-over slice issue carries (Dependabot's own label). */
export const DEPENDENCY_LABEL = "dependencies"

const ADOPT_MARKER = /<!-- oc-adopt v1 pr=(\d+) -->/

/** The PR a take-over issue's body names, from its marker. */
export function adoptedPR(body: string): number | undefined {
  const m = (body ?? "").match(ADOPT_MARKER)
  return m ? Number(m[1]) : undefined
}

/** Check states that need a fix, the same set the monitor wakes the worker on. */
const FAILED_CHECK = ["fail", "error", "cancelled"]

/**
 * Why a dependency-bot PR needs opencode, or undefined while it does not:
 * failing checks, review threads left open once the reviewers are done, or
 * Claude asking for changes. A conflict is the bot's to fix (it rebases its
 * own branch), and a PR still waiting on CI or reviewers just waits.
 */
export function needsWork(pr: PRView, plan: PipelinePlan): string | undefined {
  if (plan.stage === "changes") return "Claude asked for changes"
  if (plan.stage !== "ci") return undefined
  const failed = pr.checks.filter((c) => FAILED_CHECK.includes(c.state.toLowerCase())).map((c) => c.name)
  if (failed.length) return `failing checks: ${failed.join(", ")}`
  if (pr.threads.some((t) => !t.resolved) && !plan.why.startsWith("waiting for a review")) return "review threads are open"
  return undefined
}

/** The slice issue that takes a dependency-bot PR over (ADR 0024). */
export function adoptionIssue(pr: Pick<OpenPR, "number" | "headRefName" | "author" | "title">, reason: string): { title: string; body: string; labels: string[] } {
  const what = pr.title?.trim() || `the dependency update in #${pr.number}`
  return {
    title: `Land dependency update #${pr.number}: ${what}`.slice(0, 200),
    labels: ["slice", "status:ready", DEPENDENCY_LABEL],
    body: [
      "## Parent epic",
      "",
      `None: a dependency update opened by ${pr.author} in #${pr.number}, taken over by opencode because ${reason} (ADR 0024).`,
      "",
      "## What to build",
      "",
      `Land the update in #${pr.number} (${what}) so it passes every gate.`,
      "",
      `1. Bring the bot's commits into this slice branch as they are, keeping their author: \`git fetch origin ${pr.headRefName}\`, then \`git cherry-pick $(git merge-base HEAD FETCH_HEAD)..FETCH_HEAD\`. Never merge the branch, and never edit or squash those commits.`,
      "2. Run sandbox_test before any fix. A failing run is this slice's RED: redgreen_check treats a commit by Dependabot or Renovate as the failing step, so the fix commit after it needs a passing run (ADR 0024). An update that breaks nothing needs no RED.",
      `3. Fix what the update breaks (${reason}): adapt the code and tests to the new version. Keep the version the bot chose; if that version cannot work, say so in the PR body and stop at BLOCKED.`,
      `4. Fix or answer every open review thread and Claude item on #${pr.number}: they apply to this slice too.`,
      `5. Open this slice's PR with \`Closes #<this issue>\` and \`Supersedes #${pr.number}\`. Never push to the bot's branch and never close #${pr.number}: the bot closes it once main has the update.`,
      "",
      "## Acceptance criteria",
      "",
      `- The dependency is at the version #${pr.number} sets, and sandbox_gate passes.`,
      `- Every failing check, review thread and Claude item on #${pr.number} is fixed or answered.`,
      "",
      "## Estimated scope",
      "",
      "The bot's manifest and lockfile changes plus the fixes; over 15 files is a signal to stop at BLOCKED and say why.",
      "",
      "## Lifecycle workflows",
      "",
      "None beyond core; declared judgment triggers reviewed as not applicable; final diff to recheck.",
      "",
      "## Contract change",
      "",
      "No, unless the update changes a generated contract: then regenerate it through generator_service.",
      "",
      `<!-- oc-adopt v1 pr=${pr.number} -->`,
    ].join("\n"),
  }
}

function waitsForAll(tickets: number[], read: (n: number) => string[] | "error"): string[] | "error" {
  const open = new Set<string>()
  for (const t of tickets) {
    const found = read(t)
    if (found === "error") return "error"
    for (const n of found) open.add(n)
  }
  return [...open]
}

/** The stage label for a dependency-bot PR opencode took over: its fix is under way in a slice. */
function adoptedPlan(pr: PRView, issue: number): PipelinePlan {
  const labels = new Set(pr.labels ?? [])
  const label = PIPELINE.changesRequested
  // A claude:needs-human the owner put on stays beside it, as his hold.
  const remove = STAGE_LABELS.filter((l) => l !== label && l !== PIPELINE.needsHuman && labels.has(l))
  return { stage: "changes", label, add: labels.has(label) ? [] : [label], remove, why: `opencode is fixing this dependency update in #${issue}` }
}

/**
 * One pass over the open PRs. With `includeOwned` (the autopilot is off, so
 * `decide` does not run) slice PRs are labelled here too, from their slice's
 * Claude memory. Returns report lines.
 */
export async function pipelinePass(deps: PipelineDeps, options: { includeOwned?: boolean; queue?: QueueSession } = {}): Promise<string[]> {
  const lines: string[] = []
  const now = deps.now()
  // The tick's session when it already observed the slice PRs; otherwise one of its own.
  const queue = options.queue ?? (deps.queue ? queueSession(deps.queue, now) : undefined)
  const prs = deps.openPRs()
  if (prs === "error") {
    lines.push("pipeline labels skipped: open PRs could not be read")
    if (queue) {
      try {
        lines.push(...queue.flush(undefined))
      } catch (error: any) {
        lines.push(`CodeRabbit queue: ${error?.message ?? error}`)
      }
    }
    return lines
  }
  const records = new Map(deps.records().map((r) => [r.branch, r]))
  const recordIssues = new Set([...records.values()].map((r) => r.issue))
  const config = deps.projectReviewConfig()
  let adoptions: Map<number, number> | "error" | undefined
  for (const listed of prs) {
    if (listed.isDraft) continue
    const depBot = dependencyBot(listed.author)
    // Other bots (release tooling and the like) stay out of the pipeline.
    if (listed.bot && !depBot) continue
    const record = records.get(listed.headRefName)
    if (record && !options.includeOwned) continue
    if (!record && !listed.labels.includes("claude:skip")) {
      // A slice record owns its issue's labels, even when another PR names it.
      for (const move of issueMoves(listed, (n) => deps.issue(n)).filter((m) => !recordIssues.has(m.issue))) {
        if (deps.label("issue", move.issue, [PIPELINE.inReview], move.remove)) lines.push(`#${move.issue}: ${move.remove.join(", ")} → ${PIPELINE.inReview} (PR #${listed.number} is open)`)
        else lines.push(`#${move.issue}: could not set ${PIPELINE.inReview}; retried next tick`)
      }
    }
    const pr = await deps.prView(listed.number)
    if (!pr || !pr.complete || pr.state !== "OPEN") {
      if (!pr || !pr.complete) lines.push(`PR #${listed.number}: could not be read in full; labels left as they are`)
      continue
    }
    queue?.observe(pr, config)
    // A slice's unanswered owner feedback holds its stage here too (ADR 0036).
    const ownerPending = record?.ownerFeedbackSince !== undefined && pendingOwnerFeedback(pr, ownerLogins(config), record.ownerFeedbackSince).length > 0
    // A dependency bot quotes release notes, whose "fixes #N" is another repo's.
    const tickets = record ? [record.issue] : depBot ? [] : prTickets(listed)
    let plan = planPipeline(pr, config, now, record?.claude ?? {}, queue, ownerPending, deps.waitsFor && (() => waitsForAll(tickets, (n) => deps.waitsFor!(n, listed.number))))
    // claude:skip keeps a dependency PR with the owner: it is never taken over.
    if (depBot && !record && deps.adoptions && plan.stage !== "unknown" && !pr.labels?.includes("claude:skip") && !listed.labels.includes("claude:skip")) {
      adoptions ??= deps.adoptions()
      if (adoptions === "error") {
        lines.push(`PR #${pr.number}: take-over issues could not be read; labelled as usual`)
      } else {
        let issue = adoptions.get(pr.number)
        const reason = issue ? undefined : needsWork(pr, plan)
        if (reason && deps.createIssue) {
          const draft = adoptionIssue(listed, reason)
          issue = deps.createIssue(draft.title, draft.body, draft.labels)
          if (issue) {
            adoptions.set(pr.number, issue)
            lines.push(`PR #${pr.number}: ${reason}; opencode takes it over in #${issue}`)
          } else {
            lines.push(`PR #${pr.number}: ${reason}, but the take-over issue could not be opened; retried next tick`)
          }
        }
        if (issue) {
          // The PR says where its fix is; a failed comment is posted next tick.
          const marker = `<!-- oc-adopt v1 issue=${issue} -->`
          if (deps.comment && !(pr.comments ?? []).some((c) => c.body.includes(marker))) {
            const why = reason ? ` (${reason})` : ""
            if (!deps.comment(pr.number, `opencode is taking this update over in #${issue}${why}. The fix lands in that slice's PR, which supersedes this one; the bot closes this PR once main has the update.\n\n${marker}`)) {
              lines.push(`PR #${pr.number}: the take-over comment for #${issue} could not be posted; retried next tick`)
            }
          }
          plan = adoptedPlan(pr, issue)
        }
      }
    }
    if (!plan.add.length && !plan.remove.length) continue
    if (deps.label("pr", pr.number, plan.add, plan.remove)) {
      const change = [...plan.add.map((l) => `+${l}`), ...plan.remove.map((l) => `-${l}`)].join(" ")
      lines.push(`PR #${pr.number}${record ? "" : " (no slice record)"}: ${change} — ${plan.why}`)
    } else {
      lines.push(`PR #${pr.number}: label update failed; retried next tick`)
    }
  }
  // The shared CodeRabbit queue: sync this repo's PRs, then at most one ask.
  if (queue) {
    try {
      // A full page may not be every open PR: then nothing is pruned.
      lines.push(...queue.flush(prs.length >= OPEN_PR_LIMIT ? undefined : prs.map((p) => p.number)))
    } catch (error: any) {
      lines.push(`CodeRabbit queue: ${error?.message ?? error}`)
    }
  }
  return lines
}
