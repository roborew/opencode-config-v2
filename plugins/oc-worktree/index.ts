import { Plugin } from "@opencode/plugin"
import { execSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type IssueInfo,
  type SliceRecord,
  type RepoItem,
  blockerDone,
  closingRefs,
  openBlockers,
  readBlocker,
  classifyWorktreeError,
  envFilesToCopy,
  listWorktrees,
  parseBlockers,
  processIsAlive,
  removalGuard,
  slugify,
  statusRemovalLabels,
  statusRemovals,
  overlaysAfter,
  issueStatus,
  holdsSlotFromRecord,
  readNativeBlockers,
  planSliceCreate,
  NATIVE_PAGE_SIZE,
} from "./lib"
import {
  destroySandbox,
  explicitTeardownBackend,
  localDockerReachable,
  runLocalArgv,
  sandboxId,
  sidecarFromEnv,
} from "../oc-sandbox/lib"
import {
  listSandboxRecords,
  markSandboxTornDown,
  clearGatePassed,
  readGatePassed,
  readSandboxRecord,
  removeSandboxRecord,
} from "../shared/sandbox-state"
import { type CleanupSession, type ComposeProject, orphanSandboxes, planSessionPrune, sessionDirectory, summariseDeletions } from "./cleanup"
import { REVIEW_DEFAULTS, parseReviewConfig } from "../oc-pr-monitor/config"
import { readFrontMatter } from "../oc-skills/skills"
import { ownerLogins } from "./owner-feedback"
import { needsTriage } from "./triage"
import { fetchPRView } from "../shared/pr-fetch"
import { queuePath, readQueue, updateQueue } from "../shared/coderabbit-queue"
import { DEPENDENCY_LABEL, OPEN_PR_LIMIT, adoptedPR, pipelinePass, type PipelineDeps } from "./pipeline"
import { blockKey, decisionBody, decisionGuide, decisionMarker, decisionTitle, QUESTION_LABEL, STATUS_ONLY, validateRequest, type DecisionApi, type DecisionOption } from "./owner-decision"
import { closeDeliveredSlice, mergedButOpen } from "./closure"
import { LABEL_SPECS, TICK_DEFAULTS, parseRunJobs, parseWorkflowRuns, runTick, workerPauseText, workerRestartText, type TickDeps, type TickOptions } from "./tick"
import { publishDocPR, type DocPRInput } from "./doc-pr"
import { riskyCommand, riskyMessage } from "./command-guard"
import { guardMessage, inMainCheckout, mainCheckoutViolation } from "./main-guard"
import { mainSyncNote, syncMainCheckout } from "./main-sync"
import { autopilotHeldUntil, autopilotOff, listSlices, noteBoot, readAutopilot, readSlice, removeSlice, tryTickLock, updateAutopilot, updateSlice } from "../shared/slice-store"

/**
 * oc-worktree — namespace "slice": slice_start, slice_status, slice_message,
 * slice_block, slice_ask_owner, slice_sync, slice_finish (blueprint §7.1) and slice_cleanup (/cleanup), plus the custom worktree strategy that gives
 * slice worktrees their branch: `git worktree add -b slice/<N>-<slug> <dir>
 * origin/main` (checked out, not detached — the built-in strategy detaches,
 * ADR 0009).
 *
 * Anti-cascade rule (ADR 0009): worktrees are created only from tool calls in
 * the canonical checkout, never from plugin setup or timers.
 */

const sh = (cmd: string, cwd: string, timeoutMs = 60_000): { code: number; out: string } => {
  try {
    const out = execSync(cmd, { cwd, stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs }).toString()
    return { code: 0, out }
  } catch (e: any) {
    return { code: e.status ?? 1, out: (e.stdout?.toString() ?? "") + (e.stderr?.toString() ?? "") }
  }
}

const gitIn = (cwd: string, args: string) => sh(`git ${args}`, cwd, 30_000)
const shellQuote = (value: string) => "'" + value.replace(/'/g, `'"'"'`) + "'"
/** git with an argument vector, each argument shell-quoted. */
const gitArgv = (cwd: string, args: string[], timeoutMs = 30_000) => sh(`git ${args.map(shellQuote).join(" ")}`, cwd, timeoutMs)
const ghArgv = (cwd: string, args: string[]) => sh(`gh ${args.map(shellQuote).join(" ")}`, cwd, 60_000)
const positive = (value: unknown, fallback: number) => {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

export default Plugin.define({
  id: "oc-worktree",
  async setup(ctx) {
    const maxParallel = Number((ctx.options as any)?.maxParallel ?? TICK_DEFAULTS.maxParallel)
    const worktreeRoot = String((ctx.options as any)?.worktreeRoot || "~/.opencode-worktrees").replace(
      /^~(?=$|\/)/,
      process.env.HOME ?? "",
    )
    const projectID: string = ctx.location.project?.id ?? ""
    const canonical: string = ctx.location.project?.canonical ?? ctx.location.directory

    console.log(`[oc-worktree] active (canonical: ${canonical}; maxParallel ${maxParallel}; root ${worktreeRoot})`)

    // ---- the slice worktree strategy: branch checked out off origin/main ----
    await ctx.worktree.transform((editor: any) => {
      editor.add({
        id: "oc-worktree",
        create: async ({ sourceDirectory, directory, branch }: any) => {
          const base = gitIn(sourceDirectory, "rev-parse --verify origin/main").code === 0 ? "origin/main" : "main"
          gitIn(sourceDirectory, `fetch origin main`)
          const add = gitIn(
            sourceDirectory,
            `worktree add -b ${JSON.stringify(branch ?? "slice/auto")} ${JSON.stringify(directory)} ${JSON.stringify(base)}`,
          )
          if (add.code !== 0) throw new Error(add.out.trim() || `git worktree add failed for ${directory}`)
          console.log(`[oc-worktree] strategy created ${branch ?? "(default branch)"} at ${directory} (off ${base})`)
          return { directory }
        },
        remove: async ({ directory, force }: any) => {
          const rm = gitIn(directory, `worktree remove ${force ? "--force" : ""} .`)
          if (rm.code !== 0) throw new Error(rm.out.trim() || `git worktree remove failed for ${directory}`)
        },
        list: async (sourceDirectory: string) => listWorktrees(sourceDirectory),
      })
    })

    const sessionDir = async (sessionID?: string): Promise<string> => {
      if (sessionID) {
        try {
          const session: any = await ctx.session.get({ sessionID })
          if (session?.location?.directory) return session.location.directory
        } catch { }
      }
      return ctx.location.directory
    }

    const gh = (repoDir: string, args: string) => sh(`gh ${args}`, repoDir, 60_000)

    /** Every open issue (not PRs) with its author, for triage (ADR 0039). gh pages internally up to the ceiling. */
    const OPEN_ISSUE_CEILING = 5000
    const listOpenIssues = (repoDir: string): IssueInfo[] | "error" => {
      const res = gh(repoDir, `issue list --state open --limit ${OPEN_ISSUE_CEILING} --json number,title,labels,state,body,author`)
      if (res.code !== 0) return "error"
      try {
        const rows = JSON.parse(res.out || "[]") as any[]
        // A full page may hide issues past the ceiling: report it, never triage a partial list.
        if (rows.length >= OPEN_ISSUE_CEILING) return "error"
        return rows.map((raw) => ({
          number: raw.number,
          title: raw.title ?? "",
          labels: (raw.labels ?? []).map((l: any) => String(l.name ?? l)),
          state: String(raw.state ?? "OPEN"),
          body: raw.body ?? "",
          author: raw.author?.login ? String(raw.author.login) : undefined,
        }))
      } catch {
        return "error"
      }
    }

    // ---- the main checkout stays on an up-to-date main ----
    const isMainCheckout = (dir: string) => inMainCheckout(dir, canonical, worktreeRoot)

    /** Report on the main checkout and fix what is safe (switch back, fast-forward). */
    let lastMainSync = 0
    const syncMain = (): string => {
      if (!existsSync(join(canonical, ".git"))) return ""
      try {
        lastMainSync = Date.now()
        return mainSyncNote(syncMainCheckout((args) => gitArgv(canonical, args, args[0] === "fetch" ? 20_000 : 30_000)))
      } catch (error: any) {
        return `[oc-worktree] main checkout: the check failed (${error?.message ?? error})`
      }
    }

    // Guard: no branch switch, branch creation, commit or file write in the
    // main checkout from any shell tool call. Rejecting execute.before fails
    // that one call with the message below.
    try {
      await (ctx as any).tool?.hook?.("execute.before", async (event: any) => {
        const input = event?.input
        const command = input && typeof input === "object" ? (input as any).command : undefined
        if (typeof command !== "string" || !/(^|_)(bash|shell)$/i.test(String(event?.tool ?? ""))) return
        const given = (input as any).workdir ?? (input as any).cwd ?? (input as any).directory
        const base = await sessionDir(event.sessionID)
        const cwd = typeof given === "string" && given ? (given.startsWith("/") ? given : join(base, given)) : base
        const problem = mainCheckoutViolation(command, { cwd, canonical, worktreeRoot })
        if (problem) {
          console.log(`[oc-worktree] guard refused in ${cwd}: ${problem}`)
          throw new Error(guardMessage(problem, canonical))
        }
        // Never held for approval: refused with a reason, or run (ADR 0042).
        const risky = riskyCommand(command, { cwd, canonical, worktreeRoot })
        if (risky) {
          console.log(`[oc-worktree] refused a risky command in ${cwd}: ${risky}`)
          throw new Error(riskyMessage(risky))
        }
      })
    } catch (error: any) {
      console.error(`[oc-worktree] could not register the main-checkout guard: ${error?.message ?? error}`)
    }

    // Session start: the first prompt of each session in the main checkout
    // checks it (and fast-forwards when clean); findings are appended to that prompt.
    const checkedSessions = new Set<string>()
    try {
      await (ctx as any).session?.hook?.("prompt", async (event: any) => {
        try {
          const id = String(event?.sessionID ?? "")
          if (!id || checkedSessions.has(id)) return
          checkedSessions.add(id)
          if (!isMainCheckout(await sessionDir(id)) || Date.now() - lastMainSync < 60_000) return
          const note = syncMain()
          if (note && event.prompt && typeof event.prompt.text === "string") event.prompt.text = `${event.prompt.text}\n\n${note}`
          if (note) console.log(`[oc-worktree] ${note}`)
        } catch (error: any) {
          console.error(`[oc-worktree] session-start main check failed: ${error?.message ?? error}`)
        }
      })
    } catch (error: any) {
      console.error(`[oc-worktree] could not register the session-start main check: ${error?.message ?? error}`)
    }

    const claimSync = (issue: number): string | undefined => {
      const token = randomUUID()
      let claimed = false
      updateSlice<SliceRecord>(canonical, issue, (current) => {
        if (!current) return undefined
        if (current.state !== "building" && current.state !== "in-review" && current.state !== "claude-review") return current
        if (current.syncClaim) {
          // A claim owned by a live process is honoured; one left by a dead
          // process (server restart mid-fetch) is reclaimed.
          if (current.syncClaimPID === process.pid || processIsAlive(current.syncClaimPID)) return current
          current.syncClaim = undefined
          current.syncClaimPID = undefined
        }
        current.syncClaim = token
        current.syncClaimPID = process.pid
        current.syncPending = true
        claimed = true
        return current
      })
      return claimed ? token : undefined
    }

    const releaseSync = (issue: number, token: string, pending: boolean): void => {
      updateSlice<SliceRecord>(canonical, issue, (current) => {
        if (!current || current.syncClaim !== token) return current
        current.syncClaim = undefined
        current.syncClaimPID = undefined
        current.syncPending = pending
        return current
      })
    }

    const setSliceState = async (
      record: SliceRecord,
      state: SliceRecord["state"],
      resume = false,
      patch: Partial<SliceRecord> = {},
      expectedBlockedRevision?: string,
      onlyIf?: (latest: SliceRecord) => boolean,
    ): Promise<boolean> => {
      let current: SliceRecord | undefined
      let applied = false
      current = updateSlice<SliceRecord>(canonical, record.issue, (latest) => {
        current = latest
        if (!latest) return undefined
        if (expectedBlockedRevision && latest.blockedRevision !== expectedBlockedRevision) return latest
        if (onlyIf && !onlyIf(latest)) return latest
        if (latest.state === "blocked" && state !== "blocked" && !resume) return latest
        Object.assign(latest, patch)
        latest.state = state
        latest.pendingLabel = issueStatus(state)
        current = latest
        applied = true
        return latest
      })
      if (!current || !applied) return false
      const label = current.pendingLabel
      if (!label) return true
      const removals = statusRemovals(label, current)
      const update = gh(canonical, `issue edit ${record.issue} --add-label status:${label}${removals}`)
      if (update.code === 0) {
        updateSlice<SliceRecord>(canonical, record.issue, (latest) => {
          if (!latest) return latest
          if (latest.pendingLabel === label) latest.pendingLabel = undefined
          latest.overlays = overlaysAfter(latest.overlays, statusRemovalLabels(label, current))
          return latest
        })
      } else {
        console.error(`[oc-worktree] label update failed for slice #${record.issue}; slice_status will retry`)
      }
      const saved = readSlice<SliceRecord>(canonical, record.issue)
      if (saved) Object.assign(record, saved)
      return applied
    }

    /**
     * Wake a BLOCKED slice's worker with the coordinator's answer (or a note)
     * and move the slice to `state`, clearing the blocker: slice_resume, and the
     * tick once an infrastructure blocker clears. Refused when the worker
     * cannot be woken or a newer blocker was recorded meanwhile.
     */
    const resumeBlocked = async (record: SliceRecord, answer: string | undefined, state: SliceRecord["state"] = "building"): Promise<{ ok: true } | { ok: false; why: string }> => {
      if (!record.sessionID) return { ok: false, why: `slice #${record.issue} has no worker session; retry slice_start to recover it` }
      const sessionID = record.sessionID
      const observedBlocker = record.blockedRevision
      const blocker = { blockedReason: record.blockedReason, blockedQuestion: record.blockedQuestion, blockedRevision: record.blockedRevision, blockedKind: record.blockedKind, blockedAt: record.blockedAt, infraRerun: record.infraRerun }
      // The guarded state change comes first: a worker that recorded a newer
      // blocker meanwhile never gets a resume prompt for the old one.
      const cleared = { blockedReason: undefined, blockedRevision: undefined, blockedQuestion: undefined, blockedKind: undefined, blockedAt: undefined, infraRerun: undefined }
      if (!await setSliceState(record, state, true, cleared, observedBlocker)) {
        return { ok: false, why: `slice #${record.issue} reported a newer blocker while resume was pending; it remains BLOCKED and was not resumed` }
      }
      let text: string
      if (blocker.blockedQuestion) {
        text = [
          `The central Build coordinator answered the question slice #${record.issue} was blocked on:`,
          `Question: ${blocker.blockedQuestion}`,
          `Answer: ${answer}`,
          `Resume work in the existing worktree and branch. Follow the current /build #${record.issue} workflow; if a PR already exists, run the normal verification, review and ship flow, then restart its prmon_watch. Do not create a replacement worktree or PR. A pending user question form, if any, was cancelled — never present one; route further questions through slice_block.`,
        ].join("\n\n")
        try {
          await ctx.session.interrupt({ sessionID, resume: false })
        } catch (error: any) {
          console.error(`[oc-worktree] interrupt before answer failed for slice #${record.issue}:`, error?.message ?? error)
        }
        // The worker may have recorded a newer blocker while it was being
        // interrupted: never deliver the old answer over it.
        const latest = readSlice<SliceRecord>(canonical, record.issue)
        if (!latest || latest.state !== state || latest.blockedRevision) {
          return { ok: false, why: `slice #${record.issue} changed state while the answer was being delivered${latest?.blockedReason ? ` (new blocker: ${latest.blockedReason})` : ""}; the answer was not delivered` }
        }
      } else if (answer) {
        text = `The blocker for slice #${record.issue} has been resolved or replanned.\n\nCoordinator note: ${answer}\n\nResume work in the existing worktree and branch. Follow the current /build #${record.issue} workflow; if a PR already exists, run the normal verification, review and ship flow, then restart its prmon_watch. Do not create a replacement worktree or PR.`
      } else {
        text = `The blocker for slice #${record.issue} has been resolved or replanned. Resume work in the existing worktree and branch. Follow the current /build #${record.issue} workflow; if a PR already exists, run the normal verification, review and ship flow, then restart its prmon_watch. Do not create a replacement worktree or PR.`
      }
      try {
        await ctx.session.prompt({ sessionID, text, delivery: "queue" })
      } catch (error: any) {
        // The worker never heard: put the blocker back as it was, unless a
        // newer blocker (or any other move) has landed since.
        await setSliceState(record, "blocked", false, blocker, undefined, (latest) => latest.state === state && !latest.blockedRevision)
        return { ok: false, why: `could not wake the worker for slice #${record.issue}: ${error?.message ?? error}` }
      }
      return { ok: true }
    }

    const notifyCoordinator = async (record: SliceRecord, text: string) => {
      if (!record.coordinatorSessionID) return false
      await ctx.session.prompt({ sessionID: record.coordinatorSessionID, text: `${text}\n\n${STATUS_ONLY}`, delivery: "queue" })
      return true
    }

    /**
     * A slice worktree session never waits on the human. OpenCode's static
     * config cannot express this: the same build agent coordinates in the main
     * checkout, so the question tool is denied on the worker session itself —
     * session rules are evaluated after the agent's rules and are inherited by
     * child sessions. Workers ask through slice_block and are answered through
     * slice_resume instead. Idempotent, so it doubles as the legacy backfill.
     */
    const denyWorkerQuestions = async (sessionID: string): Promise<boolean> => {
      try {
        await ctx.session.update({
          sessionID,
          permissions: [{ action: "question", resource: "*", effect: "deny" }],
        })
        return true
      } catch (error: any) {
        console.error(`[oc-worktree] could not deny question on worker session ${sessionID}:`, error?.message ?? error)
        return false
      }
    }

    const issueInfo = (repoDir: string, issue: number): IssueInfo | { error: string } => {
      const res = gh(repoDir, `issue view ${issue} --json number,title,labels,state,body`)
      if (res.code !== 0) return { error: `gh issue view ${issue} failed: ${res.out.trim().slice(0, 200)}` }
      const raw = JSON.parse(res.out) as any
      return {
        number: raw.number,
        title: raw.title ?? "",
        labels: (raw.labels ?? []).map((l: any) => (typeof l === "string" ? l : l.name)),
        state: raw.state ?? "OPEN",
        body: raw.body ?? "",
      }
    }

    const ensureLabel = (repoDir: string, label: string) => {
      gh(repoDir, `label view ${JSON.stringify(label)}`)
      if (gh(repoDir, `label view ${JSON.stringify(label)}`).code !== 0) {
        gh(repoDir, `label create ${JSON.stringify(label)} --force`)
      }
    }

    const writeSliceRecordFile = (worktree: string, record: SliceRecord) => {
      const gitDir = gitIn(worktree, "rev-parse --git-dir").out.trim()
      if (!gitDir) throw new Error(`cannot resolve the git dir of ${worktree}`)
      const dir = gitDir.startsWith("/") ? gitDir : join(worktree, gitDir)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, "oc-slice.json"), JSON.stringify(record, null, 2))
    }

    const activeSlices = async (): Promise<SliceRecord[]> => listSlices<SliceRecord>(canonical)

    /**
     * Tear down the sandbox before a worktree is removed. This deliberately uses
     * the same backend-aware path as sandbox_down: a raw `docker compose down`
     * misses sysbox boxes (they live behind the sidecar), and skipping when
     * compose.yml is gone orphans every container. A failure is thrown so the
     * caller keeps the worktree and can retry, instead of losing the handle.
     */
    /**
     * Stop the worker before its sandbox goes: an idle worker that is woken
     * (late feedback, a queued prompt) would otherwise re-create the sandbox
     * through sandbox_* while the coordinator is removing it. Best effort.
     */
    const stopWorker = async (record: SliceRecord, callerSessionID?: string): Promise<void> => {
      // Never interrupt the session running this tool call.
      if (!record.sessionID || record.sessionID === callerSessionID) return
      try {
        await ctx.session.interrupt({ sessionID: record.sessionID, resume: false })
      } catch (error: any) {
        console.error(`[oc-worktree] could not interrupt worker ${record.sessionID} of slice #${record.issue}:`, error?.message ?? error)
      }
    }

    /**
     * Delete the worker session once its worktree is gone. The slice issue and
     * PR hold the history, so the transcript is not kept: archiving left every
     * finished worker in clients that list archived sessions. Only called after
     * the worktree has been removed, never for the session running this call.
     * Best effort — a failure never undoes a finished cleanup; it is reported.
     */
    const removeWorker = async (record: SliceRecord, callerSessionID?: string): Promise<string> => {
      if (existsSync(record.directory)) {
        return record.sessionID ? `worker session ${record.sessionID} kept (its worktree still exists)` : "no worker session recorded"
      }
      // The worker, any follow-up sessions the slice tick created, and any
      // other session opened in that worktree (ADR 0021). Only ids recorded for
      // this slice or located in its own worktree directory are touched.
      const ids = new Set<string>([record.sessionID, ...(record.extraSessions ?? [])].filter((id): id is string => Boolean(id)))
      try {
        const dir = record.directory.replace(/\/+$/, "")
        for (const s of await listAllSessions()) if (dir && sessionDirectory(s) === dir && !s.parentID) ids.add(s.id)
      } catch { }
      if (!ids.size) return "no worker session recorded"
      const results: string[] = []
      for (const id of ids) {
        if (id === callerSessionID) {
          results.push(`worker session ${id} kept (it ran this finish)`)
          continue
        }
        try {
          await ctx.session.remove({ sessionID: id as any })
          results.push(`worker session ${id} deleted`)
        } catch (error: any) {
          // Already gone counts as done; a retry of a half-finished cleanup lands here.
          if (error?.status === 404 || /not.?found/i.test(String(error?.message ?? ""))) {
            results.push(`worker session ${id} already gone`)
            continue
          }
          console.error(`[oc-worktree] could not delete session ${id} of slice #${record.issue}:`, error?.message ?? error)
          results.push(`worker session ${id} could NOT be deleted (${error?.message ?? error}) — delete it by hand`)
        }
      }
      return results.join(", ")
    }

    /**
     * Delete the merged slice branch on origin when GitHub did not auto-delete
     * it, but only while it still points at the head that was merged: a push
     * made after the merge is kept. The delete is conditional on that exact
     * tip, so a push racing it is kept too. `retry` when origin could not be
     * read or the delete failed.
     */
    const removeRemoteBranch = (branch: string, mergedHead: string | undefined): { note: string; retry: boolean } => {
      if (!/^slice\/\d+-/.test(branch)) return { note: `remote branch ${branch} kept (not a slice branch)`, retry: false }
      const remote = gitIn(canonical, `ls-remote --heads origin ${JSON.stringify(`refs/heads/${branch}`)}`)
      if (remote.code !== 0) return { note: `remote branch ${branch} not checked (${remote.out.trim().slice(0, 120)}); retried`, retry: true }
      const tip = remote.out.trim().split(/\s+/)[0]
      if (!tip) return { note: `remote branch ${branch} already deleted`, retry: false }
      if (!mergedHead || !/^[0-9a-f]{40,64}$/i.test(tip) || tip.toLowerCase() !== mergedHead.toLowerCase()) {
        return { note: `remote branch ${branch} kept: its tip ${tip.slice(0, 8)} is not the merged head${mergedHead ? ` ${mergedHead.slice(0, 8)}` : ""} (pushed after the merge?)`, retry: false }
      }
      const del = gitIn(canonical, `push --force-with-lease=${JSON.stringify(`refs/heads/${branch}:${tip}`)} origin ${JSON.stringify(`:refs/heads/${branch}`)}`)
      return del.code === 0
        ? { note: `remote branch ${branch} deleted`, retry: false }
        : { note: `remote branch ${branch} could NOT be deleted (${del.out.trim().slice(0, 120)}); retried`, retry: true }
    }

    /**
     * A slice delivered without its own PR being merged: its issue is closed
     * (another PR delivered it) and nothing on its branch, local or pushed, is
     * missing from origin/main. Such a slice is finished without asking; only
     * commits that are not on main (work that could be lost) stop it.
     */
    const deliveredElsewhere = (record: SliceRecord): { delivered: true; remoteTip?: string } | { delivered: false; why: string; ahead?: number; error?: boolean } => {
      const issue = gh(canonical, `issue view ${record.issue} --json state -q .state`)
      if (issue.code !== 0) return { delivered: false, why: `issue #${record.issue} could not be read`, error: true }
      if (issue.out.trim().toUpperCase() !== "CLOSED") return { delivered: false, why: `issue #${record.issue} is still open` }
      if (gitIn(canonical, "fetch --quiet origin main").code !== 0) return { delivered: false, why: "origin/main could not be fetched", error: true }
      const refs: string[] = []
      const remote = gitIn(canonical, `ls-remote --heads origin ${JSON.stringify(`refs/heads/${record.branch}`)}`)
      if (remote.code !== 0) return { delivered: false, why: `remote branch ${record.branch} could not be checked`, error: true }
      const remoteTip = remote.out.trim().split(/\s+/)[0] || undefined
      if (remoteTip) {
        if (gitIn(canonical, `fetch --quiet origin ${JSON.stringify(`refs/heads/${record.branch}`)}`).code !== 0) {
          return { delivered: false, why: `remote branch ${record.branch} could not be fetched`, error: true }
        }
        refs.push(remoteTip)
      }
      if (existsSync(record.directory)) {
        const head = gitIn(record.directory, "rev-parse HEAD")
        if (head.code !== 0) return { delivered: false, why: `the worktree HEAD could not be read`, error: true }
        refs.push(head.out.trim())
      } else if (gitIn(canonical, `rev-parse --verify --quiet ${JSON.stringify(`refs/heads/${record.branch}`)}`).code === 0) {
        refs.push(`refs/heads/${record.branch}`)
      }
      let ahead = 0
      for (const ref of refs) {
        const count = gitIn(canonical, `rev-list --count ${JSON.stringify(`origin/main..${ref}`)}`)
        if (count.code !== 0) return { delivered: false, why: `commits on ${record.branch} could not be compared with main`, error: true }
        ahead = Math.max(ahead, Number(count.out.trim()) || 0)
      }
      if (ahead > 0) return { delivered: false, why: `issue #${record.issue} is closed but ${record.branch} has ${ahead} commit(s) that are not on main`, ahead }
      return { delivered: true, remoteTip }
    }

    const teardownSandbox = async (record: SliceRecord): Promise<{ skipped?: string }> => {
      const sliceKey = String(record.issue)
      const mirrored = readSandboxRecord(canonical, sliceKey)
      const sidecar = sidecarFromEnv()
      const explicit = explicitTeardownBackend()
      const state = mirrored
        ? { id: mirrored.id, backend: mirrored.backend }
        : explicit
          ? { id: sandboxId(sliceKey, record.directory), backend: explicit }
          : (() => {
            // No mirrored record and no explicit backend: a sandbox created before
            // records were mirrored. Never infer sysbox from sidecar credentials —
            // `auto` can create a docker sandbox while those credentials are still
            // set, and a sidecar 404 would then hide its containers. The previous
            // finish tore down the legacy docker project only when compose.yml
            // existed; keep that, since `compose down` is a no-op without a project.
            if (!existsSync(join(record.directory, "compose.yml"))) return undefined
            return { id: sandboxId(sliceKey, record.directory), backend: "docker" as const }
          })()
      if (!state) return {}
      // An unrecorded, unconfigured sandbox is only a guess. Without a Docker
      // daemon there is nothing to check it against and sandbox_down has no
      // record to act on, so refusing would block this finish for good.
      if (!mirrored && !explicit && !localDockerReachable()) {
        const skipped = `no sandbox was recorded and Docker is unreachable, so any older containers for ${state.id} were not checked`
        console.error(`[oc-worktree] ${skipped}`)
        return { skipped }
      }

      const outcome = await destroySandbox(state, {
        cwd: existsSync(record.directory) ? record.directory : canonical,
        composeFile: "compose.yml",
        sidecar,
      })
      if (!outcome.ok) throw new Error(outcome.detail)
      removeSandboxRecord(canonical, sliceKey)
      // The worktree may be kept (dirty/unpushed refusal): tell oc-sandbox its
      // warm state for this slice is gone, so the next run starts cold.
      if (existsSync(record.directory)) markSandboxTornDown(canonical, sliceKey, state.id)
      return {}
    }

    // ---- /cleanup: report first, act only on apply ----

    /** slice_finish's execute, set when the tool is registered below. */
    let finishSlice: ((input: { issue: number }, context: any) => Promise<{ content: string }>) | undefined
    /** slice_start's execute, set when the tool is registered below. */
    let startSlice: ((input: { issue: number }, context: any) => Promise<{ content: string }>) | undefined

    /** The central Build session the slice tick reports to (ADR 0021). */
    const rememberCoordinator = (sessionID: string) => {
      if (readAutopilot(canonical).coordinatorSessionID === sessionID) return
      try {
        updateAutopilot(canonical, (state) => ({ ...state, coordinatorSessionID: sessionID }))
      } catch (error: any) {
        console.error(`[oc-worktree] could not record the coordinator session: ${error?.message ?? error}`)
      }
    }

    const prState = (cwd: string, branch: string): string => {
      const pr = gh(cwd, `pr view ${JSON.stringify(branch)} --json state -q .state`)
      return pr.code === 0 ? pr.out.trim().toUpperCase() : ""
    }

    /** A worktree with no slice record: FINISHABLE only when merged, clean and pushed. */
    const classifyWorktree = (wt: string): { finishable: boolean; branch: string; reason: string } => {
      const branch = gitIn(wt, "rev-parse --abbrev-ref HEAD").out.trim()
      if (!branch || branch === "HEAD") return { finishable: false, branch, reason: "detached or unreadable" }
      const status = gitIn(wt, "status --porcelain")
      if (status.code !== 0) return { finishable: false, branch, reason: "git status failed" }
      const dirty = status.out.split("\n").filter(Boolean).length
      if (dirty) return { finishable: false, branch, reason: `${dirty} uncommitted change(s)` }
      const remote = gitIn(wt, `ls-remote origin ${JSON.stringify(`refs/heads/${branch}`)}`)
      const tip = remote.code === 0 ? remote.out.trim().split(/\s+/)[0] : ""
      if (tip) {
        const ahead = gitIn(wt, `rev-list --count ${tip}..HEAD`)
        if (ahead.code !== 0 || ahead.out.trim() !== "0") {
          return { finishable: false, branch, reason: ahead.code === 0 ? `${ahead.out.trim()} unpushed commit(s)` : "unpushed state unknown" }
        }
      } else if (!gitIn(wt, "branch -r --contains HEAD").out.trim()) {
        return { finishable: false, branch, reason: "commits not on any remote branch" }
      }
      const state = prState(wt, branch)
      if (state !== "MERGED") return { finishable: false, branch, reason: state ? `PR ${state.toLowerCase()}` : "no PR found" }
      return { finishable: true, branch, reason: "PR merged, clean and pushed" }
    }

    const listAllSessions = async (): Promise<CleanupSession[]> => {
      const seen = new Map<string, CleanupSession>()
      for (const archived of [undefined, false, true]) {
        let cursor: any = undefined
        for (let page = 0; page < 1000; page++) {
          const res: any = await (ctx.session as any).list({ limit: 1000, ...(archived === undefined ? {} : { archived }), ...(cursor ? { cursor } : {}) })
          for (const s of res?.data ?? []) if (s?.id && !seen.has(s.id)) seen.set(s.id, s)
          cursor = res?.cursor?.next
          if (!cursor) break
        }
      }
      return [...seen.values()]
    }

    const protectedSessions = async (callerSessionID?: string): Promise<Set<string>> => {
      const ids = new Set<string>()
      try {
        const active: any = await (ctx.session as any).active?.()
        for (const id of Object.keys(active ?? {})) ids.add(id)
      } catch { }
      // The caller and its parents (the coordinator running /cleanup).
      let cur = callerSessionID
      for (let i = 0; cur && i < 20; i++) {
        ids.add(cur)
        try {
          cur = ((await ctx.session.get({ sessionID: cur as any })) as any)?.parentID ?? undefined
        } catch {
          cur = undefined
        }
      }
      for (const s of listSlices<SliceRecord>(canonical)) {
        if (s.sessionID) ids.add(s.sessionID)
        if (s.coordinatorSessionID) ids.add(s.coordinatorSessionID)
        for (const extra of s.extraSessions ?? []) ids.add(extra)
      }
      // The session the slice tick reports to (ADR 0021).
      const coordinator = readAutopilot(canonical).coordinatorSessionID
      if (coordinator) ids.add(coordinator)
      return ids
    }

    const runCleanup = async (apply: boolean, olderThanDays: number, callerSessionID?: string): Promise<string> => {
      const out: string[] = [apply ? "slice_cleanup APPLY" : "slice_cleanup REPORT (nothing changed yet)"]
      const sidecar = sidecarFromEnv(process.env, ctx.options as Record<string, string | undefined>)

      // 1. Slices with a record: merged ones go through slice_finish.
      const slices = listSlices<SliceRecord>(canonical)
      const sliceDirs = new Set(slices.map((s) => s.directory).filter(Boolean))
      out.push("", `Slices (${slices.length}):`)
      for (const s of slices) {
        const merged = s.cleanupComplete || prState(s.directory && existsSync(s.directory) ? s.directory : canonical, s.branch) === "MERGED"
        if (!merged) {
          out.push(`  #${s.issue} ${s.branch}: keep (${s.state}, PR not merged)`)
        } else if (apply) {
          const r = await finishSlice!({ issue: s.issue }, { sessionID: callerSessionID })
          out.push(`  #${s.issue}: ${r.content}`)
        } else {
          out.push(`  #${s.issue} ${s.branch}: FINISH (PR merged) — removes its worktree, sandbox and session`)
        }
      }

      // 2. Worktrees with no slice record (left from before, or an interrupted finish).
      const loose = listWorktrees(canonical).filter((w) => w.type === "worktree" && !sliceDirs.has(w.directory))
      out.push("", `Other worktrees (${loose.length}):`)
      for (const w of loose) {
        const c = classifyWorktree(w.directory)
        if (!c.finishable) {
          out.push(`  ${w.directory} (${c.branch || "?"}): keep — ${c.reason}`)
          continue
        }
        if (!apply) {
          out.push(`  ${w.directory} (${c.branch}): REMOVE — ${c.reason}`)
          continue
        }
        const guard = removalGuard(worktreeRoot, w.directory)
        if (!guard.ok) {
          out.push(`  ${w.directory}: skipped — ${guard.refused}`)
          continue
        }
        let torn = true
        for (const { sliceKey, record } of listSandboxRecords(canonical).filter((r) => r.record.worktree === w.directory)) {
          const outcome = await destroySandbox(record, { cwd: w.directory, composeFile: "compose.yml", sidecar })
          if (!outcome.ok) {
            out.push(`  ${w.directory}: kept — sandbox ${record.id} teardown failed: ${outcome.detail}`)
            torn = false
            break
          }
          removeSandboxRecord(canonical, sliceKey)
        }
        if (!torn) continue
        try {
          await ctx.worktree.remove({ projectID, directory: w.directory, force: false })
          gitIn(canonical, `branch -d ${JSON.stringify(c.branch)}`)
          out.push(`  ${w.directory} (${c.branch}): removed`)
        } catch (error: any) {
          out.push(`  ${w.directory}: removal failed — ${error?.message ?? error}`)
        }
      }

      // 3. Sandboxes whose worktree is gone: recorded ones, then unrecorded
      //    s<N>-<hash> Compose projects on the Docker host.
      const recorded = listSandboxRecords(canonical).filter((r) => !existsSync(r.record.worktree))
      const recordedIDs = new Set(listSandboxRecords(canonical).map((r) => r.record.id))
      let unrecorded: { id: string; worktree: string; status: string }[] = []
      if (localDockerReachable()) {
        const ls = await runLocalArgv(["docker", "compose", "ls", "--all", "--format", "json"], canonical, 60_000)
        if (ls.exitCode === 0) {
          try {
            unrecorded = orphanSandboxes(JSON.parse(ls.output.trim() || "[]") as ComposeProject[]).filter((o) => !recordedIDs.has(o.id))
          } catch { }
        }
      }
      out.push("", `Sandboxes with no worktree (${recorded.length + unrecorded.length}):`)
      for (const { sliceKey, record } of recorded) {
        if (!apply) {
          out.push(`  ${record.id}: REMOVE (worktree ${record.worktree} is gone)`)
          continue
        }
        const outcome = await destroySandbox(record, { cwd: canonical, composeFile: "compose.yml", sidecar })
        if (outcome.ok) removeSandboxRecord(canonical, sliceKey)
        out.push(`  ${record.id}: ${outcome.ok ? "removed" : "FAILED"} — ${outcome.detail}`)
      }
      for (const o of unrecorded) {
        if (!apply) {
          out.push(`  ${o.id} [${o.status}]: REMOVE (worktree ${o.worktree} is gone)`)
          continue
        }
        const outcome = await destroySandbox({ id: o.id, backend: "docker" }, { cwd: canonical, composeFile: "compose.yml" })
        out.push(`  ${o.id}: ${outcome.ok ? "removed" : "FAILED"} — ${outcome.detail}`)
      }

      // 4. Sessions, server-wide, re-read after the steps above.
      let sessions: CleanupSession[]
      try {
        sessions = await listAllSessions()
      } catch (error: any) {
        out.push("", `Sessions: could not list sessions (${error?.message ?? error}); nothing deleted`)
        return out.join("\n")
      }
      const plan = planSessionPrune(sessions, {
        now: Date.now(),
        olderThanMs: olderThanDays * 86_400_000,
        protectedIDs: await protectedSessions(callerSessionID),
      })
      const subs = plan.delete.reduce((n, d) => n + d.children.length, 0)
      const k = plan.kept
      out.push(
        "",
        `Sessions: ${plan.delete.length} to delete (+${subs} sub-sessions) of ${sessions.length}; ` +
        `kept ${k.inWorktree} in live worktrees, ${k.recent} recent, ${k.newest} newest-per-checkout, ${k.protected} running or in use`,
        ...summariseDeletions(plan.delete),
      )
      if (apply) {
        let deleted = 0
        const failed: string[] = []
        for (const d of plan.delete) {
          try {
            for (const child of d.children) {
              try {
                await ctx.session.remove({ sessionID: child as any })
              } catch (error: any) {
                if (!(error?.status === 404 || /not.?found/i.test(String(error?.message ?? "")))) throw error
              }
            }
            await ctx.session.remove({ sessionID: d.id as any })
            deleted++
          } catch (error: any) {
            if (error?.status === 404 || /not.?found/i.test(String(error?.message ?? ""))) deleted++
            else failed.push(`${d.id} (${error?.message ?? error})`)
          }
        }
        out.push(`  deleted ${deleted} session(s)${failed.length ? `; FAILED: ${failed.join(", ")}` : ""}`)
      } else if (plan.delete.length || slices.length || loose.length || recorded.length || unrecorded.length) {
        out.push("", `Ask the user to confirm, then call slice_cleanup with apply: true${olderThanDays !== 7 ? ` and olderThanDays: ${olderThanDays}` : ""}.`)
      }
      return out.join("\n")
    }

    await ctx.tool.transform((editor: any) => {
      editor.namespace({ name: "slice", description: "Slice worktrees and sessions (blueprint §7.1)" })

      const tool = (
        name: string,
        description: string,
        properties: Record<string, unknown>,
        execute: (input: any, context: any) => Promise<{ content: string }>,
      ) => {
        editor.add({
          name,
          description,
          input: { type: "object", properties, additionalProperties: false },
          options: { namespace: "slice", codemode: true },
          execute,
        })
        return execute
      }

      startSlice = tool(
        "start",
        "Start a slice: create its worktree off origin/main (branch slice/<N>-<slug>), copy .env files, save the slice record, open its session already running /build #N, and set status:in-progress. Refuses open blockers or when all parallel slots are taken.",
        { issue: { type: "number", description: "the slice issue number" } },
        async (input: { issue: number }, context) => {
          const dir = await sessionDir(context.sessionID)
          if (dir !== canonical) {
            return { content: `BLOCKED: run /build from the main checkout (${canonical}), not from ${dir}` }
          }
          if (context?.sessionID) rememberCoordinator(context.sessionID)
          const existing = readSlice<SliceRecord>(canonical, input.issue)
          if (existing?.sessionID) {
            if (existing.dispatchPending) {
              // A previous start created this session but the question deny
              // failed, so /build was never dispatched. Reuse that session
              // instead of creating a replacement worker.
              if (!await denyWorkerQuestions(existing.sessionID)) {
                return { content: `BLOCKED: slice #${existing.issue} has worker session ${existing.sessionID} with the question deny still not installed. Retry slice_start after fixing the OpenCode server; the session is reused, not replaced.` }
              }
              try {
                await ctx.session.command({ sessionID: existing.sessionID, name: "build", text: `#${existing.issue}` })
              } catch (error: any) {
                return { content: `BLOCKED: could not dispatch /build to the pending worker session for slice #${existing.issue}: ${error?.message ?? error}. Retry slice_start.` }
              }
              updateSlice<SliceRecord>(canonical, input.issue, (current) => {
                if (!current || current.sessionID !== existing.sessionID) return current
                current.dispatchPending = undefined
                return current
              })
              ensureLabel(canonical, "status:in-progress")
              await setSliceState(existing, "building")
              return { content: `recovered worker session ${existing.sessionID} for slice #${existing.issue}: question deny installed and /build dispatched` }
            }
            return { content: `slice #${input.issue} is already active (${existing.state}) in ${existing.directory}; use slice_message or slice_resume for its worker, or slice_status for its PR` }
          }
          if (existing) {
            const token = randomUUID()
            const claimed = updateSlice<SliceRecord>(canonical, input.issue, (current) => {
              if (!current) return undefined
              if (current.sessionID) return current
              if (current.sessionStarting) {
                // Recover a start claim whose owner process died before it could
                // attach a worker; a live owner still wins.
                if (current.sessionStartingPID === process.pid || processIsAlive(current.sessionStartingPID)) return current
                current.sessionStarting = undefined
                current.sessionStartingPID = undefined
              }
              current.sessionStarting = token
              current.sessionStartingPID = process.pid
              return current
            })
            if (!claimed) return { content: `BLOCKED: slice #${input.issue} record disappeared during session recovery` }
            if (claimed.sessionID) {
              return { content: `slice #${input.issue} is already active (${claimed.state}) in ${claimed.directory}; use slice_message or slice_resume` }
            }
            if (claimed.sessionStarting !== token) {
              return { content: `BLOCKED: worker recovery for slice #${input.issue} is already in progress` }
            }
            let directory = claimed.directory
            if (!directory) {
              // The previous start died before persisting its directory. Find the
              // worktree already created for this branch, or create it now, and
              // persist the directory before attaching a worker.
              const match = listWorktrees(canonical)
                .filter((w) => w.type === "worktree")
                .find((w) => gitIn(w.directory, "rev-parse --abbrev-ref HEAD").out.trim() === claimed.branch)
              try {
                if (match) directory = match.directory
                else {
                  const created: any = await ctx.worktree.create({
                    projectID,
                    name: `slice-${claimed.issue}-${slugify(claimed.title ?? `slice ${claimed.issue}`)}`,
                    branch: claimed.branch,
                  })
                  directory = created.directory
                }
              } catch (error: any) {
                updateSlice<SliceRecord>(canonical, input.issue, (current) => {
                  if (current?.sessionStarting === token) {
                    current.sessionStarting = undefined
                    current.sessionStartingPID = undefined
                  }
                  return current
                })
                return { content: `BLOCKED: slice #${input.issue} startup is incomplete and its worktree could not be recovered: ${error?.message ?? error}` }
              }
              updateSlice<SliceRecord>(canonical, input.issue, (current) => {
                if (!current) return current
                current.directory = directory
                return current
              })
              claimed.directory = directory
            }
            try {
              const session: any = await ctx.session.create({
                title: `#${input.issue} ${claimed.title ?? "slice"}`,
                location: { directory },
              })
              const sessionID = session.id ?? session.sessionID
              if (!sessionID) throw new Error("session create returned no session ID")
              if (!await denyWorkerQuestions(sessionID)) {
                // Fail closed: without the deny the worker could wait on the
                // human, so /build is not dispatched. The session is kept on
                // the record for reuse by the next slice_start.
                const pending = updateSlice<SliceRecord>(canonical, input.issue, (current) => {
                  if (!current) return undefined
                  current.sessionID = sessionID
                  current.dispatchPending = true
                  if (current.sessionStarting === token) {
                    current.sessionStarting = undefined
                    current.sessionStartingPID = undefined
                  }
                  return current
                })
                if (pending && existsSync(pending.directory)) writeSliceRecordFile(pending.directory, pending)
                return { content: `BLOCKED: worker session ${sessionID} for slice #${input.issue} was created but the question deny could not be installed, so /build was not dispatched. Retry slice_start; it reuses this session instead of creating a replacement.` }
              }
              await ctx.session.command({ sessionID, name: "build", text: `#${input.issue}` })
              const saved = updateSlice<SliceRecord>(canonical, input.issue, (current) => {
                if (!current) return undefined
                current.sessionID = sessionID
                current.sessionStarting = undefined
                current.sessionStartingPID = undefined
                return current
              })
              if (saved && existsSync(saved.directory)) writeSliceRecordFile(saved.directory, saved)
              // Attaching a worker is not the same as resuming work. Derive the
              // label from the state observed in the attachment transaction so a
              // BLOCKED slice stays BLOCKED. If another transition already queued a
              // label, leave it to slice_status instead of replacing it.
              const effective = saved ?? claimed
              if (!effective.pendingLabel) {
                const label = issueStatus(effective.state)
                ensureLabel(canonical, `status:${label}`)
                const removals = statusRemovals(label, effective)
                const labelUpdate = gh(canonical, `issue edit ${input.issue} --add-label status:${label}${removals}`)
                updateSlice<SliceRecord>(canonical, input.issue, (current) => {
                  if (!current) return current
                  if (labelUpdate.code !== 0) current.pendingLabel = label
                  else current.overlays = overlaysAfter(current.overlays, statusRemovalLabels(label, effective))
                  return current
                })
              }
              return { content: `recovered worker session ${sessionID} for existing slice #${input.issue} in ${effective.directory}` }
            } catch (error: any) {
              updateSlice<SliceRecord>(canonical, input.issue, (current) => {
                if (current?.sessionStarting === token) {
                  current.sessionStarting = undefined
                  current.sessionStartingPID = undefined
                }
                return current
              })
              return { content: `BLOCKED: slice #${input.issue} exists without a worker session and the recovery session could not start: ${error?.message ?? error}` }
            }
          }
          const info = issueInfo(canonical, input.issue)
          if ("error" in info) return { content: `BLOCKED: ${info.error}` }
          if (String(info.state).toUpperCase() === "CLOSED") {
            return { content: `BLOCKED: issue #${input.issue} is closed` }
          }
          // The tick's own rule, so a slice it picks is never refused here: a
          // PR named here is read as the ticket that owns it (ADR 0040).
          const blockers = parseBlockers(info.body)
          if (blockers.length) {
            const slug = repoSlug()
            if (!slug) return { content: "BLOCKED: could not read this checkout's GitHub repository" }
            const deps = tickDeps(slug)
            for (const blocker of blockers) {
              const state = deps.itemState(blocker)
              const tickets = deps.blockerPR?.(blocker)
              const name = tickets?.length ? `${tickets.map((t) => `#${t}`).join(", ")}, the ticket behind PR #${blocker}` : `#${blocker}`
              if (!blockerDone(state)) return { content: `BLOCKED: issue #${input.issue} is blocked by ${name} (${state ?? "state could not be read"})` }
            }
          }
          // The slice tick counts slots from the PR itself (ADR 0021), counts
          // again before each start, and calls in with fromTick. A direct call
          // uses the same rule from the record: a slice holds its slot until
          // sandbox_gate passed on the PR head the last tick saw.
          const active = context?.fromTick ? [] : (await activeSlices()).filter((s) =>
            holdsSlotFromRecord(s, readGatePassed(canonical, String(s.issue)), (passed, head) => gatePassedOn(s, passed, head)))
          if (active.length >= maxParallel) {
            return {
              content: `BLOCKED: all ${maxParallel} parallel slots are taken (${active.map((s) => `#${s.issue}`).join(", ")}) — this slice waits for a slot`,
            }
          }

          const slug = slugify(info.title)
          const branch = `slice/${input.issue}-${slug}`
          const name = `slice-${input.issue}-${slug}`
          const epic = Number(info.body.match(/part of[^#\n]*#(\d+)/i)?.[1] ?? 0) || undefined
          const startupToken = randomUUID()
          const startupRecord: SliceRecord = {
            issue: input.issue,
            title: info.title,
            labels: info.labels,
            epic,
            branch,
            directory: "",
            coordinatorSessionID: context?.sessionID ?? readAutopilot(canonical).coordinatorSessionID ?? undefined,
            state: "building",
            sessionStarting: startupToken,
            sessionStartingPID: process.pid,
            createdAt: Date.now(),
          }
          // Claim startup before creating a worktree so a concurrent slice_start
          // cannot publish a second record and start a second worker.
          let claimedStart = false
          updateSlice<SliceRecord>(canonical, input.issue, (current) => {
            if (current) return current
            claimedStart = true
            return startupRecord
          })
          if (!claimedStart) {
            return { content: `BLOCKED: slice #${input.issue} was started by another call; use slice_status to inspect it` }
          }

          let directory: string
          try {
            const created: any = await ctx.worktree.create({ projectID, name, branch })
            directory = created.directory
          } catch (error: any) {
            removeSlice(canonical, input.issue)
            const cls = classifyWorktreeError(error)
            return { content: `BLOCKED: worktree creation failed — ${error?.message ?? error} (${cls.hint})` }
          }

          // .env copies for convenience: file names only, never values; tests never depend on them (§9.2)
          const copied: string[] = []
          for (const file of envFilesToCopy(canonical)) {
            try {
              copyFileSync(join(canonical, file), join(directory, file))
              copied.push(file)
            } catch { }
          }

          const record: SliceRecord = startupRecord
          record.directory = directory
          const published = updateSlice<SliceRecord>(canonical, input.issue, (current) => {
            if (!current) return undefined
            current.directory = directory
            return current
          })
          if (!published) {
            return { content: `BLOCKED: slice #${input.issue} record disappeared after worktree creation` }
          }
          try {
            writeSliceRecordFile(directory, record)
          } catch (error: any) {
            // Keep the worktree and its persisted directory so a retry can finish
            // publication and attach a worker; release the startup claim.
            updateSlice<SliceRecord>(canonical, input.issue, (current) => {
              if (!current) return undefined
              if (current.sessionStarting === startupToken) {
                current.sessionStarting = undefined
                current.sessionStartingPID = undefined
              }
              return current
            })
            return { content: `BLOCKED: worktree ${directory} was created on ${branch} but its slice record could not be written: ${error?.message ?? error}. Retry slice_start to finish publication.` }
          }

          let sessionID: string | undefined
          try {
            const session: any = await ctx.session.create({
              title: `#${input.issue} ${info.title}`,
              location: { directory },
            })
            sessionID = session.id ?? session.sessionID
            if (!sessionID) throw new Error("session create returned no session ID")
            if (!await denyWorkerQuestions(sessionID)) {
              // Fail closed: without the deny the worker could wait on the
              // human, so /build is not dispatched. The session is kept on
              // the record for reuse by the next slice_start.
              const pending = updateSlice<SliceRecord>(canonical, input.issue, (current) => {
                if (!current) return undefined
                current.sessionID = sessionID
                current.dispatchPending = true
                if (current.sessionStarting === startupToken) {
                  current.sessionStarting = undefined
                  current.sessionStartingPID = undefined
                }
                return current
              })
              if (pending && existsSync(pending.directory)) writeSliceRecordFile(pending.directory, pending)
              return { content: `BLOCKED: worker session ${sessionID} for slice #${input.issue} was created but the question deny could not be installed, so /build was not dispatched. Retry slice_start; it reuses this session instead of creating a replacement.` }
            }
            await ctx.session.command({ sessionID, name: "build", text: `#${input.issue}` })
            const saved = updateSlice<SliceRecord>(canonical, input.issue, (current) => {
              if (!current) return undefined
              current.sessionID = sessionID
              current.sessionStarting = undefined
              current.sessionStartingPID = undefined
              return current
            })
            record.sessionID = sessionID
            record.sessionStarting = undefined
            record.sessionStartingPID = undefined
            if (saved && existsSync(saved.directory)) writeSliceRecordFile(saved.directory, saved)
          } catch (error: any) {
            updateSlice<SliceRecord>(canonical, input.issue, (current) => {
              if (!current) return undefined
              if (current.sessionStarting === startupToken) {
                current.sessionStarting = undefined
                current.sessionStartingPID = undefined
              }
              return current
            })
            return {
              content: `worktree ${directory} created on ${branch}, but the session could not be started: ${error?.message ?? error}. Retry slice_start for #${input.issue}; it will attach a worker session to the existing record.`,
            }
          }

          ensureLabel(canonical, "status:in-progress")
          await setSliceState(record, "building")

          return {
            content:
              `slice #${input.issue} started: branch ${branch}, worktree ${directory}, session ${sessionID}` +
              (copied.length ? ` (copied: ${copied.join(", ")})` : ""),
          }
        },
      )

      tool(
        "create",
        "Create a slice issue with the correct labels, decided in code. Reads the body's Blocked by section, checks each blocker, and applies `slice`, your other labels, and exactly one of status:blocked (any open blocker or gate) or status:ready. Any status label you pass is ignored; a body without a Blocked by section is refused. Always use this instead of gh issue create for slices.",
        {
          title: { type: "string", description: "the slice issue title" },
          body: { type: "string", description: "the filled slice template, including its Blocked by section" },
          labels: { type: "array", items: { type: "string" }, description: "other labels, e.g. area:api, risk:security, priority:high (not status:*)" },
        },
        async (input: { title: string; body: string; labels?: string[] }) => {
          if (!input.title?.trim()) return { content: "BLOCKED: a slice needs a title" }
          const slug = repoSlug()
          if (!slug) return { content: "BLOCKED: could not read this checkout's GitHub repository" }
          const deps = tickDeps(slug)
          const plan = planSliceCreate({ body: input.body, labels: input.labels, itemState: (n) => deps.itemState(n), blockerPR: (n) => deps.blockerPR?.(n) })
          if (!plan.ok) return { content: `BLOCKED: ${plan.error}` }
          // ADR 0027: a slice carries its epic's milestone (the roadmap item),
          // or its maintenance label when the epic serves no roadmap item.
          let milestone = ""
          let milestoneNote = ""
          if (plan.epic) {
            const m = gh(canonical, `issue view ${plan.epic} --json milestone,labels -q '[(.milestone.title // ""), ([.labels[].name] | join(","))] | join("\\t")'`)
            const [title = "", epicLabels = ""] = m.code === 0 ? m.out.trim().split("\t") : []
            milestone = title
            const maintenance = epicLabels.split(",").includes("maintenance")
            if (maintenance && !plan.labels.includes("maintenance")) plan.labels.push("maintenance")
            if (m.code !== 0) milestoneNote = ` Could not read epic #${plan.epic}'s milestone; set the slice's milestone to match it.`
            else if (!milestone && !maintenance) milestoneNote = ` Epic #${plan.epic} has no milestone, so neither has this slice; give the epic its roadmap item's milestone (or the maintenance label) and set the slice to match.`
          }
          for (const label of plan.labels) ensureNewLabel(label)
          const file = join(tmpdir(), `oc-slice-${randomUUID()}.md`)
          let number = 0
          try {
            writeFileSync(file, input.body)
            const res = gh(canonical, `issue create --title ${shellQuote(input.title)} --body-file ${shellQuote(file)} ${plan.labels.map((l) => `--label ${shellQuote(l)}`).join(" ")}${milestone ? ` --milestone ${shellQuote(milestone)}` : ""}`)
            number = res.code === 0 ? Number(res.out.trim().match(/\/issues\/(\d+)\s*$/)?.[1] ?? 0) : 0
          } finally {
            rmSync(file, { force: true })
          }
          if (!number) return { content: "BLOCKED: gh issue create failed; nothing was created. Retry slice_create." }
          const have = gh(canonical, `issue view ${number} --json labels -q '[.labels[].name] | join(",")'`).out.trim().split(",")
          const missing = plan.labels.filter((l) => !have.includes(l))
          if (missing.length) {
            const flags = missing.map((l) => `--add-label ${shellQuote(l)}`).join(" ")
            if (gh(canonical, `issue edit ${number} ${flags}`).code !== 0) return { content: `created #${number} but could not apply ${missing.join(", ")}; add them before moving on` }
          }
          return { content: `created #${number} with ${plan.labels.join(", ")}${milestone ? ` in milestone ${milestone}` : ""} (${plan.why}). ${plan.status === "status:blocked" ? "The slice tick will flip it to status:ready when every blocker is closed or merged." : "The slice tick will start it."}${milestoneNote}` }
        },
      )

      tool("status", "Report every active slice: issue, branch, session, state, PR. Also backfills the coordinator session on legacy records.", {}, async (_input, context) => {
        let slices = await activeSlices()
        const dir = await sessionDir(context.sessionID)
        const denyFailures: string[] = []
        if (dir === canonical && context.sessionID) rememberCoordinator(context.sessionID)
        if (dir === canonical && context.sessionID) {
          for (const record of slices) {
            // Legacy workers created before the question deny: re-assert it,
            // and surface a failed re-assert instead of hiding it.
            if (record.sessionID && !await denyWorkerQuestions(record.sessionID)) {
              denyFailures.push(`  #${record.issue}: question deny re-assert failed on its worker session; retry slice_status after fixing the OpenCode server`)
            }
            if (!record.coordinatorSessionID || record.pendingLabel) {
              const current = readSlice<SliceRecord>(canonical, record.issue)
              if (!current) continue
              let labelOk = true
              if (current.pendingLabel) {
                const label = current.pendingLabel
                const removals = statusRemovals(label, current)
                labelOk = gh(canonical, `issue edit ${current.issue} --add-label status:${label}${removals}`).code === 0
              }
              updateSlice<SliceRecord>(canonical, record.issue, (latest) => {
                if (!latest) return undefined
                if (!latest.coordinatorSessionID) latest.coordinatorSessionID = context.sessionID
                if (labelOk && current.pendingLabel) latest.overlays = overlaysAfter(latest.overlays, statusRemovalLabels(current.pendingLabel, current))
                if (labelOk && latest.pendingLabel === current.pendingLabel) latest.pendingLabel = undefined
                return latest
              })
            }
          }
          slices = await activeSlices()
        }
        if (slices.length === 0) return { content: "no active slices" }
        const lines = slices.map(
          (s) => `  #${s.issue} ${s.state} — ${s.branch} — session ${s.sessionID ?? "-"}${s.prURL ? ` — ${s.prURL}` : ""}${s.blockedReason ? ` — reason: ${s.blockedReason}${s.blockedKind === "infra" ? " (infra: resumes once CI runs again)" : ""}` : ""}${s.blockedQuestion ? ` — question: ${s.blockedQuestion}` : ""}${s.dispatchPending ? " — worker dispatch pending (question deny not installed; retry slice_start)" : ""}${s.pendingLabel ? ` — label retry pending: ${s.pendingLabel}` : ""}${s.syncPending ? " — sync pending" : ""}${s.pushPending ? " — push pending" : ""}`,
        )
        return { content: `slice_status:\n${lines.join("\n")}${denyFailures.length ? `\n${denyFailures.join("\n")}` : ""}` }
      })

      tool(
        "message",
        "Route user feedback from the main checkout to the existing slice session. The worker fixes the same worktree, branch and PR, then restarts its PR monitor.",
        {
          issue: { type: "number", description: "the slice issue number" },
          text: { type: "string", description: "User review or testing feedback" },
        },
        async (input: { issue: number; text: string }, context) => {
          let dir: string | undefined
          try {
            const session: any = context.sessionID ? await ctx.session.get({ sessionID: context.sessionID }) : undefined
            dir = session?.location?.directory
          } catch { }
          if (!dir) return { content: "BLOCKED: cannot verify the caller's session location; refusing to route feedback" }
          if (dir !== canonical) {
            return { content: `BLOCKED: route feedback from the main checkout (${canonical}), not from ${dir}` }
          }
          if (!input.text.trim()) return { content: "BLOCKED: feedback text is required" }
          const record = readSlice<SliceRecord>(canonical, input.issue)
          if (!record) return { content: `BLOCKED: no active slice record for #${input.issue}; post-merge fixes need a new slice` }
          if (!record.sessionID) return { content: `BLOCKED: slice #${input.issue} has no existing worker session` }
          if (record.state === "blocked") {
            return { content: `BLOCKED: slice #${input.issue} is already BLOCKED; use slice_resume after resolving the blocker` }
          }
          const pr = gh(canonical, `pr view ${JSON.stringify(record.branch)} --json state,url`)
          if (pr.code !== 0) return { content: `BLOCKED: could not verify the PR for slice #${input.issue}: ${pr.out.trim().slice(0, 200)}` }
          let prState: string
          try {
            const detail = JSON.parse(pr.out)
            prState = String(detail.state ?? "").toUpperCase()
            record.prURL = detail.url ?? record.prURL
          } catch {
            return { content: `BLOCKED: could not read the PR state for slice #${input.issue}` }
          }
          if (prState !== "OPEN") {
            return { content: `BLOCKED: the PR for slice #${input.issue} is ${prState || "not OPEN"}; post-merge or closed-PR fixes need a new slice` }
          }

          const text = [
            `The user reviewed slice #${input.issue} and found a problem:`,
            input.text.trim(),
            "Resume this slice in the existing worktree and PR. Reproduce the problem, add regression coverage without weakening existing tests, fix it, run sandbox_gate and redgreen_check, review the new diff, then commit and push to the same branch. Call prmon_watch for the existing PR and go idle until it is READY. Do not open a new PR. If this requires a requirements change, call slice_block with the spec gap instead of guessing.",
          ].join("\n\n")
          try {
            await ctx.session.prompt({ sessionID: record.sessionID, text, delivery: "queue" })
          } catch (error: any) {
            return { content: `BLOCKED: could not wake the worker for slice #${input.issue}: ${error?.message ?? error}` }
          }
          const resumed = await setSliceState(record, "building", false, { prURL: record.prURL })
          if (!resumed) {
            return { content: `BLOCKED: slice #${input.issue} changed state while feedback was queued (it may now be BLOCKED). The worker was woken, but the slice was not resumed; use slice_resume after resolving the blocker.` }
          }
          return { content: `feedback sent to slice #${input.issue}; the existing worker is fixing the same PR and will report READY again${record.pendingLabel ? " (GitHub label retry pending; slice_status will retry)" : ""}` }
        },
      )

      tool(
        "resume",
        "Resume a BLOCKED slice from the main checkout after the user resolves or replans it, carrying the coordinator's answer to a worker question. Wakes the existing worker in the same worktree, branch and PR. With `answer` on a building/in-review slice it also settles a worker stuck on a question form: the pending form is cancelled and the answer is delivered to the same session.",
        {
          issue: { type: "number", description: "the slice issue number" },
          answer: { type: "string", description: "the coordinator's answer or replan for the slice's question; required when the worker asked a question" },
        },
        async (input: { issue: number; answer?: string }, context) => {
          let dir: string | undefined
          try {
            const session: any = context.sessionID ? await ctx.session.get({ sessionID: context.sessionID }) : undefined
            dir = session?.location?.directory
          } catch { }
          if (!dir) return { content: "BLOCKED: cannot verify the caller's session location; refusing to resume the slice" }
          if (dir !== canonical) return { content: `BLOCKED: resume from the main checkout (${canonical}), not from ${dir}` }
          const record = readSlice<SliceRecord>(canonical, input.issue)
          if (!record) return { content: `BLOCKED: no active slice record for #${input.issue}` }
          if (!record.sessionID) return { content: `BLOCKED: slice #${input.issue} has no worker session; retry slice_start to recover it` }
          const answer = input.answer?.trim()
          const settleStuckWorker = record.state !== "blocked" && Boolean(answer) && (record.state === "building" || record.state === "in-review" || record.state === "claude-review")
          if (record.state !== "blocked" && !settleStuckWorker) {
            return { content: `slice #${input.issue} is ${record.state}, not BLOCKED; no resume needed` }
          }
          if (record.state === "blocked" && record.blockedQuestion && !answer) {
            return { content: `BLOCKED: slice #${input.issue} is blocked on the question "${record.blockedQuestion}". Call slice_resume with the coordinator's answer; a replan can be phrased as the answer.` }
          }
          const pr = gh(canonical, `pr view ${JSON.stringify(record.branch)} --json state,url`)
          if (pr.code === 0) {
            if (String(JSON.parse(pr.out || "{}").state).toUpperCase() !== "OPEN") {
              return { content: `BLOCKED: the PR for slice #${input.issue} is no longer OPEN; post-merge work needs a new slice` }
            }
          } else {
            const listed = gh(canonical, `pr list --head ${JSON.stringify(record.branch)} --state all --json number,state`)
            if (listed.code !== 0) {
              return { content: `BLOCKED: could not verify whether slice #${input.issue} has a PR (${listed.out.trim().slice(0, 200)}); the slice remains BLOCKED, retry later` }
            }
            const prs = JSON.parse(listed.out || "[]") as { number: number; state: string }[]
            const nonOpen = prs.find((entry) => String(entry.state).toUpperCase() !== "OPEN")
            if (nonOpen) {
              return { content: `BLOCKED: the PR for slice #${input.issue} is ${nonOpen.state}; post-merge work needs a new slice` }
            }
          }
          if (settleStuckWorker) {
            const text = [
              `The central Build coordinator settled slice #${input.issue} and resumed this existing worker session.`,
              answer!,
              "Continue in this existing worktree, branch, session and PR; never create a replacement. If a PR already exists, run the normal verification, review and ship flow, then restart its prmon_watch. A pending user question form, if any, was cancelled — never present one; route further questions through slice_block.",
            ].join("\n\n")
            try {
              // Cancel whatever the worker is stuck on (a pending question form)
              // so the queued answer can wake the same session.
              await ctx.session.interrupt({ sessionID: record.sessionID, resume: false })
            } catch (error: any) {
              console.error(`[oc-worktree] interrupt before settle failed for slice #${input.issue}:`, error?.message ?? error)
            }
            // The worker may have recorded a newer blocker while it was being
            // interrupted; never deliver the answer over it.
            const latest = readSlice<SliceRecord>(canonical, input.issue)
            if (!latest || latest.state !== record.state || latest.blockedRevision !== record.blockedRevision) {
              const reason = latest?.blockedReason
              return { content: `BLOCKED: slice #${input.issue} changed state while the answer was being delivered${reason ? ` (new blocker: ${reason})` : ""}; the answer was not delivered. Resolve the newer blocker and call slice_resume again.` }
            }
            try {
              await ctx.session.prompt({ sessionID: record.sessionID, text, delivery: "queue" })
            } catch (error: any) {
              return { content: `BLOCKED: could not wake the worker for slice #${input.issue}: ${error?.message ?? error}` }
            }
            return { content: `answer delivered to the existing worker of slice #${input.issue}; the slice remains ${record.state}` }
          }
          const resumed = await resumeBlocked(record, answer)
          if (!resumed.ok) return { content: `BLOCKED: ${resumed.why}` }
          return { content: `slice #${input.issue} resumed in its existing worker${record.pendingLabel ? " (GitHub label retry pending; slice_status will retry)" : ""}` }
        },
      )

      tool(
        "block",
        "Mark this slice BLOCKED from its own worktree, comment on the issue, and notify the central build session with the reason. Pass `question` to surface an actionable question the coordinator answers through slice_resume; the worker then goes idle in this same session.",
        {
          issue: { type: "number", description: "the slice issue number" },
          reason: { type: "string", description: "the actionable blocker or spec gap; with a question, the context behind it" },
          question: { type: "string", description: "an actionable question for the central coordinator — answered through slice_resume" },
          kind: { type: "string", enum: ["infra"], description: "\"infra\" only for a blocker no commit can fix that clears on its own: CI jobs that never start (0 steps, no runner assigned, billing or spending-limit annotations) or the runner being unavailable. The slice tick resumes the slice once CI runs again" },
        },
        async (input: { issue: number; reason: string; question?: string; kind?: string }, context) => {
          const dir = await sessionDir(context.sessionID)
          const record = readSlice<SliceRecord>(canonical, input.issue)
          if (!record) return { content: `BLOCKED: no slice record for #${input.issue}` }
          if (dir !== record.directory) {
            return { content: `BLOCKED: slice_block for #${input.issue} must run in its own worktree (${record.directory})` }
          }
          if (!input.reason.trim()) return { content: "BLOCKED: a reason is required" }

          const reason = input.reason.trim()
          const question = input.question?.trim() || undefined
          if (input.kind !== undefined && input.kind !== "infra") return { content: `BLOCKED: kind must be "infra" or left out, not ${JSON.stringify(input.kind)}` }
          const blockedKind = input.kind === "infra" ? ("infra" as const) : undefined
          if (!await setSliceState(record, "blocked", false, { blockedReason: reason, blockedQuestion: question, blockedRevision: randomUUID(), blockedKind, blockedAt: Date.now(), syncClaim: undefined, syncClaimPID: undefined })) {
            return { content: `BLOCKED: slice #${input.issue} no longer exists; blocker was not recorded and no notification was sent` }
          }
          const commentBody = question
            ? `BLOCKED — coordinator question: ${question}\n\nContext: ${reason}`
            : `BLOCKED: ${reason}`
          const comment = gh(canonical, `issue comment ${input.issue} --body ${shellQuote(commentBody)}`)
          const commentNote = comment.code === 0 ? "commented on its issue" : `issue comment failed (${comment.out.trim().slice(0, 200)}); the reason is retained in the slice record`
          const text = question
            ? `Slice #${input.issue} asks the central Build coordinator: ${question}\nContext: ${reason}${record.prURL ? `\nPR: ${record.prURL}` : ""}\nAnswer it with slice_resume({ issue: ${input.issue}, answer }) — a replan can be phrased as the answer. The worker stays idle in its existing session until then. Answer it yourself only when the spec, the issue or the code settles it; otherwise call slice_ask_owner so it reaches the owner's board.`
            : `Slice #${input.issue} is BLOCKED: ${reason}${record.prURL ? `\nPR: ${record.prURL}` : ""}\nIf it needs the owner, call slice_ask_owner with the context and options.`
          if (!record.coordinatorSessionID) {
            return { content: `slice #${input.issue} marked BLOCKED and ${commentNote}, but no coordinator session is recorded. Run slice_status from the central build session to backfill it; the durable slice record retains the blocker.` }
          }
          try {
            await notifyCoordinator(record, text)
          } catch (error: any) {
            console.error(`[oc-worktree] BLOCKED notify failed for slice #${input.issue}:`, error?.message ?? error)
            return { content: `slice #${input.issue} marked BLOCKED and ${commentNote}, but coordinator notification failed: ${error?.message ?? error}. The durable slice record retains the blocker.` }
          }
          return {
            content: question
              ? `slice #${input.issue} is BLOCKED pending the coordinator's answer; the question was recorded, ${commentNote}, and reported to the central build session. Go idle — the answer arrives through slice_resume in this same session.`
              : `slice #${input.issue} marked BLOCKED, ${commentNote}, and reported to the central build session; go idle`
          }
        },
      )

      tool(
        "ask_owner",
        "Ask the owner to decide something only he can decide about a BLOCKED slice. Opens a `question` issue that his live board lists under Decisions waiting on you; his answer wakes the worker. Main checkout only. Never use a question form for this. Write for someone who has not read the PR: plain words, no gate or finding numbers without saying what they mean. Not for approving or merging a PR: the merge gate hands those over itself.",
        {
          issue: { type: "number", description: "the blocked slice's issue number" },
          context: { type: "string", description: "what is being built and why, what happened, what was tried, and what is at stake" },
          question: { type: "string", description: "the one decision needed, in a sentence" },
          options: {
            type: "array",
            description: "2 to 4 real options",
            items: {
              type: "object",
              properties: {
                label: { type: "string", description: "the choice, in a few words" },
                consequence: { type: "string", description: "what happens if he picks it, including the main risk or cost" },
              },
              required: ["label", "consequence"],
            },
          },
          recommended: { type: "number", description: "number of the option you would pick, counting from 1" },
          why: { type: "string", description: "why you would pick it" },
        },
        async (input: { issue: number; context: string; question: string; options: DecisionOption[]; recommended: number; why: string }, context) => {
          const dir = await sessionDir(context.sessionID)
          if (dir !== canonical) return { content: `BLOCKED: ask the owner from the main checkout (${canonical}); a worker calls slice_block` }
          const record = readSlice<SliceRecord>(canonical, input.issue)
          if (!record) return { content: `BLOCKED: no active slice record for #${input.issue}` }
          if (record.state !== "blocked") return { content: `slice #${input.issue} is ${record.state}, not BLOCKED; there is nothing for the owner to unblock` }
          if (record.decision?.key === blockKey(record)) return { content: `already asked on #${record.decision.number}; wait for the answer` }
          const problem = validateRequest(input)
          if (problem) return { content: `BLOCKED: ${problem}` }
          const number = decisions.open(record, input)
          if (!number) return { content: `BLOCKED: the decision issue for slice #${input.issue} could not be opened; retry, or leave it to the slice tick` }
          return { content: `asked the owner on #${number}. Go idle: the slice tick wakes the worker with his answer (autopilot must be on)` }
        },
      )

      tool(
        "sync",
        "Merge origin/main into active building slices. Call after a merge and on every /build run to retry syncPending slices. Conflicts are BLOCKED and never forced; READY and BLOCKED slices are skipped.",
        {},
        async () => {
          const slices = await activeSlices()
          const results: string[] = []
          for (const s of slices) {
            if (s.state === "blocked" || s.state === "ready") continue
            if (!existsSync(s.directory)) {
              const token = claimSync(s.issue)
              if (token) releaseSync(s.issue, token, true)
              results.push(`  #${s.issue}: sync pending — worktree missing (${s.directory})`)
              continue
            }
            const token = claimSync(s.issue)
            if (!token) {
              results.push(`  #${s.issue}: skipped — state changed before sync (READY, BLOCKED, syncing or removed)`)
              continue
            }
            try {
              const fetched = gitIn(s.directory, "fetch origin main")
              if (fetched.code !== 0) throw new Error(`git fetch failed: ${fetched.out.trim().slice(0, 200)}`)
              if (gitIn(s.directory, "rev-parse -q --verify MERGE_HEAD").out.trim()) {
                releaseSync(s.issue, token, true)
                results.push(`  #${s.issue}: sync pending — a merge is already in progress; left untouched`)
                continue
              }
              const before = gitIn(s.directory, "rev-parse HEAD").out.trim()
              const merge = gitIn(s.directory, "merge origin/main --no-edit")
              if (merge.code !== 0) {
                gitIn(s.directory, "merge --abort")
                await setSliceState(s, "blocked", false, { syncPending: false, syncClaim: undefined, syncClaimPID: undefined })
                results.push(`  #${s.issue}: BLOCKED — merge conflict with origin/main (never forced; resolve manually or re-slice)`)
              } else {
                const after = gitIn(s.directory, "rev-parse HEAD").out.trim()
                const changed = Boolean(before && after && before !== after)
                const inReview = s.state === "in-review" || s.state === "claude-review"
                const needsPush = inReview && (changed || s.pushPending === true) && Boolean(s.sessionID)
                // Clear the claim and record the push obligation in one token-checked
                // update so a monitor cannot observe READY in between.
                updateSlice<SliceRecord>(canonical, s.issue, (current) => {
                  if (!current || current.syncClaim !== token) return current
                  current.syncClaim = undefined
                  current.syncClaimPID = undefined
                  current.syncPending = false
                  if (inReview && changed) {
                    current.pushPending = true
                    current.pushCommit = after
                  }
                  return current
                })
                if (needsPush) {
                  try {
                    await ctx.session.prompt({
                      sessionID: s.sessionID!,
                      text: `origin/main was synced into your in-review branch for slice #${s.issue}, creating local commits that are not yet on the PR. Verify the merge, push the branch, then restart prmon_watch in this same worktree. READY stays deferred until the push lands.`,
                      delivery: "queue",
                    })
                    results.push(changed
                      ? `  #${s.issue}: merged origin/main and woke the worker to push (READY deferred)`
                      : `  #${s.issue}: wake retried for the pending push (READY deferred)`)
                  } catch (error: any) {
                    results.push(`  #${s.issue}: merged origin/main; the worker wake failed: ${error?.message ?? error} (READY stays deferred)`)
                  }
                } else {
                  results.push(`  #${s.issue}: merged origin/main`)
                }
              }
            } catch (error: any) {
              releaseSync(s.issue, token, true)
              results.push(`  #${s.issue}: sync pending — ${error?.message ?? error}`)
            }
          }
          return { content: `slice_sync:\n${results.join("\n")}` }
        },
      )

      finishSlice = tool(
        "finish",
        "After the PR is merged, or once the slice was delivered elsewhere (its issue is closed and its branch has no commits that are not on main): stop the worker, tear down its sandbox, verify the worktree is clean and pushed, remove the worktree and the local branch, then delete the worker session. Refuses to remove dirty or unpushed worktrees (the sandbox is still torn down); the device/inode guard protects the worktree root.",
        { issue: { type: "number" } },
        async (input: { issue: number }, context) => {
          const dir = await sessionDir(context.sessionID)
          const record = readSlice<SliceRecord>(canonical, input.issue)
          if (!record) return { content: `refused: no slice record for #${input.issue}` }
          if (record.cleanupComplete) {
            try {
              await teardownSandbox(record)
            } catch (error: any) {
              return { content: `refused: the worktree is removed but its sandbox could not be torn down — ${error?.message ?? error}; retry slice_finish (or sandbox_reap) so no containers are left behind` }
            }
            const remote = removeRemoteBranch(record.branch, record.mergedHead)
            if (remote.retry) {
              return { content: `slice #${input.issue} cleanup not finished: ${remote.note}; the slice record is kept so slice_finish (or the slice tick) retries` }
            }
            const retired = await removeWorker(record, context.sessionID)
            dropDecision(input.issue)
            try {
              removeSlice(canonical, input.issue)
              return { content: `slice #${input.issue} record cleanup completed; ${remote.note}; worktree was already removed, the sandbox is gone, ${retired}` }
            } catch (error: any) {
              return { content: `refused: worktree is removed but the slice record could not be cleaned: ${error?.message ?? error}; retry slice_finish` }
            }
          }

          const pr = gh(dir, `pr view ${JSON.stringify(record.branch)} --json state,url,headRefOid,number`)
          const view = pr.code === 0 ? (() => { try { return JSON.parse(pr.out || "{}") } catch { return {} } })() : {}
          let deliveredNote = ""
          if (String(view.state ?? "").toUpperCase() === "MERGED") {
            record.prURL = view.url
            record.mergedHead = view.headRefOid ? String(view.headRefOid) : undefined
          } else {
            // Delivered by another PR: the issue is closed and the branch holds
            // nothing that is not on main. Finish it like a merge, no question.
            const delivered = deliveredElsewhere(record)
            if (!delivered.delivered) {
              return { content: `refused: the PR for ${record.branch} is not merged and the slice is not delivered otherwise (${delivered.why}) — the user merges${delivered.ahead ? "; ask the user before removing those commits (/abandon)" : ""}` }
            }
            record.mergedHead = delivered.remoteTip
            deliveredNote = "delivered elsewhere (issue closed, nothing on the branch beyond main)"
            if (String(view.state ?? "").toUpperCase() === "OPEN" && view.number) {
              const closed = gh(canonical, `pr close ${view.number} --comment ${shellQuote(`Slice #${record.issue} was delivered elsewhere and this branch has nothing that is not on main; closing.`)}`)
              deliveredNote += closed.code === 0 ? `, PR #${view.number} closed` : `, PR #${view.number} could NOT be closed`
            }
          }
          updateSlice<SliceRecord>(canonical, input.issue, (current) => (current ? { ...current, mergedHead: record.mergedHead } : current))
          ensureLabel(canonical, "status:cleanup-pending")
          if (gh(canonical, `issue edit ${input.issue} --add-label status:cleanup-pending`).code !== 0) {
            return { content: `refused: the merge is verified but status:cleanup-pending could not be set; slice record retained for retry` }
          }

          // The PR is merged, so the sandbox holds nothing the user still needs:
          // it is rebuilt from the worktree and its volumes are test state. Tear
          // it down first, before the dirty/unpushed checks — those protect the
          // worktree, and when they refuse (a stray generated file is enough)
          // they must not keep a whole Compose stack running until someone
          // notices. Stop the worker first so it cannot re-create the sandbox.
          await stopWorker(record, context.sessionID)
          let teardown: { skipped?: string }
          try {
            teardown = await teardownSandbox(record)
          } catch (error: any) {
            return {
              content:
                `refused: sandbox teardown failed — ${error?.message ?? error}. ` +
                `The worktree is kept so the sandbox can be retried: run sandbox_down in the slice, then slice_finish.`,
            }
          }
          const sandboxNote = teardown.skipped ?? "sandbox torn down"

          if (deliveredNote) {
            // The worker may have committed while it was being stopped: check
            // again now that it is stopped, before anything is removed.
            const again = deliveredElsewhere(record)
            if (!again.delivered) {
              return { content: `refused: ${again.why} (checked again after stopping the worker); ${sandboxNote}, worktree and session kept${again.ahead ? "; ask the user before removing those commits (/abandon)" : ""}` }
            }
          }
          const status = gitIn(record.directory, "status --porcelain")
          if (status.out.trim()) {
            return { content: `refused: worktree ${record.directory} is dirty — commit or stash first (unpushed work is never lost); ${sandboxNote}, worktree and session kept` }
          }
          // A delivered-elsewhere slice was already checked against main, which
          // is stricter than "pushed"; its branch may never have been pushed.
          const unpushed = deliveredNote
            ? { out: "" }
            : (gitIn(record.directory, `fetch origin ${JSON.stringify(record.branch)}`), gitIn(record.directory, `log origin/${record.branch}..HEAD --oneline`))
          if (unpushed.out.trim()) {
            return { content: `refused: ${record.directory} has unpushed commits (${unpushed.out.trim().split("\n").length}); ${sandboxNote}, worktree and session kept` }
          }

          const guard = removalGuard(worktreeRoot, record.directory)
          if (!guard.ok) return { content: `refused: ${guard.refused}; ${sandboxNote}` }

          try {
            await ctx.worktree.remove({ projectID, directory: record.directory, force: false })
          } catch (error: any) {
            const cls = classifyWorktreeError(error)
            return { content: `refused: worktree removal failed — ${error?.message ?? error} (${cls.hint})` }
          }
          // -D only when every commit on it was just shown to be on main.
          gitIn(canonical, `branch ${deliveredNote ? "-D" : "-d"} ${JSON.stringify(record.branch)}`)
          // The local cleanup is done: record that first, so a retry resumes here.
          updateSlice<SliceRecord>(canonical, input.issue, (current) => {
            if (current) current.cleanupComplete = true
            return current
          })
          const remote = removeRemoteBranch(record.branch, record.mergedHead)
          if (remote.retry) {
            return { content: `slice #${input.issue} cleanup not finished: ${sandboxNote}, worktree and local branch removed, ${remote.note}; the slice record is kept so slice_finish (or the slice tick) retries` }
          }
          const remoteNote = remote.note
          const retired = await removeWorker(readSlice<SliceRecord>(canonical, input.issue) ?? record, context.sessionID)
          dropDecision(input.issue)
          try {
            removeSlice(canonical, input.issue)
          } catch (error: any) {
            return { content: `slice #${input.issue} cleanup completed but the slice record could not be removed: ${error?.message ?? error}. Retry slice_finish; status:cleanup-pending lets central build retry issue and epic closure.` }
          }

          return {
            content: `slice #${input.issue} finished${deliveredNote ? ` (${deliveredNote})` : ""}: ${sandboxNote}, worktree and local branch removed, ${remoteNote}, ${retired}; issue and epic closure recorded by status:cleanup-pending`,
          }
        },
      )

      tool(
        "abandon",
        "Abandon slices that were started but are not wanted (for example to re-size them). Without confirm it only REPORTS what would go, including uncommitted and unpushed work that would be lost. With confirm: true, after the user agreed, it stops each worker, tears down its sandbox, closes the open PR, deletes the remote and local branch, force-removes the worktree, deletes the worker sessions, drops the slice record, and puts the issue back in the backlog: every status:* label plus claude:rereview and claude:needs-human come off (planning labels stay) with a comment, so it is not started again until someone marks it status:ready. Never touches a slice whose PR is merged (use slice_finish). Main checkout only.",
        {
          issues: { type: "array", items: { type: "number" }, description: "slice issue numbers to abandon; omit with all: true for every active slice" },
          all: { type: "boolean", description: "every active slice in this project" },
          confirm: { type: "boolean", description: "false (default) reports only; true acts, after the user confirmed" },
        },
        async (input: { issues?: number[]; all?: boolean; confirm?: boolean }, context) => {
          const dir = await sessionDir(context.sessionID)
          if (dir !== canonical) return { content: `BLOCKED: run slice_abandon from the main checkout (${canonical}), not from ${dir}` }
          const records = (await activeSlices()).filter((r) => !r.cleanupComplete)
          const wanted = input.all ? records : records.filter((r) => (input.issues ?? []).includes(r.issue))
          const unknown = (input.issues ?? []).filter((n) => !records.some((r) => r.issue === n))
          if (!wanted.length) return { content: `nothing to abandon${unknown.length ? `: no active slice for ${unknown.map((n) => `#${n}`).join(", ")}` : ": pass issues or all: true"}` }
          const out: string[] = [input.confirm ? "slice_abandon APPLY" : "slice_abandon REPORT (nothing changed yet)"]
          for (const n of unknown) out.push(`#${n}: no active slice record, skipped`)

          // Labels the slice flow puts on an issue. Planning labels (slice, epic, prd,
          // priority:*, area:*, risk:*) and the human's claude:skip /
          // claude:no-automerge choices stay: the issue goes back to the backlog,
          // which is an open slice with no status label.
          const isFlowLabel = (l: string) => l.startsWith("status:") || l === "claude:rereview" || l === "claude:needs-human"
          for (const record of wanted) {
            const tag = `#${record.issue} (${record.branch})`
            const prRes = gh(canonical, `pr view ${JSON.stringify(record.branch)} --json state,number`)
            const pr = prRes.code === 0 ? (() => { try { return JSON.parse(prRes.out || "{}") } catch { return {} } })() : {}
            const prState = String(pr.state ?? "").toUpperCase()
            if (prState === "MERGED") {
              out.push(`${tag}: PR is merged, skipped (slice_finish tears it down)`)
              continue
            }
            const present = existsSync(record.directory)
            const dirty = present ? gitIn(record.directory, "status --porcelain").out.trim().split("\n").filter(Boolean).length : 0
            const unpushed = present
              ? gitIn(record.directory, `log --oneline ${gitIn(record.directory, `rev-parse --verify --quiet ${JSON.stringify(`origin/${record.branch}`)}`).code === 0 ? `origin/${record.branch}` : "origin/main"}..HEAD`).out.trim().split("\n").filter(Boolean).length
              : 0
            const loses = [dirty ? `${dirty} uncommitted file(s)` : "", unpushed ? `${unpushed} unpushed commit(s)` : ""].filter(Boolean).join(", ")
            if (!input.confirm) {
              out.push(`${tag}: state ${record.state}${pr.number ? `, PR #${pr.number} ${prState.toLowerCase()} (would be closed)` : ", no PR"}${present ? "" : ", worktree already gone"}${loses ? `; LOSES ${loses}` : ""}`)
              continue
            }

            const notes: string[] = []
            await stopWorker(record, context.sessionID)
            try {
              const teardown = await teardownSandbox(record)
              notes.push(teardown.skipped ?? "sandbox torn down")
            } catch (error: any) {
              out.push(`${tag}: NOT abandoned, sandbox teardown failed (${error?.message ?? error}); the worker is stopped and everything else is kept, retry slice_abandon`)
              continue
            }
            if (prState === "OPEN" && pr.number) {
              const closed = gh(canonical, `pr close ${pr.number} --comment ${shellQuote("Abandoned: this slice is being re-sized. The issue is back in the backlog until it is marked status:ready again.")}`)
              notes.push(closed.code === 0 ? `PR #${pr.number} closed` : `PR #${pr.number} could NOT be closed (${closed.out.trim().split("\n").pop() || "gh failed"})`)
            }
            if (present) {
              const guard = removalGuard(worktreeRoot, record.directory)
              if (!guard.ok) {
                out.push(`${tag}: NOT abandoned, ${guard.refused}; ${notes.join(", ")}`)
                continue
              }
              try {
                await ctx.worktree.remove({ projectID, directory: record.directory, force: true })
              } catch (error: any) {
                out.push(`${tag}: NOT abandoned, worktree removal failed (${error?.message ?? error}; ${classifyWorktreeError(error).hint}); ${notes.join(", ")}`)
                continue
              }
              notes.push("worktree removed")
            }
            gitIn(canonical, `branch -D ${JSON.stringify(record.branch)}`)
            if (gitIn(canonical, `ls-remote --exit-code --heads origin ${JSON.stringify(record.branch)}`).code === 0) {
              const pushed = gitIn(canonical, `push origin --delete ${JSON.stringify(record.branch)}`)
              notes.push(pushed.code === 0 ? "branch deleted" : "local branch deleted, remote branch could NOT be deleted")
            } else {
              notes.push("branch deleted")
            }
            clearGatePassed(canonical, String(record.issue))
            notes.push(await removeWorker(record, context.sessionID))
            const labels = gh(canonical, `issue view ${record.issue} --json labels -q '.labels[].name'`)
            const status = labels.code === 0 ? labels.out.split("\n").map((l) => l.trim()).filter(isFlowLabel) : []
            if (status.length) {
              const edited = gh(canonical, `issue edit ${record.issue} ${status.map((l) => `--remove-label ${shellQuote(l)}`).join(" ")}`)
              notes.push(edited.code === 0 ? `removed ${status.join(", ")}` : `labels ${status.join(", ")} could NOT be removed`)
            } else if (labels.code !== 0) {
              notes.push("issue labels could NOT be read; check its status:* labels by hand")
            }
            gh(canonical, `issue comment ${record.issue} --body ${shellQuote(`Slice abandoned${loses ? ` (discarded ${loses})` : ""}: worker stopped, sandbox, worktree, branch${pr.number ? ` and PR #${pr.number}` : ""} removed. It is back in the backlog: re-size it, then mark it status:ready to start again.`)}`)
            dropDecision(record.issue)
            try {
              removeSlice(canonical, record.issue)
              out.push(`${tag}: abandoned; ${notes.join(", ")}`)
            } catch (error: any) {
              out.push(`${tag}: torn down but the slice record could not be removed (${error?.message ?? error}); retry slice_abandon; ${notes.join(", ")}`)
            }
          }
          if (!input.confirm) out.push("", "Ask the user to confirm, then call slice_abandon again with confirm: true and the same issues.")
          return { content: out.join("\n") }
        },
      )

      tool(
        "tick",
        "The slice autopilot (/autopilot, ADR 0021). action run (default): one pass that tears down merged slices, sends Claude review items, merge conflicts and missed CI to their workers, announces READY, starts ready issues into free slots and notes stuck slices. status: per-slice state, labels, session alive/gone, last activity and what it waits for. on / off (aliases resume / pause): the autopilot is OFF by default; on turns it on for this project until off, also across server restarts, and records the calling session as the coordinator that tick reports go to. Main checkout only.",
        { action: { type: "string", enum: ["run", "status", "on", "off", "pause", "resume"], description: "run (default), status, on, off (pause and resume are aliases)" } },
        async (input: { action?: "run" | "status" | "on" | "off" | "pause" | "resume" }, context) => {
          const dir = await sessionDir(context?.sessionID)
          if (dir !== canonical) return { content: `BLOCKED: run /autopilot from the main checkout (${canonical}), not from ${dir}` }
          if (context?.sessionID) rememberCoordinator(context.sessionID)
          return { content: await runSliceTick(input.action ?? "run") }
        },
      )

      tool(
        "cleanup",
        "Tidy up what finished work left behind (the /cleanup command). Without apply it only REPORTS: slices whose PR is merged, other worktrees (merged and clean, or holding work), sandboxes whose worktree is gone, and sessions to delete (folder gone, or a main-checkout session idle for olderThanDays). Show the report to the user and call again with apply: true only after they confirm. Apply finishes merged slices through slice_finish, removes merged clean worktrees, tears down orphaned sandboxes and deletes the listed sessions. Never touches uncommitted or unpushed work, running sessions or the newest session in each checkout.",
        {
          apply: { type: "boolean", description: "false (default) reports only; true acts on the report, after the user confirmed" },
          olderThanDays: { type: "number", description: "main-checkout sessions idle this many days are deleted (default 7)" },
        },
        async (input: { apply?: boolean; olderThanDays?: number }, context) => {
          const dir = await sessionDir(context.sessionID)
          if (dir !== canonical) {
            return { content: `BLOCKED: run /cleanup from the main checkout (${canonical}), not from ${dir}` }
          }
          const days = Number.isFinite(input.olderThanDays) && (input.olderThanDays as number) >= 0 ? (input.olderThanDays as number) : 7
          return { content: await runCleanup(Boolean(input.apply), days, context.sessionID) }
        },
      )
    })

    // ---- the slice tick (ADR 0021) ----
    // Only the canonical checkout's instance runs it: worktrees are created only
    // from the canonical location (the anti-cascade rule, ADR 0009).
    const tickOptions: TickOptions = {
      maxParallel,
      maxRounds: positive((ctx.options as any)?.maxRounds, TICK_DEFAULTS.maxRounds),
      stuckHours: positive((ctx.options as any)?.stuckHours, TICK_DEFAULTS.stuckHours),
      monitorStaleMinutes: positive((ctx.options as any)?.monitorStaleMinutes, TICK_DEFAULTS.monitorStaleMinutes),
    }
    const repoSlug = (): { owner: string; name: string } | undefined => {
      const url = gh(canonical, "repo view --json url -q .url").out.trim()
      const m = url.match(/github\.com\/([^/]+)\/([^/\s]+?)(?:\.git)?$/)
      return m ? { owner: m[1]!, name: m[2]! } : undefined
    }
    const ensureNewLabel = (label: string) => {
      const spec = LABEL_SPECS[label]
      // A stage label is created, or brought up to date, with its colour and
      // plain-English description (--force updates an existing one). Other
      // labels: fails harmlessly when the label already exists.
      const res = gh(canonical, `label create ${shellQuote(label)}${spec ? ` --color ${spec.color} --description ${shellQuote(spec.description)} --force` : ""}`)
      // With --force an existing label is no error, so any failure is a real one.
      if (spec && res.code !== 0) console.error(`[oc-worktree] could not create or update label ${label}: ${res.out.trim().slice(0, 200)}`)
    }

    const sessionAlive = async (sessionID: string): Promise<boolean> => {
      try {
        return Boolean(await ctx.session.get({ sessionID: sessionID as any }))
      } catch {
        return false
      }
    }

    /** sandbox_gate passed on `head`, or on a commit `head` contains. */
    const gatePassedOn = (record: SliceRecord, passed: string, head: string): boolean => {
      if (!/^[0-9a-f]{7,64}$/i.test(passed) || !/^[0-9a-f]{7,64}$/i.test(head)) return false
      if (head.startsWith(passed) || passed.startsWith(head)) return true
      return gitIn(existsSync(record.directory) ? record.directory : canonical, `merge-base --is-ancestor ${passed} ${head}`).code === 0
    }

    /** Decision issues (ADR 0030), through gh. */
    const decisions: DecisionApi = {
      open: (record, request) => {
        const key = blockKey(record)
        const marker = decisionMarker(record.issue, key)
        // Found first: a crash between creating the issue and saving it must not ask twice.
        const listed = gh(canonical, `issue list --state open --label ${QUESTION_LABEL} --limit 200 --json number,body`)
        if (listed.code !== 0) return undefined
        let number = 0
        try {
          number = Number((JSON.parse(listed.out || "[]") as { number: number; body?: string }[]).find((i) => i.body?.includes(marker))?.number ?? 0)
        } catch {
          return undefined
        }
        if (!number) {
          ensureNewLabel(QUESTION_LABEL)
          const res = gh(canonical, `issue create --title ${shellQuote(decisionTitle(record, request.question))} --body ${shellQuote(decisionBody(record, request, key))} --label ${QUESTION_LABEL}`)
          number = res.code === 0 ? Number(res.out.trim().match(/\/issues\/(\d+)\s*$/)?.[1] ?? 0) : 0
          if (!number) return undefined
          gh(canonical, `issue comment ${record.issue} --body ${shellQuote(`Waiting for the owner's decision on #${number}.`)}`)
        }
        // The board reads the options from the guide: until it is posted the
        // decision is not saved, so the next tick finds the issue and retries.
        const guide = decisionGuide(number, request)
        if (guide) {
          const seen = gh(canonical, `issue view ${number} --json comments --jq ${shellQuote('[.comments[].body | select(contains("<!-- decision-guide v1 -->"))] | length')}`)
          if (seen.code !== 0) return undefined
          if (!Number(seen.out.trim()) && gh(canonical, `issue comment ${number} --body ${shellQuote(guide)}`).code !== 0) return undefined
        }
        updateSlice<SliceRecord>(canonical, record.issue, (r) => (r ? { ...r, decision: { number, key } } : r))
        return number
      },
      read: (number) => {
        const res = gh(canonical, `issue view ${number} --json state,comments`)
        if (res.code !== 0) return "error"
        try {
          const raw = JSON.parse(res.out)
          return {
            open: String(raw.state).toUpperCase() === "OPEN",
            comments: ((raw.comments ?? []) as any[]).map((c) => ({ body: String(c.body ?? ""), mine: c.viewerDidAuthor === true })),
          }
        } catch {
          return "error"
        }
      },
      close: (number, why) => {
        const state = decisions.read(number)
        if (state === "error") return false
        return !state.open || gh(canonical, `issue close ${number} --reason "not planned" --comment ${shellQuote(why)}`).code === 0
      },
    }
    /** A slice that is going away takes its open question off the owner's board. */
    const dropDecision = (issue: number) => {
      const decision = readSlice<SliceRecord>(canonical, issue)?.decision
      if (decision && !decision.settled) decisions.close(decision.number, `No longer needed: slice #${issue} was finished or abandoned.`)
    }

    /** Reads of the tickets and PRs named as blockers (ADR 0040), and what they say of a PR about to merge. */
    const blockerReads = (slug: { owner: string; name: string }) => {
      const prs = new Map<number, number[]>()
      const known = new Set<number>()
      const repo = `repos/${slug.owner}/${slug.name}`
      const read = (n: number): RepoItem | undefined => {
        const res = gh(canonical, `api ${repo}/issues/${n} -q '{state, pr: (.pull_request != null), merged: (.pull_request.merged_at != null), body}'`)
        if (res.code !== 0) return undefined
        try {
          const raw = JSON.parse(res.out)
          if (!raw.state) return undefined
          const open = String(raw.state).toLowerCase() === "open"
          if (!raw.pr) return { kind: "issue", open }
          const pull = gh(canonical, `api ${repo}/pulls/${n} -q '{head: .head.ref, base: .base.ref, author: .user.login}'`)
          if (pull.code !== 0) return undefined
          const { head, base, author } = JSON.parse(pull.out)
          return { kind: "pr", open, merged: raw.merged === true, headRefName: String(head ?? ""), baseRefName: String(base ?? ""), author: String(author ?? ""), body: String(raw.body ?? "") }
        } catch {
          return undefined
        }
      }
      const itemState = (n: number): string | undefined => {
        const blocker = readBlocker(n, read)
        if (blocker) known.add(n)
        if (blocker?.tickets) prs.set(n, blocker.tickets)
        return blocker?.state
      }
      // Reads the number itself when no state check has: a gated ticket is
      // held before its blockers are looked at.
      const blockerPR = (n: number): number[] | undefined => {
        if (!known.has(n)) itemState(n)
        return prs.get(n)
      }
      const nativeBlockers = (issue: number) =>
        // Page by page, so a failure on any later page is an error, never a
        // shorter list (a blocker past page one must still hold the issue).
        readNativeBlockers(
          (page) => gh(canonical, `api '${repo}/issues/${issue}/dependencies/blocked_by?per_page=${NATIVE_PAGE_SIZE}&page=${page}'`),
          `/${repo}`,
        )
      return {
        itemState,
        blockerPR,
        nativeBlockers,
        waitsFor: (issue: number, pr: number): string[] | "error" => {
          const info = issueInfo(canonical, issue)
          if ("error" in info) return "error"
          return openBlockers({
            issue,
            body: info.body,
            native: nativeBlockers(issue),
            itemState,
            blockerPR,
            delivers: () => {
              const own = read(pr)
              if (own?.kind !== "pr") return "error"
              // GitHub closes issues only for a merge into the default branch.
              return own.baseRefName === "main" ? closingRefs(own.body) : []
            },
          })
        },
      }
    }

    /** Open slices whose PR merged with no record left to close them (ADR 0040). */
    const leftOpen = (slug: { owner: string; name: string }): { issue: number; pr: number }[] | "error" => {
      const issues = gh(canonical, "issue list --state open --label slice --limit 500 --json number")
      if (issues.code !== 0) return "error"
      try {
        const records = listSlices<SliceRecord>(canonical)
        const openSlices = (JSON.parse(issues.out || "[]") as any[]).map((i) => Number(i.number)).filter((n) => !records.some((r) => r.issue === n))
        if (!openSlices.length) return []
        const fields = "--json number,headRefName,state,mergedAt,body,isCrossRepository"
        // Two lists, so a long history never pushes an open PR out of view.
        const lists = [gh(canonical, `pr list --state open --limit 500 ${fields}`), gh(canonical, `pr list --state merged --base main --limit 1000 ${fields}`)]
        if (lists.some((l) => l.code !== 0)) return "error"
        const found = mergedButOpen({
          openSlices,
          records,
          prs: lists.flatMap((l) => JSON.parse(l.out || "[]") as any[]).filter((p) => !p.isCrossRepository || p.state === "OPEN").map((p) => ({
            number: Number(p.number),
            headRefName: String(p.headRefName ?? ""),
            state: String(p.state ?? ""),
            mergedAt: p.mergedAt || undefined,
            body: String(p.body ?? ""),
          })),
        })
        // Someone who reopened it after the merge wants it open.
        return found.filter(({ issue, mergedAt }) => {
          const events = gh(canonical, `api --paginate 'repos/${slug.owner}/${slug.name}/issues/${issue}/events?per_page=100' -q '.[] | select(.event == "reopened") | .created_at'`)
          return events.code === 0 && !events.out.split("\n").some((at) => at.trim() > mergedAt)
        })
      } catch {
        return "error"
      }
    }

    const tickDeps = (slug: { owner: string; name: string }): TickDeps => ({
      now: () => Date.now(),
      options: tickOptions,
      records: () => listSlices<SliceRecord>(canonical),
      update: (issue, mutate) => updateSlice<SliceRecord>(canonical, issue, mutate),
      pr: async (record) => {
        const found = gh(canonical, `pr list --head ${shellQuote(record.branch)} --state all --json number,state --limit 5`)
        if (found.code !== 0) return "error"
        let list: { number: number; state: string }[]
        try {
          list = JSON.parse(found.out || "[]")
        } catch {
          return "error"
        }
        const pick = list.find((p) => String(p.state).toUpperCase() === "OPEN") ?? list.find((p) => String(p.state).toUpperCase() === "MERGED") ?? list[0]
        if (!pick) return undefined
        return (await fetchPRView(slug.owner, slug.name, pick.number, canonical)) ?? "error"
      },
      reviewConfig: (record) => parseReviewConfig(readFrontMatter(existsSync(record.directory) ? record.directory : canonical), REVIEW_DEFAULTS),
      // Never from the slice's worktree: a PR must not choose whose comments direct its worker.
      ownerLogins: () => ownerLogins(parseReviewConfig(readFrontMatter(canonical), REVIEW_DEFAULTS)),
      gatePassed: (record, head) => {
        const passed = readGatePassed(canonical, String(record.issue))
        return passed ? gatePassedOn(record, passed, head) : false
      },
      sessionAlive,
      sessionUpdated: async (sessionID) => {
        try {
          const session: any = await ctx.session.get({ sessionID: sessionID as any })
          const at = Number(session?.time?.updated ?? session?.data?.time?.updated)
          return Number.isFinite(at) && at > 0 ? at : undefined
        } catch {
          return undefined
        }
      },
      prompt: async (sessionID, text) => {
        await ctx.session.prompt({ sessionID: sessionID as any, text, delivery: "queue" } as any)
      },
      newSession: async (record, seed) => {
        const session: any = await ctx.session.create({ title: `#${record.issue} ${record.title} (follow-up)`, location: { directory: record.directory } } as any)
        const sessionID = session?.id ?? session?.sessionID
        if (!sessionID) throw new Error("session create returned no session ID")
        try {
          if (!await denyWorkerQuestions(sessionID)) throw new Error(`the question deny could not be installed on ${sessionID}`)
          await ctx.session.command({ sessionID, name: "build", text: seed } as any)
        } catch (error) {
          // Never leave a half-set-up worker behind: the next tick starts clean.
          await ctx.session.remove({ sessionID: sessionID as any }).catch(() => undefined)
          throw error
        }
        return sessionID
      },
      worktreeExists: (record) => Boolean(record.directory) && existsSync(record.directory),
      label: (target, number, add, remove) => {
        for (const label of [...add, ...remove]) ensureNewLabel(label)
        const flags = [...add.map((l) => `--add-label ${shellQuote(l)}`), ...remove.map((l) => `--remove-label ${shellQuote(l)}`)].join(" ")
        if (!flags) return true
        return gh(canonical, `${target} edit ${number} ${flags}`).code === 0
      },
      comment: (target, number, body) => gh(canonical, `${target} comment ${number} --body ${shellQuote(body)}`).code === 0,
      setState: (record, state) => setSliceState(record, state),
      notify: async (text) => {
        const sessionID = readAutopilot(canonical).coordinatorSessionID
        if (!sessionID) return false
        try {
          await ctx.session.prompt({ sessionID: sessionID as any, text: `${text}\n\n${STATUS_ONLY}`, delivery: "queue" } as any)
          return true
        } catch (error: any) {
          console.error(`[oc-worktree] tick: coordinator notify failed: ${error?.message ?? error}`)
          return false
        }
      },
      finish: async (record) => {
        const result = await finishSlice!({ issue: record.issue }, {})
        clearGatePassed(canonical, String(record.issue))
        const done = !readSlice<SliceRecord>(canonical, record.issue)
        return { done, summary: result.content.replace(/^refused: /, "not finished: ") }
      },
      closeDelivered: (issue, pr) => closeDeliveredSlice((args) => gh(canonical, args), slug, issue, pr),
      block: async (record, reason) => {
        if (!await setSliceState(record, "blocked", false, { blockedReason: reason, blockedRevision: randomUUID(), blockedKind: undefined, blockedAt: Date.now() })) return
        gh(canonical, `issue comment ${record.issue} --body ${shellQuote(`BLOCKED: ${reason}`)}`)
        const sessionID = readAutopilot(canonical).coordinatorSessionID ?? record.coordinatorSessionID
        if (sessionID) {
          await ctx.session.prompt({ sessionID: sessionID as any, text: `Slice #${record.issue} is BLOCKED: ${reason}.${record.prURL ? ` PR: ${record.prURL}` : ""} Its slot is free.\n\n${STATUS_ONLY}`, delivery: "queue" } as any).catch(() => undefined)
        }
      },
      delivered: (record) => {
        const d = deliveredElsewhere(record)
        if (d.delivered) return { state: "delivered" }
        if (d.ahead) return { state: "ahead", why: d.why }
        if (d.error) return { state: "error", why: d.why }
        return { state: "open" }
      },
      openIssues: () => {
        // gh pages internally; the limit is a ceiling well above any repo's open issues.
        return listOpenIssues(canonical)
      },
      issueLabels: (issue) => {
        const res = gh(canonical, `issue view ${issue} --json labels -q '[.labels[].name]'`)
        if (res.code !== 0) return "error"
        try {
          return (JSON.parse(res.out || "[]") as unknown[]).map(String)
        } catch {
          return "error"
        }
      },
      attachToEpic: (parent, issue) => {
        const base = `repos/${slug.owner}/${slug.name}/issues`
        const p = gh(canonical, `issue view ${parent} --json labels -q '[.labels[].name] | index("epic") != null'`)
        if (p.code !== 0) return false
        if (p.out.trim() !== "true") return true // a PRD or other parent: nothing to attach
        const subs = gh(canonical, `api '${base}/${parent}/sub_issues?per_page=100' -q '[.[].number]'`)
        if (subs.code !== 0) return false
        try {
          if ((JSON.parse(subs.out || "[]") as number[]).includes(issue)) return true
        } catch {
          return false
        }
        const id = gh(canonical, `api '${base}/${issue}' -q .id`)
        if (id.code !== 0 || !/^\d+$/.test(id.out.trim())) return false
        return gh(canonical, `api -X POST '${base}/${parent}/sub_issues' -F sub_issue_id=${id.out.trim()}`).code === 0
      },
      blockedIssues: () => {
        const res = gh(canonical, "issue list --state open --label slice --label status:blocked --limit 200 --json number,title,labels,state,body")
        if (res.code !== 0) return "error"
        try {
          return (JSON.parse(res.out || "[]") as any[]).map((raw) => ({
            number: raw.number,
            title: raw.title ?? "",
            labels: (raw.labels ?? []).map((l: any) => (typeof l === "string" ? l : l.name)),
            state: raw.state ?? "OPEN",
            body: raw.body ?? "",
          }))
        } catch {
          return "error"
        }
      },
      workflowRuns: (query) => {
        const filter = "head" in query ? `head_sha=${query.head}&` : ""
        const res = gh(canonical, `api 'repos/${slug.owner}/${slug.name}/actions/runs?${filter}per_page=10'`)
        return res.code !== 0 ? "error" : parseWorkflowRuns(res.out)
      },
      runJobs: (runID) => {
        const res = gh(canonical, `api 'repos/${slug.owner}/${slug.name}/actions/runs/${runID}/jobs?filter=latest&per_page=100'`)
        return res.code !== 0 ? "error" : parseRunJobs(res.out)
      },
      rerunFailed: (runID) => gh(canonical, `run rerun ${runID} --failed`).code === 0,
      resume: (record, state, note) => resumeBlocked(record, note, state),
      decisions,
      unblock: (issue) => {
        ensureLabel(canonical, "status:ready")
        return gh(canonical, `issue edit ${issue} --remove-label status:blocked --add-label status:ready`).code === 0
      },
      readyIssues: () => {
        const res = gh(canonical, "issue list --state open --label status:ready --limit 200 --json number,title,labels,state,body")
        if (res.code !== 0) return "error"
        try {
          return (JSON.parse(res.out || "[]") as any[]).map((raw) => ({
            number: raw.number,
            title: raw.title ?? "",
            labels: (raw.labels ?? []).map((l: any) => (typeof l === "string" ? l : l.name)),
            state: raw.state ?? "OPEN",
            body: raw.body ?? "",
          }))
        } catch {
          return "error"
        }
      },
      prBranches: () => {
        // Open or merged: an issue whose slice PR was closed unmerged may start again.
        const res = gh(canonical, "pr list --state all --limit 500 --json headRefName,state")
        if (res.code !== 0) return "error"
        try {
          return (JSON.parse(res.out || "[]") as any[])
            .filter((p) => String(p.state ?? "").toUpperCase() !== "CLOSED")
            .map((p) => String(p.headRefName ?? ""))
        } catch {
          return "error"
        }
      },
      ...blockerReads(slug),
      leftOpen: () => leftOpen(slug),
      start: async (issue) => (await startSlice!({ issue }, { fromTick: true })).content,
      owed: () => readAutopilot(canonical).owed ?? [],
      setOwed: (list) => {
        updateAutopilot(canonical, (state) => ({ ...state, owed: list.length ? list : undefined }))
      },
      gateNotices: () => readAutopilot(canonical).gateNotices ?? {},
      setGateNotices: (notices) => {
        updateAutopilot(canonical, (state) => ({ ...state, gateNotices: Object.keys(notices).length ? notices : undefined }))
      },
      paused: () => {
        try {
          return autopilotOff(readAutopilot(canonical), Date.now()) !== undefined
        } catch {
          return true // unreadable: stop rather than guess
        }
      },
      dispatchBlocked: async () => {
        const coordinator = readAutopilot(canonical).coordinatorSessionID
        if (!coordinator) return "no coordinator session recorded; run /autopilot on from Build in the main checkout"
        if (!(await sessionAlive(coordinator))) return `the coordinator session ${coordinator} is gone; run /autopilot on from Build in the main checkout`
        return undefined
      },
      log: (message) => console.log(`[oc-worktree] tick: ${message}`),
      pipeline: pipelineDeps(slug),
    })

    /** What the pipeline label pass reads and writes (pipeline.ts, ADR 0022). */
    const pipelineDeps = (slug: { owner: string; name: string }): PipelineDeps => ({
      now: () => Date.now(),
      records: () => listSlices<SliceRecord>(canonical),
      openPRs: () => {
        const res = gh(canonical, `pr list --state open --limit ${OPEN_PR_LIMIT} --json number,headRefName,isDraft,labels,author,body,title`)
        if (res.code !== 0) return "error"
        try {
          return (JSON.parse(res.out || "[]") as any[]).map((raw) => ({
            number: Number(raw.number),
            headRefName: String(raw.headRefName ?? ""),
            isDraft: raw.isDraft === true,
            labels: (raw.labels ?? []).map((l: any) => (typeof l === "string" ? l : l.name)),
            author: String(raw.author?.login ?? ""),
            bot: raw.author?.is_bot === true || /\[bot\]$|^app\//.test(String(raw.author?.login ?? "")),
            body: String(raw.body ?? ""),
            title: String(raw.title ?? ""),
          }))
        } catch {
          return "error"
        }
      },
      waitsFor: blockerReads(slug).waitsFor,
      prView: (number) => fetchPRView(slug.owner, slug.name, number, canonical),
      projectReviewConfig: () => parseReviewConfig(readFrontMatter(canonical), REVIEW_DEFAULTS),
      issue: (number) => {
        const res = gh(canonical, `issue view ${number} --json number,state,labels`)
        if (res.code !== 0) return undefined
        try {
          const raw = JSON.parse(res.out)
          return { number, state: String(raw.state ?? ""), labels: (raw.labels ?? []).map((l: any) => (typeof l === "string" ? l : l.name)) }
        } catch {
          return undefined
        }
      },
      comment: (number, body) => gh(canonical, `pr comment ${number} --body ${shellQuote(body)}`).code === 0,
      adoptions: () => {
        // Every take-over issue, open or closed, so a PR is taken over once.
        // The label is made first, so a repo without it reads an empty list.
        ensureNewLabel(DEPENDENCY_LABEL)
        // Every page, so the record is complete however many there are.
        const res = gh(canonical, `api --paginate ${shellQuote(`repos/${slug.owner}/${slug.name}/issues?state=all&labels=${DEPENDENCY_LABEL}&per_page=100`)} --jq ${shellQuote(".[] | {number, body}")}`)
        if (res.code !== 0) return "error"
        try {
          const found = new Map<number, number>()
          for (const line of res.out.split("\n").filter((l) => l.trim())) {
            const raw = JSON.parse(line)
            const pr = adoptedPR(String(raw.body ?? ""))
            if (pr && !found.has(pr)) found.set(pr, Number(raw.number))
          }
          return found
        } catch {
          return "error"
        }
      },
      createIssue: (title, body, labels) => {
        for (const label of labels) ensureNewLabel(label)
        const file = join(tmpdir(), `oc-adopt-${randomUUID()}.md`)
        try {
          writeFileSync(file, body)
          const res = gh(canonical, `issue create --title ${shellQuote(title)} --body-file ${shellQuote(file)} ${labels.map((l) => `--label ${shellQuote(l)}`).join(" ")}`)
          const number = Number(res.out.trim().match(/\/issues\/(\d+)\s*$/)?.[1] ?? 0)
          return res.code === 0 && number > 0 ? number : undefined
        } finally {
          rmSync(file, { force: true })
        }
      },
      label: (target, number, add, remove) => {
        for (const label of add) ensureNewLabel(label)
        const flags = [...add.map((l) => `--add-label ${shellQuote(l)}`), ...remove.map((l) => `--remove-label ${shellQuote(l)}`)].join(" ")
        if (!flags) return true
        return gh(canonical, `${target} edit ${number} ${flags}`).code === 0
      },
      // The shared CodeRabbit queue (ADR 0032): one file for every repo on
      // this machine; the ask may be for a PR of another repo, hence -R.
      queue: {
        repo: `${slug.owner}/${slug.name}`,
        read: () => readQueue(queuePath()),
        update: (mutate) => updateQueue(queuePath(), mutate),
        post: (repo, number, body) => gh(canonical, `pr comment ${number} -R ${shellQuote(repo)} --body ${shellQuote(body)}`).code === 0,
        label: (number, add, remove) => {
          for (const label of add) ensureNewLabel(label)
          const flags = [...add.map((l) => `--add-label ${shellQuote(l)}`), ...remove.map((l) => `--remove-label ${shellQuote(l)}`)].join(" ")
          return !flags || gh(canonical, `pr edit ${number} ${flags}`).code === 0
        },
      },
    })

    /**
     * The pipeline label pass alone, for ticks that do nothing else (the
     * autopilot is off, or there are no slices): labels only, no worker is
     * woken and nothing is started, so a PR never drops out of review.
     */
    const pipelineOnly = async (): Promise<string> => {
      const release = tryTickLock(canonical)
      if (!release) return "pipeline labels: another tick is running"
      try {
        const slug = repoSlug()
        if (!slug) return "pipeline labels skipped: could not read this checkout's GitHub repository"
        const lines = await pipelinePass(pipelineDeps(slug), { includeOwned: true })
        return lines.length ? `pipeline labels: ${lines.join("; ")}` : ""
      } catch (error: any) {
        return `pipeline labels failed: ${error?.message ?? error}`
      } finally {
        release()
      }
    }

    // ---- doc PRs from their own worktree (docpr_publish) ----
    await ctx.tool.transform((editor: any) => {
      editor.namespace({ name: "docpr", description: "Planning-document PRs, written in their own worktree so the main checkout stays on main" })
      const fileItem = {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
        additionalProperties: false,
      }
      const replaceItem = {
        type: "object",
        properties: { path: { type: "string" }, old: { type: "string" }, new: { type: "string" } },
        required: ["path", "old", "new"],
        additionalProperties: false,
      }
      editor.add({
        name: "publish",
        description:
          "Commit planning documents (docs/prd, docs/spec, docs/roadmap, docs/decisions) on a doc branch and open or update its PR, without touching the main checkout. " +
          "Creates a worktree under the slice worktree root from a fresh origin/main (or from origin/<branch> when the PR branch exists), writes `files` (whole content), applies `replace` (each `old` must occur exactly once) and `remove`, commits with `message`, pushes, opens the PR with `title`/`body` when the branch has none, then removes the worktree and the local branch. " +
          "Returns the PR URL and the full head SHA for the SPEC-APPROVAL-REQUEST line. Call it again on the same branch to revise an open doc PR.",
        input: {
          type: "object",
          properties: {
            branch: { type: "string", description: "spec/<slug>, spec/doc-audit-<date>, spec/roadmap-<item-id>; docs/, audit/ or backup/ prefixes also work" },
            message: { type: "string", description: "commit message" },
            files: { type: "array", items: fileItem, description: "files to write in full, paths relative to the repo root" },
            replace: { type: "array", items: replaceItem, description: "exact text replacements in files already on the branch" },
            remove: { type: "array", items: { type: "string" }, description: "files to delete" },
            title: { type: "string", description: "PR title, used only when the branch has no open PR" },
            body: { type: "string", description: "PR body, used only when the branch has no open PR" },
          },
          required: ["branch", "message"],
          additionalProperties: false,
        },
        options: { namespace: "docpr", codemode: true },
        execute: async (input: DocPRInput, context: any) => {
          const dir = await sessionDir(context?.sessionID)
          if (!isMainCheckout(dir)) {
            return { content: `refused: run docpr_publish from the project's main-checkout session (${canonical}), not from ${dir}` }
          }
          const result = publishDocPR(input, {
            canonical,
            worktreeRoot,
            projectKey: projectID || canonical.split("/").filter(Boolean).pop() || "project",
            git: (cwd, args) => gitArgv(cwd, args, args[0] === "push" || args[0] === "fetch" ? 120_000 : 30_000),
            gh: (cwd, args) => ghArgv(cwd, args),
          })
          console.log(`[oc-worktree] docpr_publish ${input?.branch}: ${result.content.slice(0, 300)}`)
          return { content: result.content }
        },
      })
    })

    /** This server process's start time: a new one is a restart (ADR 0043). */
    const serverStart = () => Date.now() - process.uptime() * 1000

    /** Prompt the live worker of every slice still being built or reviewed (of `only`, when given). */
    const tellWorkers = async (text: string, only: (record: SliceRecord) => boolean = () => true): Promise<{ told: number; failed: number[] }> => {
      let told = 0
      const failed: number[] = []
      for (const record of listSlices<SliceRecord>(canonical)) {
        if (record.state === "blocked" || record.state === "ready" || record.terminal || !record.sessionID) continue
        if (!only(record)) continue
        try {
          if (!(await sessionAlive(record.sessionID))) continue
          await ctx.session.prompt({ sessionID: record.sessionID as any, text, delivery: "queue" } as any)
          told++
        } catch (error: any) {
          failed.push(record.issue)
          console.error(`[oc-worktree] could not tell the worker of #${record.issue}: ${error?.message ?? error}`)
        }
      }
      return { told, failed }
    }

    /** Tell the coordinator that a restart happened and what the autopilot does about it (ADR 0043). */
    const tellRestart = async () => {
      let claimed = false
      const state = updateAutopilot(canonical, (s) => {
        claimed = s.coordinatorOwedNotice === true
        return { ...s, coordinatorOwedNotice: undefined }
      })
      if (!claimed) return
      const until = autopilotHeldUntil(state, Date.now())
      const text = until
        ? `Autopilot is HOLDING in this project: ${autopilotOff(state, Date.now())}. It carries on by itself then if OpenCode stays up; /autopilot on starts it now. Tell the user to check why OpenCode keeps restarting.`
        : "OpenCode restarted. Autopilot was on in this project, so it carries on; running workers are told to continue."
      console.log(`[oc-worktree] tick ${canonical}: ${text}`)
      if (!state.coordinatorSessionID || !(await sessionAlive(state.coordinatorSessionID))) return
      try {
        await ctx.session.prompt({ sessionID: state.coordinatorSessionID as any, text: `${text}\n\n${STATUS_ONLY}`, delivery: "queue" } as any)
      } catch (error: any) {
        console.error(`[oc-worktree] tick: restart notice failed, tried again next tick: ${error?.message ?? error}`)
        updateAutopilot(canonical, (s) => (s.paused === false ? { ...s, coordinatorOwedNotice: true } : s))
      }
    }

    /** One tick for this project: run, report, or turn the autopilot on or off. */
    const runSliceTick = async (requested: "run" | "status" | "pause" | "resume" | "on" | "off" = "run"): Promise<string> => {
      // Every tick first keeps the main checkout on an up-to-date main.
      const note = requested === "run" && ctx.location.directory === canonical ? syncMain() : ""
      if (note) console.log(`[oc-worktree] tick ${canonical}: ${note}`)
      const outcome = await runSliceTickBody(requested)
      return note ? `${note} ${outcome}` : outcome
    }

    const runSliceTickBody = async (requested: "run" | "status" | "pause" | "resume" | "on" | "off" = "run"): Promise<string> => {
      const action = requested === "on" ? "resume" : requested === "off" ? "pause" : requested
      if (ctx.location.directory !== canonical || !existsSync(join(canonical, ".git"))) {
        return `skipped: the slice tick runs only in a project's main checkout (this instance is ${ctx.location.directory})`
      }
      if (action === "pause" || action === "resume") {
        updateAutopilot(canonical, (state) =>
          action === "pause"
            ? { ...state, paused: true, pausedAt: Date.now(), resumedAt: undefined, resumedBoot: undefined, restarts: undefined, heldUntil: undefined, workersOwedResume: undefined, coordinatorOwedNotice: undefined }
            : { ...state, paused: false, pausedAt: undefined, resumedAt: Date.now(), resumedBoot: serverStart(), keepsOn: true, restarts: undefined, heldUntil: undefined, workersOwedResume: undefined, coordinatorOwedNotice: undefined },
        )
        // Workers are paused and resumed here, with the time in each message,
        // so a late PAUSE never outlives the RESUME after it (ADR 0037).
        const { told } = await tellWorkers(workerPauseText(action, Date.now()))
        if (action === "pause") {
          return `autopilot OFF for this project: no new tick starts until /autopilot on, and a pass already running stops before its next slice or start (it finishes the one step it is on). ${told} worker(s) told to pause after the step they are on; /autopilot on resumes them.`
        }
        const coordinator = readAutopilot(canonical).coordinatorSessionID
        return `autopilot ON for this project until you turn it off, also after a restart: every tick tears down merged slices, routes review, conflicts and CI to workers, announces READY and starts status:ready issues. ${told} worker(s) told to carry on. Reports go to ${coordinator ? `this session (${coordinator})` : "no session: none is recorded, so nothing will be started"}.`
      }
      if (action === "status") return autopilotStatus()
      let state: ReturnType<typeof readAutopilot>
      try {
        state = readAutopilot(canonical)
        const boot = serverStart()
        if (noteBoot(state, boot) !== state) {
          state = updateAutopilot(canonical, (current) => noteBoot(current, boot))
        }
        if (state.coordinatorOwedNotice) await tellRestart()
      } catch (error: any) {
        // Never take an unreadable pause flag for "running".
        return `failed: the autopilot state could not be read (${error?.message ?? error}); nothing done`
      }
      const off = autopilotOff(state, Date.now())
      if (off) {
        const labels = await pipelineOnly()
        const outcome = labels ? `${off}; ${labels}` : off
        updateAutopilot(canonical, (s) => ({ ...s, lastTick: { at: Date.now(), outcome: outcome.slice(0, 2000) } }))
        return `${off}: no slice work done (run /autopilot on from Build in the main checkout to start${autopilotHeldUntil(state, Date.now()) ? " now" : ""})${labels ? `; ${labels}` : ""}`
      }
      if (!listSlices<SliceRecord>(canonical).length && !(state.owed ?? []).length) {
        const ready = gh(canonical, "issue list --state open --label status:ready --limit 1 --json number -q length")
        if (ready.code !== 0) {
          const outcome = `failed: could not list ready issues (${ready.out.trim().slice(0, 200)})`
          updateAutopilot(canonical, (s) => ({ ...s, lastTick: { at: Date.now(), outcome } }))
          return outcome
        }
        // Blocked slices are work too: the pass may unblock them.
        const blocked = /^[1-9]/.test(ready.out.trim())
          ? ready
          : gh(canonical, "issue list --state open --label slice --label status:blocked --limit 1 --json number -q length")
        if (blocked.code !== 0) {
          const outcome = `failed: could not list blocked issues (${blocked.out.trim().slice(0, 200)})`
          updateAutopilot(canonical, (s) => ({ ...s, lastTick: { at: Date.now(), outcome } }))
          return outcome
        }
        // Issues made outside planning are work too: triage labels them (ADR 0039).
        const open = /^[1-9]/.test(blocked.out.trim()) ? [] : listOpenIssues(canonical)
        if (open === "error") {
          const outcome = "failed: could not list open issues for triage"
          updateAutopilot(canonical, (s) => ({ ...s, lastTick: { at: Date.now(), outcome } }))
          return outcome
        }
        const owners = ownerLogins(parseReviewConfig(readFrontMatter(canonical), REVIEW_DEFAULTS))
        const idle = !/^[1-9]/.test(blocked.out.trim()) && !open.some((i) => needsTriage(i, owners))
        const slug = idle ? repoSlug() : undefined
        // A ticket its merged PR left open is work too (ADR 0040); so is
        // failing to check, which the pass reports.
        if (idle && !(slug && leftOpen(slug).length)) {
          const labels = await pipelineOnly()
          const outcome = `idle: no slices, nothing ready or blocked, nothing to triage${labels ? `; ${labels}` : ""}`
          updateAutopilot(canonical, (s) => ({ ...s, lastTick: { at: Date.now(), outcome: outcome.slice(0, 2000) } }))
          return outcome
        }
      }
      const release = tryTickLock(canonical)
      if (!release) return "busy: another tick is running for this project"
      try {
        const slug = repoSlug()
        if (!slug) return "skipped: could not read this checkout's GitHub repository"
        const deps = tickDeps(slug)
        // Fenced: if this pass ever loses the lock (it stalled and another
        // tick took over), it stops before its next slice or start.
        const paused = deps.paused
        deps.paused = () => !release.holds() || paused()
        // Claimed before it is sent, so a worker is told once per restart. One
        // whose prompt fails is tried again next tick.
        let owed: true | number[] | undefined
        if (state.workersOwedResume) {
          updateAutopilot(canonical, (s) => {
            owed = s.workersOwedResume
            return { ...s, workersOwedResume: undefined }
          })
        }
        if (owed) {
          const boot = state.resumedBoot ?? serverStart()
          const list = owed as true | number[]
          const { told, failed } = await tellWorkers(workerRestartText(boot), (r) => r.createdAt < boot && (list === true || list.includes(r.issue)))
          if (failed.length) updateAutopilot(canonical, (s) => (s.paused === false && !s.workersOwedResume ? { ...s, workersOwedResume: failed } : s))
          console.log(`[oc-worktree] tick ${canonical}: restarted; ${told} worker(s) told to carry on`)
        }
        const report = await runTick(deps)
        const outcome = report.lines.join("; ") || "nothing to do"
        updateAutopilot(canonical, (s) => ({ ...s, lastTick: { at: Date.now(), outcome: outcome.slice(0, 2000) } }))
        console.log(`[oc-worktree] tick ${canonical}: ${outcome}`)
        return outcome
      } catch (error: any) {
        const outcome = `failed: ${error?.message ?? error}`
        updateAutopilot(canonical, (s) => ({ ...s, lastTick: { at: Date.now(), outcome } }))
        console.error(`[oc-worktree] tick ${canonical} ${outcome}`)
        return outcome
      } finally {
        release()
      }
    }

    const autopilotStatus = async (): Promise<string> => {
      const state = readAutopilot(canonical)
      const ago = (at?: number) => (at ? `${Math.round((Date.now() - at) / 60_000)} min ago` : "never")
      const lines = [
        `autopilot: ${(() => { const off = autopilotOff(state, Date.now()); return off ? `${autopilotHeldUntil(state, Date.now()) ? "ON, but" : "OFF —"} ${off}${state.pausedAt ? ` (${ago(state.pausedAt)})` : ""}` : `ON (since ${ago(state.resumedAt)})` })()}; last tick ${ago(state.lastTick?.at)}${state.lastTick ? ` — ${state.lastTick.outcome}` : ""}`,
        `coordinator session: ${state.coordinatorSessionID ?? "none recorded (run /autopilot on from Build here; nothing is started until then)"}`,
        `slots: maxParallel ${maxParallel}`,
      ]
      for (const record of listSlices<SliceRecord>(canonical)) {
        const alive = record.sessionID ? await sessionAlive(record.sessionID) : false
        const progress = record.progress?.at ? `last change ${ago(record.progress.at)}` : "no activity recorded yet"
        const pending = (record.followUps ?? []).filter((f) => !f.sentAt).map((f) => f.kind)
        lines.push(
          `  #${record.issue} ${record.state}${(record.overlays ?? []).length ? ` [${record.overlays!.join(", ")}]` : ""} — ${record.prURL ?? "no PR yet"} — session ${record.sessionID ?? "-"} (${record.sessionID ? (alive ? "alive" : "gone") : "none"}) — ${progress} — rounds ${record.rounds ?? 0}/${tickOptions.maxRounds}` +
          `${record.waiting ? ` — waiting for ${record.waiting}` : ""}${pending.length ? ` — sending ${pending.join(", ")}` : ""}${record.monitorAt ? ` — monitor polled ${ago(record.monitorAt)}` : " — no monitor poll recorded"}${record.blockedReason ? ` — blocked: ${record.blockedReason}` : ""}`,
        )
      }
      return lines.join("\n")
    }

    // The scheduler (opencode-server's slice-scheduler service) calls this:
    // POST /api/rpc/oc-slices/tick?location[directory]=<main checkout>
    try {
      await (ctx as any).rpc?.register(
        {
          id: "oc-slices",
          methods: {
            tick: {
              input: { type: "object", properties: { action: { type: "string", enum: ["run", "status"] } }, additionalProperties: false },
              output: { type: "object", properties: { result: { type: "string" } }, required: ["result"] },
            },
          },
          events: {},
        },
        { tick: async (input: { action?: "run" | "status" }) => ({ result: await runSliceTick(input?.action ?? "run") }) },
      )
    } catch (error: any) {
      console.error(`[oc-worktree] could not register the oc-slices RPC: ${error?.message ?? error}`)
    }

    return () => { }
  },
})
