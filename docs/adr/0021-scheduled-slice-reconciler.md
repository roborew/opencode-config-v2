# 0021 — Slices keep moving on schedules, with GitHub as the source of truth

Status: accepted (2026-12-10)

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

Confirmed from the server logs for 00:00–08:00 UTC on 10 Dec and from the
code. The container did **not** restart: it started at 22:51 on 9 Dec with 0
restarts, no OOM and no Docker events in the window. Three things combined.

1. **Monitor timers live only as long as a location instance, and OpenCode
   disposes idle instances.** The server sets a plugin up per project
   directory and tears that instance down when it goes idle. The logs show the
   same directories set up again and again (`apps` at 00:13, 01:19, 02:55 and
   05:29; `fatebox` and `rekalled` several times), with no restart. The plugin's
   cleanup clears its `setInterval` timers, so a watch polls only while its
   project's instance happens to be alive. The blocshed worker's instance last
   logged at 01:53 (`woke slice #73`). After that, no blocshed instance was set
   up again until 05:29, so nothing in blocshed was polling at 03:06 when the
   Claude review landed.
2. **Every instance re-arms every project's watches, then kills the ones it
   can't see.** `oc-pr-monitor` keeps watches in `ctx.storage` under
   `watches/<slice>`. That storage is per plugin, not per project, so each
   instance's setup re-arms all stored watches: the `fatebox`, `rekalled`,
   `apps`, `/` and `/home/opencode` instances all logged "re-armed watch for
   slice #73 (PR #77)". Two minutes later each one's first tick looks for the
   slice record under *its own* canonical checkout, finds none, logs
   "slice #73 record removed — stopping the watch", and **saves the watch as
   inactive**. That happened to #73 at 02:57 (five times) and at 04:49. After
   04:49 the stored watch stayed inactive, so when blocshed's instance was set
   up again at 05:29 it did not re-arm #73 at all. The same code also keys
   watches by issue number alone, so two projects' slice #73 would overwrite
   each other.
3. **Nothing else was watching.** `notifyCoordinator` only fires on READY,
   BLOCKED, MERGED or CLOSED, and dispatching #74–#76 was a decision for the
   central session, which only runs when prompted. With the one watch gone,
   the queue stopped silently. The Claude timeout READY ("not received within
   3 h") is computed by the same dead watch, so it never came either.

Two more problems would have slowed the queue even with a live watch:

4. **Slots are held while nobody works.** `slice_start` counts every
   `building`, `in-review` and `claude-review` record as a busy slot, so a
   slice waiting hours for Claude or for a merge holds one.
5. **Conflicts are nobody's job.** `slice_sync` merges `origin/main` only into
   `building` slices, and only when the coordinator runs it after a merge.

The logs show smaller symptoms of (2) too: three instances each woke slice
#167 at 01:07:25 (three identical prompts), and instances whose canonical is
`/`, `/home/opencode` or the config directory ran slice code at all.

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
  resume, run now), so it is managed from inside OpenCode.

The in-session monitor does not call the tick. On a merge it tells the
coordinator at once, and the next scheduled tick (within one interval) tears
the slice down and fills the slot.

**The schedule** is a small `slice-scheduler` service in opencode-server's
`docker-compose.yml`: a shell loop in a minimal container that, every
`SLICE_TICK_MINUTES` (default 10), lists the server's registered projects
through the API and calls the tick RPC for each. It starts and restarts with
the stack (`restart: unless-stopped`), so nobody has to run anything on the
host. Calling the RPC for a location also sets that location's plugins up, so
within one interval every project's monitor is running again. The
tick itself needs no timer to survive, so cause (1) no longer matters for
correctness.

The tick only runs in an instance whose location is the project's main
checkout, so the anti-cascade rule (ADR 0009) still holds: worktrees are
created only from calls targeted at the canonical checkout, never from a
worktree's instance or from plugin setup.

A project-wide lock in the slice store (the same pid-checked lock files the
store already uses) lets only one tick run per project at a time. A second
caller returns `busy` straight away.

**Pausing** is a flag in the slice store, set by `/autopilot pause` (or
`slice_tick` with `action: "pause"`). A paused project's tick does nothing but
report; a pass already running checks the flag before each slice and each
start, so it stops after the step it is on. Stopping the scheduler container pauses every project at once.

**Unblock pass (amended 2026-12-10).** `status:blocked` on a planned slice is
a cache of its dependencies that nothing invalidated, so a merged blocker left
whole chains stalled (fatebox: #117 merged, #164 never started). Before
dispatch the tick now flips an open `slice` issue from `status:blocked` to
`status:ready` when every blocker (the "Blocked by" section and GitHub's
blocked-by relationships) is a closed issue or a merged PR, and comments once.
It skips `ops:manual`, issues with a slice record or slice PR (a worker's own
block), free-text gates, unknown states, PRs closed unmerged and issues with
no recorded blocker. Deterministic, no model call.

**Opt-in (amended 2026-12-10; the restart rule below is replaced by
[ADR 0043](0043-autopilot-stays-on-across-restarts.md)).** The first rebuild started every
`status:ready` issue in every project before the user had reviewed them. The
autopilot is therefore OFF unless turned on: a project that never ran
`/autopilot on` is off, and turning it on stores the server process's start
time, so after any restart or rebuild it is off again until the user turns it
on. `/autopilot on` must be run from a session (Build in the main checkout),
which is recorded as the coordinator; the tick starts nothing while no
coordinator is recorded or its session is gone, so no work starts without a
session to report to. `on`/`off` are the names; `resume`/`pause` stay as
aliases.

On the Mac there is no scheduler container: the in-session monitor works as
today, and `/autopilot run` runs one tick by hand.

### 2. The in-session monitor keeps the fast path only

**Watches are scoped to their project.** A watch is stored under
`watches/<project id>/<slice>` and records its canonical checkout. Setup
re-arms only its own project's watches. A missing slice record stops the watch
only in the instance that owns that project, and a stop no longer writes
another instance's watch as inactive. Instances with no git checkout (`/`, the
home directory, the config directory) arm nothing. Existing `watches/<slice>`
entries are migrated on first read, by matching their `repoDir` to a project.
This closes cause (2).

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
  - `oc-sandbox` mirrors "gate passed at `<sha>`" into a small file beside
    the shared sandbox records, so `oc-worktree` can read it.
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
- **`/autopilot status`** (`slice_tick` with `action: "status"`) shows, per
  slice: state, overlay labels, the PR, the worker session id and whether it
  is alive, last progress, rounds used, what it waited for at the last tick,
  pending follow-ups and the last monitor poll. It also shows when the last
  tick ran, its result, and whether the project is paused. Use it to check the
  scheduler is working. `slice_status` stays the per-slice list it was
  (state, branch, session, PR, block reason) and says when there are no
  active slices.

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
| Merge-watch on a merge | coordinator told at once by the monitor, when alive; teardown at the next tick | monitor merge event, then the tick |

A Claude review is picked up within 10 minutes. The Claude task already polls
hourly, so this adds little.

## Failure modes

| Failure | Effect | Recovery |
| --- | --- | --- |
| Server restarts, or OpenCode disposes an idle project instance, mid-wait | Monitor timers stop | Next tick reconciles from GitHub; calling the tick also sets the project up again, re-arming its watches |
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
