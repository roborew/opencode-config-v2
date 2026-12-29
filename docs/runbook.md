# Runbook — the v2 delivery flow

Daily use of `opencode-config-v2` on the Mac (the server is the same flow; see
§Server). Everything here assumes the config is installed per the
[README](../README.md#install) and `gh` is authenticated.

## The loop

Stay in **one central session in the app repo's main checkout**. Slice sessions
are visible for optional inspection, but you never need to visit them or move
between worktrees.

1. **Enter Plan with the idea (or `/plan <idea>`)** — new work with no approved
   spec automatically starts addy's interview/spec workflow; you never need to
   invoke `/spec` first. `/spec` remains an optional explicit Define-only entry.
   Plan first runs the quick read-only project health check on the repo's
   `AGENTS.md`, test contract, and lint/typecheck declarations, and records any
   gap as an explicit remediation item in the spec. Plan then writes
   `docs/spec/<slug>.md` after the interview, publishes it with `docpr_publish`
   on `spec/<slug>` (its own worktree off a fresh `origin/main`; the main
   checkout stays on `main`), opens the spec PR as the review surface, posts the labelled approval request, and
   starts the read-only watcher. The spec PR may be opened before approval; it is
   never merged by an agent.
2. **Approve the spec** — reply **approve** in the Plan chat. The
   `oc-plan-approval` plugin posts the single
   `SPEC-APPROVED: <spec path> @ <full commit SHA> — <user>` comment on the PR for
   you (you can still type it on GitHub yourself); GitHub's `created_at` is the
   timestamp. Plan reads it back, creates the epics immediately
   (epics are not a gate), then proposes vertical slices through every applicable
   layer, skipping layers the repo does not have. It posts the canonical breakdown
   lines and digest on the epic; reply **approve** (or "approve epic") in chat and the
   plugin posts the `BREAKDOWN-APPROVED` comment. On that approval it creates sub-issues with `area:*` labels, blockers
   and `status:ready`. An epic with verified linked-spec approval can also be passed
   as `/plan <epic>` to resume here. Plan owns these outputs; switching to Build is
   not needed for file writes or GitHub issue creation. Hedged or conditional
   replies ("approve but…", "approve?") are not approval; if two requests are
   open, say which one ("approve #12").
3. **Switch to Build** — this central session is now your persistent build
   coordinator. It starts up to 3 unblocked slices. Each gets a worktree off
   `origin/main` (`slice/<N>-<slug>`) and a session already running `/build #N`.
   Both modes always have `using-agent-skills` and their OC gateway; slice workers
   automatically get TDD, context, incremental/git workflows and area/risk skills.
4. **Workers do the routine work** — RED → GREEN through `sandbox_test`,
   lint/typecheck through `sandbox_check` while writing code, then `sandbox_gate`,
   local persona review, conditional Addy workflows, push, open the PR and monitor.
5. **Workers exhaust remote feedback before calling you** — new resolvable
   review threads from any PR tool (CodeRabbit, Kilo, Copilot, security scanners,
   etc.) and failed
   Actions checks wake the slice session (max 5 rounds); each item is
   fixed or answered "Won't fix, because…". READY means every review thread is
   resolved and `ci-ok` is green. The central session then tells you which PR to
   review and test. The monitor stays armed for late feedback until merge.
6. **If you find a problem, tell central build** — for example, "PR #42 misses
   the empty-state recovery action." Build resolves that PR to its linked slice
   issue, then calls `slice_message` to wake the existing worker with its
   original context. It fixes and verifies the same branch and PR, restarts the
   monitor, and reports READY again. Do not create a replacement worktree,
   session or PR.
7. **If the PR is acceptable, merge it in GitHub.** Agents never merge.
8. **Central build cleans up on its own.** The PR monitor tells it the PR is
   MERGED and it calls `slice_finish` straight away: worker stopped, sandbox
   torn down, worktree and branch removed, worker session deleted (the issue and PR keep the history). Then tell
   central build "I merged #N" (or run `/build` again) for the rest: it
   verifies the merge, confirms the `Closes #N` issue is closed,
   retries any pending `slice_sync`, closes every affected epic whose last slice
   has merged, then starts newly unblocked slices and reports `slice_status`. If
   cleanup is refused, the dirty worktree and edits are retained and reported.

## Planning documents and the roadmap

Each app repo keeps its planning documents in one shape (ADR 0026):
`docs/roadmap/README.md` orders the work, each item links its PRDs in
`docs/prd/` (what and why), each PRD lists its specs in `docs/spec/` (how, with
a Modules table), specs cite ADRs in `docs/decisions/`, and each module becomes
one epic issue with its slices.

- **Plan the next stage:** `/plan roadmap` (or `/plan <item-id>`) in Plan. It
  shows the item → PRD → spec → ADR → epic trail it found, stops and names any
  missing link, and otherwise continues at the first unfinished step.
- **Align or re-check a repo:** `/doc-audit` in Plan, any time the docs may have drifted. It inventories the
  repo read-only and opens a doc PR with a migration spec: which specs to split
  into PRD and spec, the roadmap move, the `prd` → `epic` label rename and
  issue retitles. Nothing changes until you approve it; then Plan applies the
  GitHub changes and the document changes run as normal slices.

## Optional PR reviewer gates

Off by default. A repo opts in through `AGENTS.md` front matter (ask
`repo-setup`, or copy the commented example in `templates/repo/AGENTS.md`):

- `kind: threads` — READY waits until that reviewer has submitted a PR review
  on any head (comments and check runs don't count). Without a `request`,
  after `timeout_hours` READY goes ahead and says the reviewer did not review.
  With one (CodeRabbit), nothing ever asks on a normal push: CodeRabbit
  reviews on its own, and a rate limit or a missing review puts the PR in the
  shared CodeRabbit queue (below).
  Kilo (`kilo-code-bot[bot]`) is set up the same way, with one limit: on a
  clean PR it often posts only a summary comment, so the gate waits out its
  timeout.
- `kind: claude-contract` — once threads are resolved and `ci-ok` is green the
  slice shows `status:claude-review`. A "changes needed" review wakes the
  worker (one round); after its response Claude verifies, and the PR is READY
  whatever the result. With nothing from Claude for `timeout_hours`, READY says
  so. It needs the Claude scheduled task, which lives outside this config and
  polls hourly. `authors` must include the account opencode posts as.

Create the labels once per repo: `status:claude-review`, `claude:skip`,
`claude:rereview`.

- **Skip Claude** on a PR: add `claude:skip` (docs-only). Dependabot and
  Renovate PRs go through Claude; opencode takes a broken one over in a slice
  (ADR 0024).
- **Re-run Claude:** first remove `claude:skip` if the PR has it (skip wins),
  then add `claude:rereview`. If the PR already carries it, remove
  it and add it again; only the newest addition counts. Later commits never
  restart the stage by themselves.
- **Nothing happening:** `prmon_status` says what the monitor is waiting for and
  reports an invalid `review:` block (which disables all gates).

Waiting costs nothing: no model calls and no worker wakes. Default delays are
the `oc-pr-monitor` options in `opencode.jsonc`.

## BLOCKED slices

A slice that can't converge (3 failed attempts on the same criterion, merge
conflicts in `slice_sync`, or the PR monitor's round cap) stops as BLOCKED with
a short reason on its issue. Worker and monitor BLOCKED states are also sent to
the central build session. Read the reason; it is usually a spec gap — take it
back to `/plan`. After the blocker is resolved or replanned, call
`slice_resume({ issue })` from the central session; this wakes the existing
worker in its existing worktree and branch. There is no need to enter the slice
worktree or run `/build #N` there yourself. If the PR was CLOSED without
merging, decide whether to reopen it or close the slice; resume becomes
available after the PR is OPEN and the blocker is resolved.

## Sandboxes

Every test and static-check run is isolated in Docker through the `oc-sandbox`
tools — never run tests or lint/typecheck on the host, never raw `docker`. The
backend is auto-detected (sidecar → sysbox on the server, local Docker on the
Mac); `OC_SANDBOX_BACKEND` overrides. If `sandbox_up` returns BLOCKED with
"no sandbox backend", check Docker is running (`docker info`) or the
`OC_SANDBOX_URL`/`OC_SANDBOX_TOKEN` env vars.

Evidence for red/green is recorded per commit SHA from `sandbox_test` only;
`sandbox_check` never creates evidence. `redgreen_check` fails the gate if a
behaviour change has no preceding failing test-only commit.

## Updating addy's skills

Use the `addy-sync` skill (procedure in `skills/oc/addy-sync/SKILL.md`):
it shows the upstream diff, applies it only after your approval, updates
`skills/addy/UPSTREAM.md`, and the commit carries `Addy-Sync: <sha>` (CI
enforces the trailer). It also flags any renamed/removed skill still referenced
by the phase table, permissions or command templates.

## Autopilot: the scheduled slice tick

ADR 0021. Every 10 minutes the `slice-scheduler` service in opencode-server
calls the slice tick for each registered project. One tick, with no model
calls:

1. tears down merged slices (worker and follow-up sessions, worktree, local
   and remote branch, sandbox containers, volumes, networks and images, the
   slice record) and posts a one-line summary on the issue;
2. sends Claude review items (`status:changes-requested`), merge conflicts
   (`status:conflict`, a merge of `origin/main`, never a rebase) and CI or
   threads the in-session monitor missed to the slice's worker, resuming its
   session or starting a new one on the same worktree;
3. announces READY (CI green, threads resolved, Claude stage passed at the
   current head: commits after Claude's sign-off send it back to
   `status:claude-review`);
4. starts `status:ready` issues into free slots (`maxParallel`, default 4),
   `priority:high` first, skipping any with an open "Blocked by" ticket;
5. comments on a slice that has not moved for `stuckHours` (default 3).

**It is off by default.** A project's autopilot does nothing until you run
`/autopilot on` from Build in its main checkout. From then on only
`/autopilot off` turns it off (ADR 0043; `/abandon` runs that for you). After a
restart or rebuild the next tick carries on by itself: it tells the running
workers to pick up where they were cut off, and tells the coordinator. A
project that was off stays off. Turning it on records that Build session as the
coordinator the tick reports to; with no coordinator recorded (or its session
deleted) the tick reconciles but starts nothing.

**Repeated restarts hold it.** After 3 restarts within 2 hours the autopilot
stops doing slice work until 2 hours after the last one, in case the work
itself brings the server down. `/autopilot` then says "ON, but holding until
…", and the coordinator session is told. Check why OpenCode keeps restarting;
`/autopilot on` ends the hold at once.

**Every open PR always has one stage label** (ADR 0023): `status:in-review`
(CI and bot reviews), `status:conflict`, `status:claude-review`,
`status:changes-requested`, `status:merge-gate` (Claude signed off; the merge
gate decides at :34) or `claude:needs-human` (the owner acts). The tick sets
it every 10 minutes, even when the autopilot is off, for slice PRs and
others alike, and moves the slice issue an unrecorded PR closes to
`status:in-review`. It only changes labels: no worker is woken and nothing is
started. It never decides merge-or-owner: the merge gate does.

**Is it running?** In the project's main checkout, run `/autopilot` (or
`/autopilot status`). It shows whether the project is on or off, when the last
tick ran and what it did, and per slice: state, labels, worker session alive
or gone, last change, rounds used and the monitor's last poll. On the server
host, `docker logs --since 30m slice-scheduler` shows one line per project
per tick.

**Turn off:** `/autopilot off` in a project stops its tick from doing anything
but report; `/autopilot on` starts it again. To stop every project at
once: `docker compose stop slice-scheduler` in opencode-server (start it again
with `docker compose start slice-scheduler`). The in-session monitors keep
running either way. `/autopilot run` runs one tick by hand (on the Mac, where
there is no scheduler, this is the only way).

**Blocked slices unblock themselves.** Before dispatch, every tick looks at
open `slice` issues labelled `status:blocked` (skipping `ops:manual` and any
slice already being worked on). When every blocker, from the "Blocked by"
section and GitHub's blocked-by relationships, is a closed ticket, it swaps the label for `status:ready`, comments "Unblocked: …" once, and
the same pass can start it. Free-text gates ("External: …", a date), unknown
states, PRs closed unmerged, and issues with no recorded blocker stay blocked;
the tick report lists them as "still blocked". So a planned chain runs to the
end unattended; replanning the next epic stays with you in Plan.

**Dependencies are between tickets, never between PRs** (ADR 0040). A blocked
ticket does not start until its blockers are closed, and if a blocker is added
or reopened later, its PR stays `status:in-review` ("ready, but held until its
blocking tickets close") instead of reaching the merge gate. A PR named under
"Blocked by" is read as the ticket that owns it, so nothing stalls; the tick
reports it and comments once asking for the ticket. When a PR has merged but
its ticket is still open and no slice record is left to finish it, the tick
closes the ticket. Reopen it if you want it open: the tick leaves it then.

**Launch never blocks a ticket** (ADR 0041). Launch and go-live are your own
marker for having enough features. Plan never records them, or the roadmap's
order, as a blocker; features are built behind a flag or against test payments.
Only the step that switches something on for real customers waits for launch.

**Decisions only you can make** (ADR 0030) never arrive as a pop-up in Build.
A blocked slice that needs you gets its own issue labelled `question`: what is
being built, what happened, the options with their consequences, and a
recommendation. Your live board lists it under "Decisions waiting on you".
Build opens it with `slice_ask_owner`; if nobody has after 30 minutes, the tick
opens one from the recorded reason. The PR carries `claude:no-automerge` while
you decide, so it cannot merge. Answer on the board, or comment `Decision: …`
on the issue. The decision recorder closes it, and the next tick wakes the
worker with your answer and gives it a fresh review-round budget. Both the tick
and that wake-up need autopilot on. CI that never started (`infra`) is not
asked about: it clears on its own.

**Delivered elsewhere:** a slice whose issue is closed and whose branch has
no commits that are not on main (another PR delivered it) is torn down like a
merged one, with no question: by `slice_finish` from Build, and by the tick
when autopilot is on. If the branch does hold commits not on main, the tick
marks the slice BLOCKED and nothing is removed until you decide, or until
those commits reach main through another PR, when the next tick cleans it up
on its own.

**Abandon started slices** (for example to re-size them): `/abandon all` or
`/abandon #12 #14` in the main checkout. It turns autopilot off, reports what
goes (including uncommitted or unpushed work that would be lost), and after
your yes stops the workers, tears down sandboxes, closes the open PRs, deletes
the branches, worktrees and worker sessions, and puts the issues back in the
backlog (every `status:*` label plus `claude:rereview` and `claude:needs-human`
come off; `priority:*`, `area:*`, `risk:*` and the other planning labels stay). Re-size the issues, mark them `status:ready`, then
`/autopilot on`. Merged slices are skipped (they are finished, not
abandoned).

**The shared CodeRabbit queue** (ADR 0032). CodeRabbit's rate limit covers
the whole account, so one queue, shared by every repo on the server, is the
only thing that posts `@coderabbitai review` (the repo's `request:` text).

- A PR joins it, and gets `coderabbit:queued`, when CodeRabbit's rate-limit
  notice is newer than its last review on that PR, or when nothing at all
  came from CodeRabbit within `timeout_hours` of the PR opening or its head
  moving. It joins once: CodeRabbit editing the same notice again does not
  re-queue it or move it, and it keeps its place across pushes.
- Every tick syncs its own repo's PRs and then drains: with no ask in flight
  and the newest notice's "available in N minutes" passed (`notBefore`), it
  asks for the oldest entry, at most one ask per tick across all repos. A
  review ends the entry and takes the label off; a new notice sets
  `notBefore` and keeps the PR first in line; no answer within 15 minutes
  (`queue_ask_timeout_minutes`, counted from the post) sends it to the back,
  and it is not asked again for an hour. The ask is claimed and posted under
  the queue's lock, so two asks never overlap.
- A queued PR stays `status:in-review` and never reaches
  `status:claude-review` or `status:merge-gate` until CodeRabbit has reviewed
  it. There is no give-up. `/autopilot status` and the tick report show
  "coderabbit (queued, position 3, next ask after 19:40 UTC)".
- The queue lives in one file, `$XDG_DATA_HOME/opencode/coderabbit-queue.json`
  (on the server `/var/opencode-xdg/opencode/coderabbit-queue.json`;
  `OC_CODERABBIT_QUEUE` overrides it). `entries` are oldest first,
  `inFlight` is the ask waiting for an answer, `notBefore` is when CodeRabbit
  is free again. It is changed only under `coderabbit-queue.json.lock`.
- **A stuck entry** is released only by a CodeRabbit review: the hold stays
  until one lands after the PR joined. To get it reviewed sooner, post
  `@coderabbitai review` on the PR yourself; once CodeRabbit submits its
  review, the next tick takes the entry and the label off. `claude:skip`
  does not release it. Deleting the entry or the label only resets its
  place: while the review is still owed (an unanswered notice, or nothing
  from CodeRabbit), the next tick queues the PR again, at the back.
- **Lost or corrupt file:** delete it (an unreadable one is moved aside to
  `coderabbit-queue.json.unreadable-<time>`). This resets the queue, it
  releases nothing: each repo's next tick puts its open PRs carrying
  `coderabbit:queued` back in line, by when the label went on, and every
  hold stays until CodeRabbit reviews.

**Labels** are created on first use; no repo needs them added by hand. The
Claude-side merge gate should skip `status:changes-requested` and
`status:conflict` as well as its existing list.

## Cleanup

- **Start with `/cleanup`** in the repo's main checkout (works from the phone
  too). It reports what finished work left behind — merged slices, other
  worktrees, sandboxes with no worktree, and old sessions across the server —
  and removes it only after you confirm in chat. The rest of this section is
  what it does underneath, and the manual fallback.
- Merged slices: `slice_finish` stops the worker session, tears down the
  sandbox (volumes included) through the same backend-aware path as
  `sandbox_down`, then refuses dirty or unpushed worktrees (the sandbox is gone
  by then; worktree and session are kept), and otherwise removes the worktree
  and branch and deletes the worker session. If teardown
  fails it refuses and keeps the worktree, so a recorded stack is never
  orphaned. With no record, no `OC_SANDBOX_BACKEND` override and no reachable
  Docker daemon there is nothing to check against: it finishes and says so (use
  the label cleanup below if that slice may have left containers). Nothing is
  removed without the PR being merged first.
- Orphaned sandboxes (a worktree removed before teardown): run `sandbox_reap`
  from any slice session in that repo. It reads the records under the canonical
  `.git/opencode/sandboxes/` and removes only sandboxes whose worktree is gone,
  using the Compose project label when `compose.yml` is unavailable.
- Stray worktrees: `git worktree list` in the app repo, `git worktree prune`
  after manual removals. Worktrees live under `$OPENCODE_WORKTREES_DIR`
  (`~/.opencode-worktrees` when it is unset or empty) — see
  [README › Environment](../README.md#environment).
- Leaks older than the sandbox records (removed before this mechanism existed):
  `docker compose ls` / `docker ps -a` show `s<N>-<hash>` projects and
  containers. When the old worktree or `compose.yml` is gone, Compose cannot
  use that configuration, so clean up by project label instead — containers
  with their anonymous volumes first, then that project's named volumes and
  networks:

  ```sh
  docker rm -f -v $(docker ps -aq --filter label=com.docker.compose.project=<id>)
  docker volume rm $(docker volume ls -q --filter label=com.docker.compose.project=<id>)
  docker network rm $(docker network ls -q --filter label=com.docker.compose.project=<id>)
  ```

  Every operation is scoped to the selected project ID. On the server the same
  sweep belongs in `opencode-server`'s `scripts/setup.sh preflight`, since the
  OpenCode container has no socket; set `OC_SANDBOX_BACKEND=sysbox` there so a
  pre-record sysbox box can also be torn down through the sidecar.

## Troubleshooting

- **"OpenCode server unreachable"** vs **"path is not a git worktree"** — the
  first needs a server restart; the second is recoverable: `git worktree prune`
  and retry once.
- **MCP servers** — `mcpjungle` connects to the MCP gateway at
  `MCPJUNGLE_URL` (an absolute URL such as `https://mcpjungle.example.com/mcp`)
  with `MCPJUNGLE_TOKEN` from the environment; an empty URL or a 401 "invalid
  MCP client token" means a variable is unset or stale — set both (shell env or
  server env) and restart OpenCode, then check `/mcps` shows it connected.
  `browse` is the Mac-local browsing companion; the server overrides repoint or
  disable it.
- **Plugin logs** — start the server with `opencode serve --print-logs`; every
  plugin logs under `[oc-…]`. `sandbox_test` output tails 200 lines with
  secrets redacted.
- **Skills not loading in a slice session** — the `oc-skills` hook registers
  applicable nested component skills and adds them to every prompt in a slice
  worktree (root `.agents/skills/` is discovered normally); check `AGENTS.md`
  has the right logical `apps:` entry and the issue has its `area:<app>` label.
- **Config changes not picked up** — `opencode reload` restarts configuration;
  plugin changes need a server restart.

## Cost and time per slice

Recorded from the live end-to-end runs (ticket 12, pending): model spend per
slice by agent, wall-clock per round-trip, and tokens per wake-up. The roster
(ADR 0010): plan = Kimi K3.1 Pro (Go), explore/general = GLM 5.3 Flash (Go), build =
DeepSeek V4.1 Flash (Zen, ADR 0019), personas = GLM 5.3 Flash (Go, ADR 0031) / Qwen4 Max (Go, ADR 0028),
titles = GPT 6 Luna (Go); waiting on the PR monitor costs nothing.

## Dependencies and supply chain

`npm audit` (against the committed lockfile) currently reports 24 **moderate**
findings, 0 high/critical. All are transitive through the pinned official
`@opencode/plugin@2.3.0` SDK (npm-CLI internals: `glob`/`minimatch`,
`@npmcli/arborist`, `rimraf` — pulled by `@opencode/util` and `@opencode/ai`),
with no fix available at our ranges. Deferred as unreachable: those code paths
run only for npm-published plugin packages and cleanup tasks, never from
untrusted input — our plugins load from local directories. Review when
`@opencode/plugin` is next bumped. Secret scanning: gitleaks 8.30.1 over the
full history is clean, and CI re-runs gitleaks on every commit; the action
SHAs in CI are pinned.

## Upgrading OpenCode

OpenCode is pinned at **2.3.0** (`curl -fsSL https://opencode.ai/v2/install |
bash -s -- --version 2.3.0`). To move: check the config schema still validates
(CI's config-verify job does this on every commit against the live schema),
re-run the plugin tests (`npm test`), then bump the pin in the server image
and on the Mac together. The spike results (`docs/adr/0009-spike-results.md`)
say which mechanisms the plugins depend on — re-verify items there if a major
version changes plugin APIs.
