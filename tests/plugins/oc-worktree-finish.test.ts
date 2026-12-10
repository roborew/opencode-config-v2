import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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
  const remove = vi.fn(async (_input: any): Promise<void> => undefined)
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
      update: vi.fn(async (_input: any): Promise<void> => undefined),
      interrupt: vi.fn(async (_input: any) => ({ interrupted: false })),
      remove: vi.fn(async (_input: any): Promise<void> => undefined),
    },
  }
  await worktreePlugin.setup(ctx as any)
  return { tools, remove, session: ctx.session }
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

  /** A merged slice with a recorded docker sandbox and a docker CLI that logs every call. */
  const recordedDockerSlice = (issue: number) => {
    const canonical = tmp("finish-canonical-")
    const root = tmp("finish-root-")
    const directory = join(root, `slice-${issue}-recorded`)
    mkdirSync(directory, { recursive: true })
    const bin = tmp("finish-bin-")
    const log = join(bin, "calls.log")
    writeFileSync(join(bin, "docker"), `#!/bin/sh\necho "$@" >> ${log}\nexit 0\n`)
    chmodSync(join(bin, "docker"), 0o755)
    writeSandboxRecord(canonical, String(issue), {
      id: `s${issue}-abc123`,
      backend: "docker",
      worktree: directory,
      createdAt: 1,
    })
    const record: SliceRecord = {
      issue,
      title: "Recorded",
      labels: ["slice"],
      branch: `slice/${issue}-recorded`,
      directory,
      sessionID: `worker-${issue}`,
      coordinatorSessionID: "coordinator",
      state: "ready",
      createdAt: 1,
    }
    return { canonical, root, record, bin, log }
  }

  const calls = (log: string) => {
    try {
      return readFileSync(log, "utf8")
    } catch {
      return ""
    }
  }

  it("tears the sandbox down even when the worktree is dirty, and keeps the worktree and session", async () => {
    const { canonical, root, record, bin, log } = recordedDockerSlice(11)
    mocks.execSync.mockImplementation((command: string) => {
      if (command.includes("gh pr view")) {
        return Buffer.from(JSON.stringify({ state: "MERGED", url: "https://github.com/example/app/pull/12" }))
      }
      if (command.includes("status --porcelain")) return Buffer.from("?? coverage/\n")
      return Buffer.from("")
    })
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`)
    try {
      const { tools, remove, session } = await setup(canonical, root, record)
      const result = await tools.get("finish").execute({ issue: 11 }, { sessionID: "coordinator" })

      expect(result.content).toContain("is dirty")
      expect(result.content).toContain("sandbox torn down")
      expect(calls(log)).toContain("compose -p s11-abc123")
      expect(existsSync(join(canonical, ".git", "opencode", "sandboxes", "11.json"))).toBe(false)
      // the kept worktree's oc-sandbox cache is invalidated for the next run
      expect(readFileSync(join(canonical, ".git", "opencode", "sandboxes", "11.down"), "utf8")).toBe("s11-abc123")
      expect(remove).not.toHaveBeenCalled()
      expect(session.remove).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("stops the worker, tears down, removes the worktree and deletes the session, in that order", async () => {
    const { canonical, root, record, bin, log } = recordedDockerSlice(12)
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`)
    try {
      const { tools, remove, session } = await setup(canonical, root, record)
      const order: string[] = []
      session.interrupt.mockImplementation(async () => {
        order.push(`interrupt (sandbox calls so far: ${calls(log).length})`)
        return { interrupted: true }
      })
      remove.mockImplementation(async () => {
        order.push("remove worktree")
        rmSync(record.directory, { recursive: true, force: true })
      })
      session.remove.mockImplementation(async (input: any) => {
        order.push(`delete ${input.sessionID}`)
      })
      const result = await tools.get("finish").execute({ issue: 12 }, { sessionID: "coordinator" })

      expect(result.content).toContain("finished")
      expect(result.content).toContain("worker session worker-12 deleted")
      expect(session.interrupt).toHaveBeenCalledWith({ sessionID: "worker-12", resume: false })
      expect(order).toEqual(["interrupt (sandbox calls so far: 0)", "remove worktree", "delete worker-12"])
      expect(calls(log)).toContain("compose -p s12-abc123")
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("never interrupts or archives the session that runs slice_finish", async () => {
    const { canonical, root, record, bin } = recordedDockerSlice(13)
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`)
    try {
      const { tools, session } = await setup(canonical, root, record)
      const result = await tools.get("finish").execute({ issue: 13 }, { sessionID: "worker-13" })

      expect(result.content).toContain("finished")
      expect(session.interrupt).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("reports, but is not blocked by, a session that cannot be deleted", async () => {
    const { canonical, root, record, bin } = recordedDockerSlice(14)
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`)
    try {
      const { tools, remove, session } = await setup(canonical, root, record)
      remove.mockImplementation(async () => {
        rmSync(record.directory, { recursive: true, force: true })
      })
      session.remove.mockImplementation(async () => {
        throw new Error("permission denied")
      })
      const result = await tools.get("finish").execute({ issue: 14 }, { sessionID: "coordinator" })

      expect(result.content).toContain("finished")
      expect(result.content).toContain("could NOT be deleted")
      expect(remove).toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("keeps the session while its worktree still exists", async () => {
    const { canonical, root, record, bin } = recordedDockerSlice(15)
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`)
    try {
      // the worktree remover reports success but the directory survives
      const { tools, session } = await setup(canonical, root, record)
      const result = await tools.get("finish").execute({ issue: 15 }, { sessionID: "coordinator" })

      expect(result.content).toContain("worker session worker-15 kept (its worktree still exists)")
      expect(session.remove).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("never deletes the session that runs slice_finish", async () => {
    const { canonical, root, record, bin } = recordedDockerSlice(16)
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`)
    try {
      const { tools, remove, session } = await setup(canonical, root, record)
      remove.mockImplementation(async () => {
        rmSync(record.directory, { recursive: true, force: true })
      })
      const result = await tools.get("finish").execute({ issue: 16 }, { sessionID: "worker-16" })

      expect(result.content).toContain("kept (it ran this finish)")
      expect(session.remove).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("treats an already-deleted session as done", async () => {
    const { canonical, root, record, bin } = recordedDockerSlice(17)
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`)
    try {
      const { tools, remove, session } = await setup(canonical, root, record)
      remove.mockImplementation(async () => {
        rmSync(record.directory, { recursive: true, force: true })
      })
      session.remove.mockImplementation(async () => {
        throw Object.assign(new Error("Session not found"), { status: 404 })
      })
      const result = await tools.get("finish").execute({ issue: 17 }, { sessionID: "coordinator" })

      expect(result.content).toContain("worker session worker-17 already gone")
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe("slice_finish for a slice delivered elsewhere", () => {
  const TIP = "a".repeat(40)
  const delivered = (ahead: string) =>
    mocks.execSync.mockImplementation((command: string) => {
      if (command.startsWith("gh pr view")) return Buffer.from(JSON.stringify({ state: "OPEN", number: 31, url: "https://github.com/example/app/pull/31" }))
      if (command.startsWith("gh issue view")) return Buffer.from("CLOSED\n")
      if (command.startsWith("git ls-remote")) return Buffer.from(`${TIP}\trefs/heads/slice/204-delivered\n`)
      if (command.startsWith("git rev-parse HEAD")) return Buffer.from(`${TIP}\n`)
      if (command.startsWith("git rev-list --count")) return Buffer.from(`${ahead}\n`)
      return Buffer.from("")
    })

  const make = () => {
    const canonical = tmp("finish-canonical-")
    const root = tmp("finish-root-")
    const directory = join(root, "slice-204-delivered")
    mkdirSync(directory, { recursive: true })
    const record: SliceRecord = {
      issue: 204,
      title: "Delivered",
      labels: ["slice"],
      branch: "slice/204-delivered",
      directory,
      sessionID: "worker-204",
      coordinatorSessionID: "coordinator",
      state: "in-review",
      createdAt: 1,
    }
    return { canonical, root, record }
  }

  it("finishes without asking when the issue is closed and the branch has nothing beyond main", async () => {
    delivered("0")
    const { canonical, root, record } = make()
    const { tools, remove } = await setup(canonical, root, record)
    const result = await tools.get("finish").execute({ issue: 204 }, { sessionID: "coordinator" })

    expect(result.content).toContain("finished (delivered elsewhere")
    expect(result.content).toContain("PR #31 closed")
    expect(remove).toHaveBeenCalledWith({ projectID: "project", directory: record.directory, force: false })
    const run = mocks.execSync.mock.calls.map((c) => String(c[0]))
    expect(run.some((c) => c.startsWith('git branch -D "slice/204-delivered"'))).toBe(true)
    expect(run.some((c) => c.startsWith("git push --force-with-lease") && c.includes(TIP))).toBe(true)
  })

  it("checks again after stopping the worker, and refuses if it committed meanwhile", async () => {
    let counts = 0
    mocks.execSync.mockImplementation((command: string) => {
      if (command.startsWith("gh pr view")) return Buffer.from(JSON.stringify({ state: "OPEN", number: 31 }))
      if (command.startsWith("gh issue view")) return Buffer.from("CLOSED\n")
      if (command.startsWith("git ls-remote")) return Buffer.from(`${TIP}\trefs/heads/slice/204-delivered\n`)
      if (command.startsWith("git rev-parse HEAD")) return Buffer.from(`${TIP}\n`)
      // First check (two refs): nothing ahead; the recheck sees a new commit.
      if (command.startsWith("git rev-list --count")) return Buffer.from(++counts > 2 ? "1\n" : "0\n")
      return Buffer.from("")
    })
    const { canonical, root, record } = make()
    const { tools, remove } = await setup(canonical, root, record)
    const result = await tools.get("finish").execute({ issue: 204 }, { sessionID: "coordinator" })

    expect(result.content).toMatch(/^refused: .*1 commit\(s\) that are not on main \(checked again after stopping the worker\)/)
    expect(remove).not.toHaveBeenCalled()
    expect(mocks.execSync.mock.calls.some((c) => String(c[0]).startsWith("git branch -D"))).toBe(false)
  })

  it("refuses, and names /abandon, when the branch has commits that are not on main", async () => {
    delivered("2")
    const { canonical, root, record } = make()
    const { tools, remove } = await setup(canonical, root, record)
    const result = await tools.get("finish").execute({ issue: 204 }, { sessionID: "coordinator" })

    expect(result.content).toMatch(/^refused: .*2 commit\(s\) that are not on main.*\/abandon/)
    expect(remove).not.toHaveBeenCalled()
  })
})
