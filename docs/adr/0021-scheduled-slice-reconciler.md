# 0021 — Slices keep moving on schedules, with GitHub as the source of truth

Status: proposed (2026-12-10)

## Context

### The incident (RoborewDev/blocshed, 10 Dec 2026)

Slices #73–#76 were queued with `maxParallel` 3. Only #73 ran. Its PR #77
opened at 01:21 and its last commit landed at 01:57. At 03:06 the Claude review
stage posted a valid `claude-review v1` review (changes-needed, C1
recommended). blocshed's `AGENTS.md` declares the `claude` reviewer
(`authors: [roborew]`, `timeout_hours: 3`).

After that, nothing happened. The worker was never woken with C1. No READY with
a "not received within 3 h" note arrived by ~06:06. The coordinator never
heard anything, so #74–#76 never started.

### Root cause

> **PENDING: the server logs.** This section is completed from
> `docker inspect`/`docker events`/`docker logs` for 00:00–08:00 UTC
> on 10 Dec before this ADR is accepted. What the code already shows:

1. **Every wait lived in one process's timers.** `oc-pr-monitor` polls with an
   in-process `setInterval` per watch. The Claude wake, the Claude timeout,
   READY, BLOCKED and MERGED all depend on that timer firing. If the timer is
   not running, none of them happen, and nothing else notices.
2. **Watches are re-armed only when the plugin is set up, and plugins are set
   up per project location, on first use.** After a restart (OOM kill, image
   rebuild, Docker restart) blocshed's `oc-pr-monitor` is not set up until a
   client opens a blocshed session or a tool call touches that location. Until
   then its stored watch is inert, even though it is marked `active`.
3. **The coordinator is purely reactive.** `notifyCoordinator` fires only on
   READY, BLOCKED, MERGED or CLOSED. Dispatch of the next slice is a model
   decision in the central session (`oc-build-gateway` step 5), and that
   session only runs when something prompts it. One dead timer therefore
   stalls the whole queue.
4. **Slots are held while nobody works.** `slice_start` counts every
   `building`, `in-review` and `claude-review` record as a busy slot. A slice
   waiting hours for the Claude stage or for a merge holds a slot it does not
   use.
5. **Conflicts are nobody's job.** When another PR merges, a now-conflicting
   PR sits there. `slice_sync` merges `origin/main` only into `building`
   slices, and only when the coordinator runs it after a merge.

(1)–(3) explain the stall. (4) and (5) would have slowed the queue even with a
live timer.

## Decision

**No correctness may depend on a session, a timer or a process staying alive.**
Every scheduled job is idempotent and rebuilds its view from GitHub (PR state,
`mergeable`, labels, checks, the `claude-review v1` comments) and the slice
store under the canonical checkout's `.git/opencode/`. A restart loses nothing:
the next run carries on.

### 1. One tick, run on a schedule

`oc-worktree` gains one pure-code entry point, the **slice tick**. It makes no
model calls. Each run does, in order, for one project:

1. **Merge-watch and cleanup** (section 4).
2. **Reconcile** each open slice PR (section 3).
3. **Dispatch** into free slots (section 5).
4. **Heartbeat**: note stuck slices (section 7).

The tick is exposed three ways, all calling the same function:

- as an OpenCode RPC method, `POST /api/rpc/oc-slices/tick?location[directory]=<canonical>`;
- as the `slice_tick` tool and the `/autopilot` command (status, pause,
  resume, run now), so it is managed from inside OpenCode;
- from the in-session monitor's merge event, when the monitor is alive.

**The schedule** is a small `slice-scheduler` service in opencode-server's
`docker-compose.yml`: a shell loop in a minimal container that, every
`SLICE_TICK_MINUTES` (default 10), lists the server's registered projects
through the API and calls the tick RPC for each. It starts and restarts with
the stack (`restart: unless-stopped`), so nobody has to run anything on the
host. Calling the RPC for a location also sets that location's plugins up, so
within one interval of a restart every project's `oc-pr-monitor` watches are
re-armed too. That alone closes cause (2).

A project-wide lock in the slice store (the same pid-checked lock files the
store already uses) lets only one tick run per project at a time. A second
caller returns `busy` straight away.

**Pausing** is a flag in the slice store, set by `/autopilot pause` (or
`slice_tick` with `pause: true`). A paused project's tick does nothing but
report. Stopping the scheduler container pauses every project at once.

On the Mac there is no scheduler container: the in-session monitor works as
today, and `/autopilot run` runs one tick by hand.

### 2. The in-session monitor keeps the fast path only

`oc-pr-monitor` keeps polling every 2 minutes for CI checks and thread
reviewers (CodeRabbit and the like), and keeps waking the worker for those.
It stops acting on the Claude stage: when `claudeGate` says `wake`, the
monitor leaves it to the reconciler. It may die at any time; the tick covers
anything it misses, including failed CI on the current head and READY.

The round counter moves from the monitor's per-plugin storage into the slice
record (`rounds`), so the monitor and the tick count the same rounds across
sessions and restarts. `maxRounds` (5) and the BLOCKED behaviour are
unchanged.

The READY decision and announcement (the `announced` ledger, the READY
comment, the worker and coordinator notices) move into a shared module, so the
tick can announce READY when the monitor is dead. The claim-before-send ledger
already lives in the slice record, so two announcers cannot double-post.

### 3. Reconciler (per open slice PR)

| Situation (from GitHub) | Action | Labels on the PR and issue |
| --- | --- | --- |
| Merged or closed | Section 4 | `status:cleanup-pending` until done |
| `mergeable` is `CONFLICTING` | Dispatch a merge of `origin/main` into the slice branch | add `status:conflict` |
| Failed CI on the current head, not yet sent for this head | Dispatch the failed checks, as today's wake | `status:in-review` |
| Claude review is changes-needed and unanswered (`claudeGate` → `wake`) | Dispatch `claudeWakeText` | remove `status:claude-review`, add `status:changes-requested` |
| Response posted but invalid (`responseProblems`) | Dispatch the correction once | same as above |
| Valid response posted | Wait for verification | remove `status:changes-requested`, add `status:claude-review` |
| Threads resolved, `ci-ok` green, Claude stage passed (`all-verified`, `clear`, `claude:skip`, or timeout with its note) | READY, through the shared announcer | `status:ready` |
| Nothing to do | Nothing | unchanged |

`claudeGate`, `claudeWakeText`, `responseProblems` and `parseClaudeComment`
are reused unchanged. The `claude-review v1` contract does not change.

**Dispatch rule.** Every dispatch has a key: the review's comment key, the
correction key, the head SHA for CI, and `main`'s SHA for a conflict. The key
is written to the slice record *before* the prompt is sent, and a key is sent
once. If the send fails, the next tick retries it. A new key (a new review, a
new head, `main` moving again) counts as a new round.

- If the slice's worker session still exists, the prompt is queued to it: it
  has the context.
- If it is gone, a new session is created **on the same worktree**, seeded
  with the issue, the PR, the review items or the conflict details, and the
  slice record is pointed at it. No second worktree or sandbox is ever
  created. If the worktree itself is gone, the slice is BLOCKED with that
  reason.

**Conflicts.** The worker merges `origin/main` into the slice branch (never a
rebase: force-push is denied by policy, and a merge cannot overwrite anyone's
commits), resolves, reruns `sandbox_gate`, and pushes. If it cannot resolve the
conflict confidently it calls `slice_block` with the files and the reason.
`slice_sync` stays, but the tick no longer needs it to clear conflicts.

### 4. Merge-watch and cleanup

When a slice PR is merged or closed:

1. Notify the coordinator: merged (or closed), and which slots are now free.
2. **Merged:** run one full teardown, built on `slice_finish`. It removes:
   - every OpenCode session tied to the slice (the worker, any follow-up
     sessions the tick created, and their children);
   - the worktree;
   - the slice branch, locally and on `origin` if GitHub did not auto-delete
     it;
   - the sandbox: containers, volumes, networks, and the images built for that
     worktree. Images are new here: `sandbox_down` gains a removal of images
     labelled with the sandbox's Compose project;
   - the slice record.
3. Log what was removed and post a one-line summary on the issue.

**Closed without merge:** the slice is BLOCKED and the coordinator told, as
today. Nothing is torn down, since the work may still be wanted.

Teardown is idempotent: each step checks before it acts, and a half-finished
run is completed by the next tick. Everything it touches is selected by the
slice record (session ids, worktree path, branch name, sandbox id), never by a
name pattern, so it cannot reach another slice or `main`. The existing
refusals stay: a dirty or unpushed worktree is kept and reported (the sandbox
still goes).

### 5. Dispatcher

- **Slots.** Up to `maxParallel` slices are *active*. The default becomes 4
  and it stays configurable in `opencode.jsonc`. A slice is active from
  `slice_start` until its PR is open **and** `sandbox_gate` has passed on a
  commit the PR head contains. It also stops being active when it is merged,
  BLOCKED or closed. Waiting for CI, for reviewers, for Claude or for a merge
  never holds a slot. Follow-up work the reconciler dispatches doesn't take a
  slot either: finishing work in flight comes first.
  - `oc-sandbox` mirrors "gate passed at `<sha>`" into the shared sandbox
    record, so `oc-worktree` can read it.
- **Picking.** Open issues labelled `status:ready` that have no slice record
  and no open PR from a `slice/<N>-` branch. Order: `priority:high` first,
  then issue number.
- **Dependencies.** Skip an issue whose "Blocked by" section names an issue
  that is still open, or a PR that is not merged (`parseBlockers`, as
  `slice_start` does today). Possible file overlap does not serialise slices:
  the reconciler handles the conflicts.
- **Starting.** The same path as `slice_start`, including the start comment on
  the issue. The coordinator is told what was started.

### 6. Coordinator messages

The coordinator session is recorded per project (the latest central Build
session that ran `/build` or `slice_status`), not only per slice, so the tick
knows whom to tell. Messages:

- **READY** (CI green, threads resolved, Claude stage passed). This stays the
  only "ready for the user" signal.
- **Slot freed**, with what was started in it.
- **BLOCKED**, with the reason.
- **Merged and cleaned up**, with the teardown summary.

Every message is also visible on GitHub (labels and issue comments), so a
coordinator that was idle, or whose session was deleted, can resume from
GitHub alone. Messages are queued, never interactive. If no coordinator is
recorded, the GitHub trail is the message.

### 7. Heartbeat and visibility

- **Stuck slices.** A slice is stuck when it is active or owns a dispatched
  follow-up and nothing has moved for `stuckHours` (default 3; configurable).
  Moved means a new PR head, a new comment from the worker's account, a slice
  state change, or session activity. The tick comments once per stuck spell on
  the issue, saying what it is waiting for and for how long, and tells the
  coordinator. It doesn't re-dispatch by itself, since the cause is unknown.
- **`slice_status`** (and `/autopilot status`) shows, per open slice: state,
  PR and issue labels, the worker session id and whether it is alive, last
  activity, rounds used, and what it is waiting for. It also shows when the
  last tick ran, its result, and whether the project is paused.

### Labels

New labels are created on demand, the way `ensureClaudeLabel` does it
(`gh label create …`, "already exists" ignored), before they are first applied.
No repo needs labels added by hand.

| Label | Where | Set by | Meaning |
| --- | --- | --- | --- |
| `status:in-progress` | issue | worktree (existing) | worker building |
| `status:in-review` | issue | monitor (existing) | PR open, CI or threads in progress |
| `status:claude-review` | PR, issue | monitor, tick (existing) | waiting for Claude to review or verify |
| `status:changes-requested` | PR, issue | tick (**new**) | worker is answering a Claude review |
| `status:conflict` | PR, issue | tick (**new**) | PR conflicts with `main`; worker merging |
| `status:ready` | issue | monitor, tick (existing) | READY for the user |
| `status:blocked` | issue | existing | needs the user |
| `status:cleanup-pending` | issue | finish (existing) | merged; teardown or closure still to do |

`claude:skip`, `claude:rereview`, `claude:no-automerge` and
`claude:needs-human` are unchanged and keep their meaning.

**For the Claude-side tasks** (you update those separately):

- The review stage need not set any new label. It keys on
  `status:claude-review`, which is removed while the worker owns the items, so
  it naturally leaves those PRs alone.
- The merge gate should also skip `status:changes-requested` and
  `status:conflict`. A conflicting PR can't merge anyway, but a PR whose
  Claude items are still being fixed shouldn't either.

### Cadence

| Job | Cadence | Mechanism |
| --- | --- | --- |
| CI and thread reviewers | 2 min | in-session monitor (best effort) |
| Tick: merge-watch, reconcile, dispatch, heartbeat | 10 min (`SLICE_TICK_MINUTES`) | `slice-scheduler` → RPC |
| Merge-watch on a merge | at once | monitor merge event, when alive |

A Claude review is picked up within 10 minutes. The Claude task already polls
hourly, so this adds little.

## Failure modes

| Failure | Effect | Recovery |
| --- | --- | --- |
| Server restarts mid-wait | Monitor timers stop | Next tick re-arms the watches and reconciles from GitHub |
| Server down at tick time | Tick skipped | Next tick; nothing is time-critical within 10 minutes |
| Scheduler container stopped | No ticks | `/autopilot status` shows the last tick time; heartbeat stops too, which status makes visible |
| Two ticks overlap | Second returns `busy` | Project lock |
| Crash between claim and send | Key claimed, prompt not sent | Claim records the send as unconfirmed; next tick resends |
| Duplicate prompt reaches a worker | Worker sees the same key twice | Prompts carry the key; worker acts once (as today with `claude-review` keys) |
| Worker session deleted | Can't resume | New session on the same worktree, seeded from GitHub |
| Worktree gone | Can't dispatch | BLOCKED with the reason |
| GitHub API error or rate limit | Tick sees nothing | Tick does nothing for that PR; next tick retries. A partial read never triggers dispatch or teardown |
| `mergeable` is `UNKNOWN` (GitHub still computing) | No decision | Next tick |
| Conflict the worker can't resolve | Worker calls `slice_block` | User decides |
| Rounds exhausted | BLOCKED, as today, counted across sessions | User decides |
| Coordinator session gone | Notices undelivered | Labels and issue comments carry the state; next `/build` records the new coordinator |
| Teardown half-done | Some resources left | Each step is re-checked on the next tick |

## Consequences

- Slices keep moving without anyone watching: a Claude review, a conflict, a
  failed CI run or a merge is acted on within one tick.
- The queue runs up to 4 slices at once, and waiting never holds a slot.
- The coordinator gets more messages (slot freed, cleaned up), but it can go
  idle in between, and GitHub alone tells it where things stand.
- Dispatch after a merge no longer waits for the user. The gateway's "wait for
  the user's instruction before dispatch" rule is removed. Pausing is the
  control: `/autopilot pause`.
- `oc-pr-monitor` gets smaller: the Claude stage moves out of it.
- opencode-server gains one small container. A rebuild of the stack is needed
  once, together with the config change.
- The tick uses the server's own API password, from the same environment
  `opencode` already has.

## Alternatives considered

- **OpenCode's experimental schedules** (`experimental.schedules`). These are
  durable, pausable, and can run a tool with no model call, so they are the
  most "inside OpenCode" option. Rejected for now: they are behind an
  experimental flag that may change between releases; each schedule belongs to
  a session, which `/cleanup` may delete; and their behaviour across a restart
  can't be verified outside your server. Worth revisiting when they leave
  experimental: the tick is the same function, so switching is one call.
- **Host cron or launchd calling `scripts/lib/opencode-api.sh`.** It works, but
  it lives outside the stack, has to be installed per host, and is one more
  script to run. The scheduler container gives the same result with nothing to
  set up.
- **Keep the in-process timers and make them more robust**, for example by
  setting every location up at server start. That would fix cause (2) only.
  Any later failure of a long in-process wait would still stall the queue
  silently, and the coordinator would still be purely reactive.
- **Let the coordinator model poll.** Every check would cost tokens, and it
  still needs something to wake it.
