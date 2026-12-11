import { execFileSync, execSync, spawn } from "node:child_process"
import { type Stats, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs"
import { basename, dirname, join, relative, resolve, sep } from "node:path"

/**
 * oc-sandbox — isolated test runs for slices (blueprint §7.2).
 *
 * Pure helpers, unit-tested in tests/plugins/oc-sandbox.test.ts. index.ts
 * registers the tools and wires these in.
 *
 * Every run happens in a fully isolated Docker setup built from the repo's own
 * Dockerfiles and its single compose.yml (D29) — nothing is taken from the
 * machine running OpenCode. Backends: sysbox (server, through the sidecar API
 * of blueprint §10) and docker (Mac, direct docker compose with a per-slice
 * project name). OC_SANDBOX_BACKEND overrides the automatic choice.
 */

// ---------------------------------------------------------------- backends

export type Backend = "sysbox" | "docker"
export type BackendChoice = { backend: Backend; sidecar?: Sidecar } | { blocked: string }

export type Sidecar = {
  url: string
  token: string
}

export async function selectBackend(
  opts: { backend?: string; sidecarUrl?: string; sidecarToken?: string },
  env: Record<string, string | undefined>,
  deps: {
    fetchImpl?: typeof fetch
    dockerInfo?: () => boolean
  } = {},
): Promise<BackendChoice> {
  const fetchImpl = deps.fetchImpl ?? fetch
  const dockerInfo =
    deps.dockerInfo ??
    (() => {
      try {
        execSync("docker info --format {{.ServerVersion}}", {
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 10_000,
        })
        return true
      } catch {
        return false
      }
    })

  const override = (opts.backend || env.OC_SANDBOX_BACKEND || "auto").trim()
  const url = opts.sidecarUrl || env.OC_SANDBOX_URL
  const token = opts.sidecarToken || env.OC_SANDBOX_TOKEN
  const sidecar: Sidecar | undefined = url && token ? { url, token } : undefined

  if (override === "sysbox") {
    if (!sidecar) return { blocked: "OC_SANDBOX_BACKEND=sysbox but OC_SANDBOX_URL/OC_SANDBOX_TOKEN are not set" }
    return { backend: "sysbox", sidecar }
  }
  if (override === "docker") return { backend: "docker" }
  if (override !== "auto" && override !== "") {
    return { blocked: `OC_SANDBOX_BACKEND must be auto, sysbox or docker (got '${override}')` }
  }
  // auto: sidecar answers /v1/health → sysbox; local docker works → docker; else blocked
  if (sidecar) {
    try {
      const res = await fetchImpl(`${sidecar.url.replace(/\/$/, "")}/v1/health`, {
        headers: { authorization: `Bearer ${sidecar.token}` },
        signal: AbortSignal.timeout(3000),
      })
      if (res.ok) return { backend: "sysbox", sidecar }
    } catch {
      // sidecar unreachable — fall through to docker
    }
  }
  if (dockerInfo()) return { backend: "docker" }
  return { blocked: "no sandbox backend: the sidecar is unreachable and there is no local Docker daemon" }
}

/**
 * The configured sidecar credentials, with the same precedence as
 * `selectBackend`: plugin options first, then the environment.
 *
 * oc-worktree has no oc-sandbox options, so its teardown reads the environment
 * only. The server sets these variables (blueprint §11).
 */
export function sidecarFromEnv(
  env: Record<string, string | undefined> = process.env,
  opts: { sidecarUrl?: string; sidecarToken?: string } = {},
): Sidecar | undefined {
  const url = opts.sidecarUrl || env.OC_SANDBOX_URL
  const token = opts.sidecarToken || env.OC_SANDBOX_TOKEN
  return url && token ? { url, token } : undefined
}

/** Whether a local Docker daemon answers; the CLI alone is not enough. */
export function localDockerReachable(): boolean {
  try {
    const version = execSync("docker info --format {{.ServerVersion}}", {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
    })
    return String(version).trim() !== ""
  } catch {
    return false
  }
}

/**
 * The backend explicitly configured for teardown, if any.
 *
 * When a sandbox has no mirrored record, do not infer its backend from the
 * sidecar credentials: `auto` can create a docker sandbox while the sidecar
 * variables are still set (the health check failed), and guessing sysbox would
 * then hide its containers behind a 404. Only an explicit override is trusted;
 * anything else falls back to the configuration-independent Docker cleanup.
 */
export function explicitTeardownBackend(
  env: Record<string, string | undefined> = process.env,
): Backend | undefined {
  const override = (env.OC_SANDBOX_BACKEND ?? "").trim()
  return override === "docker" || override === "sysbox" ? override : undefined
}

// ---------------------------------------------------------------- identity

/**
 * Short sandbox id: s<N>-<6 hex>, kept under Docker's 64-byte hostname limit.
 * Stable per (slice, worktree) so re-running up/test reuse the same project.
 */
export function sandboxId(slice: string, worktree: string): string {
  const n = slice.replace(/[^0-9]/g, "") || "0"
  let hash = 0x811c9dc5
  for (let i = 0; i < worktree.length; i++) {
    hash ^= worktree.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return `s${n}-${hash.toString(16).padStart(8, "0").slice(0, 6)}`
}

// ---------------------------------------------------------------- contract

export interface TestContract {
  /** service name mapping from AGENTS.md test.services (all, per-app, e2e, smoke) */
  services: Record<string, string>
  /** static-check name → Compose service from AGENTS.md test.checks (lint, typecheck, per-app variants) */
  checks: Record<string, string>
  /** the flow profiles from AGENTS.md test.profiles (values); other declared profiles (dev) are never the flow's */
  profiles: string[]
  /** the argv template from test.commands.test with {service}/{args} placeholders */
  testCommand: string
  /** the argv for the full profile (production images) from test.commands.full */
  fullCommand: string
  testGlobs: string[]
  generatedGlobs: string[]
  generatorService?: string
  /** the compose file, always compose.yml at the repo root (D29) */
  composeFile: string
}

export function readFrontMatter(directory: string): string {
  const agents = join(directory, "AGENTS.md")
  if (!existsSync(agents)) return ""
  const text = readFileSync(agents, "utf8")
  if (!text.startsWith("---")) return ""
  const end = text.indexOf("\n---", 3)
  return end === -1 ? "" : text.slice(3, end)
}

/**
 * Parses a name → service map from the AGENTS.md front matter. Accepts both
 * the inline form (`checks: { lint: "app-lint" }`) and the block form
 * (`checks:` followed by indented `lint: app-lint` lines), with or without
 * quotes around values. Copying the documented block example must not silently
 * produce an empty map.
 */
function parseServiceMap(frontMatter: string, key: string): Record<string, string> {
  const map: Record<string, string> = {}
  const inline = frontMatter.match(new RegExp(`^  ${key}:\\s*\\{(.*)\\}\\s*$`, "m"))
  if (inline) {
    for (const pair of inline[1].split(",")) {
      const m = pair.match(/([a-z0-9-]+)\s*:\s*["']?([^"',}]+?)["']?\s*$/)
      if (m) map[m[1]] = m[2].trim()
    }
    return map
  }
  const lines = frontMatter.split("\n")
  const start = lines.findIndex((line) => new RegExp(`^  ${key}:\\s*$`).test(line))
  if (start === -1) return map
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i] ?? ""
    if (!line.trim()) continue
    const m = line.match(/^    ([a-z0-9-]+)\s*:\s*["']?([a-z0-9-]+)["']?\s*(?:#.*)?$/)
    if (m) {
      map[m[1]] = m[2]
      continue
    }
    if (!line.startsWith("     ")) break
  }
  return map
}

/** Parses the test contract from a repo's AGENTS.md front matter (§9.3). */
export function parseTestContract(frontMatter: string): TestContract {
  const services = parseServiceMap(frontMatter, "services")
  const checks = parseServiceMap(frontMatter, "checks")
  const testCommand =
    frontMatter.match(/^    test:\s*"(.*)"\s*$/m)?.[1] ??
    "docker compose -f compose.yml --profile test run --rm {service} {args}"
  const fullCommand =
    frontMatter.match(/^    full:\s*"(.*)"\s*$/m)?.[1] ??
    "docker compose -f compose.yml --profile full up -d --wait"
  const generatorService =
    frontMatter.match(/generator_service:\s*"([^"]+)"/)?.[1] ?? undefined
  const profiles: string[] = []
  const profilesMatch = frontMatter.match(/^  profiles:\s*\{(.*)\}\s*$/m)
  if (profilesMatch) {
    for (const pair of profilesMatch[1].split(",")) {
      const m = pair.match(/([a-z0-9-]+)\s*:\s*['\"]?([a-z0-9-]+)['\"]?/)
      if (m && m[2] && !profiles.includes(m[2])) profiles.push(m[2])
    }
  }
  const testGlobs = matchList(frontMatter, /^test_globs:\s*\[([^\]]*)\]/m)
  const generatedGlobs = matchList(frontMatter, /generated:\s*\[([^\]]*)\]/)
  return { services, checks, profiles, testCommand, fullCommand, testGlobs, generatedGlobs, generatorService, composeFile: "compose.yml" }
}

function matchList(text: string, re: RegExp): string[] {
  const m = text.match(re)
  if (!m) return []
  return m[1]
    .split(",")
    .map((s) => s.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean)
}

/**
 * A Compose service may be a dynamic test or a static check, never both:
 * otherwise the gate runs it twice and its dynamic run can record RED/GREEN
 * evidence for a service the contract declared as a check.
 */
export function overlappingCheckServices(contract: TestContract): string[] {
  const dynamic = new Set(Object.values(contract.services))
  if (contract.generatorService) dynamic.add(contract.generatorService)
  return Object.entries(contract.checks)
    .filter(([, service]) => dynamic.has(service))
    .map(([key, service]) => `${key} (${service})`)
}

/**
 * The argv for one isolated test run: the contract's test command with the
 * per-slice project name injected and {service}/{args} substituted. No host
 * ports are published and the project name makes the run isolated.
 */
export function buildTestArgv(
  contract: TestContract,
  id: string,
  service: string,
  args: string[] = [],
): string[] {
  const template = contract.testCommand.replace("docker compose", `docker compose -p ${id}`)
  const argv: string[] = []
  for (const part of template.split(/\s+/)) {
    if (part === "{service}") argv.push(service)
    else if (part === "{args}") continue
    else if (part) argv.push(part)
  }
  return [...argv, ...args]
}

/** The argv to build the contract's images and warm dependencies (dev profile = dependencies only). */
export function buildWarmArgv(contract: TestContract, id: string): { build: string[]; up: string[] } {
  return {
    build: ["docker", "compose", "-p", id, "-f", contract.composeFile, "build"],
    up: ["docker", "compose", "-p", id, "-f", contract.composeFile, "up", "-d", "--wait"],
  }
}

/** The argv to tear the slice's Compose project down with its volumes. */
export function buildDownArgv(contract: Pick<TestContract, "composeFile">, id: string): string[] {
  return ["docker", "compose", "-p", id, "-f", contract.composeFile, "down", "-v", "--remove-orphans"]
}

/** The Docker object filters/removals for a Compose project, used when `compose down` cannot run. */
export function buildProjectReapPlan(id: string) {
  const filter = `label=com.docker.compose.project=${id}`
  return {
    listContainers: ["docker", "ps", "-aq", "--filter", filter],
    listVolumes: ["docker", "volume", "ls", "-q", "--filter", filter],
    listNetworks: ["docker", "network", "ls", "-q", "--filter", filter],
    /** images Compose built for this project carry its label too (ADR 0021) */
    listImages: ["docker", "image", "ls", "-q", "--filter", filter],
    removeContainers: (ids: string[]) => ["docker", "rm", "-f", "-v", ...ids],
    removeVolumes: (names: string[]) => ["docker", "volume", "rm", ...names],
    removeNetworks: (names: string[]) => ["docker", "network", "rm", ...names],
    removeImages: (ids: string[]) => ["docker", "image", "rm", "-f", ...ids],
  }
}

/** Runs argv as a local child process (the docker backend, and label reaps). */
export async function runLocalArgv(
  argv: string[],
  cwd: string,
  timeoutMs = 15 * 60_000,
): Promise<{ exitCode: number; output: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs)
    child.stdout.on("data", (d) => (out += d))
    child.stderr.on("data", (d) => (out += d))
    child.on("error", (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve({ exitCode: code ?? 1, output: out })
    })
  })
}

/** DELETE /v1/sandboxes/:id through the sidecar. 404 means the box is already gone. */
export async function deleteSidecarSandbox(
  sidecar: Sidecar,
  id: string,
  timeoutMs = 30_000,
): Promise<{ ok: boolean; status?: number; detail?: string }> {
  try {
    const res = await fetch(`${sidecar.url.replace(/\/$/, "")}/v1/sandboxes/${id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${sidecar.token}` },
      signal: AbortSignal.timeout(timeoutMs),
    })
    return res.ok ? { ok: true, status: res.status } : { ok: false, status: res.status, detail: (await res.text()).slice(0, 500) }
  } catch (error: any) {
    return { ok: false, detail: error?.message ?? String(error) }
  }
}

export interface TeardownState {
  id: string
  backend: Backend
}

export type TeardownOutcome = { ok: true; detail: string } | { ok: false; detail: string }

export type TeardownDeps = {
  runLocal?: typeof runLocalArgv
  deleteSidecar?: typeof deleteSidecarSandbox
}

const outputLines = (out: string): string[] =>
  out
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)

const failureTail = (out: string, exitCode: number): string => {
  const tail = out.trim().slice(-300)
  return tail || `exit ${exitCode}`
}

/**
 * Removes a Compose project by its project label. This is the fallback when
 * `compose down` cannot run — most importantly when the worktree (and with it
 * compose.yml) is already gone, which is exactly when orphans are created.
 */
async function reapByProjectLabel(
  id: string,
  cwd: string,
  timeoutMs: number,
  runLocal: NonNullable<TeardownDeps["runLocal"]>,
): Promise<TeardownOutcome> {
  const plan = buildProjectReapPlan(id)
  const containers = await runLocal(plan.listContainers, cwd, timeoutMs)
  if (containers.exitCode !== 0)
    return { ok: false, detail: `docker ps failed (${failureTail(containers.output, containers.exitCode)})` }
  const volumes = await runLocal(plan.listVolumes, cwd, timeoutMs)
  if (volumes.exitCode !== 0)
    return { ok: false, detail: `docker volume ls failed (${failureTail(volumes.output, volumes.exitCode)})` }
  const networks = await runLocal(plan.listNetworks, cwd, timeoutMs)
  if (networks.exitCode !== 0)
    return { ok: false, detail: `docker network ls failed (${failureTail(networks.output, networks.exitCode)})` }

  const ids = outputLines(containers.output)
  const vols = outputLines(volumes.output)
  const nets = outputLines(networks.output)
  if (ids.length) {
    const removed = await runLocal(plan.removeContainers(ids), cwd, timeoutMs)
    if (removed.exitCode !== 0)
      return { ok: false, detail: `docker rm failed (${failureTail(removed.output, removed.exitCode)})` }
  }
  if (vols.length) {
    const removed = await runLocal(plan.removeVolumes(vols), cwd, timeoutMs)
    if (removed.exitCode !== 0)
      return { ok: false, detail: `docker volume rm failed (${failureTail(removed.output, removed.exitCode)})` }
  }
  if (nets.length) {
    const removed = await runLocal(plan.removeNetworks(nets), cwd, timeoutMs)
    if (removed.exitCode !== 0)
      return { ok: false, detail: `docker network rm failed (${failureTail(removed.output, removed.exitCode)})` }
  }
  // Images last, once no container uses them. A failure here is reported but
  // does not keep the worktree: an image holds no work, and a later reap or
  // `docker image prune` can still remove it.
  let images = ""
  try {
    const listed = await runLocal(plan.listImages, cwd, timeoutMs)
    const imageIds = listed.exitCode === 0 ? [...new Set(outputLines(listed.output))] : []
    if (listed.exitCode !== 0) images = `, images not checked (${failureTail(listed.output, listed.exitCode)})`
    else if (imageIds.length) {
      const removed = await runLocal(plan.removeImages(imageIds), cwd, timeoutMs)
      images = removed.exitCode === 0 ? `, ${imageIds.length} image(s)` : `, images NOT removed (${failureTail(removed.output, removed.exitCode)})`
    }
  } catch (error: any) {
    images = `, images NOT removed (${String(error?.message ?? error).slice(0, 200)})`
  }
  return {
    ok: true,
    detail: `removed ${ids.length} container(s), ${vols.length} volume(s), ${nets.length} network(s)${images} by project label`,
  }
}

/**
 * Tear down one sandbox with the same semantics for every caller: `sandbox_down`,
 * `slice_finish` before it removes a worktree, and `sandbox_reap` for a worktree
 * that is already gone. The result is never swallowed — a caller that removes a
 * worktree must refuse when teardown fails, or the stack becomes orphaned.
 *
 * A missing `compose.yml` no longer skips teardown: the project label identifies
 * everything the project created, so a fallback reap still removes it.
 */
export async function destroySandbox(
  state: TeardownState,
  opts: {
    /** A directory that exists; the worktree when it still does, else the canonical checkout. */
    cwd: string
    composeFile?: string
    sidecar?: Sidecar
    timeoutMs?: number
    deps?: TeardownDeps
  },
): Promise<TeardownOutcome> {
  const timeoutMs = opts.timeoutMs ?? 5 * 60_000
  const runLocal = opts.deps?.runLocal ?? runLocalArgv
  const removeBox = opts.deps?.deleteSidecar ?? deleteSidecarSandbox

  if (state.backend === "sysbox") {
    if (!opts.sidecar) {
      return {
        ok: false,
        detail:
          `sysbox sandbox ${state.id} needs OC_SANDBOX_URL and OC_SANDBOX_TOKEN to destroy its box ` +
          "(set them and retry; the worktree is kept until teardown succeeds)",
      }
    }
    const res = await removeBox(opts.sidecar, state.id)
    if (res.ok || res.status === 404) {
      return { ok: true, detail: `sidecar box ${state.id} ${res.status === 404 ? "already gone" : "destroyed"}` }
    }
    return {
      ok: false,
      detail:
        `sidecar DELETE /v1/sandboxes/${state.id} failed` +
        (res.status ? ` (${res.status})` : "") +
        (res.detail ? `: ${res.detail}` : ""),
    }
  }

  const down = await runLocal(buildDownArgv({ composeFile: opts.composeFile ?? "compose.yml" }, state.id), opts.cwd, timeoutMs)
  // Always sweep by project label, even after a successful `compose down`.
  // `down -v` only removes volumes the config it ran with declares; a worktree
  // whose compose.yml is gone (or different) can leave named volumes behind,
  // and `--remove-orphans` does not cover them. The label identifies everything
  // the project ever created.
  const reap = await reapByProjectLabel(state.id, opts.cwd, timeoutMs, runLocal)
  if (!reap.ok) {
    return {
      ok: false,
      detail:
        down.exitCode === 0
          ? `Compose project ${state.id} was removed but leftover cleanup failed: ${reap.detail}`
          : `Compose down failed (${failureTail(down.output, down.exitCode)}); ` +
          `project-label reap failed: ${reap.detail}`,
    }
  }
  if (down.exitCode === 0) {
    return { ok: true, detail: `Compose project ${state.id} removed with its volumes; ${reap.detail}` }
  }
  return {
    ok: true,
    detail: `Compose down failed (${failureTail(down.output, down.exitCode)}); ${reap.detail}`,
  }
}

// ---------------------------------------------------------------- evidence

export type EvidenceRecord = {
  sha: string
  service: string
  args: string[]
  passed: boolean
  exitCode: number
  at: number
  /** set by sandbox_test's bootstrap path: the failure is the missing initial test contract itself (ADR 0013) */
  bootstrap?: boolean
}

// ---------------------------------------------------------------- bootstrap

/**
 * Why a sandbox run could not start (ensureUp's blocked reasons). Structured so
 * sandbox_test decides — by reason, never by matching message text — which
 * blocked conditions may convert into bootstrap RED evidence (ADR 0013).
 */
export type EnsureReason =
  | "missing-compose"
  | "missing-front-matter"
  | "malformed-front-matter"
  | "declared-empty-contract"
  | "overlapping-check-service"
  | "backend-unavailable"
  | "mountpoint-preflight"
  | "sidecar-failed"
  | "compose-build-failed"
  | "warmup-failed"
  | "contract-removed-mid-slice"

export type ContractAssessment =
  | "missing-compose"
  | "missing-front-matter"
  | "malformed-front-matter"
  | "declared-empty"
  | "overlapping-check-service"
  | "ok"

/**
 * True when the contract's front matter declares no dynamic verification the
 * flow can run: no test service, no generator, no smoke. Static checks never
 * count — they supplement dynamic verification and cannot replace it.
 */
function isDeclaredEmptyContract(contract: TestContract): boolean {
  const testServices = Object.keys(contract.services).filter((key) => key !== "e2e" && key !== "smoke")
  return testServices.length === 0 && !contract.generatorService && !contract.services.smoke
}

/**
 * True when AGENTS.md starts a front-matter block but never closes it — a
 * broken declaration, not an absent one (readFrontMatter cannot tell the two
 * apart; both yield ""). Fail-closed per ADR 0013, never bootstrap RED.
 */
export function hasUnterminatedFrontMatter(worktree: string): boolean {
  const agents = join(worktree, "AGENTS.md")
  if (!existsSync(agents)) return false
  const text = readFileSync(agents, "utf8")
  return text.startsWith("---") && text.indexOf("\n---", 3) === -1
}

/**
 * The state of a worktree's initial test contract (§9.2). A declaration the
 * repo actually made wins over anything it forgot to add: attempted-but-empty
 * and attempted-but-broken contracts fail closed even when compose.yml is
 * missing too, and are never bootstrap-eligible. "declared-empty" and
 * "malformed-front-matter" mean the repo attempted a contract; only a wholly
 * absent one ("missing-compose", "missing-front-matter") is bootstrap RED.
 */
export function assessContract(worktree: string, frontMatter: string): ContractAssessment {
  if (frontMatter) {
    const contract = parseTestContract(frontMatter)
    if (overlappingCheckServices(contract).length > 0) return "overlapping-check-service"
    if (isDeclaredEmptyContract(contract)) return "declared-empty"
  }
  if (!frontMatter && hasUnterminatedFrontMatter(worktree)) return "malformed-front-matter"
  if (!existsSync(join(worktree, "compose.yml"))) return "missing-compose"
  if (!frontMatter) return "missing-front-matter"
  return "ok"
}

/**
 * Only a missing *initial* contract is bootstrap-eligible (ADR 0013): the repo
 * has not been onboarded yet, so the missing contract is itself the failure a
 * test-only commit can record. A declared-but-empty or malformed contract never
 * is — the repo attempted a contract, so that fails closed.
 */
export function isBootstrapReason(reason: EnsureReason): boolean {
  return reason === "missing-compose" || reason === "missing-front-matter"
}

/**
 * The steps sandbox_gate would run for a contract: every declared static check
 * first, then every non-e2e/smoke service, the generation drift check when a
 * generator service is declared, and the full-profile up + smoke when a smoke
 * service is declared. A contract that declares none of the dynamic steps gets
 * a refusal — static checks supplement them and can never replace them, and the
 * parser's default fallback (services: {}) is never a valid contract.
 */
export function planGateSteps(contract: TestContract): { steps: string[] } | { refusal: string } {
  const overlap = overlappingCheckServices(contract)
  if (overlap.length > 0) {
    return {
      refusal:
        `the contract reuses Compose services in both test.services and test.checks (${overlap.join(", ")}) — ` +
        "a service must be either a dynamic test or a static check, never both",
    }
  }
  const staticSteps = Object.entries(contract.checks).map(([key, service]) => `static check ${key} (${service})`)
  const dynamicSteps: string[] = []
  for (const [key, service] of Object.entries(contract.services)) {
    if (key === "e2e" || key === "smoke") continue
    dynamicSteps.push(`test service ${service}`)
  }
  if (contract.generatorService) dynamicSteps.push("generation drift check")
  if (contract.services.smoke) {
    dynamicSteps.push("full profile up (production images)")
    dynamicSteps.push(`smoke check (${contract.services.smoke})`)
  }
  return dynamicSteps.length > 0
    ? { steps: [...staticSteps, ...dynamicSteps] }
    : {
      refusal:
        "the contract declares no dynamic verification steps — no test services, no generator, no smoke; static checks supplement these and cannot replace them",
    }
}

/**
 * Failed evidence for the missing initial test contract itself (ADR 0013):
 * recorded by sandbox_test without invoking Docker or any backend. Always
 * passed: false, so it satisfies only a test-only commit's RED requirement and
 * never a GREEN one.
 */
export function bootstrapEvidence(input: { sha: string; service: string; args: string[]; at: number }): EvidenceRecord {
  return {
    sha: input.sha,
    service: input.service,
    args: input.args,
    passed: false,
    exitCode: 1,
    at: input.at,
    bootstrap: true,
  }
}

// ---------------------------------------------------------------- red / green

export type CommitClass = "test" | "generated" | "code" | "empty" | "dependency"

export interface CommitInfo {
  sha: string
  subject: string
  files: string[]
  /** the commit's author name (git %an), when known */
  author?: string
}

/** Commits a dependency bot authored, cherry-picked into a take-over slice (ADR 0024). */
const DEPENDENCY_BOT_AUTHOR = /^(dependabot|renovate)(\[bot\])?$/i

/** A commit is test-only when every file matches a test glob; generated when every file matches a generated glob. */
export function classifyCommit(commit: CommitInfo, contract: TestContract): CommitClass {
  const files = commit.files
  if (files.length === 0) return "empty"
  if (DEPENDENCY_BOT_AUTHOR.test((commit.author ?? "").trim())) return "dependency"
  if (files.every((f) => matchesAny(f, contract.testGlobs))) return "test"
  if (files.every((f) => matchesAny(f, contract.generatedGlobs))) return "generated"
  return "code"
}

function matchesAny(path: string, globs: string[]): boolean {
  return globs.some((g) => globMatch(g, path))
}

/** Minimal glob: ** matches across separators, * within one segment, exact otherwise. */
export function globMatch(glob: string, path: string): boolean {
  const g = glob.replace(/^\.\//, "")
  if (g === "**") return true
  const re = new RegExp(
    "^" +
    g
      .split("**")
      .map((part) =>
        part
          .split("*")
          .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
          .join("[^/]*"),
      )
      .join(".*") +
    "$",
  )
  return re.test(path)
}

export interface RedgreenViolation {
  sha: string
  kind: "missing-red" | "missing-green" | "no-evidence" | "test-only-then-generated"
  detail: string
}

/**
 * For each commit main..HEAD: a test-only commit must have a failing evidence
 * record, and the next code commit must have a passing one. Generated client
 * commits count as neither (they follow the generator service, never a RED).
 */
export function redgreenCheck(
  commits: CommitInfo[],
  contract: TestContract,
  evidenceBySha: Map<string, EvidenceRecord[]>,
): { ok: boolean; violations: RedgreenViolation[] } {
  const violations: RedgreenViolation[] = []
  const classes = commits.map((c) => ({ commit: c, cls: classifyCommit(c, contract) }))
  let pendingRed: { sha: string } | undefined

  for (const { commit, cls } of classes) {
    const evidence = evidenceBySha.get(commit.sha) ?? []
    if (cls === "empty" || cls === "generated") continue
    if (cls === "dependency") {
      // An imported dependency update (ADR 0024) is its own RED when it breaks
      // the tests: a failing record on it means the next code commit needs a
      // passing one. An update that broke nothing needs no evidence.
      pendingRed = evidence.some((e) => !e.passed) ? { sha: commit.sha } : undefined
      continue
    }
    if (cls === "test") {
      const failed = evidence.some((e) => !e.passed)
      if (!failed) {
        violations.push({
          sha: commit.sha,
          kind: "missing-red",
          detail: `test-only commit '${commit.subject}' has no failing sandbox_test record`,
        })
      }
      pendingRed = { sha: commit.sha }
      continue
    }
    // code commit
    const passed = evidence.some((e) => e.passed)
    if (pendingRed && !passed) {
      violations.push({
        sha: commit.sha,
        kind: "missing-green",
        detail: `code commit '${commit.subject}' follows test-only ${pendingRed.sha.slice(0, 7)} but has no passing sandbox_test record`,
      })
    } else if (!pendingRed) {
      violations.push({
        sha: commit.sha,
        kind: "no-evidence",
        detail: `behaviour-changing commit '${commit.subject}' has no preceding failing test-only commit`,
      })
    }
    pendingRed = undefined
  }
  return { ok: violations.length === 0, violations }
}

// ---------------------------------------------------------------- output

/** The last `lines` lines with obvious secrets redacted (never print .env values). */
export function redactTail(text: string, lines = 200, secrets: string[] = []): string {
  const out = text.trimEnd().split("\n").slice(-lines).join("\n")
  let redacted = out
  for (const secret of secrets) {
    if (secret && secret.length > 3) redacted = redacted.split(secret).join("[redacted]")
  }
  return redacted.replace(/\b(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{12,})\b/g, "[redacted]")
}

/** Env values found in the worktree's .env files, for redaction (values are never logged elsewhere). */
export function envSecrets(worktree: string): string[] {
  const values: string[] = []
  for (const name of [".env", ".env.local", ".env.staging", ".env.production"]) {
    const p = join(worktree, name)
    if (!existsSync(p)) continue
    for (const line of readFileSync(p, "utf8").split("\n")) {
      const m = line.match(/^[A-Za-z_][A-Za-z0-9_]*=(.+)$/)
      if (m && !m[1].startsWith('"$')) values.push(m[1].trim().replace(/^["']|["']$/g, ""))
    }
  }
  return values
}

// ------------------------------------------------- mountpoint preflight

/**
 * Docker materializes missing host mountpoints as root: bind sources that do
 * not exist yet, and — through the bind — the host-side mountpoints of
 * volumes nested under a bind target (anonymous or named alike). In an
 * unprivileged server those root-owned directories can never be removed by
 * `slice_finish` (Rekalled #41, and the same failure for any bind-mounted
 * worktree). The preflight renders the effective Compose model, plans every
 * host path the daemon would otherwise create, and materializes it as the
 * invoking user before any Compose operation that starts containers.
 */

export type ComposeMountEntry = {
  type?: string
  source?: string | null
  target?: string
  read_only?: boolean
  bind?: { create_host_path?: boolean } & Record<string, unknown>
}

export type ComposeServiceModel = { volumes?: ComposeMountEntry[] }

/** The effective model from `docker compose config --format json` (either the map or the array shape). */
export type ComposeModel = {
  services: Record<string, ComposeServiceModel> | Array<{ name: string } & ComposeServiceModel>
}

export type PlannedMountpoint = {
  /** absolute, normalized; symlink resolution happens in the executor */
  hostPath: string
  service: string
  kind: "bind" | "nested-volume"
  /** whether hostPath is inside the worktree (only worktree paths are ever created) */
  inside: boolean
  /** binds only: whether Compose permits creating the missing host source (short syntax implies true) */
  createHostPath?: boolean
}

/** Git's verdict on a missing bind source: a tracked file, a confirmed untracked path, or an unknown lookup. */
export type FileLookup = (worktree: string, rel: string) => "tracked" | "untracked" | "unknown"

export type MountpointOutcome = { ok: true; created: string[] } | { ok: false; blocked: string }

export type ComposeRunResult = { exitCode: number; stdout: string; stderr: string }

function isInside(worktree: string, p: string): boolean {
  const w = resolve(worktree)
  return p === w || p.startsWith(w + sep)
}

/**
 * Pure planning from the effective model: bind sources inside the worktree,
 * plus the host mountpoints of volumes nested under a bind target — the
 * daemon creates those through the bind, as root, whether the volume is
 * anonymous or named. Volumes not nested under a bind mount into the image
 * filesystem and need no host path. Nesting resolves against the deepest
 * covering bind target, per service. `bind.create_host_path: false` is
 * carried so a missing source can block instead of being created.
 */
export function planMountpoints(model: ComposeModel, worktree: string): PlannedMountpoint[] {
  const services: Array<[string, ComposeServiceModel]> = Array.isArray(model?.services)
    ? model.services.map((s) => [s.name, s])
    : Object.entries(model?.services ?? {})
  const planned: PlannedMountpoint[] = []
  for (const [name, svc] of services) {
    const binds: { source: string; target: string; inside: boolean }[] = []
    for (const m of svc?.volumes ?? []) {
      if ((m?.type ?? "bind") !== "bind" || !m?.source || !m?.target) continue
      const hostPath = resolve(worktree, m.source)
      const inside = isInside(worktree, hostPath)
      binds.push({ source: hostPath, target: m.target, inside })
      planned.push({
        hostPath,
        service: name,
        kind: "bind",
        inside,
        createHostPath: m.bind?.create_host_path !== false,
      })
    }
    for (const m of svc?.volumes ?? []) {
      if (m?.type !== "volume" || !m?.target) continue
      const target = m.target
      const cover = binds
        .filter((b) => target.startsWith(b.target + "/"))
        .sort((a, b) => b.target.length - a.target.length)[0]
      if (!cover) continue
      planned.push({
        hostPath: join(cover.source, target.slice(cover.target.length + 1)),
        service: name,
        kind: "nested-volume",
        inside: cover.inside,
      })
    }
  }
  return planned
}

/** Git's verdict on a missing bind source; a failed lookup must not read as "not tracked". */
function gitFileLookup(worktree: string, rel: string): "tracked" | "untracked" | "unknown" {
  try {
    const out = execFileSync("git", ["ls-files", "-z", "--", rel], {
      cwd: worktree,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
    }).toString()
    return out.split("\0").some((entry) => entry === rel) ? "tracked" : "untracked"
  } catch {
    return "unknown"
  }
}

/** Resolve everything that exists of `target`, following symlinks; the missing tail stays literal. */
function resolveExisting(target: string): string {
  try {
    return realpathSync(target)
  } catch {
    return join(realpathSync(dirname(target)), basename(target))
  }
}

const foreignOwned = (
  path: string,
  services: string,
  kind: string,
  uid: number,
  gid: number,
  wantUid: number,
  wantGid: number,
) =>
  `mountpoint ${path} (service '${services}', ${kind}) is owned by uid ${uid}:gid ${gid}, ` +
  `expected uid ${wantUid}:gid ${wantGid} — probably created by the Docker daemon as root. ` +
  `Remove the empty directory yourself and re-run; oc-sandbox never chowns or removes paths it does not own.`

type MountRequirement = {
  lexical: string
  services: string[]
  kind: "bind" | "nested-volume"
  /** a volume mountpoint must be a directory, even when another service binds the same path as a file */
  needsDir: boolean
  /** some bind on this path disables host-path creation (create_host_path: false) */
  noCreate: boolean
  inside: boolean
}

/**
 * Materializes every planned host path as the invoking user: missing paths are
 * created as directories (what the daemon would create as root), existing ones
 * are verified to be owned by the invoking uid/gid. File binds are preserved,
 * never mkdir'd over. Fails closed on foreign ownership, a missing bind whose
 * place git tracks as a file or whose lookup failed, a bind that disables
 * host-path creation, a file blocking a directory chain or mountpoint, a
 * missing path outside the worktree, symlinks escaping the worktree (directly
 * or chained), and a parent whose group would give new directories a foreign
 * gid. Requirements from different services for the same host path are merged
 * before checking, so the strictest requirement wins in any service order.
 */
export function materializeMountpoints(
  worktree: string,
  planned: PlannedMountpoint[],
  deps: { uid?: number; gid?: number; trackedFile?: FileLookup } = {},
): MountpointOutcome {
  const uid = deps.uid ?? process.getuid?.() ?? -1
  const gid = deps.gid ?? process.getgid?.() ?? -1
  if (uid < 0 || gid < 0) return { ok: false, blocked: "cannot determine the invoking uid/gid — refusing to prepare mountpoints" }
  const fileLookup = deps.trackedFile ?? gitFileLookup
  const root = resolve(worktree)
  let rootReal: string
  try {
    rootReal = realpathSync(root)
  } catch (e) {
    return { ok: false, blocked: `cannot resolve the worktree ${root}: ${(e as Error).message}` }
  }

  const groups = new Map<string, MountRequirement>()
  for (const plan of planned) {
    const lexical = resolve(worktree, plan.hostPath)
    const g = groups.get(lexical)
    if (!g) {
      groups.set(lexical, {
        lexical,
        services: [plan.service],
        kind: plan.kind,
        needsDir: plan.kind === "nested-volume",
        noCreate: plan.kind === "bind" && plan.createHostPath === false,
        inside: isInside(root, lexical),
      })
      continue
    }
    if (!g.services.includes(plan.service)) g.services.push(plan.service)
    g.needsDir ||= plan.kind === "nested-volume"
    g.noCreate ||= plan.kind === "bind" && plan.createHostPath === false
  }

  const created: string[] = []
  for (const req of groups.values()) {
    const services = req.services.join(",")
    if (!req.inside) {
      // Outside the worktree: never created. An existing path is the host's
      // business; a missing one Docker would create as root — fail closed.
      if (existsSync(req.lexical)) continue
      return {
        ok: false,
        blocked:
          `mount source ${req.lexical} (service '${services}') is outside the worktree and does not exist — ` +
          `Docker would create it as root. Create it yourself or change the mount; ` +
          `oc-sandbox only creates directories inside the worktree.`,
      }
    }

    const rel = relative(root, req.lexical)
    const segments = rel.split(sep).filter(Boolean)
    let cur = rootReal
    let curLex = root
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]
      const next = join(cur, seg)
      const nextLex = join(curLex, seg)
      const final = i === segments.length - 1
      let st: Stats | undefined
      try {
        st = lstatSync(next)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
          return { ok: false, blocked: `cannot inspect mountpoint ${nextLex} (service '${services}'): ${(e as Error).message}` }
        }
      }
      if (!st) {
        if (final && req.noCreate) {
          return {
            ok: false,
            blocked:
              `bind source ${nextLex} (service '${services}') is missing and its mount disables host-path ` +
              `creation (create_host_path: false) — create it yourself; oc-sandbox will not create it either.`,
          }
        }
        if (final && !req.needsDir) {
          const lookup = fileLookup(root, rel)
          if (lookup === "tracked") {
            return {
              ok: false,
              blocked:
                `bind source ${nextLex} (service '${services}') is missing but git tracks a file there — ` +
                `restore it (git checkout -- ${rel}) instead of letting Docker create a root-owned directory in its place.`,
            }
          }
          if (lookup === "unknown") {
            return {
              ok: false,
              blocked:
                `cannot verify whether ${nextLex} (service '${services}') should be a file (git ls-files failed) — ` +
                `fix git in the worktree and retry; oc-sandbox will not create a directory over a possible tracked file.`,
            }
          }
        }
        // re-verify the parent immediately before creating below it, then
        // re-check what was created: this closes the check-then-write window
        // as far as Node's stdlib allows (there is no openat-style handle API)
        let parent: Stats
        try {
          parent = lstatSync(cur)
        } catch (e) {
          return { ok: false, blocked: `mountpoint parent ${curLex} disappeared during preflight: ${(e as Error).message}` }
        }
        if (!parent.isDirectory() || parent.uid !== uid || parent.gid !== gid) {
          return {
            ok: false,
            blocked:
              `mountpoint parent ${curLex} changed during preflight — it is no longer a directory owned by ` +
              `uid ${uid}:gid ${gid}. Fix the parent's ownership or setgid bit and retry.`,
          }
        }
        try {
          mkdirSync(next)
        } catch (e) {
          return {
            ok: false,
            blocked:
              `cannot create mountpoint directory ${nextLex} (service '${services}'): ${(e as Error).message} — ` +
              `if this path should be a file, create it yourself; Docker would otherwise create a root-owned directory here.`,
          }
        }
        let made: Stats
        try {
          made = lstatSync(next)
        } catch (e) {
          return { ok: false, blocked: `the mountpoint created at ${nextLex} vanished immediately: ${(e as Error).message}` }
        }
        if (!made.isDirectory()) {
          return {
            ok: false,
            blocked:
              `the path created for ${nextLex} (service '${services}') is not a directory — the path changed during ` +
              `preflight (possible symlink race). Re-run once the worktree is stable.`,
          }
        }
        if (made.uid !== uid || made.gid !== gid) {
          return {
            ok: false,
            blocked:
              `newly created mountpoint ${nextLex} has uid ${made.uid}:gid ${made.gid}, expected uid ${uid}:gid ${gid} — ` +
              `its parent directory probably carries a setgid bit or a foreign group; fix the parent's group or ` +
              `setgid bit and retry.`,
          }
        }
        created.push(nextLex)
        cur = next
        curLex = nextLex
        continue
      }
      if (st.isSymbolicLink()) {
        // resolve the link TARGET through everything that exists of it, so a
        // chain of links or an outside component inside the target is caught
        const target = resolve(dirname(next), readlinkSync(next))
        let realTarget: string
        try {
          realTarget = resolveExisting(target)
        } catch (e) {
          return { ok: false, blocked: `cannot resolve the symlink ${nextLex} (service '${services}'): ${(e as Error).message}` }
        }
        if (!isInside(rootReal, realTarget)) {
          return {
            ok: false,
            blocked:
              `mountpoint path ${nextLex} (service '${services}') is a symlink resolving to ${realTarget}, ` +
              `outside the worktree — symlinks must not escape the worktree.`,
          }
        }
        let tst: Stats | undefined
        try {
          tst = lstatSync(realTarget)
        } catch {
          // dangling link inside the worktree: materialize its target
          try {
            mkdirSync(realTarget)
          } catch (e) {
            return { ok: false, blocked: `cannot materialize symlink target ${realTarget}: ${(e as Error).message}` }
          }
          created.push(nextLex)
          cur = realTarget
          curLex = nextLex
          continue
        }
        if (tst.uid !== uid || tst.gid !== gid) {
          return { ok: false, blocked: foreignOwned(nextLex, services, req.kind, tst.uid, tst.gid, uid, gid) }
        }
        if (tst.isFile() && !(final && !req.needsDir)) {
          return {
            ok: false,
            blocked:
              `mountpoint ${nextLex} (service '${services}') is a symlink to the file ${realTarget}, where ` +
              `${req.needsDir ? "a volume mountpoint" : "a directory chain"} needs a directory — move the file or fix the mounts.`,
          }
        }
        cur = realTarget
        curLex = nextLex
        continue
      }
      if (st.isFile()) {
        if (final && !req.needsDir) {
          if (st.uid !== uid || st.gid !== gid) {
            return { ok: false, blocked: foreignOwned(nextLex, services, req.kind, st.uid, st.gid, uid, gid) }
          }
          break // existing file bind, preserved
        }
        return {
          ok: false,
          blocked:
            `mountpoint ${nextLex} (service '${services}') exists as a file where ` +
            `${req.needsDir ? "a volume mountpoint" : "a directory chain"} needs a directory — move the file or fix the mounts.`,
        }
      }
      if (st.uid !== uid || st.gid !== gid) {
        return { ok: false, blocked: foreignOwned(nextLex, services, req.kind, st.uid, st.gid, uid, gid) }
      }
      cur = next
      curLex = nextLex
    }
  }
  return { ok: true, created }
}

/** `docker compose config --profiles` — the declared profiles, with the sandbox project name so interpolation matches the runs. */
export function buildProfileListArgv(composeFile: string, id?: string): string[] {
  return ["docker", "compose", ...(id ? ["-p", id] : []), "-f", composeFile, "config", "--profiles"]
}

/** The effective model, client-side (no daemon), with the sandbox project name and the flow's profiles forced on. */
export function buildComposeConfigArgv(composeFile: string, profiles: string[], id?: string): string[] {
  return [
    "docker",
    "compose",
    ...(id ? ["-p", id] : []),
    "-f",
    composeFile,
    ...profiles.flatMap((p) => ["--profile", p]),
    "config",
    "--format",
    "json",
  ]
}

function parseProfiles(output: string): string[] {
  return [...new Set(output.split("\n").map((l) => l.trim()).filter(Boolean))]
}

/**
 * Local Compose run with a hard deadline. At the timeout the whole process
 * group is killed — killing only the docker CLI would leave the compose
 * plugin holding the output streams, and the promise would hang past the
 * deadline waiting for them to close — and the call settles immediately with
 * a timeout result. Both streams keep draining on normal completion so the
 * rendered JSON model stays complete.
 */
export function runComposeLocal(
  argv: string[],
  cwd: string,
  opts: { timeoutMs?: number; env?: Record<string, string | undefined> } = {},
): Promise<ComposeRunResult> {
  const timeoutMs = opts.timeoutMs ?? 60_000
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env: opts.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    })
    let stdout = ""
    let stderr = ""
    let settled = false
    const finish = (r: ComposeRunResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(r)
    }
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL")
      } catch {
        try {
          child.kill("SIGKILL")
        } catch {
          // already gone
        }
      }
      stderr += `\n[docker compose timed out after ${timeoutMs}ms and the process group was killed]`
      finish({ exitCode: 124, stdout, stderr })
    }, timeoutMs)
    child.stdout?.on("data", (d) => (stdout += d))
    child.stderr?.on("data", (d) => (stderr += d))
    child.on("error", (e) => finish({ exitCode: 1, stdout, stderr: String(e) }))
    child.on("close", (code) => finish({ exitCode: code ?? 1, stdout, stderr }))
  })
}

/**
 * The full preflight: render the effective model with the contract's compose
 * file (client-side, no `.env` requirement — compose only warns when it is
 * absent; the rendered model is never logged), plan the daemon-created host
 * paths, and materialize them as the invoking user. Both backends run this on
 * the host: the worktree paths are host paths no matter where Compose runs.
 * The render uses the sandbox project name and the contract's flow profiles,
 * so services in other profiles (dev, which the flow never uses) cannot block
 * a run, and `${COMPOSE_PROJECT_NAME}` interpolation resolves as it will at
 * run time. On sysbox the box receives no process environment (the sidecar
 * exec API is argv-only), so the model is rendered a second time in a clean
 * environment and the preflight fails closed when that would change the mounts.
 */
export async function prepareMountpoints(
  worktree: string,
  composeFile: string,
  deps: {
    runCompose?: (
      argv: string[],
      cwd: string,
      opts?: { env?: Record<string, string | undefined> },
    ) => Promise<ComposeRunResult>
    secrets?: string[]
    uid?: number
    gid?: number
    trackedFile?: FileLookup
    /** the sandbox project name, so ${COMPOSE_PROJECT_NAME} matches the real runs */
    id?: string
    /** the contract's flow profiles (test/full); other declared profiles such as dev are excluded. Default: all declared. */
    profiles?: string[]
    /** sysbox: render again in a clean environment and fail closed if the mounts would differ */
    crossCheckEnv?: boolean
  } = {},
): Promise<MountpointOutcome> {
  const runCompose = deps.runCompose ?? runComposeLocal
  const redact = (text: string) => redactTail(text, 20, deps.secrets ?? [])
  const cliHint =
    "(requires the docker CLI with the compose plugin in the OpenCode server environment, even when the daemon is remote; the rendered model is never logged)"

  const profilesRun = await runCompose(buildProfileListArgv(composeFile, deps.id), worktree)
  if (profilesRun.exitCode !== 0) {
    return {
      ok: false,
      blocked: `mountpoint preflight cannot read the compose profiles:\n${redact(profilesRun.stderr || profilesRun.stdout)}\n${cliHint}`,
    }
  }
  const declared = parseProfiles(profilesRun.stdout)
  const active = deps.profiles?.length ? deps.profiles.filter((p) => declared.includes(p)) : declared
  const configArgv = buildComposeConfigArgv(composeFile, active, deps.id)
  const configRun = await runCompose(configArgv, worktree)
  if (configRun.exitCode !== 0) {
    return {
      ok: false,
      blocked: `mountpoint preflight cannot render the effective compose model:\n${redact(configRun.stderr || configRun.stdout)}\n${cliHint}`,
    }
  }
  let model: ComposeModel
  try {
    model = JSON.parse(configRun.stdout) as ComposeModel
  } catch {
    return { ok: false, blocked: `mountpoint preflight got an unparsable compose model from 'docker compose config'\n${cliHint}` }
  }
  const planned = planMountpoints(model, worktree)
  if (deps.crossCheckEnv) {
    const crossRun = await runCompose(configArgv, worktree, { env: { PATH: process.env.PATH } })
    if (crossRun.exitCode !== 0) {
      return {
        ok: false,
        blocked:
          "mountpoint preflight: the compose model needs process-environment variables that the sandbox cannot " +
          "receive (docker compose config failed in a clean environment) — put the values in the worktree's .env " +
          "or inline them in the compose file.",
      }
    }
    let crossModel: ComposeModel
    try {
      crossModel = JSON.parse(crossRun.stdout) as ComposeModel
    } catch {
      return {
        ok: false,
        blocked: "mountpoint preflight got an unparsable compose model from the clean-environment render; the model is never logged",
      }
    }
    const shape = (list: PlannedMountpoint[]) =>
      list.map((p) => `${p.kind} ${p.hostPath} ${p.inside} ${p.createHostPath !== false}`).sort().join("\n")
    if (shape(planned) !== shape(planMountpoints(crossModel, worktree))) {
      return {
        ok: false,
        blocked:
          "mountpoint preflight: the mounts depend on process-environment variables that the sandbox cannot receive " +
          "(the sysbox exec API passes no environment) — put the values in the worktree's .env or inline them in the " +
          "compose file, so the sandbox mounts the same host paths the preflight prepared.",
      }
    }
  }
  return materializeMountpoints(worktree, planned, { uid: deps.uid, gid: deps.gid, trackedFile: deps.trackedFile })
}
