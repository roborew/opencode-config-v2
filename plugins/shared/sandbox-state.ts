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

export function readSandboxRecord(canonical: string, sliceKey: string): SandboxRecord | undefined {
  try {
    return JSON.parse(readFileSync(recordPath(canonical, sliceKey), "utf8")) as SandboxRecord
  } catch (error: any) {
    // Only a missing record is absence. Anything else must surface so a caller
    // can retry instead of silently believing no sandbox exists.
    if (error?.code === "ENOENT") return undefined
    throw error
  }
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
      out.push({
        sliceKey: file.slice(0, -".json".length),
        record: JSON.parse(readFileSync(join(dir, file), "utf8")) as SandboxRecord,
      })
    } catch {
      // A half-written temp file or corrupt record is not a sandbox we can name;
      // skip it rather than fail the whole reap.
    }
  }
  return out.sort((a, b) => a.sliceKey.localeCompare(b.sliceKey))
}
