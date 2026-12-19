import { Plugin } from "@opencode/plugin"
import { execFile, execSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { REVIEW_DEFAULTS, parseReviewConfig } from "./config"
import {
  claudeGate,
  diffSnapshot,
  isReady,
  parsePRGraphql,
  readyComment,
  readyEpisodes,
  threadGate,
  wakeText,
  watchStorageKey,
  type ClaudeDecision,
  type PRSnapshot,
  type WakeSummary,
} from "./lib"
import { claimNotice, shareClaudeWrite, isClaimed, settleNotice, issueStatus, overlaysAfter, statusRemovalLabels, statusRemovals, type ReadyAnnouncement, type SliceRecord } from "../oc-worktree/lib"
import { readFrontMatter } from "../oc-skills/skills"
import { PIPELINE, STAGE_LABELS, STAGE_LABEL_SPECS } from "../oc-worktree/pipeline"
import { STATUS_ONLY } from "../oc-worktree/owner-decision"
import { ownerLogins, pendingOwnerFeedback } from "../oc-worktree/owner-feedback"
import { feedbackKey, outageOnly, parseRunJobs, parseWorkflowRuns } from "../oc-worktree/tick"
import { readSlice, tryTickLock, updateSlice } from "../shared/slice-store"

/**
 * oc-pr-monitor — namespace "prmon": prmon_watch, prmon_status.
 *
 * A zero-token wait loop: while a watch is active, a plain timer polls GitHub
 * through `gh api graphql` (no model calls). When the snapshot changes, the
 * slice session gets a compact wake prompt listing only the new unresolved
 * threads and failed checks. READY (all threads resolved + ci-ok passed) updates
 * the slice record and notifies the central build session. The watch stays armed
 * for late feedback until the PR merges or closes. More than maxRounds wakes
 * marks the slice BLOCKED. Watches survive a server restart: they are stored in
 * plugin storage and re-armed on setup.
 *
 * The server sets the plugin up once per location, so several instances can
 * poll the same watch. Each tick therefore reloads the stored watch, and every
 * READY announcement is claimed in the slice record first: once per head, and
 * again only after the PR has stopped being ready.
 *
 * Optional per-repo gates (ADR 0018), declared in AGENTS.md `review.reviewers`:
 * READY waits for named thread reviewers, then for one Claude review stage
 * (status:claude-review). Waiting is free: no model calls and no worker wakes.
 */

const sh = (cmd: string, cwd: string, timeoutMs = 60_000): { code: number; out: string } => {
  try {
    const out = execSync(cmd, { cwd, stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs }).toString()
    return { code: 0, out }
  } catch (e: any) {
    return { code: e.status ?? 1, out: (e.stdout?.toString() ?? "") + (e.stderr?.toString() ?? "") }
  }
}

const execFileAsync = (file: string, args: string[], options: any): Promise<{ stdout: Buffer | string; stderr: Buffer | string }> =>
  new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }))
      else resolve({ stdout, stderr })
    })
  })

type WatchRecord = {
  watchID?: string
  slice: number
  pr: number
  sessionID: string
  repoDir: string
  owner: string
  name: string
  round: number
  /** the Claude review the round budget was last reset for (a new review gets its own budget) */
  roundReview?: string
  lastSnapshot?: PRSnapshot
  pendingWake?: WakeSummary
  /** false when the pending wake was an outage and used no round; a retry then classifies it again */
  pendingCharged?: boolean
  prURL?: string
  readyWorkerNotified?: boolean
  readyCommentPosted?: boolean
  readyNotified?: boolean
  /** the head the READY comment was posted for */
  readyHead?: string
  retryTerminalNotification?: "blocked" | "closed"
  active: boolean
  // Optional review gates; carried over when the same PR is watched again.
  startedAt?: number
  reviewedBy?: string[]
  claudeSince?: number
  claudePhase?: "review" | "verify"
  claudeClosedAt?: number
  claudeClosedHead?: string
  claudeNote?: string
  claudeWokenFor?: string
  claudeWakePending?: string
  prLabelled?: boolean
  /** the PR labels the latest poll read */
  seenLabels?: string[]
  gateStatus?: string
  /** the canonical checkout of the project this watch belongs to */
  canonical?: string
}

const CLAUDE_LABEL = "status:claude-review"

// Do not filter by reviewer or bot: CodeRabbit, Kilo, Copilot, security tools
// and humans all produce the same review-thread contract.
const PR_QUERY = `
query($owner:String!,$name:String!,$number:Int!,$cursor:String){
  viewer{login}
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      state
      headRefOid
      createdAt
      reviews(last:100){nodes{state submittedAt author{__typename login}}}
      comments(last:100){pageInfo{hasPreviousPage startCursor} nodes{createdAt updatedAt body author{__typename login}}}
      labels(first:50){nodes{name}}
      labelEvents:timelineItems(itemTypes:[LABELED_EVENT],last:50){nodes{... on LabeledEvent{createdAt label{name}}}}
      reviewThreads(first:100){nodes{id isResolved comments(last:1){nodes{body}}}}
      statusCheckRollup{state contexts(first:100,after:$cursor){pageInfo{hasNextPage endCursor} nodes{... on CheckRun{name conclusion}... on StatusContext{context state}}}}
    }
  }
}`

const COMMENTS_QUERY = `
query($owner:String!,$name:String!,$number:Int!,$before:String!){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      comments(last:100,before:$before){pageInfo{hasPreviousPage startCursor} nodes{createdAt updatedAt body author{__typename login}}}
    }
  }
}`

export default Plugin.define({
  id: "oc-pr-monitor",
  async setup(ctx) {
    const intervalMs = Number((ctx.options as any)?.intervalMs ?? 120_000)
    const maxRounds = Number((ctx.options as any)?.maxRounds ?? 5)
    const option = (name: string, fallback: number) => {
      const value = Number((ctx.options as any)?.[name])
      return Number.isFinite(value) && value > 0 ? value : fallback
    }
    // Defaults only: which gates apply is decided by each repo's front matter.
    const reviewDefaults = {
      threadsTimeoutHours: option("reviewThreadsTimeoutHours", REVIEW_DEFAULTS.threadsTimeoutHours),
      claudeTimeoutHours: option("reviewClaudeTimeoutHours", REVIEW_DEFAULTS.claudeTimeoutHours),
    }
    const reviewConfig = (watch: WatchRecord) => parseReviewConfig(readFrontMatter(watch.repoDir), reviewDefaults)
    const canonical: string = ctx.location.project?.canonical ?? ctx.location.directory
    // ctx.storage is shared by every project's instance of this plugin, so a
    // watch is stored under its own project (ADR 0021). Before this, each
    // instance re-armed every project's watches and stopped the ones whose
    // slice record it could not see.
    const watchKey = (slice: number) => watchStorageKey(canonical, slice)
    // A directory with no git checkout (/, a home or config directory) runs no slices.
    const hasCheckout = existsSync(join(canonical, ".git"))
    const timers = new Map<number, ReturnType<typeof setInterval>>()
    const liveWatches = new Map<number, WatchRecord>()
    const ticking = new Set<number>()
    const stateQueues = new Map<number, Promise<unknown>>()
    const watchQueues = new Map<number, Promise<unknown>>()
    const registrationQueues = new Map<number, Promise<unknown>>()

    const withRegistration = <T>(slice: number, task: () => Promise<T>): Promise<T> => {
      const previous = registrationQueues.get(slice) ?? Promise.resolve()
      const queued = previous.catch(() => undefined).then(task)
      registrationQueues.set(slice, queued)
      const cleanup = () => {
        if (registrationQueues.get(slice) === queued) registrationQueues.delete(slice)
      }
      void queued.then(cleanup, cleanup)
      return queued
    }

    console.log(`[oc-pr-monitor] active (interval ${intervalMs}ms, maxRounds ${maxRounds})`)

    const fetchPage = async (watch: WatchRecord, cursor?: string, query = PR_QUERY, before?: string): Promise<PRSnapshot | undefined> => {
      const args = [
        "api", "graphql",
        "-f", `query=${query}`,
        "-f", `owner=${watch.owner}`,
        "-f", `name=${watch.name}`,
        "-F", `number=${watch.pr}`,
      ]
      if (cursor) args.push("-f", `cursor=${cursor}`)
      if (before) args.push("-f", `before=${before}`)
      try {
        const { stdout } = await execFileAsync("gh", args, {
          cwd: watch.repoDir,
          timeout: 60_000,
          maxBuffer: 10 * 1024 * 1024,
        })
        return parsePRGraphql(JSON.parse(stdout.toString()))
      } catch (e: any) {
        const out = (e?.stdout?.toString() ?? "") + (e?.stderr?.toString() ?? "")
        console.error(`[oc-pr-monitor] graphql failed for PR #${watch.pr}: ${out.trim().slice(0, 200)}`)
        return undefined
      }
    }

    const fetchSnapshot = async (watch: WatchRecord): Promise<{ snapshot: PRSnapshot; complete: boolean } | undefined> => {
      const first = await fetchPage(watch)
      if (!first) return undefined
      // A terminal PR needs no review data; reconcile without waiting for pages.
      if (first.state === "MERGED" || first.state === "CLOSED") return { snapshot: first, complete: true }
      const checks = [...first.checks]
      let page = first.checkPage
      let complete = true
      let pages = 0
      let cursor: string | undefined
      while (page?.hasNextPage) {
        const nextCursor = page.endCursor
        if (!nextCursor || nextCursor === cursor || pages >= 100) {
          complete = false
          break
        }
        cursor = nextCursor
        const next = await fetchPage(watch, cursor)
        if (!next) {
          complete = false
          break
        }
        checks.push(...next.checks)
        page = next.checkPage
        pages++
      }
      if (page?.hasNextPage) complete = false
      // The Claude stage must see its whole exchange, however long the PR's
      // conversation grows.
      let comments = first.comments ?? []
      // Owner feedback (ADR 0036) is read from the whole conversation too.
      const config = reviewConfig(watch)
      let before = config.claude || ownerLogins(config).length ? first.commentCursor : undefined
      for (let older = 0; before; older++) {
        const next: PRSnapshot | undefined = older < 50 ? await fetchPage(watch, undefined, COMMENTS_QUERY, before) : undefined
        if (!next) {
          complete = false
          break
        }
        comments = [...(next.comments ?? []), ...comments]
        before = next.commentCursor === before ? undefined : next.commentCursor
      }
      return { snapshot: { ...first, checks, comments }, complete }
    }

    const gh = (args: string, cwd: string) => sh(`gh ${args}`, cwd)

    // Fails harmlessly when the label already exists.
    const ensureClaudeLabel = (watch: WatchRecord) =>
      void gh(`label create ${CLAUDE_LABEL} --color 5319e7 --description "Waiting for the Claude review or verification."`, watch.repoDir)

    /** Mirror the waiting state on the PR itself, where the reviewer looks. */
    const setPRLabel = (watch: WatchRecord, on: boolean) => {
      // The labels this poll read are the truth; the cache only stands in
      // when there was no read (the tick may have changed the label since).
      const has = watch.seenLabels ? watch.seenLabels.includes(CLAUDE_LABEL) : Boolean(watch.prLabelled)
      if (on === has) return
      if (on) ensureClaudeLabel(watch)
      // Entering the Claude stage swaps out the first stage label in the same
      // edit, so the PR never shows two stages.
      const swap = on && watch.seenLabels?.includes(PIPELINE.inReview) ? ` --remove-label ${PIPELINE.inReview}` : ""
      const update = gh(`pr edit ${watch.pr} --${on ? "add" : "remove"}-label ${CLAUDE_LABEL}${swap}`, watch.repoDir)
      if (update.code === 0) {
        watch.prLabelled = on
        if (watch.seenLabels) watch.seenLabels = on ? [...watch.seenLabels.filter((l) => l !== PIPELINE.inReview), CLAUDE_LABEL] : watch.seenLabels.filter((l) => l !== CLAUDE_LABEL)
      }
      else console.error(`[oc-pr-monitor] PR #${watch.pr}: could not ${on ? "add" : "remove"} ${CLAUDE_LABEL}; will retry`)
    }

    /**
     * The first stage label on a PR that has none: status:in-review, with its
     * plain-English description. A PR that already carries a stage label is
     * left alone (the tick moved it on). Returns a note for a failed edit.
     */
    const labelNewPR = (pr: number, labels: string[], repoDir: string): string => {
      const staged = (list: string[]) => list.some((l) => STAGE_LABELS.includes(l))
      if (staged(labels)) return ""
      // Under the tick's lock, so the tick never labels the PR at the same
      // time; a running tick labels it itself.
      const release = tryTickLock(canonical)
      if (!release) return ""
      try {
        const fresh = gh(`pr view ${pr} --json labels`, repoDir)
        if (fresh.code !== 0) return ""
        try {
          if (staged((JSON.parse(fresh.out).labels ?? []).map((l: any) => String(typeof l === "string" ? l : l?.name ?? "")))) return ""
        } catch {
          return ""
        }
        const spec = STAGE_LABEL_SPECS[PIPELINE.inReview]!
        gh(`label create ${PIPELINE.inReview} --force --color ${spec.color} --description ${JSON.stringify(spec.description)}`, repoDir)
        if (gh(`pr edit ${pr} --add-label ${PIPELINE.inReview}`, repoDir).code === 0) return ""
        console.error(`[oc-pr-monitor] PR #${pr}: could not add ${PIPELINE.inReview}; the tick adds it`)
        return `(could not label PR #${pr} ${PIPELINE.inReview}; the next tick does) `
      } finally {
        release()
      }
    }

    /** Write this watch's Claude memory to the slice record the tick reads. */
    // handoffClearedAt is the tick's (pipeline staleHandoff): carried over, or
    // set here when a late Claude comment reopens a timed-out stage.
    // Returns the memory written when the compare-and-set held, or undefined
    // when another writer (the tick) changed it first: the caller's decision is
    // then stale and must not be carried further this poll.
    const shareClaude = (watch: WatchRecord, observed: SliceRecord["claude"], handoffClearedAt?: number): { written: SliceRecord["claude"] } | undefined => {
      let written: { written: SliceRecord["claude"] } | undefined
      updateSlice<SliceRecord>(canonical, watch.slice, (current) => {
        if (!current) return current
        const next = { since: watch.claudeSince, phase: watch.claudePhase, closedAt: watch.claudeClosedAt, closedHead: watch.claudeClosedHead, note: watch.claudeNote, wokenFor: watch.claudeWokenFor }
        const result = shareClaudeWrite(current.claude, observed, next, handoffClearedAt)
        if (result.written) written = { written: result.written }
        return { ...current, claude: result.claude }
      })
      return written
    }

    // The label stays: the slice tick swaps it for the next stage label in
    // one edit (ADR 0023), so the PR is never left without one.
    const leaveClaudeWait = (watch: WatchRecord) => {
      watch.claudeSince = undefined
    }

    type Channel = "worker" | "comment" | "coordinator"

    /** Change this PR's READY ledger under the slice record's lock. */
    const updateAnnounced = (watch: WatchRecord, change: (known: ReadyAnnouncement | undefined) => ReadyAnnouncement | undefined) => {
      updateSlice<SliceRecord>(canonical, watch.slice, (current) => {
        if (!current) return current
        const next = change(current.announced?.pr === watch.pr ? current.announced : undefined)
        if (next) current.announced = next
        return current
      })
    }

    const forHead = (watch: WatchRecord, known: ReadyAnnouncement | undefined, head: string): ReadyAnnouncement =>
      known?.head === head ? { ...known } : { pr: watch.pr, head, episode: known?.episode ?? 0 }

    /** Changes whenever any instance announces READY or withdraws it. */
    const ledgerState = (watch: WatchRecord) => JSON.stringify(readSlice<SliceRecord>(canonical, watch.slice)?.announced ?? null)

    /** Before announcing, take into account what has demonstrably been sent already. */
    const reconcileAnnounced = (watch: WatchRecord, snapshot: PRSnapshot): ReadyAnnouncement => {
      const head = snapshot.head ?? ""
      const posted = readyEpisodes(snapshot)
      let entry = forHead(watch, undefined, head)
      updateAnnounced(watch, (known) => {
        const next = (entry = forHead(watch, known, head))
        if (!known && posted.length) {
          // The ledger was lost, but the PR shows this head was announced. A watch
          // that still remembers this head knows which notices failed; without
          // that memory, assume they were all sent.
          const remembered = watch.readyHead === head
          Object.assign(next, {
            episode: Math.max(...posted),
            worker: remembered ? Boolean(watch.readyWorkerNotified) : true,
            comment: true,
            coordinator: remembered ? Boolean(watch.readyNotified) : true,
          })
          watch.readyWorkerNotified = next.worker === true
          watch.readyNotified = next.coordinator === true
          watch.readyCommentPosted = true
          watch.readyHead = head
        } else if (!known && (watch.readyHead === undefined || watch.readyHead === head)) {
          // No ledger yet (including watches from before heads were recorded): trust the flags.
          Object.assign(next, { worker: watch.readyWorkerNotified, comment: watch.readyCommentPosted, coordinator: watch.readyNotified })
        } else if (posted.includes(next.episode)) {
          next.comment = true
          watch.readyCommentPosted = true
          watch.readyHead = head
        }
        return next
      })
      return entry
    }

    const sameEntry = (a: ReadyAnnouncement, b: ReadyAnnouncement) => a.head === b.head && a.episode === b.episode

    /**
     * Claim one announcement before sending it; undefined when it is already
     * claimed, or the ledger has moved on to another head or episode.
     */
    const claimReady = (watch: WatchRecord, entry: ReadyAnnouncement, channel: Channel): ReadyAnnouncement | undefined => {
      let claim: ReadyAnnouncement | undefined
      updateAnnounced(watch, (known) => {
        if (!known || !sameEntry(known, entry) || isClaimed(known[channel])) return undefined
        // Pending until confirmed: a claim whose process died is claimable again later.
        claim = { ...known, [channel]: Date.now() }
        return claim
      })
      return claim
    }

    /** The send went through. */
    const confirmReady = (watch: WatchRecord, claim: ReadyAnnouncement, channel: Channel) =>
      updateAnnounced(watch, (known) =>
        known && sameEntry(known, claim) ? { ...known, [channel]: true } : undefined,
      )

    /** The send failed: let a later tick claim it again. */
    const releaseReady = (watch: WatchRecord, claim: ReadyAnnouncement, channel: Channel) =>
      updateAnnounced(watch, (known) =>
        known && sameEntry(known, claim) ? { ...known, [channel]: false } : undefined,
      )

    /**
     * The PR is no longer ready: the next READY must be announced again. A poll
     * passes the ledger it started from, so it cannot withdraw a newer READY.
     */
    const resetReady = (watch: WatchRecord, observed?: string) => {
      if (observed !== undefined && ledgerState(watch) !== observed) return
      watch.readyNotified = false
      watch.readyWorkerNotified = false
      watch.readyCommentPosted = false
      watch.readyHead = undefined
      updateAnnounced(watch, (known) =>
        known && (known.worker || known.comment || known.coordinator)
          ? { pr: known.pr, head: known.head, episode: known.episode + 1 }
          : undefined,
      )
    }

    const setSliceState = (watch: WatchRecord, state: SliceRecord["state"], resume = false, reason?: string): Promise<boolean> => {
      const previous = stateQueues.get(watch.slice) ?? Promise.resolve()
      const queued = previous.catch(() => undefined).then(async () => {
        if (!resume && !isCurrent(watch)) return false
        let record: SliceRecord | undefined
        let applied = false
        record = updateSlice<SliceRecord>(canonical, watch.slice, (current) => {
          record = current
          if (!current) return undefined
          if (current.state === "blocked" && state !== "blocked" && !resume) return current
          // Both present the pushed head to a reviewer, so both wait for it.
          const presents = state === "ready" || state === "claude-review"
          if (presents && (current.state === "building" || current.syncClaim || current.pushPending)) return current
          if (state === "claude-review") current.claudeStage = true
          if (state === "blocked" && current.state !== "blocked") {
            // What the owner's question is built from (ADR 0030).
            Object.assign(current, { blockedReason: reason, blockedQuestion: undefined, blockedKind: undefined, blockedRevision: randomUUID(), blockedAt: Date.now() })
          }
          current.state = state
          current.prURL = watch.prURL ?? current.prURL
          current.pendingLabel = issueStatus(state)
          record = current
          applied = true
          return current
        })
        if (!record || !applied) return false
        const label = record.pendingLabel
        if (label) {
          if (label === "claude-review") ensureClaudeLabel(watch)
          const update = gh(`issue edit ${watch.slice} --add-label status:${label}${statusRemovals(label, record)}`, watch.repoDir)
          if (update.code === 0) {
            updateSlice<SliceRecord>(canonical, watch.slice, (latest) => {
              if (!latest) return latest
              if (latest.pendingLabel === label) latest.pendingLabel = undefined
              latest.overlays = overlaysAfter(latest.overlays, statusRemovalLabels(label, record))
              return latest
            })
          } else {
            console.error(`[oc-pr-monitor] label update failed for slice #${watch.slice}; slice_status will retry`)
          }
        }
        return true
      })
      stateQueues.set(watch.slice, queued)
      const cleanup = () => {
        if (stateQueues.get(watch.slice) === queued) stateQueues.delete(watch.slice)
      }
      void queued.then(cleanup, cleanup)
      return queued
    }

    type Delivery = "delivered" | "failed" | "unconfigured"
    const notifyCoordinator = async (watch: WatchRecord, text: string): Promise<Delivery> => {
      const record = readSlice<SliceRecord>(canonical, watch.slice)
      if (!record?.coordinatorSessionID) {
        console.error(`[oc-pr-monitor] slice #${watch.slice} has no coordinatorSessionID; run slice_status from the central build session to backfill it`)
        return "unconfigured"
      }
      try {
        await ctx.session.prompt({ sessionID: record.coordinatorSessionID, text: `${text}\n\n${STATUS_ONLY}`, delivery: "queue" })
        return "delivered"
      } catch (e: any) {
        console.error("[oc-pr-monitor] coordinator notify failed:", e?.message ?? e)
        return "failed"
      }
    }

    const retryPendingLabel = async (watch: WatchRecord): Promise<void> => {
      const previous = stateQueues.get(watch.slice) ?? Promise.resolve()
      const queued = previous.catch(() => undefined).then(async () => {
        if (!isCurrent(watch)) return
        const current = readSlice<SliceRecord>(canonical, watch.slice)
        if (!current?.pendingLabel) return
        const label = current.pendingLabel
        if (label === "claude-review") ensureClaudeLabel(watch)
        const update = gh(`issue edit ${watch.slice} --add-label status:${label}${statusRemovals(label, current)}`, watch.repoDir)
        if (update.code !== 0) return
        updateSlice<SliceRecord>(canonical, watch.slice, (latest) => {
          if (!latest) return latest
          if (latest.pendingLabel === label) latest.pendingLabel = undefined
          latest.overlays = overlaysAfter(latest.overlays, statusRemovalLabels(label, current))
          return latest
        })
      })
      stateQueues.set(watch.slice, queued)
      const cleanup = () => {
        if (stateQueues.get(watch.slice) === queued) stateQueues.delete(watch.slice)
      }
      void queued.then(cleanup, cleanup)
      await queued
    }

    const isCurrent = (watch: WatchRecord) => watch.active && liveWatches.get(watch.slice) === watch

    const save = (watch: WatchRecord, replace = false): Promise<boolean> => {
      const previous = watchQueues.get(watch.slice) ?? Promise.resolve()
      const queued = previous.catch(() => undefined).then(async () => {
        if (!replace) {
          const stored = (await ctx.storage.get(watchKey(watch.slice))) as WatchRecord | undefined
          if (stored?.watchID && stored.watchID !== watch.watchID) return false
        }
        await ctx.storage.set(watchKey(watch.slice), watch)
        return true
      })
      watchQueues.set(watch.slice, queued)
      const cleanup = () => {
        if (watchQueues.get(watch.slice) === queued) watchQueues.delete(watch.slice)
      }
      void queued.then(cleanup, cleanup)
      return queued
    }

    /**
     * Another instance may have advanced, or replaced, this watch since this one
     * last looked. `active` stays local: it says whether this timer runs.
     */
    const reload = async (watch: WatchRecord) => {
      await watchQueues.get(watch.slice)?.catch(() => undefined)
      const stored = (await ctx.storage.get(watchKey(watch.slice))) as WatchRecord | undefined
      // A registration in this instance replaces the watch object itself.
      if (!stored || registrationQueues.has(watch.slice) || !isCurrent(watch)) return
      // Every directory of a project runs its own instance, and each re-arms the
      // same watch. Once one of them stops it, the others stop too.
      if (stored.watchID === watch.watchID && stored.active === false) {
        await stop(watch)
        return
      }
      for (const key of Object.keys(watch) as (keyof WatchRecord)[]) if (!(key in stored)) delete watch[key]
      Object.assign(watch, stored, { active: true })
    }

    const stop = async (watch: WatchRecord) => {
      watch.active = false
      if (liveWatches.get(watch.slice) === watch) {
        const t = timers.get(watch.slice)
        if (t) clearInterval(t)
        timers.delete(watch.slice)
        liveWatches.delete(watch.slice)
      }
      await save(watch)
    }

    /** The round cap: mark the slice BLOCKED and hand it to the human. */
    const block = async (watch: WatchRecord, snapshot: PRSnapshot) => {
      console.log(`[oc-pr-monitor] slice #${watch.slice} BLOCKED after ${maxRounds} rounds`)
      gh(
        `issue comment ${watch.slice} --body "BLOCKED: the PR did not converge within ${maxRounds} review rounds. Latest open threads: ${snapshot.threads.filter((t) => !t.resolved).length}. Needs human attention."`,
        watch.repoDir,
      )
      if (!await setSliceState(watch, "blocked", false, `The PR did not converge within ${maxRounds} review rounds: each fix led to more feedback. Open review threads at the last check: ${snapshot.threads.filter((t) => !t.resolved).length}.`) || !isCurrent(watch)) return
      leaveClaudeWait(watch)
      watch.retryTerminalNotification = "blocked"
      // Persist the notification intent before awaiting the worker handover so a
      // restart cannot lose the coordinator notice.
      await save(watch)
      await ctx.session
        .prompt({
          sessionID: watch.sessionID,
          text: `Slice #${watch.slice} is BLOCKED after ${maxRounds} review rounds. If you pushed fixes for a Claude review you have not answered yet, post the contract response comment for it first (each item fixed with its commits, or declined with a reason). Then post a short handover summary and go idle.`,
          delivery: "queue",
        })
        .catch(() => { })
      const delivery = await notifyCoordinator(watch, `Slice #${watch.slice} / PR #${watch.pr} is BLOCKED after ${maxRounds} review rounds. See the slice issue for the summary${watch.prURL ? ` and PR: ${watch.prURL}` : ""}.`)
      if (!isCurrent(watch)) return
      if (delivery === "delivered") await stop(watch)
      else await save(watch)
    }

    const tick = async (watch: WatchRecord) => {
      if (!isCurrent(watch)) return
      await reload(watch)
      if (!isCurrent(watch)) return
      const durable = readSlice<SliceRecord>(canonical, watch.slice)
      if (!isCurrent(watch)) return
      if (!durable) {
        console.log(`[oc-pr-monitor] slice #${watch.slice} record removed — stopping the watch`)
        await stop(watch)
        return
      }
      await retryPendingLabel(watch)
      // Tells the slice tick this slice's monitor is alive (ADR 0021).
      // With the session it prompts: after the tick hands the slice to a new
      // session, this watch no longer reaches the worker (ADR 0021).
      updateSlice<SliceRecord>(canonical, watch.slice, (current) => (current ? { ...current, monitorAt: Date.now(), monitorSession: watch.sessionID } : current))
      const observed = ledgerState(watch)
      const fetched = await fetchSnapshot(watch)
      if (!isCurrent(watch)) return
      if (!fetched) return
      const snapshot = fetched.snapshot
      watch.seenLabels = snapshot.labels
      if (snapshot.state === "MERGED" || snapshot.state === "CLOSED") setPRLabel(watch, false)
      if (snapshot.state === "MERGED") {
        console.log(`[oc-pr-monitor] PR #${watch.pr} merged — stopping the watch`)
        // One merge notice per slice: claimed in the shared record, so another
        // instance of this plugin, or the slice tick (ADR 0021), sends none.
        // While another sender holds the claim, poll again: it may fail.
        const update = (mutate: (current: SliceRecord | undefined) => SliceRecord | undefined) => updateSlice<SliceRecord>(canonical, watch.slice, mutate)
        const claimedAt = Date.now()
        const claim = claimNotice(update, "merged", claimedAt)
        if (claim === "busy") return
        if (claim === "sent") {
          await stop(watch)
          return
        }
        const delivery = await notifyCoordinator(
          watch,
          `PR #${watch.pr} for slice #${watch.slice} is MERGED${watch.prURL ? `: ${watch.prURL}` : ""}. Run slice_finish for slice #${watch.slice} now — it stops the worker, tears down the sandbox, removes the worktree and branch, and deletes the worker session, and refuses to remove dirty or unpushed work. Report the result and close the epic if complete. The slice tick (ADR 0021) also tears merged slices down and starts newly unblocked slices into the free slot.`,
        )
        settleNotice(update, delivery === "delivered", claimedAt)
        if (!isCurrent(watch)) return
        if (delivery === "delivered") await stop(watch)
        else await save(watch)
        return
      }
      if (snapshot.state === "CLOSED") {
        if (!await setSliceState(watch, "blocked", false, `PR #${watch.pr} was closed without merging: reopen it, or drop the slice.`) || !isCurrent(watch)) return
        watch.retryTerminalNotification = "closed"
        await save(watch)
        const delivery = await notifyCoordinator(watch, `PR #${watch.pr} for slice #${watch.slice} was CLOSED without merging. The user needs to decide whether to reopen it or close the slice.`)
        if (!isCurrent(watch)) return
        if (delivery === "delivered") await stop(watch)
        else await save(watch)
        return
      }

      // Only an open PR needs the full check list; terminal states were handled above.
      if (!fetched.complete) return
      // Feedback can resume the slice while the fetch is in flight; use the
      // durable state observed after it, not the state read before the poll.
      const fresh = readSlice<SliceRecord>(canonical, watch.slice)
      if (!isCurrent(watch)) return
      if (!fresh) {
        await stop(watch)
        return
      }

      if (fresh.state === "blocked") {
        if (watch.retryTerminalNotification) {
          const kind = watch.retryTerminalNotification
          const text = kind === "closed"
            ? `PR #${watch.pr} for slice #${watch.slice} was CLOSED without merging. The user needs to decide whether to reopen it or close the slice.`
            : `Slice #${watch.slice} / PR #${watch.pr} is BLOCKED after ${maxRounds} review rounds. See the slice issue for the summary${watch.prURL ? ` and PR: ${watch.prURL}` : ""}.`
          const delivery = await notifyCoordinator(watch, text)
          if (!isCurrent(watch)) return
          if (delivery === "delivered") await stop(watch)
          else await save(watch)
        } else {
          await stop(watch)
        }
        return
      }

      // Another instance announced or withdrew READY while this one was fetching:
      // this answer may be older than what it acted on. Poll again instead.
      if (ledgerState(watch) !== observed) return

      if (fresh.state === "building") {
        // slice_message owns the worker until it fixes and explicitly re-watches.
        leaveClaudeWait(watch)
        resetReady(watch, observed)
        await save(watch)
        return
      }

      const wasReady = fresh.state === "ready"
      const diff = diffSnapshot(watch.lastSnapshot, snapshot)
      const retrying = Boolean(watch.pendingWake)
      const seen: PRSnapshot = { threads: snapshot.threads, checks: snapshot.checks, state: snapshot.state }

      const config = reviewConfig(watch)
      if (config.errors.length) console.warn(`[oc-pr-monitor] ignoring the review block in AGENTS.md: ${config.errors.join("; ")}`)
      const now = Date.now()
      const openedAt = Date.parse(snapshot.createdAt ?? "") || (watch.startedAt ??= now)
      const reviewers = threadGate(snapshot, config.threads, now, openedAt, watch.reviewedBy)
      // Waiting only: the shared CodeRabbit queue (ADR 0032) is the one asker.
      watch.reviewedBy = reviewers.reviewed
      const baseReady = isReady(snapshot) && reviewers.waiting.length === 0
      // Owner feedback the worker has not answered holds READY and keeps its
      // stage; the slice tick sends it (ADR 0036). Owners come from the main
      // checkout, never the slice's own AGENTS.md.
      const ownerWaiting = fresh.ownerFeedbackSince !== undefined && fetched.complete &&
        pendingOwnerFeedback(snapshot, ownerLogins(parseReviewConfig(readFrontMatter(canonical), reviewDefaults)), fresh.ownerFeedbackSince).length > 0

      let claude: ClaudeDecision | undefined
      // The shared memory this poll decides from; updates are conditional on it.
      let sharedClaude: SliceRecord["claude"]
      if (baseReady && config.claude) {
        // One Claude memory per slice, shared with the slice tick (ADR 0021):
        // the record's wins, so a stage the tick closed stays closed here too.
        // A field the record has cleared (say, the tick closed a wait and
        // dropped its deadline) stays cleared: an old deadline must not time
        // out the next wait at once.
        sharedClaude = fresh.claude
        if (fresh.claude) {
          const shared = fresh.claude
          watch.claudeSince = shared.since
          watch.claudePhase = shared.phase
          watch.claudeClosedAt = shared.closedAt
          watch.claudeClosedHead = shared.closedHead
          watch.claudeNote = shared.note
          watch.claudeWokenFor = shared.wokenFor
        }
        claude = claudeGate({
          snapshot,
          reviewer: config.claude,
          pr: watch.pr,
          now,
          memory: { since: watch.claudeSince, phase: watch.claudePhase, closedAt: watch.claudeClosedAt, closedHead: watch.claudeClosedHead, note: watch.claudeNote, wokenFor: watch.claudeWokenFor },
          log: (message) => console.warn(`[oc-pr-monitor] PR #${watch.pr}: ${message}`),
        })
        if (claude.reopened) {
          watch.claudeClosedAt = watch.claudeClosedHead = watch.claudeNote = watch.claudeSince = watch.claudeWokenFor = undefined
          const shared = shareClaude(watch, sharedClaude, claude.late ? now : undefined)
          if (!shared) {
            // The tick moved the shared memory first: this decision was made on
            // an old reading. Drop it and decide again on the next poll.
            await save(watch)
            return
          }
          sharedClaude = shared.written
        }
      }
      watch.gateStatus = reviewers.waiting.length
        ? `waiting for a review from ${reviewers.waiting.join(", ")}`
        : claude && claude.action !== "ready" ? `Claude stage: ${claude.action}` : undefined

      // Claude has not answered yet: wait without waking anyone.
      if (claude?.action === "wait") {
        watch.pendingWake = undefined
        watch.lastSnapshot = seen
        if (fresh.state !== "claude-review") {
          if (!await setSliceState(watch, "claude-review")) {
            await save(watch) // blocked, or deferred by a sync or pending push
            return
          }
          if (!isCurrent(watch)) return
        }
        // A re-watch keeps the running deadline; a new phase starts its own.
        if (watch.claudeSince === undefined || watch.claudePhase !== claude.phase) {
          watch.claudeSince = now
          watch.claudePhase = claude.phase
          const shared = shareClaude(watch, sharedClaude)
          if (shared) sharedClaude = shared.written
        }
        setPRLabel(watch, !ownerWaiting)
        resetReady(watch, observed)
        if (wasReady) {
          await notifyCoordinator(watch, `PR #${watch.pr} for slice #${watch.slice} is no longer READY: it is back with Claude (new commits after Claude's sign-off, or claude:rereview).`)
        }
        await save(watch)
        return
      }

      if (claude?.action === "wake") {
        leaveClaudeWait(watch)
        // A new Claude review (a first review, or the owner's claude:rereview)
        // gets its own round budget: rounds spent before it are not held
        // against the fixes it asks for.
        if (!claude.key.endsWith(" correction") && watch.roundReview !== claude.review.key) {
          watch.roundReview = claude.review.key
          watch.round = 0
        }
        if (fresh.state !== "in-review") {
          if (!await setSliceState(watch, "in-review") || !isCurrent(watch)) return
          if (wasReady) {
            await notifyCoordinator(watch, `PR #${watch.pr} for slice #${watch.slice} is no longer READY: claude:rereview brought new Claude items, now with the worker.`)
          }
        }
        resetReady(watch, observed)
        // The slice tick sends the Claude items to the worker (ADR 0021): it
        // owns the Claude stage across sessions and restarts, counts the round
        // and sets status:changes-requested. The monitor only keeps waiting.
        watch.pendingWake = undefined
        watch.lastSnapshot = seen
        await save(watch)
        return
      }

      if (baseReady && !ownerWaiting && (!claude || claude.action === "ready")) {
        if (claude?.action === "ready") {
          watch.claudeClosedAt ??= now
          watch.claudeClosedHead = snapshot.head ?? watch.claudeClosedHead
          watch.claudeNote = claude.note
          watch.claudeSince = undefined
          shareClaude(watch, sharedClaude)
        }
        leaveClaudeWait(watch)
        const notes = [...reviewers.notes, ...(claude?.action === "ready" && claude.note ? [claude.note] : [])]
        const noted = notes.map((n) => ` ${n}.`).join("")
        if (fresh.state !== "ready") {
          console.log(`[oc-pr-monitor] PR #${watch.pr} is READY — status:ready`)
          if (!await setSliceState(watch, "ready")) {
            const current = readSlice<SliceRecord>(canonical, watch.slice)
            if (!current || current.state === "blocked") {
              await stop(watch)
              return
            }
            // Deferred (for example a sync claim or a pending push); keep the
            // watch alive and retry the transition on a later poll.
            await save(watch)
            return
          }
          if (!isCurrent(watch)) return
        }
        watch.pendingWake = undefined
        watch.lastSnapshot = seen
        const head = snapshot.head ?? ""
        const entry = reconcileAnnounced(watch, snapshot)
        const workerClaim = claimReady(watch, entry, "worker")
        if (workerClaim) {
          try {
            await ctx.session.prompt({
              sessionID: watch.sessionID,
              text: `PR #${watch.pr} is READY (all threads resolved, ci-ok green).${noted} Go idle; the monitor remains armed for late feedback until merge.`,
              delivery: "queue",
            })
            watch.readyWorkerNotified = true
            confirmReady(watch, workerClaim, "worker")
          } catch (e: any) {
            releaseReady(watch, workerClaim, "worker")
            console.error("[oc-pr-monitor] READY worker notify failed:", e?.message ?? e)
          }
        }
        if (!isCurrent(watch)) return
        const beforeComment = readSlice<SliceRecord>(canonical, watch.slice)
        if (!beforeComment || beforeComment.state !== "ready") {
          if (!beforeComment || beforeComment.state === "blocked") await stop(watch)
          else await save(watch)
          return
        }
        const commentClaim = claimReady(watch, entry, "comment")
        if (commentClaim) {
          const comment = gh(`pr comment ${watch.pr} --body "${readyComment(notes, commentClaim)}"`, watch.repoDir)
          if (comment.code === 0) {
            confirmReady(watch, commentClaim, "comment")
            watch.readyCommentPosted = true
            watch.readyHead = head
          } else {
            releaseReady(watch, commentClaim, "comment")
          }
        }
        const coordinatorClaim = claimReady(watch, entry, "coordinator")
        if (coordinatorClaim) {
          const delivery = await notifyCoordinator(
            watch,
            `Slice #${watch.slice} / PR #${watch.pr} is READY for user review and testing${watch.prURL ? `: ${watch.prURL}` : ""}. All review threads are resolved and ci-ok is green.${noted} If the user finds a problem, use slice_message to wake the existing worker; never merge.`,
          )
          if (delivery !== "delivered") releaseReady(watch, coordinatorClaim, "coordinator")
          else confirmReady(watch, coordinatorClaim, "coordinator")
          if (!isCurrent(watch)) return
          const latest = readSlice<SliceRecord>(canonical, watch.slice)
          if (!latest || latest.state === "blocked") {
            await stop(watch)
            return
          }
          if (latest.state !== "ready") {
            await save(watch)
            return
          }
          if (delivery === "delivered") watch.readyNotified = true
        }
        await save(watch)
        return
      }

      leaveClaudeWait(watch)
      resetReady(watch, observed)
      if (fresh.state === "claude-review" && (!await setSliceState(watch, "in-review") || !isCurrent(watch))) return

      if (wasReady) {
        if (!await setSliceState(watch, "in-review")) {
          await stop(watch)
          return
        }
        await notifyCoordinator(watch, `PR #${watch.pr} for slice #${watch.slice} is no longer READY after a new commit, comment or check change. The worker will handle any actionable feedback before it is presented again.`)
      }

      if (diff.newUnresolvedThreads.length === 0 && diff.failedChecks.length === 0) {
        watch.pendingWake = undefined
        watch.lastSnapshot = seen
        await save(watch) // pending checks need no model call; a later failure or READY will wake us
        return
      }

      const key = feedbackKey(snapshot)
      // The slice tick already delivered this exact feedback (the monitor was
      // down then): don't prompt it again, just move past it.
      if (key && (fresh.followUps ?? []).some((f) => f.key === key && f.sentAt)) {
        watch.pendingWake = undefined
        watch.lastSnapshot = seen
        await save(watch)
        return
      }
      // CI that never started (an outage) is woken on but is not a round (ADR 0035).
      // A retry of a wake that used a round is not charged again; a retry of an
      // outage wake is classified again, so a real failure since then counts.
      const charged = retrying && watch.pendingCharged !== false
      const outage = !charged && diff.newUnresolvedThreads.length === 0 && outageOnly(snapshot, {
        workflowRuns: (query) => {
          const res = gh(`api 'repos/{owner}/{repo}/actions/runs?${"head" in query ? `head_sha=${query.head}&` : ""}per_page=10'`, watch.repoDir)
          return res.code !== 0 ? "error" : parseWorkflowRuns(res.out)
        },
        runJobs: (runID) => {
          const res = gh(`api 'repos/{owner}/{repo}/actions/runs/${runID}/jobs?filter=latest&per_page=100'`, watch.repoDir)
          return res.code !== 0 ? "error" : parseRunJobs(res.out)
        },
      })
      if (!charged && !outage) {
        watch.round += 1
        // Rounds are counted in the slice record too, shared with the slice tick.
        if (key) {
          updateSlice<SliceRecord>(canonical, watch.slice, (current) => {
            if (!current || (current.roundKeys ?? []).includes(key)) return current
            return { ...current, rounds: (current.rounds ?? 0) + 1, roundKeys: [...(current.roundKeys ?? []), key].slice(-20) }
          })
        }
      }
      if (Math.max(watch.round, readSlice<SliceRecord>(canonical, watch.slice)?.rounds ?? 0) > maxRounds) {
        await block(watch, snapshot)
        return
      }

      const text = wakeText(watch.slice, watch.pr, diff, watch.round)
      try {
        await ctx.session.prompt({ sessionID: watch.sessionID, text, delivery: "queue" })
        // The slice tick will not send this same feedback again.
        if (key) {
          updateSlice<SliceRecord>(canonical, watch.slice, (current) =>
            current ? { ...current, monitorSent: [...(current.monitorSent ?? []).filter((k) => k !== key), key].slice(-20) } : current)
        }
        watch.pendingWake = undefined
        watch.pendingCharged = undefined
        watch.lastSnapshot = seen
        console.log(`[oc-pr-monitor] woke slice #${watch.slice} (round ${watch.round})`)
      } catch (e: any) {
        watch.pendingWake = diff
        watch.pendingCharged = charged || !outage
        console.error("[oc-pr-monitor] wake failed:", e?.message ?? e)
      }
      await save(watch)
    }

    const arm = async (watch: WatchRecord) => {
      if (!watch.active) return
      watch.watchID ??= randomUUID()
      liveWatches.set(watch.slice, watch)
      const previous = timers.get(watch.slice)
      if (previous) clearInterval(previous)
      timers.set(
        watch.slice,
        setInterval(() => {
          if (ticking.has(watch.slice) || !isCurrent(watch)) return
          ticking.add(watch.slice)
          void tick(watch)
            .catch((e) => console.error("[oc-pr-monitor] tick failed:", e))
            .finally(() => ticking.delete(watch.slice))
        }, intervalMs),
      )
    }

    // Re-arm this project's watches that survived a restart or an idle
    // instance being disposed. Other projects' watches are never touched.
    const rearm = async (prefix: string, adopt: (key: string, watch: WatchRecord) => Promise<WatchRecord | undefined>) => {
      let after: string | undefined
      do {
        const page = await ctx.storage.scan({ prefix, after, limit: 200 })
        for (const entry of page.entries) {
          const watch = await adopt(entry.key, entry.value as unknown as WatchRecord)
          if (watch?.active) {
            console.log(`[oc-pr-monitor] re-armed watch for slice #${watch.slice} (PR #${watch.pr}, round ${watch.round})`)
            await arm(watch)
          }
        }
        after = page.next
      } while (after)
    }
    if (hasCheckout) {
      await rearm(watchKey(0).replace(/0$/, ""), async (_key, watch) => (watch?.canonical === undefined || watch.canonical === canonical ? watch : undefined))
      // Watches stored before project scoping: adopt one only when this
      // project's slice record names the watch's worktree.
      await rearm("watches/", async (key, watch) => {
        if (!/^watches\/\d+$/.test(key) || !watch?.slice) return undefined
        const record = readSlice<SliceRecord>(canonical, watch.slice)
        if (!record || !watch.repoDir || record.directory !== watch.repoDir) return undefined
        if (await ctx.storage.get(watchKey(watch.slice))) return undefined
        const adopted = { ...watch, canonical }
        await ctx.storage.set(watchKey(watch.slice), adopted)
        await ctx.storage.remove(key)
        return adopted
      })
    }

    await ctx.tool.transform((editor: any) => {
      editor.namespace({ name: "prmon", description: "The zero-token PR wait loop (blueprint §7.3)" })

      editor.add({
        name: "watch",
        description: "Watch a PR until merge: wake the worker on feedback, notify the coordinator on READY/BLOCKED/MERGED, and keep watching after READY for late changes.",
        input: {
          type: "object",
          properties: { slice: { type: "number" }, pr: { type: "number" } },
          required: ["slice", "pr"],
          additionalProperties: false,
        },
        options: { namespace: "prmon", codemode: true },
        execute: (input: { slice: number; pr: number }, context: any) => withRegistration(input.slice, async () => {
          const repoDir: string = context?.sessionID
            ? await ctx.session
              .get({ sessionID: context.sessionID })
              .then((s: any) => s?.location?.directory)
              .catch(() => ctx.location.directory)
            : ctx.location.directory
          const view = gh(`pr view ${input.pr} --json url,headRefName,headRefOid,labels`, repoDir)
          if (view.code !== 0) return { content: `BLOCKED: gh pr view ${input.pr} failed: ${view.out.trim().slice(0, 200)}` }
          let url: string
          let headRefName: string
          let headOid: string
          let prLabels: string[]
          try {
            const detail = JSON.parse(view.out)
            url = String(detail.url ?? "")
            headRefName = String(detail.headRefName ?? "")
            headOid = String(detail.headRefOid ?? "")
            prLabels = (detail.labels ?? []).map((l: any) => String(typeof l === "string" ? l : l?.name ?? ""))
          } catch {
            return { content: `BLOCKED: could not parse gh pr view ${input.pr}` }
          }
          const m = url.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/)
          if (!m) return { content: `BLOCKED: could not read owner/repo from ${url}` }
          const sliceRecord = readSlice<SliceRecord>(canonical, input.slice)
          if (!sliceRecord) return { content: `BLOCKED: no active slice record for #${input.slice}` }
          if (sliceRecord.branch !== headRefName) {
            return { content: `BLOCKED: PR #${input.pr} belongs to ${headRefName}, not slice #${input.slice} (${sliceRecord.branch})` }
          }
          if (sliceRecord.pushPending) {
            // A synced in-review branch must reach the PR before READY is allowed;
            // re-registering alone does not acknowledge the pending push.
            const commit = sliceRecord.pushCommit
            if (commit) {
              const contained = headOid === commit || sh(`git merge-base --is-ancestor ${commit} ${headOid}`, repoDir, 30_000).code === 0
              if (!contained) {
                return { content: `BLOCKED: PR #${input.pr} head ${headOid || "(unknown)"} does not include the synced commit ${commit}; push the branch before re-watching` }
              }
            }
            updateSlice<SliceRecord>(canonical, input.slice, (current) => {
              if (!current) return current
              current.pushPending = undefined
              current.pushCommit = undefined
              return current
            })
          }
          const watch: WatchRecord = {
            watchID: randomUUID(),
            slice: input.slice,
            pr: input.pr,
            sessionID: context?.sessionID ?? "",
            repoDir,
            owner: m[1]!,
            name: m[2]!,
            round: 0,
            prURL: url,
            readyWorkerNotified: false,
            readyCommentPosted: false,
            readyNotified: false,
            active: true,
            canonical,
          }
          const previous = liveWatches.get(input.slice)
          const stored = (await ctx.storage.get(watchKey(input.slice))) as WatchRecord | undefined
          if (stored?.pr === input.pr) {
            const { startedAt, reviewedBy, claudeSince, claudePhase, claudeClosedAt, claudeClosedHead, claudeNote, claudeWokenFor, prLabelled } = stored
            Object.assign(watch, { startedAt, reviewedBy, claudeSince, claudePhase, claudeClosedAt, claudeClosedHead, claudeNote, claudeWokenFor, prLabelled })
            const { readyWorkerNotified, readyCommentPosted, readyNotified, readyHead } = stored
            Object.assign(watch, { readyWorkerNotified, readyCommentPosted, readyNotified, readyHead })
          }
          // Work was handed back to the worker since the last READY.
          if (sliceRecord.state === "building" || sliceRecord.state === "blocked") resetReady(watch)
          try {
            await save(watch, true)
            if (!await setSliceState(watch, "in-review", true)) throw new Error("slice state update was rejected")
          } catch (e: any) {
            if (previous) await save(previous, true).catch(() => false)
            else await ctx.storage.remove(watchKey(input.slice)).catch(() => { })
            return { content: `BLOCKED: could not register the replacement watch: ${e?.message ?? e}` }
          }
          await arm(watch)
          // A new PR is never unlabelled (ADR 0023): status:in-review from the
          // moment it is watched; the tick owns the stage label from then on.
          const labelled = labelNewPR(input.pr, prLabels, repoDir)
          return { content: `${labelled}watching PR #${input.pr} (slice #${input.slice}): interval ${intervalMs}ms, round cap ${maxRounds}. Going idle — the monitor wakes this session only on change.` }
        }),
      } as any)

      editor.add({
        name: "status",
        description: "Report the watch for a slice: round, open threads, checks, state.",
        input: { type: "object", properties: { slice: { type: "number" } }, required: ["slice"], additionalProperties: false },
        options: { namespace: "prmon", codemode: true },
        execute: async (input: { slice: number }) => {
          const watch = (await ctx.storage.get(watchKey(input.slice))) as WatchRecord | undefined
          if (!watch) return { content: `no watch for slice #${input.slice}` }
          const snapshot = watch.lastSnapshot
          const errors = reviewConfig(watch).errors
          return {
            content:
              (errors.length ? `review config ignored (no gates): ${errors.join("; ")}\n` : "") +
              (watch.gateStatus ? `${watch.gateStatus}\n` : "") +
              `slice #${watch.slice} — PR #${watch.pr} — round ${watch.round}/${maxRounds} — ${watch.active ? "watching" : "stopped"}\n` +
              `threads open: ${snapshot ? snapshot.threads.filter((t) => !t.resolved).length : "?"}\n` +
              `checks: ${snapshot ? snapshot.checks.map((c) => `${c.name}:${c.state}`).join(", ") || "none reported" : "no snapshot yet"}`,
          }
        },
      } as any)
    })

    return () => {
      for (const t of timers.values()) clearInterval(t)
      timers.clear()
    }
  },
})
