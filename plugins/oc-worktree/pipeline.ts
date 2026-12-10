import type { ReviewConfig } from "../oc-pr-monitor/config"
import { claudeGate, currentClaudeRound, isReady, parseClaudeComment, rereviewTime, threadGate, type ClaudeComment } from "../oc-pr-monitor/lib"
import type { PRView } from "../shared/pr-fetch"
import type { SliceRecord } from "./lib"

/**
 * The pipeline label pass (ADR 0022): every tick, each open non-draft PR that
 * no slice record owns gets the review-stage label its comments call for, and
 * the slice issue it closes is kept at status:in-review.
 *
 * Slice PRs with a record are reconciled by `decide` in tick.ts. This pass is
 * for the rest: PRs whose record is gone, PRs opened outside slice_start, PRs
 * a restart left behind. It reads only GitHub, writes only labels, wakes no
 * worker and posts no comment, so it is safe to run with the autopilot off.
 * It adds claude:needs-human but never removes it: the merge gate and the
 * owner set that label too, and only they know when it is settled.
 */

export const PIPELINE = {
  claudeReview: "status:claude-review",
  changesRequested: "status:changes-requested",
  needsHuman: "claude:needs-human",
  inReview: "status:in-review",
} as const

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
  label(target: "issue" | "pr", number: number, add: string[], remove: string[]): boolean
}

export type PipelineStage =
  | "skip" // draft, bot, claude:skip, or no Claude stage in this repo
  | "ci" // threads, ci-ok or thread reviewers still pending: no Claude label yet
  | "review" // waiting for Claude's review
  | "verify" // waiting for Claude's verification (also: new commits after sign-off)
  | "changes" // Claude asked for changes and nobody has answered
  | "signed-off" // Claude's sign-off covers the head: the merge gate's turn
  | "open-items" // verified at head with items open: the owner decides

export type PipelinePlan = { stage: PipelineStage; add: string[]; remove: string[]; why: string }

const CLOSING = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+#(\d+)\b/gi

/** The issues a PR closes: closing keywords in its body, and a slice/<n>- branch. */
export function closedIssues(pr: Pick<OpenPR, "body" | "headRefName">): number[] {
  const found = [...(pr.body ?? "").matchAll(CLOSING)].map((m) => Number(m[1]))
  const slice = pr.headRefName.match(/^slice\/(\d+)-/)
  if (slice) found.push(Number(slice[1]))
  return [...new Set(found)].filter((n) => n > 0)
}

/**
 * Where one PR stands in the review pipeline, from its comments and head
 * alone. With no memory there is no timeout and no "already woken": an
 * orphaned PR is labelled for what it needs now, every time.
 */
export function planPipeline(pr: PRView, config: ReviewConfig, now: number): PipelinePlan {
  const labels = new Set(pr.labels ?? [])
  const plan = (stage: PipelineStage, add: string[], remove: string[], why: string): PipelinePlan => ({
    stage,
    add: add.filter((l) => !labels.has(l)),
    remove: remove.filter((l) => labels.has(l)),
    why,
  })
  if (!config.claude) return plan("skip", [], [], "this repo has no Claude review stage")
  if (labels.has("claude:skip")) return plan("skip", [], [], "claude:skip")
  const reviewers = threadGate(pr, config.threads, now, Date.parse(pr.createdAt ?? "") || now)
  if (!isReady(pr) || reviewers.waiting.length) {
    return plan("ci", [], [], reviewers.waiting.length ? `waiting for a review from ${reviewers.waiting.join(", ")}` : "waiting for CI and review threads")
  }
  const gate = claudeGate({ snapshot: pr, reviewer: config.claude, pr: pr.number, now, memory: {} })
  if (gate.action === "wait") {
    const stage = gate.phase === "review" ? "review" : "verify"
    return plan(stage, [PIPELINE.claudeReview], [PIPELINE.changesRequested], stage === "review" ? "waiting for the Claude review" : "waiting for a Claude verification of the head")
  }
  if (gate.action === "wake" || gate.action === "hold") {
    return plan("changes", [PIPELINE.changesRequested], [PIPELINE.claudeReview], "Claude asked for changes and no valid response is posted")
  }
  const open = latestVerifyOpen(pr, config)
  if (open) return plan("open-items", [PIPELINE.needsHuman], [PIPELINE.claudeReview, PIPELINE.changesRequested], "Claude's verification of the head left items open")
  return plan("signed-off", [], [PIPELINE.claudeReview, PIPELINE.changesRequested], "Claude's sign-off covers the head; the merge gate decides")
}

/** Whether the verification of the current review (after any claude:rereview) left items open. */
function latestVerifyOpen(pr: PRView, config: ReviewConfig): boolean {
  const parsed = (pr.comments ?? [])
    .map((c) => parseClaudeComment(c, config.claude!.authors, pr.number))
    .filter((c): c is ClaudeComment => c !== undefined)
  return currentClaudeRound(parsed, rereviewTime(pr)).verify?.result === "open-items"
}

/**
 * Keep the issues a PR closes at status:in-review while it is open: a slice
 * issue still at status:ready or status:in-progress is moved. Other issues
 * (no `slice` label and not named by a slice branch) are left alone.
 */
export function issueMoves(pr: Pick<OpenPR, "body" | "headRefName">, read: (n: number) => IssueState | undefined): { issue: number; remove: string[] }[] {
  const branchIssue = Number(pr.headRefName.match(/^slice\/(\d+)-/)?.[1] ?? 0)
  const moves: { issue: number; remove: string[] }[] = []
  for (const n of closedIssues(pr)) {
    const issue = read(n)
    if (!issue || issue.state.toUpperCase() !== "OPEN") continue
    if (n !== branchIssue && !issue.labels.includes("slice")) continue
    if (issue.labels.includes(PIPELINE.inReview) || issue.labels.includes("status:blocked")) continue
    const stale = ["status:ready", "status:in-progress"].filter((l) => issue.labels.includes(l))
    if (!stale.length) continue
    moves.push({ issue: n, remove: stale })
  }
  return moves
}

/** One pass over the open PRs no slice record owns. Returns report lines. */
export async function pipelinePass(deps: PipelineDeps): Promise<string[]> {
  const lines: string[] = []
  const prs = deps.openPRs()
  if (prs === "error") return ["pipeline labels skipped: open PRs could not be read"]
  const owned = new Set(deps.records().map((r) => r.branch))
  const config = deps.projectReviewConfig()
  const now = deps.now()
  for (const listed of prs) {
    if (listed.isDraft || listed.bot || owned.has(listed.headRefName) || listed.labels.includes("claude:skip")) continue
    for (const move of issueMoves(listed, (n) => deps.issue(n))) {
      if (deps.label("issue", move.issue, [PIPELINE.inReview], move.remove)) lines.push(`#${move.issue}: ${move.remove.join(", ")} → ${PIPELINE.inReview} (PR #${listed.number} is open)`)
      else lines.push(`#${move.issue}: could not set ${PIPELINE.inReview}; retried next tick`)
    }
    if (!config.claude) continue
    const pr = await deps.prView(listed.number)
    if (!pr || !pr.complete || pr.state !== "OPEN") {
      if (!pr || !pr.complete) lines.push(`PR #${listed.number}: could not be read in full; labels left as they are`)
      continue
    }
    const plan = planPipeline(pr, config, now)
    if (!plan.add.length && !plan.remove.length) continue
    if (deps.label("pr", pr.number, plan.add, plan.remove)) {
      const change = [...plan.add.map((l) => `+${l}`), ...plan.remove.map((l) => `-${l}`)].join(" ")
      lines.push(`PR #${pr.number} (no slice record): ${change} — ${plan.why}`)
    } else {
      lines.push(`PR #${pr.number}: label update failed; retried next tick`)
    }
  }
  return lines
}
