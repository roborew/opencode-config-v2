import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import type { ReviewConfig, ThreadsReviewer } from "../oc-pr-monitor/config"
import { QUEUED_LABEL, lastReviewAt, limitNotice, queuedLabelAt, threadGate, type PRSnapshot } from "../oc-pr-monitor/lib"
import { withFileLock } from "./slice-store"

/**
 * The shared CodeRabbit queue (ADR 0032): the only thing that ever posts
 * `@coderabbitai review`.
 *
 * CodeRabbit reviews on its own when a PR opens or its head moves. Its rate
 * limit covers the whole account, so a PR it bounced (a rate-limit notice
 * newer than its last review) or never answered (`timeout_hours`) joins one
 * line shared by every repo on this machine, and the slice tick asks for one
 * PR at a time, only once the newest notice says CodeRabbit is free again.
 *
 * The line is one JSON file in the opencode data directory, changed only
 * under its lock. Each project's tick observes its own open PRs (who joins,
 * who has been reviewed, what the notices say), then drains: at most one ask
 * per tick, across all repos, and never while an ask is out or a limit is in
 * force. The PR carries `coderabbit:queued` while it waits, and the gates
 * hold it at status:in-review until CodeRabbit has reviewed it.
 */

export { QUEUED_LABEL }

const MINUTE = 60_000
const HOUR = 60 * MINUTE
/** A PR whose ask went unanswered is not asked again for this long. */
export const RETRY_AFTER_TIMEOUT_MS = HOUR
export const ASK_TIMEOUT_MINUTES = 15

export type QueueEntry = {
  repo: string
  pr: number
  /** its place in line (moved to now when an ask times out) */
  queuedAt: number
  /** when it joined: a review after this ends the wait, wherever it stands in line */
  since?: number
  /** the text to post: the repo's `request:` */
  request: string
  askTimeoutMinutes?: number
  /** when its last ask went unanswered: it went to the back of the line */
  timedOutAt?: number
}

export type QueueAsk = { repo: string; pr: number; askedAt: number }

export type QueueState = {
  /** oldest first */
  entries: QueueEntry[]
  inFlight: QueueAsk | null
  /** no ask before this: the latest "available in N minutes" from any notice on any repo */
  notBefore: number
  /**
   * Each open PR's head, for the missing-review timeout: `at` is the earliest
   * the head can have moved there (the last time the previous head was seen),
   * `seenAt` the last time it was seen.
   */
  heads?: Record<string, { head: string; at: number; seenAt?: number }>
}

export const emptyQueue = (): QueueState => ({ entries: [], inFlight: null, notBefore: 0, heads: {} })

const key = (repo: string, pr: number) => `${repo.toLowerCase()}#${pr}`
const same = (a: { repo: string; pr: number }, b: { repo: string; pr: number }) => key(a.repo, a.pr) === key(b.repo, b.pr)
const clock = (at: number) => new Date(at).toISOString().slice(11, 16)

// ----------------------------------------------------------------- file --

/** One file for the whole machine: $OC_CODERABBIT_QUEUE, else the opencode data directory. */
export function queuePath(env: Record<string, string | undefined> = process.env): string {
  if (env.OC_CODERABBIT_QUEUE) return env.OC_CODERABBIT_QUEUE
  const data = env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  return join(data, "opencode", "coderabbit-queue.json")
}

function isQueue(value: any): value is QueueState {
  return Boolean(value) && typeof value === "object" && Array.isArray(value.entries) &&
    value.entries.every((e: any) => typeof e?.repo === "string" && Number.isInteger(e?.pr) && typeof e?.queuedAt === "number" && typeof e?.request === "string") &&
    (value.inFlight === null || (typeof value.inFlight?.repo === "string" && Number.isInteger(value.inFlight?.pr) && typeof value.inFlight?.askedAt === "number")) &&
    typeof value.notBefore === "number"
}

/** The queue, or undefined when the file is missing or unreadable (it is then rebuilt from the labels). */
export function readQueue(path: string): QueueState | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"))
    return isQueue(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * Change the queue under its lock (the slice records' lock scheme). A missing
 * file starts empty; an unreadable one is kept aside and starts empty. Either
 * way each repo's next tick puts its labelled PRs back, by label time.
 */
export function updateQueue(path: string, mutate: (current: QueueState) => QueueState): QueueState {
  mkdirSync(dirname(path), { recursive: true })
  return withFileLock(`${path}.lock`, () => {
    let current = readQueue(path)
    if (!current && existsSync(path)) {
      try {
        renameSync(path, `${path}.unreadable-${Date.now()}`)
      } catch { }
    }
    current ??= emptyQueue()
    const next = mutate(structuredClone(current))
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
    writeFileSync(temp, JSON.stringify(next, null, 2))
    renameSync(temp, path)
    return next
  })
}

// --------------------------------------------------------- observation --

/** The reviewer the queue asks for: the first thread reviewer with a `request`. */
export function queueReviewer(config: Pick<ReviewConfig, "threads">): ThreadsReviewer | undefined {
  return config.threads.find((r) => r.request)
}

/** What one tick saw on one open PR, for the queue. */
export type QueueObservation = {
  pr: number
  head?: string
  openedAt: number
  /** it carries coderabbit:queued, and since when */
  labelled: boolean
  labelAt?: number
  /** the gate says the queue must fetch its review */
  owed?: "limited" | "missing"
  lastReview: number
  limit?: { at: number; until: number }
  request: string
  askTimeoutMinutes?: number
}

/**
 * The earliest the PR's head can have moved to `head`, from the queue's
 * record; 0 when not known yet. A head not seen before moved after the
 * previous head was last seen: that lower bound keeps a review CodeRabbit
 * posted before this poll counting, so a reviewed head is never queued.
 */
export function headMovedAt(state: QueueState | undefined, repo: string, pr: number, head: string | undefined, _now?: number): number {
  const seen = state?.heads?.[key(repo, pr)]
  if (!seen || !head) return 0
  return seen.head === head ? seen.at : seen.seenAt ?? seen.at
}

export function observe(state: QueueState | undefined, repo: string, pr: PRSnapshot & { number: number }, config: Pick<ReviewConfig, "threads">, now: number): QueueObservation | undefined {
  const reviewer = queueReviewer(config)
  if (!reviewer) return undefined
  const openedAt = Date.parse(pr.createdAt ?? "") || now
  const gate = threadGate(pr, [reviewer], now, openedAt, [], headMovedAt(state, repo, pr.number, pr.head, now))
  const labelAt = queuedLabelAt(pr)
  return {
    pr: pr.number,
    head: pr.head,
    openedAt,
    labelled: labelAt !== undefined,
    ...(labelAt ? { labelAt } : {}),
    ...(gate.owed[0] ? { owed: gate.owed[0].why } : {}),
    lastReview: lastReviewAt(pr, reviewer.authors),
    ...(limitNotice(pr, reviewer) ? { limit: limitNotice(pr, reviewer) } : {}),
    request: reviewer.request!,
    ...(reviewer.queueAskTimeoutMinutes && reviewer.queueAskTimeoutMinutes !== ASK_TIMEOUT_MINUTES ? { askTimeoutMinutes: reviewer.queueAskTimeoutMinutes } : {}),
  }
}

// ---------------------------------------------------------------- sync --

export type LabelChange = { pr: number; add: string[]; remove: string[] }

/** Insert keeping the line ordered by queuedAt; equal times keep arrival order. */
function enqueue(state: QueueState, entry: QueueEntry) {
  const at = state.entries.findIndex((e) => e.queuedAt > entry.queuedAt)
  if (at === -1) state.entries.push(entry)
  else state.entries.splice(at, 0, entry)
}

/**
 * Bring one repo's part of the queue in line with what this tick saw.
 * `open` lists every open PR of the repo (undefined when it could not be
 * read: then nothing is pruned). Pure: returns the new state, the label
 * changes for this repo's PRs, and report lines.
 */
export function syncRepo(input: QueueState, repo: string, observed: QueueObservation[], open: number[] | undefined, now: number): { state: QueueState; labels: LabelChange[]; lines: string[] } {
  const state = structuredClone(input)
  state.heads ??= {}
  const labels: LabelChange[] = []
  const lines: string[] = []
  const leave = (pr: number, why: string, labelled: boolean) => {
    state.entries = state.entries.filter((e) => !same(e, { repo, pr }))
    if (state.inFlight && same(state.inFlight, { repo, pr })) state.inFlight = null
    if (labelled) labels.push({ pr, add: [], remove: [QUEUED_LABEL] })
    lines.push(`PR #${pr}: ${why}; left the CodeRabbit queue`)
  }

  for (const o of observed) {
    const id = key(repo, o.pr)
    if (o.head) {
      const seen = state.heads[id]
      if (!seen) state.heads[id] = { head: o.head, at: o.openedAt, seenAt: now }
      else if (seen.head !== o.head) state.heads[id] = { head: o.head, at: seen.seenAt ?? seen.at, seenAt: now }
      else seen.seenAt = now
    }
    if (o.limit) state.notBefore = Math.max(state.notBefore, o.limit.until)
    const entry = state.entries.find((e) => same(e, { repo, pr: o.pr }))
    const asked = state.inFlight && same(state.inFlight, { repo, pr: o.pr }) ? state.inFlight : undefined

    if (asked && entry) {
      if (o.limit && o.limit.at > asked.askedAt) {
        // Bounced: wait for the time the new notice gives, first in line.
        state.inFlight = null
        state.entries = [{ ...entry, timedOutAt: undefined }, ...state.entries.filter((e) => e !== entry)]
        lines.push(`PR #${o.pr}: CodeRabbit is still rate-limited; asked again after ${clock(state.notBefore)} UTC, first in line`)
        if (!o.labelled) labels.push({ pr: o.pr, add: [QUEUED_LABEL], remove: [] })
        continue
      }
      if (!o.limit && o.lastReview > asked.askedAt) {
        leave(o.pr, "CodeRabbit reviewed it", o.labelled)
        continue
      }
    } else if (entry) {
      // Reviewed while it waited (say, CodeRabbit's own review of a new push),
      // or answered an ask that timed out before this repo saw the answer.
      if (!o.limit && o.lastReview > (entry.since ?? entry.queuedAt)) {
        leave(o.pr, "CodeRabbit reviewed it", o.labelled)
        continue
      }
    } else if (o.labelled) {
      if (!o.limit && o.labelAt !== undefined && o.lastReview > o.labelAt) {
        labels.push({ pr: o.pr, add: [], remove: [QUEUED_LABEL] })
        lines.push(`PR #${o.pr}: CodeRabbit reviewed it; ${QUEUED_LABEL} removed`)
      } else {
        // The file was lost: back in line by when the label went on.
        enqueue(state, { repo, pr: o.pr, queuedAt: o.labelAt || now, since: o.labelAt || now, request: o.request, ...(o.askTimeoutMinutes ? { askTimeoutMinutes: o.askTimeoutMinutes } : {}) })
        lines.push(`PR #${o.pr}: back in the CodeRabbit queue from its label`)
      }
      continue
    } else if (o.owed) {
      enqueue(state, { repo, pr: o.pr, queuedAt: now, since: now, request: o.request, ...(o.askTimeoutMinutes ? { askTimeoutMinutes: o.askTimeoutMinutes } : {}) })
      labels.push({ pr: o.pr, add: [QUEUED_LABEL], remove: [] })
      lines.push(`PR #${o.pr}: joined the CodeRabbit queue (${o.owed === "limited" ? "rate-limited" : "no review arrived"})`)
      continue
    }
    if (entry && !o.labelled) labels.push({ pr: o.pr, add: [QUEUED_LABEL], remove: [] })
  }

  if (open) {
    const live = new Set(open.map((n) => key(repo, n)))
    for (const e of state.entries.filter((e) => key(e.repo, e.pr).startsWith(`${repo.toLowerCase()}#`) && !live.has(key(e.repo, e.pr)))) {
      leave(e.pr, "it is no longer open", false)
    }
    for (const id of Object.keys(state.heads)) if (id.startsWith(`${repo.toLowerCase()}#`) && !live.has(id)) delete state.heads[id]
  }
  return { state, labels, lines }
}

// --------------------------------------------------------------- drain --

/**
 * One drain step. An ask with no answer within its timeout goes to the back
 * of the line, so one stuck PR cannot hold the rest. Then, with nothing in
 * flight and no limit in force, the oldest entry is asked: at most one ask.
 * The caller posts `ask` while it still holds the queue's lock (the claim).
 */
export function drainStep(input: QueueState, now: number): { state: QueueState; ask?: QueueEntry; lines: string[] } {
  const state = structuredClone(input)
  const lines: string[] = []
  if (state.inFlight) {
    const asked = state.inFlight
    const entry = state.entries.find((e) => same(e, asked))
    if (!entry) state.inFlight = null
    else if (now - asked.askedAt >= (entry.askTimeoutMinutes ?? ASK_TIMEOUT_MINUTES) * MINUTE) {
      state.inFlight = null
      state.entries = [...state.entries.filter((e) => e !== entry), { ...entry, queuedAt: now, timedOutAt: now }]
      lines.push(`${asked.repo}#${asked.pr}: no answer from CodeRabbit within ${entry.askTimeoutMinutes ?? ASK_TIMEOUT_MINUTES} min; moved to the back of the CodeRabbit queue`)
    } else return { state, lines }
  }
  if (now < state.notBefore) return { state, lines }
  const next = state.entries.find((e) => e.timedOutAt === undefined || now - e.timedOutAt >= RETRY_AFTER_TIMEOUT_MS)
  if (!next) return { state, lines }
  state.inFlight = { repo: next.repo, pr: next.pr, askedAt: now }
  lines.push(`${next.repo}#${next.pr}: asked CodeRabbit for its review (first in the shared queue)`)
  return { state, ask: next, lines }
}

/** Where a PR stands in the line, for the tick's wait reason. */
export type QueuePlace = { position: number; notBefore: number; askedAt?: number }

export function placeText(name: string, place: QueuePlace, now: number): string {
  if (place.askedAt !== undefined) return `${name} (queued, asked at ${clock(place.askedAt)} UTC)`
  const next = place.notBefore > now ? `, next ask after ${clock(place.notBefore)} UTC` : ""
  return `${name} (queued, position ${place.position}${next})`
}

// ------------------------------------------------------------- session --

export interface QueueDeps {
  /** owner/name of the repo this tick runs for */
  repo: string
  read(): QueueState | undefined
  update(mutate: (current: QueueState) => QueueState): QueueState
  /**
   * Post the ask on a PR of any repo; false when gh reported a failure. It
   * runs under the queue's lock, so no other drain can expire or replace the
   * claim while it posts.
   */
  post(repo: string, pr: number, body: string): boolean
  /** add and remove labels on one of this repo's PRs */
  label(pr: number, add: string[], remove: string[]): boolean
  /** the clock for the drain (the time an ask is claimed); default Date.now */
  now?(): number
}

/** What the gates read from the queue during one pass. */
export interface QueueView {
  headMovedAt(pr: number, head: string | undefined): number
  place(pr: number): QueuePlace | undefined
}

export interface QueueSession extends QueueView {
  observe(pr: PRSnapshot & { number: number }, config: Pick<ReviewConfig, "threads">): void
  /** sync this repo, then drain one step; `open` is every open PR number, when known */
  flush(open: number[] | undefined): string[]
}

/** One pass's use of the queue: read once, observe the PRs, then sync and drain under the lock. */
export function queueSession(deps: QueueDeps, now: number): QueueSession {
  let snapshot: QueueState | undefined
  try {
    snapshot = deps.read()
  } catch {
    snapshot = undefined
  }
  const observed = new Map<number, QueueObservation>()
  return {
    headMovedAt: (pr, head) => headMovedAt(snapshot, deps.repo, pr, head, now),
    place(pr) {
      const line = snapshot?.entries ?? []
      const at = line.findIndex((e) => same(e, { repo: deps.repo, pr }))
      const notBefore = snapshot?.notBefore ?? 0
      const asked = snapshot?.inFlight && same(snapshot.inFlight, { repo: deps.repo, pr }) ? snapshot.inFlight.askedAt : undefined
      if (at !== -1) return { position: at + 1, notBefore, ...(asked !== undefined ? { askedAt: asked } : {}) }
      // About to join this pass: it goes to the back.
      const joining = [...observed.values()].filter((o) => o.owed || o.labelled)
      const mine = joining.findIndex((o) => o.pr === pr)
      if (mine === -1) return undefined
      const limit = Math.max(notBefore, ...joining.map((o) => o.limit?.until ?? 0))
      return { position: line.length + mine + 1, notBefore: limit }
    },
    observe(pr, config) {
      const o = observe(snapshot, deps.repo, pr, config, now)
      if (o) observed.set(pr.number, o)
    },
    flush(open) {
      let labels: LabelChange[] = []
      let lines: string[] = []
      deps.update((current) => {
        const synced = syncRepo(current, deps.repo, [...observed.values()], open, now)
        labels = synced.labels
        lines = synced.lines
        // The ask's clock starts now, not when this pass began reading GitHub.
        const drained = drainStep(synced.state, deps.now?.() ?? Date.now())
        lines.push(...drained.lines)
        if (!drained.ask) return drained.state
        // Claim and post under the lock: nothing can expire or replace the
        // claim meanwhile. Not posted: no claim, and the next tick asks again.
        if (deps.post(drained.ask.repo, drained.ask.pr, drained.ask.request)) return drained.state
        lines.pop()
        lines.push(`${drained.ask.repo}#${drained.ask.pr}: the ask could not be posted; retried next tick`)
        return { ...drained.state, inFlight: null }
      })
      for (const change of labels) {
        if (!deps.label(change.pr, change.add, change.remove)) lines.push(`PR #${change.pr}: ${QUEUED_LABEL} could not be ${change.add.length ? "added" : "removed"}; retried next tick`)
      }
      return lines
    },
  }
}
