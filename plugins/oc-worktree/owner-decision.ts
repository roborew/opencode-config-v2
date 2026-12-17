/**
 * Owner decisions (ADR 0030). When a slice cannot continue until the owner
 * decides, the question becomes a GitHub issue labelled `question`, written so
 * it can be answered without opening anything else. The owner's board lists
 * open `question` issues under "Decisions waiting on you"; his answer is a
 * comment starting `Decision:`. Once the issue is closed as answered, the slice
 * tick wakes the blocked worker with it.
 *
 * Never a pop-up form: a form lives in one session, carries no context and
 * leaves no record.
 *
 * Everything here is pure apart from ownerDecisionPass, which only uses TickDeps.
 */
import type { SliceRecord } from "./lib"
import type { TickDeps, TickReport } from "./tick"
import type { PRView } from "../shared/pr-fetch"
import { currentClaudeRound, parseClaudeComment, rereviewTime, sameSha, type ClaudeComment, type ClaudeReview, type ClaudeVerify } from "../oc-pr-monitor/lib"

export const QUESTION_LABEL = "question"
/** The merge gate skips a PR with this label, so a held PR cannot merge under a pending decision. */
export const HOLD_LABEL = "claude:no-automerge"
/** Time the coordinator has to answer a worker itself before the question goes to the owner. */
export const OWNER_GRACE_MS = 30 * 60_000

/** Added to every status message sent to the coordinator session, so a notice never turns into a question form. */
export const STATUS_ONLY =
  "Status only: report it in a line and go idle. Never ask the user to approve or merge a PR; the merge gate and his board handle that. If only the owner can decide what happens next on a blocked slice, call slice_ask_owner."

export type DecisionOption = { label: string; consequence: string }
export type DecisionRequest = {
  /** plain-language: what is being built, what happened, what has been tried */
  context: string
  question: string
  options?: DecisionOption[]
  /** index into options */
  recommended?: number
  why?: string
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text)

/** What identifies one block of one slice: a new block is a new question. */
export const blockKey = (record: Pick<SliceRecord, "blockedRevision" | "blockedAt">): string =>
  record.blockedRevision ?? `at-${record.blockedAt ?? 0}`

export const decisionMarker = (issue: number, key: string) => `<!-- owner-decision v1 slice=${issue} block=${key} -->`

export function validateRequest(request: DecisionRequest): string | undefined {
  if (oneLine(request.context ?? "").length < 80) return "context is too thin: say in plain words what is being built, what happened and what was tried, so the owner can decide without opening the PR"
  if (!request.question?.trim()) return "a question is required"
  const options = request.options ?? []
  if (options.length < 2 || options.length > 4) return "give 2 to 4 real options, each with its consequence"
  if (options.some((o) => !o?.label?.trim() || !o?.consequence?.trim())) return "every option needs a label and its consequence"
  if (!Number.isInteger(request.recommended) || request.recommended! < 1 || request.recommended! > options.length) return `recommended must be the number of one option (1 to ${options.length})`
  if (!request.why?.trim()) return "say why the recommended option is the one you would pick"
  return undefined
}

/** What the PR shows besides the review: its verification and current head. */
export type ReviewState = { verify?: ClaudeVerify; head?: string }

/**
 * What the newest Claude review on the PR asked for, in one line per item (fyi
 * left out), and how current that is: a verification that closed it, or a
 * review of an older commit than the head, is said so.
 */
export function reviewSummary(review: ClaudeReview | undefined, state: ReviewState = {}): string | undefined {
  if (!review) return undefined
  const sha = review.reviewSha.slice(0, 7)
  const { verify, head } = state
  if (verify?.result === "all-verified") return `Claude's latest review (${sha}) was verified as all done${verify.verifiedSha ? ` at ${verify.verifiedSha.slice(0, 7)}` : ""}; nothing from it is open.`
  const items = review.items.filter((i) => i.severity !== "fyi")
  if (!items.length) return `Claude's latest review (${sha}) found nothing to fix.`
  // Every question for the owner is shown; the limit applies to the rest.
  let others = 0
  const kept = items.filter((i) => i.severity === "human" || ++others <= 8)
  const shown = kept.map((i) => `${i.id} (${i.severity === "human" ? "for the owner" : i.severity}): ${oneLine(i.title)}`)
  const more = items.length > shown.length ? `; and ${items.length - shown.length} more` : ""
  const status = verify?.result === "open-items"
    ? ` A later check found ${verify.openItems} of them still open.`
    : head && !sameSha(review.reviewSha, head)
      ? ` That review is of an older commit than the PR head (${head.slice(0, 7)}), so some may already be fixed; the PR shows the current state.`
      : ""
  return `Claude's latest review (${sha}) asked for: ${shown.join("; ")}${more}.${status}`
}

const ROUND_CAP = /did not converge within \d+ review rounds/i

/**
 * The request for a block nobody escalated (the tick asks after the grace
 * period), built from what the block recorded and the PR's newest Claude
 * review. It always carries options and a recommendation, so the owner never
 * gets a bare "How should this slice continue?" (blocshed #169, 17 Dec 2026).
 */
export function requestFromBlock(record: SliceRecord, review?: ClaudeReview, earlierReview = false, state: ReviewState = {}): DecisionRequest {
  const reason = oneLine(record.blockedReason ?? "")
  const pr = record.prURL ? `PR ${record.prURL.replace(/^.*\/pull\//, "#")}` : "the slice"
  const summary = reviewSummary(review, state)
  const forOwner = (review?.items ?? []).filter((i) => i.severity === "human").map((i) => i.id)
  const stopped = `Slice #${record.issue} (${oneLine(record.title)}) was stopped automatically`
  const replan: DecisionOption = {
    label: "Stop and re-plan",
    consequence: `The worker is not resumed; the coordinator abandons the slice from the main checkout, which closes its PR and puts #${record.issue} back in the backlog to be re-sized or re-specified.`,
  }
  if (ROUND_CAP.test(reason)) {
    return {
      context: [
        `${stopped}: ${pr} used up its review rounds. Each round is one batch of CI, review-thread or Claude feedback sent to the worker.`,
        summary ?? (earlierReview ? "Claude's earlier review was set aside by claude:rereview, and the new review has not arrived yet." : "There is no Claude review on the PR yet."),
        forOwner.length ? `${forOwner.join(", ")} ${forOwner.length === 1 ? "is a question" : "are questions"} for you; answer ${forOwner.length === 1 ? "it" : "them"} with your decision.` : "",
      ].filter(Boolean).join(" "),
      question: `${pr === "the slice" ? `Slice #${record.issue}` : pr} hit the review-round limit. Carry on with the open items, or re-plan slice #${record.issue}?`,
      options: [
        { label: "Carry on", consequence: `The round count resets and the worker fixes the open items in the same PR; it then goes through Claude review and the merge gate as usual.` },
        replan,
      ],
      recommended: 1,
      why: "the remaining items are fixes within the slice, and starting over would throw away work that already passed earlier rounds",
    }
  }
  const asked = oneLine(record.blockedQuestion ?? "")
  return {
    context: [
      `${stopped} and has been waiting for an answer for more than ${OWNER_GRACE_MS / 60_000} minutes.`,
      reason ? `The worker's note: ${reason}` : "The block recorded no reason; the latest comments on the slice issue and its PR say what happened.",
      summary ?? "",
    ].filter(Boolean).join(" "),
    question: asked || `Slice #${record.issue} is blocked${reason ? `: ${clip(reason, 90)}` : ""}. How should it continue?`,
    options: [
      { label: "Carry on as the worker proposes", consequence: "The worker gets this answer and continues on the same branch and PR, doing what its note above proposes." },
      replan,
    ],
    recommended: 1,
    why: "the worker has the context of the block and the slice keeps its work so far; re-planning is for when the note shows the slice itself is wrong",
  }
}

export function decisionTitle(record: Pick<SliceRecord, "issue" | "title">, question: string): string {
  return clip(`Decision needed on #${record.issue}: ${oneLine(question)}`, 120)
}

export function decisionBody(record: SliceRecord, request: DecisionRequest, key: string): string {
  return [
    `## Question\n\n${request.question.trim()}`,
    `## What this is about\n\nSlice #${record.issue} — ${oneLine(record.title)}${record.epic ? ` (epic #${record.epic})` : ""}${record.prURL ? `\nPR: ${record.prURL}` : "\nNo PR yet."}`,
    `## What happened\n\n${request.context.trim()}`,
    // The options in the body too, so the guide can be rebuilt if posting it failed.
    ...((request.options ?? []).length ? [`## Options\n\n${request.options!.map((o, i) => `${String.fromCharCode(65 + i)}. ${oneLine(o.label)} — ${oneLine(o.consequence)}`).join("\n")}`] : []),
    ...(request.why ? [`## Recommendation\n\n${request.options![request.recommended! - 1]!.label.trim()}: ${request.why.trim()}`] : []),
    "## What happens next\n\nWork on this slice is stopped. Answer on the live board, or comment here starting `Decision:`. The decision recorder closes this issue once it has recorded the answer, and the next slice tick passes the answer to the worker. Any PR then goes through Claude review and the merge gate as usual.",
    decisionMarker(record.issue, key),
  ].join("\n\n")
}

/**
 * The guide comment the live board reads its options from, in the format the
 * decision recorder writes (`decision-guide v1`). Without options there is no
 * guide: the recorder writes one on its next run.
 */
export function decisionGuide(number: number, request: DecisionRequest): string | undefined {
  const options = request.options ?? []
  if (options.length < 2) return undefined
  const lines = options.map((o, i) =>
    `- **${String.fromCharCode(65 + i)}. ${oneLine(o.label).replace(/\*/g, "")}**${i + 1 === request.recommended ? " _(recommended)_" : ""} — ${oneLine(o.consequence)}`)
  return [
    `### 🧭 Decisions waiting on you · #${number}`,
    "Pick an option on the live board, or reply here starting `Decision:`, e.g. `Decision: A`. The decision recorder picks it up hourly.",
    `#### ${clip(oneLine(request.question), 110)}\n${oneLine(`${request.context} ${request.question}`)}`,
    lines.join("\n"),
    "<!-- decision-guide v1 -->",
  ].join("\n\n")
}

export type DecisionComment = { body: string; mine: boolean }

/** The owner's newest answer: a comment from his own account starting `Decision:`, with no automation marker. */
export function ownerAnswer(comments: DecisionComment[]): string | undefined {
  for (const c of [...comments].reverse()) {
    const body = c.body.trim()
    if (!c.mine || body.includes("<!--")) continue
    const answer = /^\**\s*decision\s*\**\s*:\s*\**\s*([\s\S]+)$/i.exec(body)?.[1]?.trim()
    if (answer) return answer
  }
  return undefined
}

export const answerNote = (number: number, answer: string) =>
  `The owner decided this on #${number}: ${answer}\n\nA bare letter refers to the options listed there (gh issue view ${number} --comments). Do exactly what was decided; if it does not settle the blocker, call slice_block again and say what is still missing.`

/**
 * Keep every blocked slice and its decision issue in step:
 *  - blocked past the grace period with no decision issue: open one;
 *  - a pending decision: hold the PR out of the merge gate;
 *  - answered (the issue is closed): wake the worker with the answer;
 *  - resumed some other way, or blocked anew: close the stale question.
 * "infra" blocks are left out: they clear on their own once CI runs.
 */
export async function ownerDecisionPass(deps: TickDeps, views: Map<number, PRView | undefined | "error">, report: TickReport): Promise<void> {
  const api = deps.decisions
  if (!api) return
  for (const record of deps.records()) {
    try {
      await reconcile(deps, api, record, views.get(record.issue), report)
    } catch (error: any) {
      report.lines.push(`#${record.issue}: owner decision: ${error?.message ?? error}`)
    }
  }
}

async function reconcile(deps: TickDeps, api: DecisionApi, record: SliceRecord, view: PRView | undefined | "error", report: TickReport) {
  const key = blockKey(record)
  const asking = record.state === "blocked" && record.blockedKind !== "infra"
  const current = record.decision
  const save = (decision: SliceRecord["decision"], more: Partial<SliceRecord> = {}) =>
    deps.update(record.issue, (r) => (r ? { ...r, ...more, decision } : r))
  const release = () => !current?.heldPR || deps.label("pr", current.heldPR, [], [HOLD_LABEL])

  if (current && (!asking || current.key !== key)) {
    if (!current.settled && !api.close(current.number, "No longer needed: the slice moved on without this answer.")) return
    if (!release()) return
    save(undefined)
    report.lines.push(`#${record.issue}: decision #${current.number} closed; the slice moved on`)
    if (!asking) return
  } else if (current) {
    if (current.settled) return
    const answered = api.read(current.number)
    if (answered === "error") {
      report.lines.push(`#${record.issue}: decision #${current.number} could not be read; retried next tick`)
      return
    }
    if (answered.open) {
      const pr = view && view !== "error" && view.state === "OPEN" ? view : undefined
      if (pr && !current.heldPR && !(pr.labels ?? []).includes(HOLD_LABEL) && deps.label("pr", pr.number, [HOLD_LABEL], [])) save({ ...current, heldPR: pr.number })
      report.lines.push(`#${record.issue}: waiting for the owner's decision on #${current.number}`)
      return
    }
    const answer = ownerAnswer(answered.comments)
    // Only the coordinator can act on a closed PR, or on work left behind by a closed issue.
    const workerCanAct = !record.terminal && deps.delivered?.(record).state !== "ahead"
    // Stopping a slice is the coordinator's job (slice_abandon runs only from the main checkout).
    const replan = answer !== undefined && choosesReplan(answer, answered.comments)
    if (!answer || replan || !workerCanAct || !deps.resume) {
      const told = await deps.notify(replan
        ? `The owner chose to stop and re-plan slice #${record.issue} on #${current.number}: ${answer}. Run slice_abandon for #${record.issue} from the main checkout (the owner's decision is the confirmation), so its PR is closed and the issue goes back to the backlog.`
        : answer
        ? `The owner decided slice #${record.issue} on #${current.number}: ${answer}. Carry it out from the main checkout.`
        : `Decision #${current.number} for slice #${record.issue} was closed without a "Decision:" comment. The slice stays BLOCKED.`)
      if (told && release()) save({ ...current, heldPR: undefined, settled: true })
      return
    }
    const note = answerNote(current.number, answer)
    if (!record.sessionID || !await deps.sessionAlive(record.sessionID)) {
      if (!deps.worktreeExists(record)) {
        if (await deps.notify(`The owner decided slice #${record.issue} on #${current.number}: ${answer}. Its worktree is gone, so no worker can act on it.`)) save({ ...current, settled: true })
        return
      }
      const sessionID = await deps.newSession(record, `#${record.issue}\n\n${note}`)
      deps.update(record.issue, (r) => (r ? { ...r, sessionID } : r))
      record = { ...record, sessionID }
    }
    if (!release()) return
    const resumed = await deps.resume(record, "building", note)
    if (!resumed.ok) {
      report.lines.push(`#${record.issue}: decided on #${current.number}, but not resumed (${resumed.why}); retried next tick`)
      return
    }
    // The owner chose to go on: the review rounds already spent no longer count.
    save(undefined, { rounds: 0 })
    report.lines.push(`#${record.issue}: resumed with the owner's decision from #${current.number}`)
    return
  }
  if (!asking) return
  if (deps.now() - (record.blockedAt ?? 0) < OWNER_GRACE_MS) return
  const pr = view && view !== "error" ? view : undefined
  const authors = deps.reviewConfig?.(record)?.claude?.authors ?? []
  const round = pr ? claudeRound(pr, authors) : {}
  const opened = api.open(record, requestFromBlock(record, round.review, pr ? anyReview(pr, authors) : false, { verify: round.verify, head: pr?.head }))
  report.lines.push(opened ? `#${record.issue}: asked the owner on #${opened}` : `#${record.issue}: the decision issue could not be opened; retried next tick`)
}

export type DecisionApi = {
  /** open (or find) the decision issue for the record's current block, and save it on the record; undefined on failure */
  open(record: SliceRecord, request: DecisionRequest): number | undefined
  read(number: number): { open: boolean; comments: DecisionComment[] } | "error"
  /** close an unanswered question with a comment; true when closed, or already closed */
  close(number: number, why: string): boolean
}

/** Whether the PR has any Claude review, including one set aside by claude:rereview. */
export function anyReview(pr: PRView, authors: string[]): boolean {
  return (pr.comments ?? []).some((c) => parseClaudeComment(c, authors, pr.number)?.kind === "review")
}

/**
 * Whether the owner's answer picks the "Stop and re-plan" option: by its label,
 * or by its letter in the question's decision guide.
 */
export function choosesReplan(answer: string, comments: DecisionComment[]): boolean {
  const text = oneLine(answer.replace(/\*/g, ""))
  if (/^stop and re-?plan\b/i.test(text)) return true
  const letter = /^([A-D])(?:[.):,\s]|$)/.exec(text)?.[1]?.toUpperCase()
  if (!letter) return false
  const guide = [...comments].reverse().find((c) => c.body.includes("<!-- decision-guide v1 -->"))
  return Boolean(guide && new RegExp(`\\*\\*${letter}\\. Stop and re-plan\\*\\*`).test(guide.body))
}

/** The newest Claude review on a PR (since any claude:rereview) and its verification, when they can be read. */
export function claudeRound(pr: PRView, authors: string[]): { review?: ClaudeReview; verify?: ClaudeVerify } {
  const parsed = (pr.comments ?? []).map((c) => parseClaudeComment(c, authors, pr.number)).filter((c): c is ClaudeComment => c !== undefined)
  return currentClaudeRound(parsed, rereviewTime(pr))
}
