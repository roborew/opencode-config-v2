import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ execSync: vi.fn() }))
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>()
  return { ...actual, execSync: mocks.execSync }
})

import worktreePlugin from "../../plugins/oc-worktree/index"
import type { SliceRecord } from "../../plugins/oc-worktree/lib"
import { writeSandboxRecord } from "../../plugins/shared/sandbox-state"
import { writeSlice } from "../../plugins/shared/slice-store"

const tmpDirs: string[] = []
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true })
})

const tmp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

const savedEnv = {
  OC_SANDBOX_BACKEND: process.env.OC_SANDBOX_BACKEND,
  OC_SANDBOX_URL: process.env.OC_SANDBOX_URL,
  OC_SANDBOX_TOKEN: process.env.OC_SANDBOX_TOKEN,
}
beforeEach(() => {
  mocks.execSync.mockReset()
  mocks.execSync.mockImplementation((command: string) => {
    if (command.includes("gh pr view")) {
      return Buffer.from(JSON.stringify({ state: "MERGED", url: "https://github.com/example/app/pull/12" }))
    }
    return Buffer.from("")
  })
  delete process.env.OC_SANDBOX_BACKEND
  delete process.env.OC_SANDBOX_URL
  delete process.env.OC_SANDBOX_TOKEN
})

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

async function setup(canonical: string, worktreeRoot: string, record: SliceRecord) {
  const tools = new Map<string, any>()
  writeSlice(canonical, record)
  const remove = vi.fn(async () => undefined)
  const ctx = {
    options: { worktreeRoot },
    location: { directory: canonical, project: { id: "project", canonical } },
    storage: {
      get: vi.fn(async () => undefined),
      set: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
      scan: vi.fn(async () => ({ entries: [], next: undefined })),
    },
    worktree: { transform: async (callback: any) => callback({ add: vi.fn() }), remove },
    tool: {
      transform: async (callback: any) =>
        callback({ namespace: vi.fn(), add: (tool: any) => tools.set(tool.name, tool) }),
    },
    session: {
      get: vi.fn(async ({ sessionID }: { sessionID: string }) => ({
        location: { directory: sessionID === "coordinator" ? canonical : record.directory },
      })),
      prompt: vi.fn(async () => undefined),
      create: vi.fn(async () => ({ id: "recovered" })),
      command: vi.fn(async () => undefined),
      update: vi.fn(async () => undefined),
      interrupt: vi.fn(async () => ({ interrupted: false })),
    },
  }
  await worktreePlugin.setup(ctx as any)
  return { tools, remove }
}

describe("slice_finish teardown ordering", () => {
  it("refuses to remove the worktree when sandbox teardown fails", async () => {
    const canonical = tmp("finish-canonical-")
    const root = tmp("finish-root-")
    const directory = join(root, "slice-7-empty-states")
    mkdirSync(directory, { recursive: true })
    const record: SliceRecord = {
      issue: 7,
      title: "Empty states",
      labels: ["slice"],
      branch: "slice/7-empty-states",
      directory,
      sessionID: "worker-7",
      coordinatorSessionID: "coordinator",
      state: "ready",
      prURL: "https://github.com/example/app/pull/12",
      createdAt: 1,
    }
    // A sysbox sandbox with no sidecar credentials cannot be destroyed. The
    // worktree must survive so the operator can retry, not be removed.
    writeSandboxRecord(canonical, "7", {
      id: "s7-abc123",
      backend: "sysbox",
      worktree: directory,
      createdAt: 1,
    })

    const { tools, remove } = await setup(canonical, root, record)
    const result = await tools.get("finish").execute({ issue: 7 }, { sessionID: "coordinator" })

    expect(result.content).toContain("refused: sandbox teardown failed")
    expect(result.content).toContain("OC_SANDBOX_URL and OC_SANDBOX_TOKEN")
    expect(result.content).toContain("worktree is kept")
    expect(remove).not.toHaveBeenCalled()
  })

  it("removes the worktree only after a successful teardown", async () => {
    const canonical = tmp("finish-canonical-")
    const root = tmp("finish-root-")
    const directory = join(root, "slice-8-done")
    mkdirSync(directory, { recursive: true })
    const record: SliceRecord = {
      issue: 8,
      title: "Done",
      labels: ["slice"],
      branch: "slice/8-done",
      directory,
      sessionID: "worker-8",
      coordinatorSessionID: "coordinator",
      state: "ready",
      createdAt: 1,
    }
    // No sandbox record: no sandbox was created (or it predates mirroring), so
    // there is nothing to tear down and the finish is not blocked.
    const { tools, remove } = await setup(canonical, root, record)
    const result = await tools.get("finish").execute({ issue: 8 }, { sessionID: "coordinator" })

    expect(result.content).toContain("finished")
    expect(remove).toHaveBeenCalledWith({ projectID: "project", directory, force: false })
  })

  /** A slice from before records were mirrored: a compose.yml, no sandbox record. */
  const legacySlice = (issue: number) => {
    const canonical = tmp("finish-canonical-")
    const root = tmp("finish-root-")
    const directory = join(root, `slice-${issue}-legacy`)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, "compose.yml"), "services: {}\n")
    const record: SliceRecord = {
      issue,
      title: "Legacy",
      labels: ["slice"],
      branch: `slice/${issue}-legacy`,
      directory,
      sessionID: `worker-${issue}`,
      coordinatorSessionID: "coordinator",
      state: "ready",
      createdAt: 1,
    }
    return { canonical, root, record }
  }

  const dockerInfo = (answer: () => string) =>
    mocks.execSync.mockImplementation((command: string) => {
      if (command.includes("gh pr view")) {
        return Buffer.from(JSON.stringify({ state: "MERGED", url: "https://github.com/example/app/pull/12" }))
      }
      if (command.startsWith("docker info")) return Buffer.from(answer())
      return Buffer.from("")
    })

  it("finishes an unrecorded slice when Docker is unreachable, and says cleanup was skipped", async () => {
    const { canonical, root, record } = legacySlice(9)
    dockerInfo(() => {
      throw new Error("Cannot connect to the Docker daemon")
    })
    const { tools, remove } = await setup(canonical, root, record)
    const result = await tools.get("finish").execute({ issue: 9 }, { sessionID: "coordinator" })

    expect(result.content).toContain("finished")
    expect(result.content).toContain("Docker is unreachable")
    expect(result.content).not.toContain("sandbox torn down")
    expect(remove).toHaveBeenCalled()
  })

  it("still refuses an unrecorded slice when Docker is reachable but teardown fails", async () => {
    const { canonical, root, record } = legacySlice(10)
    dockerInfo(() => "29.0.0\n")
    const bin = tmp("finish-bin-")
    writeFileSync(join(bin, "docker"), "#!/bin/sh\necho boom >&2\nexit 1\n")
    chmodSync(join(bin, "docker"), 0o755)
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`)
    try {
      const { tools, remove } = await setup(canonical, root, record)
      const result = await tools.get("finish").execute({ issue: 10 }, { sessionID: "coordinator" })

      expect(result.content).toContain("refused: sandbox teardown failed")
      expect(remove).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
