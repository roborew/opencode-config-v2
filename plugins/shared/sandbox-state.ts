import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/**
 * Cross-plugin sandbox record.
 *
 * oc-sandbox keeps its live state in `ctx.storage`, which OpenCode namespaces
 * per plugin (see `slice-store.ts`), so oc-worktree cannot read it to tear a
 * sandbox down before it removes the worktree. This store mirrors only the
 * minimal state teardown needs under the canonical checkout's git directory,
 * where both plugin instances resolve the same path. It never holds the
 * sidecar token: that comes from the environment at teardown time.
 */

export type SandboxBackend = "sysbox" | "docker"

export interface SandboxRecord {
  /** The Compose project / sysbox box id (`s<N>-<hash>`). */
  id: string
  backend: SandboxBackend
  /** The worktree the sandbox was created for; lets a reap tell live from orphaned. */
  worktree: string
  createdAt: number
}

const storeDir = (canonical: string) => join(canonical, ".git", "opencode", "sandboxes")
const recordPath = (canonical: string, sliceKey: string) => join(storeDir(canonical), `${sliceKey}.json`)

/**
 * A record must be a non-array object with the exact teardown fields. JSON that
 * parses to `null` (or to a partial object) would otherwise look like an absent
 * record and silently bypass teardown, or crash a reap on `record.worktree`.
 */
function isSandboxRecord(value: unknown): value is SandboxRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.id === "string" &&
    record.id.length > 0 &&
    (record.backend === "docker" || record.backend === "sysbox") &&
    typeof record.worktree === "string" &&
    record.worktree.length > 0 &&
    typeof record.createdAt === "number" &&
    Number.isFinite(record.createdAt)
  )
}

export function readSandboxRecord(canonical: string, sliceKey: string): SandboxRecord | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(recordPath(canonical, sliceKey), "utf8"))
  } catch (error: any) {
    // Only a missing record is absence. Anything else must surface so a caller
    // can retry instead of silently believing no sandbox exists.
    if (error?.code === "ENOENT") return undefined
    throw error
  }
  if (!isSandboxRecord(parsed)) {
    // Reject rather than return an absence-like value: a corrupt record must
    // block a worktree removal, never let it proceed past the teardown.
    throw new Error(
      `invalid sandbox record ${recordPath(canonical, sliceKey)}: expected {id, backend, worktree, createdAt}`,
    )
  }
  return parsed
}

export function writeSandboxRecord(canonical: string, sliceKey: string, record: SandboxRecord): void {
  mkdirSync(storeDir(canonical), { recursive: true })
  const target = recordPath(canonical, sliceKey)
  const temp = join(storeDir(canonical), `.${sliceKey}.${process.pid}.tmp`)
  writeFileSync(temp, JSON.stringify(record, null, 2))
  renameSync(temp, target)
}

export function removeSandboxRecord(canonical: string, sliceKey: string): void {
  try {
    unlinkSync(recordPath(canonical, sliceKey))
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error
  }
}

export function listSandboxRecords(canonical: string): { sliceKey: string; record: SandboxRecord }[] {
  const dir = storeDir(canonical)
  if (!existsSync(dir)) return []
  const out: { sliceKey: string; record: SandboxRecord }[] = []
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) continue
    try {
      const record: unknown = JSON.parse(readFileSync(join(dir, file), "utf8"))
      // Isolate invalid records from the rest of the reap: report them and keep
      // going, but never return them as a live sandbox.
      if (!isSandboxRecord(record)) {
        console.error(`[sandbox-state] ignoring invalid record ${join(dir, file)}`)
        continue
      }
      out.push({ sliceKey: file.slice(0, -".json".length), record })
    } catch {
      // A half-written temp file or corrupt record is not a sandbox we can name;
      // skip it rather than fail the whole reap.
    }
  }
  return out.sort((a, b) => a.sliceKey.localeCompare(b.sliceKey))
}

/**
 * Tombstone left when a sandbox is torn down by another plugin (slice_finish).
 * oc-sandbox keeps its warm state in plugin-private storage that oc-worktree
 * cannot clear, so a retained worktree's next sandbox_* call would otherwise
 * reuse a cache that points at a destroyed stack. The tombstone names the id
 * it invalidates, so it can never drop the cache of a newer sandbox.
 */
const tombstonePath = (canonical: string, sliceKey: string) => join(storeDir(canonical), `${sliceKey}.down`)

export function markSandboxTornDown(canonical: string, sliceKey: string, id: string): void {
  mkdirSync(storeDir(canonical), { recursive: true })
  writeFileSync(tombstonePath(canonical, sliceKey), id)
}

/** True (and the tombstone is consumed) when `id` was torn down outside oc-sandbox. */
export function consumeSandboxTornDown(canonical: string, sliceKey: string, id: string): boolean {
  let marked: string
  try {
    marked = readFileSync(tombstonePath(canonical, sliceKey), "utf8").trim()
  } catch {
    return false
  }
  try {
    unlinkSync(tombstonePath(canonical, sliceKey))
  } catch { }
  return marked === id
}

/**
 * The commit sandbox_gate last passed on, mirrored for oc-worktree's slot
 * accounting (ADR 0021): a slice stops holding a parallel slot once its PR is
 * open and the gate passed on a commit the PR head contains.
 */
const gatePath = (canonical: string, sliceKey: string) => join(storeDir(canonical), `${sliceKey}.gate`)

export function markGatePassed(canonical: string, sliceKey: string, sha: string): void {
  if (!/^[0-9a-f]{7,64}$/i.test(sha)) throw new Error(`not a commit id: ${JSON.stringify(sha.slice(0, 80))}`)
  mkdirSync(storeDir(canonical), { recursive: true })
  // Write whole, then rename: a failed write leaves the previous marker intact.
  const target = gatePath(canonical, sliceKey)
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temp, sha)
  renameSync(temp, target)
}

export function readGatePassed(canonical: string, sliceKey: string): string | undefined {
  try {
    return readFileSync(gatePath(canonical, sliceKey), "utf8").trim() || undefined
  } catch {
    return undefined
  }
}

export function clearGatePassed(canonical: string, sliceKey: string): void {
  try {
    unlinkSync(gatePath(canonical, sliceKey))
  } catch { }
}
