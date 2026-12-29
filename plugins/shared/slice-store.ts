import { randomUUID } from "node:crypto"
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs"
import { join } from "node:path"

/**
 * Shared slice-record store.
 *
 * OpenCode's `ctx.storage` is namespaced per plugin, so oc-worktree and
 * oc-pr-monitor cannot use it as a common source of truth. Records therefore
 * live under the canonical checkout's git directory, where both plugin
 * instances and every worktree session resolve the same path.
 *
 * Every mutation runs under a per-slice lock and writes through a temp file +
 * rename. This gives both plugins one serialization point for state, label,
 * sync and recovery updates without exposing secrets or adding app-repo files.
 */

/**
 * Minimal shape the store needs. Kept structural (no index signature) so
 * concrete record interfaces such as `SliceRecord` satisfy it directly.
 */
export interface StoreSlice {
  issue: number
}

const storeDir = (canonical: string) => join(canonical, ".git", "opencode", "slices")
const recordPath = (canonical: string, issue: number) => join(storeDir(canonical), `${issue}.json`)
const lockPath = (canonical: string, issue: number) => join(storeDir(canonical), `${issue}.lock`)

const ensureDir = (canonical: string) => mkdirSync(storeDir(canonical), { recursive: true })

const sleep = (ms: number) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** A live writer owns its lock; a lock left by a dead process is reclaimable. */
const processAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error: any) {
    // EPERM means the process exists but belongs to another user.
    return error?.code === "EPERM"
  }
}

const staleLock = (lock: string): boolean => {
  let contents = ""
  try {
    contents = readFileSync(lock, "utf8").trim()
  } catch {
    return false
  }
  const pid = Number(contents)
  if (Number.isInteger(pid) && pid > 0) return !processAlive(pid)
  // The owner died before writing its pid. Only reclaim a genuinely old lock so
  // we never steal one from a live writer in that window.
  try {
    return Date.now() - statSync(lock).mtimeMs > 30_000
  } catch {
    return false
  }
}

const recoveryPath = (lock: string) => `${lock}.recovery`

/**
 * Serialize stale-lock recovery so two processes cannot both remove the same
 * dead lock and have the second delete the first process's replacement.
 */
const acquireRecovery = (lock: string): boolean => {
  const path = recoveryPath(lock)
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const fd = openSync(path, "wx")
      try {
        writeSync(fd, String(process.pid))
      } finally {
        closeSync(fd)
      }
      return true
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error
      let contents = ""
      try {
        contents = readFileSync(path, "utf8").trim()
      } catch { }
      const pid = Number(contents)
      if (Number.isInteger(pid) && pid > 0 && !processAlive(pid)) {
        try {
          unlinkSync(path)
        } catch { }
        continue
      }
      sleep(10)
    }
  }
  return false
}

const withLock = <T>(canonical: string, issue: number, task: () => T): T => {
  ensureDir(canonical)
  return withFileLock(lockPath(canonical, issue), task)
}

/**
 * Run `task` holding an exclusive lock file (the record locks' scheme: a
 * pid in an O_EXCL file, a dead owner's lock reclaimed). Shared with stores
 * outside a checkout, such as the CodeRabbit queue (ADR 0032).
 */
export function withFileLock<T>(lock: string, task: () => T): T {
  let fd: number | undefined
  for (let attempt = 0; attempt < 500; attempt++) {
    try {
      fd = openSync(lock, "wx")
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error
      if (staleLock(lock)) {
        if (acquireRecovery(lock)) {
          try {
            // Re-check under the recovery lock: another process may already have
            // replaced the stale lock with a live one.
            if (staleLock(lock)) {
              try {
                unlinkSync(lock)
              } catch { }
            }
          } finally {
            try {
              unlinkSync(recoveryPath(lock))
            } catch { }
          }
        }
        continue
      }
      sleep(10)
      continue
    }
    try {
      writeSync(fd, String(process.pid))
    } catch (error) {
      try {
        closeSync(fd)
      } catch { }
      try {
        unlinkSync(lock)
      } catch { }
      fd = undefined
      throw error
    }
    break
  }
  if (fd === undefined) throw new Error(`timed out waiting for the lock ${lock}`)
  try {
    return task()
  } finally {
    closeSync(fd)
    try {
      unlinkSync(lock)
    } catch { }
  }
}

export function readSlice<T extends StoreSlice>(canonical: string, issue: number): T | undefined {
  try {
    return JSON.parse(readFileSync(recordPath(canonical, issue), "utf8")) as T
  } catch (error: any) {
    // Only a missing record is absence. Other errors must surface so callers can
    // retry instead of treating a transient read failure as record removal.
    if (error?.code === "ENOENT") return undefined
    throw error
  }
}

export function listSlices<T extends StoreSlice>(canonical: string): T[] {
  const dir = storeDir(canonical)
  if (!existsSync(dir)) return []
  const out: T[] = []
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) continue
    try {
      out.push(JSON.parse(readFileSync(join(dir, file), "utf8")) as T)
    } catch { }
  }
  return out.sort((a, b) => a.issue - b.issue)
}

export function writeSlice<T extends StoreSlice>(canonical: string, record: T): T {
  updateSlice(canonical, record.issue, () => record)
  return record
}

export function updateSlice<T extends StoreSlice>(
  canonical: string,
  issue: number,
  mutate: (current: T | undefined) => T | undefined,
): T | undefined {
  return withLock(canonical, issue, () => {
    const current = readSlice<T>(canonical, issue)
    const next = mutate(current)
    if (next === undefined) {
      try {
        unlinkSync(recordPath(canonical, issue))
      } catch (error: any) {
        if (error?.code !== "ENOENT") throw error
      }
      return undefined
    }
    const target = recordPath(canonical, issue)
    const temp = join(storeDir(canonical), `.${issue}.${process.pid}.${randomUUID()}.tmp`)
    writeFileSync(temp, JSON.stringify(next, null, 2))
    renameSync(temp, target)
    return next
  })
}

export function removeSlice(canonical: string, issue: number): void {
  withLock(canonical, issue, () => {
    try {
      unlinkSync(recordPath(canonical, issue))
    } catch (error: any) {
      // A missing record is already removed; anything else is a real failure the
      // caller must report and retry.
      if (error?.code !== "ENOENT") throw error
    }
  })
}

// ---- Project-wide autopilot state (ADR 0021) ----

/**
 * Per-project state the slice tick keeps beside the slice records: the pause
 * flag, the coordinator session to tell, and the last tick's outcome.
 */
export interface AutopilotState {
  /** Off unless this is exactly false (ADR 0021 amendment: autopilot is opt-in). */
  paused?: boolean
  pausedAt?: number
  /** when /autopilot on ran */
  resumedAt?: number
  /** start time of the last server process the autopilot was on in */
  resumedBoot?: number
  /** turned on, or seen on, under ADR 0043: a "server restarted" outcome no longer means off */
  keepsOn?: boolean
  /** start times of the last restarts since /autopilot on, oldest first (ADR 0043) */
  restarts?: number[]
  /** no slice work until then: too many restarts (ADR 0043) */
  heldUntil?: number
  /** a restart cut the workers off and these have not been told to carry on yet (true: all of them) */
  workersOwedResume?: true | number[]
  /** the coordinator has not been told about the last restart yet */
  coordinatorOwedNotice?: boolean
  coordinatorSessionID?: string
  lastTick?: { at: number; outcome: string }
  /** merge summaries still owed for slices whose record teardown removed */
  owed?: { issue: number; comment?: string; notice?: string }[]
  /** issue → the "Blocked by" gate line the tick last explained on it (ADR 0037) */
  gateNotices?: Record<string, string>
}

/** This many restarts, each seen by a tick, within RESTART_WINDOW_MS make the autopilot hold (ADR 0043). */
export const RESTART_LIMIT = 3
export const RESTART_WINDOW_MS = 2 * 60 * 60_000

/** Two readings of one process's start time differ by less than this. */
const SAME_BOOT_MS = 10_000

/**
 * Before ADR 0043 a restart turned the autopilot off without clearing the
 * flag; the only trace is the outcome of the ticks since. Such a project was
 * off when the new rule arrived, so it stays off until /autopilot on.
 */
const LAPSED = "off since the server restarted"
const lapsed = (state: AutopilotState): boolean =>
  state.keepsOn !== true && Boolean(state.lastTick?.outcome.startsWith(LAPSED))

/** When a hold for repeated restarts ends, or undefined when there is none. */
export function autopilotHeldUntil(state: AutopilotState, now: number): number | undefined {
  return state.heldUntil !== undefined && now < state.heldUntil ? state.heldUntil : undefined
}

/**
 * Why the autopilot does no work now, or undefined when it does. It is opt-in:
 * a project that never ran /autopilot on is off. Once on it stays on across
 * restarts until /autopilot off (ADR 0043); only repeated restarts hold it,
 * for a while.
 */
export function autopilotOff(state: AutopilotState, now: number): string | undefined {
  if (state.paused === true) return "paused"
  if (state.paused !== false) return "off (never turned on in this project)"
  if (lapsed(state)) return LAPSED
  const until = autopilotHeldUntil(state, now)
  if (until !== undefined) return `holding until ${new Date(until).toISOString()}: OpenCode restarted ${RESTART_LIMIT} or more times in a short while`
  return undefined
}

/**
 * The state after a tick saw the server process that started at `bootStart`:
 * for a project that is on, a start it has not seen is recorded as a restart,
 * and its workers and coordinator are owed a message. The third restart in the
 * window starts a hold, and any restart during a hold extends it. Otherwise
 * unchanged.
 */
export function noteBoot(state: AutopilotState, bootStart: number): AutopilotState {
  if (state.paused !== false || lapsed(state)) return state
  if (state.resumedBoot !== undefined && Math.abs(state.resumedBoot - bootStart) <= SAME_BOOT_MS) return state
  const restarts = [...(state.restarts ?? []), bootStart].slice(-RESTART_LIMIT)
  const hold = autopilotHeldUntil(state, bootStart) !== undefined ||
    (restarts.length === RESTART_LIMIT && bootStart - restarts[0] < RESTART_WINDOW_MS)
  return {
    ...state,
    keepsOn: true,
    resumedBoot: bootStart,
    restarts,
    heldUntil: hold ? bootStart + RESTART_WINDOW_MS : undefined,
    workersOwedResume: true,
    coordinatorOwedNotice: true,
  }
}

const autopilotPath = (canonical: string) => join(storeDir(canonical), "..", "autopilot.json")
const tickLockPath = (canonical: string) => join(storeDir(canonical), "..", "tick.lock")

/** No file yet is the default state; anything unreadable throws, never "not paused". */
export function readAutopilot(canonical: string): AutopilotState {
  let text: string
  try {
    text = readFileSync(autopilotPath(canonical), "utf8")
  } catch (error: any) {
    if (error?.code === "ENOENT") return {}
    throw error
  }
  const state = JSON.parse(text)
  if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error(`${autopilotPath(canonical)} is not an autopilot record`)
  return state as AutopilotState
}

/** Serialised through a reserved record lock (issue 0 is never a slice). */
export function updateAutopilot(canonical: string, mutate: (current: AutopilotState) => AutopilotState): AutopilotState {
  return withLock(canonical, 0, () => {
    const next = mutate(readAutopilot(canonical))
    const target = autopilotPath(canonical)
    const temp = `${target}.${process.pid}.${randomUUID()}.tmp`
    writeFileSync(temp, JSON.stringify(next, null, 2))
    renameSync(temp, target)
    return next
  })
}

/**
 * A tick lock not refreshed for this long belongs to a tick that died or hung:
 * its owner refreshes it every TICK_LOCK_REFRESH_MS while it runs.
 */
export const TICK_LOCK_STALE_MS = 10 * 60_000
export const TICK_LOCK_REFRESH_MS = 60_000

/** Tokens of the ticks this process is running now. */
const liveTicks = new Set<string>()

/**
 * Take the project's tick lock without waiting. Returns a release function,
 * or undefined when another tick holds it.
 *
 * The lock is published with its owner already in it (a hard link of a full
 * temp file), so nobody ever reads an empty lock. A held lock is taken over
 * only with proof its owner stopped: a token of this process that is no
 * longer running (a restart reuses the pid), a dead pid, or no refresh for
 * TICK_LOCK_STALE_MS. The takeover itself runs under the store's recovery
 * lock and re-checks the lock it is about to remove.
 */
export type TickLock = (() => void) & {
  /** false once another tick took the lock over: the holder must stop (its fence) */
  holds: () => boolean
}

export function tryTickLock(canonical: string, now = Date.now()): TickLock | undefined {
  ensureDir(canonical)
  const lock = tickLockPath(canonical)
  const token = `${process.pid} ${randomUUID()}`
  const stale = (contents: string, mtime: number): boolean => {
    const [pidText, id] = contents.split(" ")
    const pid = Number(pidText)
    if (!Number.isInteger(pid) || pid <= 0 || !id) return now - mtime >= TICK_LOCK_STALE_MS
    if (pid === process.pid) return !liveTicks.has(contents)
    if (!processAlive(pid)) return true
    return now - mtime >= TICK_LOCK_STALE_MS
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const temp = `${lock}.${process.pid}.${randomUUID()}.tmp`
    writeFileSync(temp, token)
    let taken = false
    try {
      linkSync(temp, lock)
      taken = true
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error
    } finally {
      try {
        unlinkSync(temp)
      } catch { }
    }
    if (taken) {
      liveTicks.add(token)
      const refresh = setInterval(() => {
        try {
          if (readFileSync(lock, "utf8") === token) utimesSync(lock, new Date(), new Date())
        } catch { }
      }, TICK_LOCK_REFRESH_MS)
      refresh.unref?.()
      const release = () => {
        clearInterval(refresh)
        liveTicks.delete(token)
        withLock(canonical, 0, () => {
          try {
            if (readFileSync(lock, "utf8") === token) unlinkSync(lock)
          } catch { }
        })
      }
      const holds = () => {
        try {
          return readFileSync(lock, "utf8") === token
        } catch {
          return false
        }
      }
      return Object.assign(release, { holds })
    }
    const removed = withLock(canonical, 0, () => {
      let contents: string
      let mtime: number
      try {
        contents = readFileSync(lock, "utf8")
        mtime = statSync(lock).mtimeMs
      } catch {
        return true // released meanwhile: try again
      }
      if (!stale(contents, mtime)) return false
      try {
        unlinkSync(lock)
      } catch { }
      return true
    })
    if (!removed) return undefined
  }
  return undefined
}
