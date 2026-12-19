/**
 * Owner feedback on a slice PR is work for its worker (ADR 0036).
 *
 * The owner gives feedback on a PR in two ways. Inline review comments become
 * review threads, which the monitor and the tick already send to the worker.
 * A PR conversation comment did not: an `Owner decision … on C13: …` answer to
 * a Claude review question, or a change request, was read by the merge gate
 * and nothing else, so a decision that needed a code change could be dropped
 * (fatebox #227, 18 Dec 2026).
 *
 * Every automated comment on these repos is posted from the owner's own
 * account, so the author alone cannot tell the owner from the automation. A
 * comment is owner feedback when an owner login wrote it and it starts with
 * `Owner decision` or `Owner feedback`, with no automation marker in it.
 * `Owner sign-off` (an approval) is not feedback.
 *
 * The worker answers in one PR comment ending with the answer marker, which
 * names each comment it answered by its creation time. Until then the PR is
 * not READY. An owner comment edited after its answer counts again.
 *
 * Pure: the tick and the monitor call these with what they read from GitHub.
 */
import { createHash } from "node:crypto"
import type { ReviewConfig } from "../oc-pr-monitor/config"
import type { PRComment } from "../oc-pr-monitor/lib"

const FEEDBACK = /^[\s>*_#]*owner\s+(?:decision|feedback)\b/i
const ANSWERED = /<!--\s*oc-owner-feedback v1 answered=([^\s>]+)\s*-->/g
/** The longest comment body put into a wake; the worker reads the rest on the PR. */
const MAX_BODY = 4000

const time = (iso: string | undefined): number => Date.parse(iso ?? "") || 0
const lower = (logins: string[]) => new Set(logins.map((l) => l.toLowerCase()))

/** Whose comments are owner feedback: `review.owners`, else the Claude reviewer's authors. */
export function ownerLogins(config: Pick<ReviewConfig, "owners" | "claude">): string[] {
  return config.owners?.length ? config.owners : config.claude?.authors ?? []
}

/** Whether a comment is the owner's feedback, by its author and its opening words. */
export function isOwnerFeedback(comment: PRComment, owners: string[]): boolean {
  if (!lower(owners).has(comment.author.toLowerCase())) return false
  // Automation posts from the same account and always leaves a marker.
  if (comment.body.includes("<!--")) return false
  return FEEDBACK.test(comment.body)
}

/** One revision of an owner comment: its creation time and its last edit. */
export const revision = (c: Pick<PRComment, "createdAt" | "updatedAt">): string => `${c.createdAt}@${c.updatedAt ?? c.createdAt}`

/** The line that ends the worker's answer, naming each owner comment revision it answers. */
export const answerMarker = (comments: Pick<PRComment, "createdAt" | "updatedAt">[]): string =>
  `<!-- oc-owner-feedback v1 answered=${comments.map(revision).join(",")} -->`

/**
 * The owner comments, written after `since`, that no answer covers yet: no
 * answer marker by an owner or the PR's own login names their current
 * revision. An answer to an earlier revision does not cover an edit.
 */
export function pendingOwnerFeedback(pr: { comments?: PRComment[]; viewer?: string }, owners: string[], since: number): PRComment[] {
  const comments = pr.comments ?? []
  const trusted = lower([...owners, ...(pr.viewer ? [pr.viewer] : [])])
  const answered = new Set<string>()
  for (const c of comments) {
    if (!trusted.has(c.author.toLowerCase())) continue
    for (const m of c.body.matchAll(ANSWERED)) for (const id of m[1]!.split(",")) answered.add(id)
  }
  return comments
    .filter((c) => time(c.createdAt) > since && isOwnerFeedback(c, owners))
    .filter((c) => !answered.has(revision(c)))
}

/** The dispatch key of one batch of pending owner feedback: a new or edited comment is new work. */
export function ownerFeedbackKey(pending: PRComment[]): string {
  const ids = pending.map(revision).sort()
  return `owner ${createHash("sha256").update(ids.join(",")).digest("hex").slice(0, 12)}`
}

/** The wake text for the worker: every unanswered owner comment, and how to answer. */
export function ownerFeedbackText(slice: number, pr: number, pending: PRComment[]): string {
  const quoted = pending.map((c) => {
    const body = c.body.trim()
    const clipped = body.length > MAX_BODY ? `${body.slice(0, MAX_BODY)}\n[… cut; read the full comment on the PR]` : body
    return [`Owner comment of ${c.createdAt}:`, ...clipped.split("\n").map((l) => `> ${l}`)].join("\n")
  })
  return [
    `PR #${pr} (slice #${slice}): the owner left feedback on the PR. It is part of this slice's work: carry it out in this PR.`,
    "",
    ...quoted.flatMap((q) => [q, ""]),
    "1. Do what each comment asks. An answer to a Claude review question (\"on C<n>\") applies to the code too, not only to the merge. A comment that asks for no change (an approval) needs none.",
    "2. Run sandbox_gate, then commit and push. Never merge; never open another PR.",
    "3. Post one PR comment that says, for each comment above, what you changed (with the commits) or why nothing was needed, and end it with this exact line:",
    answerMarker(pending),
    "If a point is unclear or does not fit this slice, do not post the line above: call slice_block with the question instead, so the PR stays held until the owner has answered. Until the answer is posted the PR is not READY.",
  ].join("\n")
}
