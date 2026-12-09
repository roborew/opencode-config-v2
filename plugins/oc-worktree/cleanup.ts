import { existsSync, statSync } from "node:fs"
import { dirname, join } from "node:path"

/**
 * Pure planning helpers for slice_cleanup (the /cleanup command). Nothing here
 * deletes anything: the tool in index.ts reports these plans and applies them
 * only when called with apply: true after the user confirms in chat.
 */

export type CleanupSession = {
  id: string
  parentID?: string | null
  title?: string
  location?: { directory?: string }
  directory?: string
  time?: { created?: unknown; updated?: unknown }
}

/** Session times arrive as epoch ms, ISO strings, Dates or Effect DateTime values. */
export function toMillis(value: unknown): number | undefined {
  if (value == null) return undefined
  if (typeof value === "number") return Number.isFinite(value) ? (value < 1e12 ? value * 1000 : value) : undefined
  if (typeof value === "string") {
    const parsed = Date.parse(value)
    return Number.isNaN(parsed) ? undefined : parsed
  }
  if (value instanceof Date) return value.getTime()
  if (typeof value === "object") {
    const v = value as Record<string, unknown>
    if (typeof v.epochMillis === "number") return v.epochMillis
    if (typeof v.epochMilliseconds === "number") return v.epochMilliseconds
    if (typeof (v as any).toEpochMillis === "function") return (v as any).toEpochMillis()
  }
  return undefined
}

export const sessionDirectory = (s: CleanupSession): string =>
  (s.location?.directory ?? s.directory ?? "").replace(/\/+$/, "")

/** A linked git worktree has a `.git` file; a main checkout has a `.git` directory. */
export function isLinkedWorktree(dir: string): boolean {
  try {
    return statSync(join(dir, ".git")).isFile()
  } catch {
    return false
  }
}

export type PruneDecision = { id: string; directory: string; reason: "gone" | "idle"; children: string[]; title?: string }

export type PrunePlan = {
  delete: PruneDecision[]
  kept: { inWorktree: number; recent: number; newest: number; protected: number; noDirectory: number }
}

/**
 * Decide, per top-level session, whether it can go. Child sessions always
 * follow their top-level session.
 *
 *   gone  its directory no longer exists (a finished or removed worktree)
 *   idle  a main-checkout session not updated for olderThanMs, and not the
 *         newest session in that checkout (which keeps the project listed)
 *
 * Kept: sessions in a linked worktree that still exists (slice_finish deletes
 * those once the worktree goes), recent sessions, running or protected ones.
 */
export function planSessionPrune(
  sessions: CleanupSession[],
  opts: {
    now: number
    olderThanMs: number
    /** Grace for "gone": a session created a moment before its worktree exists. */
    goneGraceMs?: number
    protectedIDs: Set<string>
    exists?: (dir: string) => boolean
    isWorktree?: (dir: string) => boolean
  },
): PrunePlan {
  const exists = opts.exists ?? existsSync
  const isWorktree = opts.isWorktree ?? isLinkedWorktree
  const grace = opts.goneGraceMs ?? 60 * 60_000
  const byID = new Map(sessions.map((s) => [s.id, s]))
  const rootOf = (s: CleanupSession): CleanupSession => {
    const seen = new Set<string>()
    let cur = s
    while (cur.parentID && byID.has(cur.parentID) && !seen.has(cur.id)) {
      seen.add(cur.id)
      cur = byID.get(cur.parentID)!
    }
    return cur
  }
  const children = new Map<string, string[]>()
  const roots: CleanupSession[] = []
  for (const s of sessions) {
    const r = rootOf(s)
    if (r === s) roots.push(s)
    else children.set(r.id, [...(children.get(r.id) ?? []), s.id])
  }
  const updated = (s: CleanupSession) => toMillis(s.time?.updated) ?? toMillis(s.time?.created) ?? 0
  const newest = new Map<string, CleanupSession>()
  for (const s of roots) {
    const d = sessionDirectory(s)
    const cur = newest.get(d)
    if (!cur || updated(s) > updated(cur)) newest.set(d, s)
  }
  const plan: PrunePlan = { delete: [], kept: { inWorktree: 0, recent: 0, newest: 0, protected: 0, noDirectory: 0 } }
  const dirCache = new Map<string, { exists: boolean; worktree: boolean }>()
  const probe = (d: string) => {
    let v = dirCache.get(d)
    if (!v) {
      const e = exists(d)
      v = { exists: e, worktree: e && isWorktree(d) }
      dirCache.set(d, v)
    }
    return v
  }
  for (const s of roots) {
    const family = [s.id, ...(children.get(s.id) ?? [])]
    if (family.some((id) => opts.protectedIDs.has(id))) {
      plan.kept.protected++
      continue
    }
    const d = sessionDirectory(s)
    if (!d) {
      plan.kept.noDirectory++
      continue
    }
    const age = opts.now - updated(s)
    const { exists: present, worktree } = probe(d)
    const decision = { id: s.id, directory: d, children: children.get(s.id) ?? [], title: s.title }
    if (!present) {
      if (age >= grace) plan.delete.push({ ...decision, reason: "gone" })
      else plan.kept.recent++
      continue
    }
    if (worktree) {
      plan.kept.inWorktree++
      continue
    }
    if (newest.get(d) === s) {
      plan.kept.newest++
      continue
    }
    if (age < opts.olderThanMs) {
      plan.kept.recent++
      continue
    }
    plan.delete.push({ ...decision, reason: "idle" })
  }
  return plan
}

/** Summarise deletions by directory, biggest first, for a phone-sized report. */
export function summariseDeletions(decisions: PruneDecision[], limit = 12): string[] {
  const groups = new Map<string, { reason: string; sessions: number; children: number }>()
  for (const d of decisions) {
    const key = d.reason === "gone" ? `${d.directory} (folder gone)` : d.directory
    const g = groups.get(key) ?? { reason: d.reason, sessions: 0, children: 0 }
    g.sessions++
    g.children += d.children.length
    groups.set(key, g)
  }
  const sorted = [...groups.entries()].sort((a, b) => b[1].sessions - a[1].sessions)
  const lines = sorted
    .slice(0, limit)
    .map(([dir, g]) => `  ${g.sessions} in ${dir}${g.children ? ` (+${g.children} sub-sessions)` : ""}`)
  if (sorted.length > limit) {
    const rest = sorted.slice(limit).reduce((n, [, g]) => n + g.sessions, 0)
    lines.push(`  ${rest} more across ${sorted.length - limit} other folders`)
  }
  return lines
}

/** An oc-sandbox Compose project name: s<issue>-<6 hex>. */
export const SANDBOX_PROJECT = /^s\d+-[0-9a-f]{6}$/

export type ComposeProject = { Name: string; Status?: string; ConfigFiles?: string }

/**
 * Slice sandboxes on the Docker host whose worktree no longer exists. A
 * project is an orphan only when its compose file's folder is provably gone;
 * a project with no config path is left to sandbox_reap and slice_finish.
 */
export function orphanSandboxes(
  projects: ComposeProject[],
  exists: (dir: string) => boolean = existsSync,
): { id: string; worktree: string; status: string }[] {
  const out: { id: string; worktree: string; status: string }[] = []
  for (const p of projects) {
    if (!SANDBOX_PROJECT.test(p.Name ?? "")) continue
    const config = (p.ConfigFiles ?? "").split(",")[0]?.trim()
    if (!config) continue
    const worktree = dirname(config)
    if (exists(worktree)) continue
    out.push({ id: p.Name, worktree, status: p.Status ?? "" })
  }
  return out
}
