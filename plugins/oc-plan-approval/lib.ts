import { createHash } from "node:crypto"
import { PLAN_APPROVAL_GATES, type PlanApprovalGate } from "../shared/lifecycle-policy"

/**
 * Pure helpers for oc-plan-approval: recognise an unhedged chat approval,
 * parse the agent-posted approval requests, find the one still pending, and
 * build the approval record the plugin posts for the user.
 */

export type GateID = PlanApprovalGate["id"]

export interface ChatApproval {
  /** null when the user did not name a gate ("approve", "approved it") */
  readonly gate: GateID | null
  /** issue/PR number when the user named one ("approve #12") */
  readonly number: number | null
}

const LEAD = /^(?:(?:yes|yep|ok|okay|great|looks good|lgtm)[,\s]+)?(?:i\s+)?approved?\b/i
const FILLER = new Set(["the", "this", "that", "it", "on", "for", "please", "now", "go", "ahead"])
const SPEC_WORDS = new Set(["spec", "doc", "pr"])
// "prd" stays as the pre-ADR-0026 name for the epic
const BREAKDOWN_WORDS = new Set(["breakdown", "epic", "prd", "slices", "slice"])

/**
 * Recognises a short, unhedged approval typed by the user. Anything with a
 * question, a condition, a requested change or words we don't expect is not
 * approval, so the plugin stays silent and the agent asks again.
 */
export function parseChatApproval(text: string): ChatApproval | null {
  const t = text.trim().replace(/[.!]+$/, "")
  if (!t || t.length > 80 || /[?\n]/.test(t)) return null
  const lead = LEAD.exec(t)
  if (!lead) return null
  const words = t
    .slice(lead[0].length)
    .toLowerCase()
    .replace(/[,:;]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
  let spec = false
  let breakdown = false
  let number: number | null = null
  for (const word of words) {
    const n = /^#?(\d+)$/.exec(word)
    if (n) {
      if (number !== null) return null
      number = Number(n[1])
    } else if (SPEC_WORDS.has(word)) spec = true
    else if (BREAKDOWN_WORDS.has(word)) breakdown = true
    else if (!FILLER.has(word)) return null
  }
  if (spec && breakdown) return null
  return { gate: spec ? "spec" : breakdown ? "breakdown" : null, number }
}

export interface ApprovalRequest {
  readonly gate: GateID
  /** spec path (spec gate) or SHA-256 digest (breakdown gate) */
  readonly subject: string
  /** full spec commit SHA */
  readonly sha: string
  /** breakdown only: the canonical ordered lines from the request's fenced block */
  readonly lines?: readonly string[]
}

const gate = (id: GateID) => PLAN_APPROVAL_GATES.find((g) => g.id === id)!

/** Canonical breakdown digest: SHA-256 hex of the ordered lines joined by "\n". */
export function breakdownDigest(lines: readonly string[]): string {
  return createHash("sha256").update(lines.join("\n")).digest("hex")
}

/** Parses an agent-posted request comment; null when the body is not one. */
export function parseRequest(body: string): ApprovalRequest | null {
  const first = body.trimStart().split("\n", 1)[0].trim()
  const spec = new RegExp(`^${gate("spec").requestLabel}:\\s*(\\S+)\\s*@\\s*([0-9a-f]{40})$`).exec(first)
  if (spec) return { gate: "spec", subject: spec[1], sha: spec[2] }
  const bd = new RegExp(`^${gate("breakdown").requestLabel}:\\s*([0-9a-f]{64})\\s*@\\s*([0-9a-f]{40})$`).exec(first)
  if (!bd) return null
  const fence = /```[a-z]*\n([\s\S]*?)\n```/.exec(body)
  const lines = fence ? fence[1].split("\n").filter((l) => l.trim()) : []
  return { gate: "breakdown", subject: bd[1], sha: bd[2], lines }
}

/** The approval record posted on the user's behalf. */
export function approvalRecord(request: ApprovalRequest, login: string): string {
  return `${gate(request.gate).keyword}: ${request.subject} @ ${request.sha} — ${login}`
}

export interface IssueComment {
  readonly id: number
  readonly body: string
  readonly created_at: string
  readonly issue_url: string
  readonly html_url?: string
  readonly user?: { readonly login: string }
}

export interface PendingRequest extends ApprovalRequest {
  readonly number: number
  readonly comment: IssueComment
}

const issueNumber = (c: IssueComment) => Number(c.issue_url.split("/").pop())

/**
 * The newest request per issue and gate that has no matching approval after
 * it. Older requests on the same issue are superseded. Newest first.
 *
 * Only comments by `owner` count, for requests and approvals alike: Plan posts
 * requests with the user's own gh login, so a request or "approval" from any
 * other commenter can neither replace a request nor hide it.
 */
export function pendingRequests(comments: readonly IssueComment[], owner: string): PendingRequest[] {
  const sorted = comments
    .filter((c) => c.user?.login === owner)
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id)
  const latest = new Map<string, PendingRequest>()
  for (const comment of sorted) {
    const request = parseRequest(comment.body)
    if (!request) continue
    const number = issueNumber(comment)
    latest.set(`${number}:${request.gate}`, { ...request, number, comment })
  }
  const pending: PendingRequest[] = []
  for (const request of latest.values()) {
    const keyword = gate(request.gate).keyword
    const approved = sorted.some(
      (c) =>
        issueNumber(c) === request.number &&
        c.id !== request.comment.id &&
        c.created_at >= request.comment.created_at &&
        c.body.includes(keyword) &&
        c.body.includes(request.gate === "spec" ? request.sha : request.subject),
    )
    if (!approved) pending.push(request)
  }
  return pending.sort((a, b) => b.comment.created_at.localeCompare(a.comment.created_at))
}

/** Picks the one request the user's words point to, or explains why not. */
export function selectRequest(
  pending: readonly PendingRequest[],
  approval: ChatApproval,
): { request: PendingRequest } | { reason: string } {
  const matches = pending.filter(
    (r) => (approval.gate === null || r.gate === approval.gate) && (approval.number === null || r.number === approval.number),
  )
  if (matches.length === 1) return { request: matches[0] }
  if (matches.length === 0) return { reason: "no open approval request matches it" }
  const list = matches.map((r) => `${r.gate} on #${r.number}`).join(", ")
  return { reason: `more than one approval request is open (${list}), so the user must name one, e.g. "approve #${matches[0].number}"` }
}
