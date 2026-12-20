/**
 * ADR 0039: issues made outside planning are triaged by the tick.
 *
 * Follow-up issues are opened by Claude reviews, the merge gate and owner
 * decisions, not by /plan, so they never got `slice` and a status label and
 * the tick never saw them (myceliatree #293, blocshed #172, #176, #177 in
 * Dec 2026). Each pass, an open issue with no planning label is either made
 * a slice (it names a parent epic or PRD, has acceptance criteria and a
 * Blocked by section with no gate) or labelled `needs-planning` with one
 * comment saying what is missing. Either way it is looked at once.
 */
import { parseBlockedBySection, parseParentEpic, type IssueInfo, type NativeBlocker } from "./lib"
import type { TickDeps, TickReport } from "./tick"

export const NEEDS_PLANNING = "needs-planning"

/** Any of these means the issue is planned, parked or someone else's. */
const SKIP = new Set(["slice", "epic", "prd", "question", "dependencies", "ops:manual", "needs-decisions", "claude:needs-human", NEEDS_PLANNING])

/**
 * Whether the tick should label this issue. Only issues the owners opened are
 * triaged: a slice label lets a worker start, so issue text from anyone else
 * must never earn it. An unknown author, or no owners, triages nothing.
 */
export function needsTriage(issue: IssueInfo, owners: string[]): boolean {
  if (String(issue.state).toUpperCase() !== "OPEN") return false
  const author = issue.author?.toLowerCase()
  if (!author || !owners.some((o) => o.toLowerCase() === author)) return false
  return !issue.labels.some((l) => SKIP.has(l) || l.startsWith("status:"))
}

/** The epic or PRD an issue names: "Part of #N", or a "Parent …" heading whose section starts with #N. */
export function parentOf(body: string): number | undefined {
  // Only a "Part of #N" line or a "Parent …" section, never prose that mentions an issue.
  const epic = parseParentEpic(body)
  if (epic) return epic
  const lines = body.split("\n")
  for (let i = 0; i < lines.length; i++) {
    if (!/^#{1,6}\s*parent\b/i.test(lines[i].trim())) continue
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j].trim()
      if (!line) continue
      if (/^#{1,6}\s/.test(line)) break
      const m = /^[-*]?\s*#(\d+)\b/.exec(line)
      return m ? Number(m[1]) : undefined
    }
  }
  return undefined
}

/** Whether an "Acceptance" heading has at least one list item under it. */
export function hasAcceptanceCriteria(body: string): boolean {
  // A hidden template item is not a criterion.
  const lines = body.replace(/<!--[\s\S]*?-->/g, "").split("\n")
  let inSection = false
  for (const raw of lines) {
    const line = raw.trim()
    if (/^#{1,6}\s/.test(line)) {
      if (inSection) return false
      inSection = /^#{1,6}\s*acceptance\b/i.test(line)
      continue
    }
    if (inSection && /^([-*+]|\d+[.)])\s+\S/.test(line)) return true
  }
  return false
}

export type TriageVerdict =
  | { issue: number; slice: true; ready: boolean; blockers: number[] }
  | { issue: number; slice: false; missing: string[] }

export function triageIssue(issue: IssueInfo, itemState: (n: number) => string | undefined, native: NativeBlocker[] | "error" = []): TriageVerdict {
  const missing: string[] = []
  if (parentOf(issue.body) === undefined) missing.push("a parent epic or PRD (`Part of #N`, or a `## Parent epic` / `## Parent PRD` section naming it)")
  if (!hasAcceptanceCriteria(issue.body)) missing.push("an `## Acceptance criteria` section with at least one item")
  const blocked = parseBlockedBySection(issue.body)
  if (!blocked.found) missing.push("a `## Blocked by` section (`- #N` lines, or `None`)")
  else if (blocked.gates.length) missing.push(`a Blocked by section the tick can check (it holds the gate "${blocked.gates[0].slice(0, 80)}")`)
  if (missing.length) return { issue: issue.number, slice: false, missing }
  const open = blocked.numbers.filter((n) => {
    const s = itemState(n)
    return s === undefined || (s !== "CLOSED" && s !== "MERGED")
  })
  // The same sources as dispatch: GitHub's native blocked-by too. Unreadable
  // means not ready; the unblock pass releases it once they can be read.
  if (native === "error") return { issue: issue.number, slice: true, ready: false, blockers: open }
  for (const b of native) {
    if (b.sameRepo ? !b.closed && !open.includes(b.number) : !b.closed) open.push(b.number)
  }
  return { issue: issue.number, slice: true, ready: open.length === 0, blockers: open }
}

export function sliceText(v: Extract<TriageVerdict, { slice: true }>): string {
  return v.ready
    ? "Triaged by the slice tick (ADR 0039): this issue names its parent, has acceptance criteria and nothing blocks it, so it is now a slice (`status:ready`) and will start when a slot is free."
    : v.blockers.length
      ? `Triaged by the slice tick (ADR 0039): this issue is buildable, so it is now a slice, blocked until ${v.blockers.map((n) => `#${n}`).join(", ")} ${v.blockers.length === 1 ? "is" : "are"} closed or merged. It starts by itself after that.`
      : "Triaged by the slice tick (ADR 0039): this issue is buildable, so it is now a slice. Its GitHub blocked-by links could not be read, so it waits as blocked until they can."
}

export function planningText(missing: string[]): string {
  return [
    "The slice tick can't build this issue yet (ADR 0039): it wasn't made by planning and is missing",
    "",
    ...missing.map((m) => `- ${m}`),
    "",
    `Plan it (\`/plan\`), or add what's missing and remove the \`${NEEDS_PLANNING}\` label; the tick looks at it again then.`,
  ].join("\n")
}

/** Label every untriaged open issue once: a slice, or needs-planning. */
export async function triagePass(deps: TickDeps, report: TickReport): Promise<void> {
  if (!deps.openIssues) return
  const issues = deps.openIssues()
  if (issues === "error") {
    report.lines.push("triage skipped: open issues could not be read")
    return
  }
  const owners = deps.ownerLogins?.() ?? []
  for (const issue of issues.filter((i) => needsTriage(i, owners))) {
    if (deps.paused()) return
    // Labels may have changed since the list was read (ops:manual added by
    // hand); re-read them and skip an issue that no longer needs triage.
    if (deps.issueLabels) {
      const now = deps.issueLabels(issue.number)
      if (now === "error" || !needsTriage({ ...issue, labels: now }, owners)) continue
    }
    const v = triageIssue(issue, (n) => deps.itemState(n), deps.nativeBlockers ? deps.nativeBlockers(issue.number) : [])
    if (v.slice) {
      // Planning makes a slice a native sub-issue of its epic, and epic closure
      // counts only those, so attach it first; a failure is retried next tick.
      const parent = parentOf(issue.body)
      if (parent !== undefined && deps.attachToEpic && !deps.attachToEpic(parent, issue.number)) {
        report.lines.push(`#${issue.number}: could not attach to parent #${parent}; triage retried next tick`)
        continue
      }
      if (!deps.label("issue", issue.number, ["slice", v.ready ? "status:ready" : "status:blocked"], [])) {
        report.lines.push(`#${issue.number}: triage labels could not be set; retried next tick`)
        continue
      }
      report.lines.push(`triaged: #${issue.number} is now a slice (${v.ready ? "ready" : `blocked by ${v.blockers.map((n) => `#${n}`).join(", ")}`})`)
      const body = sliceText(v)
      if (!deps.comment("issue", issue.number, body)) deps.setOwed([...deps.owed(), { issue: issue.number, comment: body }])
    } else {
      if (!deps.label("issue", issue.number, [NEEDS_PLANNING], [])) {
        report.lines.push(`#${issue.number}: triage labels could not be set; retried next tick`)
        continue
      }
      report.lines.push(`triaged: #${issue.number} needs planning`)
      const body = planningText(v.missing)
      if (!deps.comment("issue", issue.number, body)) deps.setOwed([...deps.owed(), { issue: issue.number, comment: body }])
    }
  }
}
