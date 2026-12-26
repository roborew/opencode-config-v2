/**
 * ADR 0038: delivery closes the slice. Once a slice's PR has merged and its
 * teardown is done, the tick closes the slice issue (if a `Closes #N` did not
 * already) and its epic once no slice under it is open. Manual QA and staging
 * evidence live on the repo's Trello QA card, never on the issue, so nothing
 * that depends on the slice waits for QA.
 *
 * Pure apart from `run`, which runs one `gh` command in the canonical checkout.
 */
import { closingRefs, parseParentEpic } from "./lib"
import type { CloseResult } from "./tick"

export type GhRun = (args: string) => { code: number; out: string }

const quote = (value: string) => "'" + value.replace(/'/g, `'"'"'`) + "'"

/** The epic a slice names: its "## Parent epic" section or a "Part of #E" line, else "Part of … #E" as slice_start reads it. */
export function epicOf(body: string): number | undefined {
  return parseParentEpic(body) ?? (Number(body.match(/part of[^#\n]*#(\d+)/i)?.[1] ?? 0) || undefined)
}

export function closedSliceComment(pr: number): string {
  return `Delivered in #${pr}, so the slice tick closed this issue (ADR 0038). Any manual QA or staging evidence for it lives on the repo's Trello QA card, not here; a problem QA finds becomes a new issue.`
}

export function closedEpicComment(slice: number): string {
  return `Every slice under this epic is closed (the last was #${slice}), so the slice tick closed it (ADR 0038).`
}

/**
 * Open slices whose own PR merged (by its `slice/<n>-` branch) and that no
 * record will tear down and close. One with another PR open is still being
 * worked on.
 */
export function mergedButOpen(input: {
  openSlices: number[]
  records: { issue: number }[]
  prs: { number: number; headRefName: string; state: string; mergedAt?: string; body?: string }[]
}): { issue: number; pr: number; mergedAt: string }[] {
  const known = new Set(input.records.map((r) => r.issue))
  return input.openSlices.filter((n) => !known.has(n)).flatMap((issue) => {
    const own = input.prs.filter((p) => p.headRefName.startsWith(`slice/${issue}-`))
    if (input.prs.some((p) => p.state.toUpperCase() === "OPEN" && (own.includes(p) || closingRefs(p.body ?? "").includes(issue)))) return []
    const merged = own.filter((p) => p.mergedAt).sort((a, b) => a.mergedAt!.localeCompare(b.mergedAt!)).at(-1)
    return merged ? [{ issue, pr: merged.number, mergedAt: merged.mergedAt! }] : []
  })
}

type IssueView = { state: string; labels: string[]; body: string }

function view(run: GhRun, issue: number): IssueView | undefined {
  const res = run(`issue view ${issue} --json state,labels,body`)
  if (res.code !== 0) return undefined
  try {
    const raw = JSON.parse(res.out || "{}")
    return { state: String(raw.state ?? "").toUpperCase(), labels: (raw.labels ?? []).map((l: any) => String(l.name ?? l)), body: String(raw.body ?? "") }
  } catch {
    return undefined
  }
}

export function closeDeliveredSlice(run: GhRun, slug: { owner: string; name: string }, issue: number, pr: number): CloseResult {
  const slice = view(run, issue)
  if (!slice) return { ok: false, why: `could not read issue #${issue}` }
  const done: string[] = []
  // Steps after the slice closes that failed: reported as ok:false so the tick
  // retries; a retry finds the issue closed and redoes only the rest.
  const pending: string[] = []
  if (slice.state === "OPEN") {
    const res = run(`issue close ${issue} --reason completed --comment ${quote(closedSliceComment(pr))}`)
    if (res.code !== 0) return { ok: false, why: `could not close issue #${issue}: ${res.out.trim().slice(0, 200)}` }
    done.push(`issue #${issue} closed`)
  } else done.push(`issue #${issue} already closed`)
  // A closed issue keeps no stage label (status:in-review, status:cleanup-pending, ...).
  const stale = slice.labels.filter((l) => l.startsWith("status:"))
  if (stale.length && run(`issue edit ${issue} ${stale.map((l) => `--remove-label ${quote(l)}`).join(" ")}`).code !== 0) pending.push(`could not remove status labels from #${issue}`)

  const epic = epicOf(slice.body)
  if (epic) {
    const parent = view(run, epic)
    if (!parent) pending.push(`could not read epic #${epic}`)
    if (parent && parent.state === "OPEN" && parent.labels.includes("epic")) {
      const subs = run(`api ${quote(`repos/${slug.owner}/${slug.name}/issues/${epic}/sub_issues?per_page=100`)}`)
      let open: number | undefined
      try {
        if (subs.code === 0) open = (JSON.parse(subs.out || "[]") as any[]).filter((s) => String(s.state).toLowerCase() === "open" && s.number !== issue).length
      } catch {
        open = undefined
      }
      if (open === 0) {
        const res = run(`issue close ${epic} --reason completed --comment ${quote(closedEpicComment(issue))}`)
        if (res.code === 0) done.push(`epic #${epic} closed`)
        else pending.push(`could not close epic #${epic}`)
      } else if (open === undefined) done.push(`epic #${epic} left open (sub-issues unreadable)`)
    }
  }
  if (pending.length) return { ok: false, why: `${done.join("; ")}; ${pending.join("; ")}` }
  return { ok: true, summary: done.join("; ") }
}
