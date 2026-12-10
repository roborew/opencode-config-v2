import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it, vi } from "vitest"
import {
  buildProjectReapPlan,
  destroySandbox,
  explicitTeardownBackend,
  sidecarFromEnv,
} from "../../plugins/oc-sandbox/lib"
import {
  listSandboxRecords,
  readSandboxRecord,
  removeSandboxRecord,
  writeSandboxRecord,
} from "../../plugins/shared/sandbox-state"

const tmpDirs: string[] = []
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true })
})

const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "sandbox-teardown-"))
  tmpDirs.push(dir)
  return dir
}

type Reply = { exitCode: number; output: string }
const ok = (output = ""): Reply => ({ exitCode: 0, output })
const failed = (output = "boom"): Reply => ({ exitCode: 1, output })

/** A runner that answers by command, recording every argv it saw. */
function runner(replies: {
  down?: Reply
  containers?: Reply
  volumes?: Reply
  networks?: Reply
  images?: Reply
  imageRm?: Reply
  rm?: Reply
  volumeRm?: Reply
  networkRm?: Reply
}) {
  const calls: string[][] = []
  const run = vi.fn(async (argv: string[]) => {
    calls.push(argv)
    const line = argv.join(" ")
    if (line.startsWith("docker compose ")) return replies.down ?? ok()
    if (line.startsWith("docker ps ")) return replies.containers ?? ok()
    if (line.startsWith("docker volume ls ")) return replies.volumes ?? ok()
    if (line.startsWith("docker network ls ")) return replies.networks ?? ok()
    if (line.startsWith("docker image ls ")) return replies.images ?? ok()
    if (line.startsWith("docker image rm ")) return replies.imageRm ?? ok()
    if (line.startsWith("docker rm ")) return replies.rm ?? ok()
    if (line.startsWith("docker volume rm ")) return replies.volumeRm ?? ok()
    if (line.startsWith("docker network rm ")) return replies.networkRm ?? ok()
    return failed(`unexpected argv: ${line}`)
  })
  return { run: run as any, calls }
}

describe("explicitTeardownBackend", () => {
  it("honours only an explicit override", () => {
    expect(explicitTeardownBackend({ OC_SANDBOX_BACKEND: "docker" })).toBe("docker")
    expect(explicitTeardownBackend({ OC_SANDBOX_BACKEND: "sysbox" })).toBe("sysbox")
    expect(explicitTeardownBackend({ OC_SANDBOX_BACKEND: "auto" })).toBeUndefined()
    expect(explicitTeardownBackend({})).toBeUndefined()
  })

  it("never infers a backend from sidecar credentials", () => {
    expect(explicitTeardownBackend({ OC_SANDBOX_URL: "http://x", OC_SANDBOX_TOKEN: "t" })).toBeUndefined()
  })

  it("reads the sidecar credentials from the environment", () => {
    expect(sidecarFromEnv({ OC_SANDBOX_URL: "http://x", OC_SANDBOX_TOKEN: "t" })).toEqual({
      url: "http://x",
      token: "t",
    })
    expect(sidecarFromEnv({ OC_SANDBOX_URL: "http://x" })).toBeUndefined()
  })
})

describe("buildProjectReapPlan", () => {
  it("selects everything labelled with the Compose project", () => {
    const plan = buildProjectReapPlan("s7-abc123")
    const filter = "label=com.docker.compose.project=s7-abc123"
    expect(plan.listContainers).toEqual(["docker", "ps", "-aq", "--filter", filter])
    expect(plan.listVolumes).toEqual(["docker", "volume", "ls", "-q", "--filter", filter])
    expect(plan.listNetworks).toEqual(["docker", "network", "ls", "-q", "--filter", filter])
    expect(plan.removeContainers(["a", "b"])).toEqual(["docker", "rm", "-f", "-v", "a", "b"])
    expect(plan.removeVolumes(["v"])).toEqual(["docker", "volume", "rm", "v"])
    expect(plan.removeNetworks(["n"])).toEqual(["docker", "network", "rm", "n"])
  })
})

describe("destroySandbox — sysbox", () => {
  it("refuses to claim success without sidecar credentials", async () => {
    const outcome = await destroySandbox({ id: "s7-abc123", backend: "sysbox" }, { cwd: tmp() })
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.detail).toContain("OC_SANDBOX_URL and OC_SANDBOX_TOKEN")
  })

  it("destroys the box through the sidecar", async () => {
    const deleteSidecar = vi.fn(async () => ({ ok: true, status: 200 }))
    const outcome = await destroySandbox(
      { id: "s7-abc123", backend: "sysbox" },
      {
        cwd: tmp(),
        sidecar: { url: "http://sidecar", token: "t" },
        deps: { deleteSidecar: deleteSidecar as any },
      },
    )
    expect(outcome).toEqual({ ok: true, detail: "sidecar box s7-abc123 destroyed" })
    expect(deleteSidecar).toHaveBeenCalledWith({ url: "http://sidecar", token: "t" }, "s7-abc123")
  })

  it("treats 404 as already gone, and any other failure as a failure", async () => {
    const gone = await destroySandbox(
      { id: "s7-abc123", backend: "sysbox" },
      {
        cwd: tmp(),
        sidecar: { url: "http://sidecar", token: "t" },
        deps: { deleteSidecar: (async () => ({ ok: false, status: 404 })) as any },
      },
    )
    expect(gone.ok).toBe(true)

    const failedDelete = await destroySandbox(
      { id: "s7-abc123", backend: "sysbox" },
      {
        cwd: tmp(),
        sidecar: { url: "http://sidecar", token: "t" },
        deps: { deleteSidecar: (async () => ({ ok: false, status: 500, detail: "nope" })) as any },
      },
    )
    expect(failedDelete.ok).toBe(false)
    if (!failedDelete.ok) expect(failedDelete.detail).toContain("(500): nope")
  })
})

describe("destroySandbox — docker", () => {
  it("removes the Compose project with its volumes and still sweeps by label", async () => {
    const { run, calls } = runner({ down: ok() })
    const outcome = await destroySandbox(
      { id: "s7-abc123", backend: "docker" },
      { cwd: tmp(), composeFile: "compose.yml", deps: { runLocal: run } },
    )
    expect(outcome.ok).toBe(true)
    // down + the four label lookups (no removals when nothing is left)
    expect(calls).toHaveLength(5)
    expect(calls[0]).toContain("down")
    expect(calls[0]).toContain("--remove-orphans")
    expect(calls[0]).toContain("-v")
    expect(calls.map((c) => c.join(" "))).toContain(
      "docker ps -aq --filter label=com.docker.compose.project=s7-abc123",
    )
  })

  it("fails when compose down succeeds but the leftover sweep fails", async () => {
    const { run } = runner({ down: ok(), volumes: failed("volume ls failed") })
    const outcome = await destroySandbox(
      { id: "s7-abc123", backend: "docker" },
      { cwd: tmp(), composeFile: "compose.yml", deps: { runLocal: run } },
    )
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.detail).toContain("was removed but leftover cleanup failed")
      expect(outcome.detail).toContain("docker volume ls failed")
    }
  })

  it("reaps by project label when compose down cannot run (e.g. the worktree is gone)", async () => {
    const { run, calls } = runner({
      down: failed("no configuration file provided: not found"),
      containers: ok("c1\nc2\n"),
      volumes: ok("v1\n"),
      networks: ok("n1\n"),
    })
    const outcome = await destroySandbox(
      { id: "s7-abc123", backend: "docker" },
      { cwd: tmp(), composeFile: "compose.yml", deps: { runLocal: run } },
    )
    expect(outcome.ok).toBe(true)
    if (outcome.ok) expect(outcome.detail).toContain("removed 2 container(s), 1 volume(s), 1 network(s)")
    const lines = calls.map((c) => c.join(" "))
    expect(lines.some((l) => l.startsWith("docker ps -aq --filter label=com.docker.compose.project=s7-abc123"))).toBe(true)
    expect(lines).toContain("docker rm -f -v c1 c2")
    expect(lines).toContain("docker volume rm v1")
    expect(lines).toContain("docker network rm n1")
  })

  it("removes the images built for the project, after its containers", async () => {
    const { run, calls } = runner({ down: ok(), containers: ok("c1\n"), images: ok("i1\ni1\ni2\n") })
    const outcome = await destroySandbox(
      { id: "s7-abc123", backend: "docker" },
      { cwd: tmp(), composeFile: "compose.yml", deps: { runLocal: run } },
    )
    expect(outcome.ok).toBe(true)
    const lines = calls.map((c) => c.join(" "))
    expect(lines).toContain("docker image ls -q --filter label=com.docker.compose.project=s7-abc123")
    expect(lines).toContain("docker image rm -f i1 i2")
    expect(lines.indexOf("docker image rm -f i1 i2")).toBeGreaterThan(lines.indexOf("docker rm -f -v c1"))
  })

  it("reports, but does not fail on, an image that cannot be removed", async () => {
    const { run } = runner({ down: ok(), images: ok("i1\n"), imageRm: failed("image is in use") })
    const outcome = await destroySandbox(
      { id: "s7-abc123", backend: "docker" },
      { cwd: tmp(), composeFile: "compose.yml", deps: { runLocal: run } },
    )
    expect(outcome.ok).toBe(true)
  })

  it("fails when both compose down and the label reap fail", async () => {
    const { run } = runner({ down: failed("daemon down"), containers: failed("Cannot connect to the Docker daemon") })
    const outcome = await destroySandbox(
      { id: "s7-abc123", backend: "docker" },
      { cwd: tmp(), composeFile: "compose.yml", deps: { runLocal: run } },
    )
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.detail).toContain("Compose down failed")
      expect(outcome.detail).toContain("project-label reap failed")
    }
  })

  it("reports a partial label reap (rm fails) instead of success", async () => {
    const { run } = runner({
      down: failed("gone"),
      containers: ok("c1\n"),
      rm: failed("cannot remove c1"),
    })
    const outcome = await destroySandbox(
      { id: "s7-abc123", backend: "docker" },
      { cwd: tmp(), composeFile: "compose.yml", deps: { runLocal: run } },
    )
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.detail).toContain("docker rm failed")
  })
})

describe("cross-plugin sandbox records", () => {
  it("round-trips and lists records under the canonical git dir", () => {
    const canonical = tmp()
    expect(readSandboxRecord(canonical, "7")).toBeUndefined()
    writeSandboxRecord(canonical, "7", {
      id: "s7-abc123",
      backend: "docker",
      worktree: "/worktrees/slice-7",
      createdAt: 1,
    })
    expect(readSandboxRecord(canonical, "7")).toEqual({
      id: "s7-abc123",
      backend: "docker",
      worktree: "/worktrees/slice-7",
      createdAt: 1,
    })
    expect(listSandboxRecords(canonical).map((r) => r.sliceKey)).toEqual(["7"])
    removeSandboxRecord(canonical, "7")
    expect(readSandboxRecord(canonical, "7")).toBeUndefined()
    expect(listSandboxRecords(canonical)).toEqual([])
  })

  it("never stores the sidecar token", () => {
    const canonical = tmp()
    writeSandboxRecord(canonical, "8", { id: "s8-def456", backend: "sysbox", worktree: "/w", createdAt: 2 })
    expect(JSON.stringify(readSandboxRecord(canonical, "8"))).not.toContain("token")
  })

  it("rejects a record that parses to null instead of treating it as absent", () => {
    const canonical = tmp()
    const dir = join(canonical, ".git", "opencode", "sandboxes")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "7.json"), "null")
    expect(() => readSandboxRecord(canonical, "7")).toThrow(/invalid sandbox record/)
  })

  it("rejects a partially shaped record", () => {
    const canonical = tmp()
    const dir = join(canonical, ".git", "opencode", "sandboxes")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "7.json"), JSON.stringify({ id: "s7-abc123", backend: "docker" }))
    expect(() => readSandboxRecord(canonical, "7")).toThrow(/invalid sandbox record/)
  })

  it("isolates invalid records when listing, without returning them", () => {
    const canonical = tmp()
    writeSandboxRecord(canonical, "8", { id: "s8-def456", backend: "docker", worktree: "/w", createdAt: 2 })
    const dir = join(canonical, ".git", "opencode", "sandboxes")
    writeFileSync(join(dir, "9.json"), JSON.stringify(["not", "a", "record"]))
    expect(listSandboxRecords(canonical).map((r) => r.sliceKey)).toEqual(["8"])
  })
})
