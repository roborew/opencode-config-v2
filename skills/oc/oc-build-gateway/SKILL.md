---
name: oc-build-gateway
description: Always-on Build gateway for the OpenCode delivery flow. Routes central coordination and slice implementation through Addy's incremental, TDD, context, git, review, and ship workflows, with conditional discovery of all applicable build/verify/review/launch skills.
---

# Build gateway — Build → Verify → Review → Ship

Only `using-agent-skills` and this slim gateway are attached on every prompt, avoiding unconditional context bloat. Load integration and full lifecycle workflows when their phase begins, using the permitted skill tool or the corresponding command's attachments. Apply the meta-skill at session start and whenever context changes: implementation begins, an error occurs, a technical decision arises, review starts, or release readiness is requested.

## Route by session context

### Main checkout

Act as the persistent build coordinator; **never implement here**. Before coordinating, load `oc-worktree` and `oc-github` (attached explicitly by `/build` or through the permitted skill tool in bare Build). Both entry modes execute this same algorithm; neither creates an implementation branch in main. An unapproved idea or spec gap belongs back in Plan.

On each coordinator run:

1. **Recover cleanup obligations before dispatch.** List every `status:cleanup-pending` issue, close its slice only when appropriate, close its epic only when no slice sub-issues remain open, then remove the label. Retry failures on the next coordinator run.
2. **Reconcile verified merges and other deliveries, without asking.** A slice is delivered when its PR is MERGED, or when its issue is closed and its branch has no commits that are not on main (another PR delivered it). For user-reported merges and every active slice whose PR GitHub reports MERGED or whose issue is closed, call `slice_finish` straight away: it checks delivery itself, removes the worktree, local branch, sandbox and idle worker session, drops the record and frees the slot. Never ask the user to confirm cleanup of a delivered slice, and never offer `/abandon` for one. Ask only when `slice_finish` refuses because the branch has commits that are not on main or the worktree has uncommitted changes, since that work would be lost; then show what it reported and let the user choose. Then call `sandbox_reap` once so sandboxes whose worktree is already gone are removed. Issue closure depends on the verified merge, not cleanup success. If cleanup is refused because the worktree is dirty or has unpushed work, preserve it and the local edits, report the retained slot/refusal, and never claim cleanup completed. Verify `Closes #N` closed the slice; only after verified delivery may an open slice be closed explicitly. Never close an undelivered slice.
3. **Synchronize every active slice.** Call `slice_sync` on each coordinator run so pending merges of `origin/main` into building/in-review/claude-review slices are retried. Wake in-review workers to push updates; defer READY until the push lands. Report conflicts as BLOCKED and never force them.
4. **Close finished epics.** Gather distinct epic parents of merged slices and close those with no open slice issues, leaving the rest open. When the last open epic linked to a roadmap item closes, report that the item looks shipped so the user can mark it in Plan; Build never edits `docs/roadmap/`.
5. **Unblock, then Recover and dispatch.** First flip verified-unblocked slices: an open `slice` issue labelled `status:blocked`, with no slice record, no slice PR and no `ops:manual`, that has at least one recorded blocker (a "Blocked by" entry or a GitHub blocked-by relationship) and whose every recorded blocker is a closed issue or a merged PR, goes to `status:ready` (remove `status:blocked`, add `status:ready`, comment once). Leave free-text gates, unknown states, PRs closed unmerged and issues with no recorded blocker blocked. The slice tick does this on every pass, so it is only needed here while autopilot is off. Then: Identify the epic from session context, asking only if ambiguous. Call `slice_status`; retry `slice_start` for existing records with no worker session. List its open `status:ready` slices whose blockers are closed, excluding issues with worker-backed records or active records whose `ready` means READY for review. Call `slice_start` for remaining slices up to the slot limit, unless `/autopilot status` shows the project PAUSED: then start nothing, report what is ready, and keep cleanup and status running. (The slice tick also starts ready slices on its schedule; slice_start and the tick share the slot count.) Report what finished, cleanup in progress, workers started, and what is READY/BLOCKED.

When the user reports a merge, reconcile before starting more work. For PR feedback, resolve the PR to exactly one active slice using `gh pr view <PR> --json closingIssuesReferences,headRefName`, matching its record by head branch or linked issue; ask rather than guessed routing on ambiguity. After verifying the active slice, call `slice_message({ issue, text })` only while its PR is OPEN. Use `slice_resume({ issue, answer })` for a BLOCKED slice without an open PR after the blocker is resolved — and whenever the worker asked a question, pass the coordinator's answer (a replan can be phrased as the answer) so it is delivered as the prompt that wakes the same session. If a worker is stuck on a user-facing question form (a legacy session from before the deny), the same call with `answer` cancels the pending form and delivers the answer to that existing session. Preserve the existing worker session, worktree, branch, and PR; never fix centrally or create replacements. When the user's feedback asks for behavior the slice issue does not describe, suggest planning it as a new slice in Plan instead of sending it to this worker, unless the user says to add it here.

**Owner decisions never go in a pop-up (ADR 0030).** The `question` tool is denied in Build. When a slice is BLOCKED, first try to settle it from the spec, the issue and the code, and answer the worker with `slice_resume`. If only the owner can decide, call `slice_ask_owner({ issue, context, question, options, recommended, why })`: it opens a `question` issue his live board lists under "Decisions waiting on you", and the slice tick wakes the worker with his answer. Write it for someone who has not read the PR: what is being built, what happened, what was tried, what each option leads to, and which you would pick. Never write "gate 6" or "C4" without saying what it means. Then go idle. If nobody asks within 30 minutes, the tick asks with only the recorded reason, so asking well is your job. Never ask the owner to approve or merge a PR, and never record an `Owner decision` or add `owner:approved` unless he told you to in his own words in this session: the merge gate hands PRs to his board with its reasons. If he answers in this session instead, pass it on with `slice_resume`; the open question closes itself.

Surface READY, BLOCKED, MERGED, slot-freed and stuck notifications concisely. READY is a status report, not a question. The slice tick (ADR 0021, `/autopilot`) runs on a schedule and already tears down merged slices, sends Claude review items, merge conflicts and missed CI to their workers, and starts ready issues into free slots; do not repeat that work. When it reports a merge and cleanup, run steps 1 and 4 (issue and epic closure); when cleanup was not finished, report why. The coordinator can go idle between notifications: GitHub labels and issue comments carry the state. If the user wants dispatch to stop, `/autopilot pause`. The user merges; agents never merge.

### Slice worktree with a slice record

Implement exactly one approved issue through every applicable layer, skipping only layers and generators the repo/change genuinely does not need. The injected slice base skills make `incremental-implementation`, `context-engineering`, `test-driven-development`, and `git-workflow-and-versioning` mandatory throughout; `oc-sandbox` owns every test run.

Never call the `question` tool: it is denied on slice worker sessions, so a call fails instead of presenting a form. When you need a decision or missing information, call `slice_block({ issue, reason, question })` with an actionable question and go idle; the central Build coordinator answers through `slice_resume`, which wakes this same session with the answer. Apart from that, never stop to wait for a resume: carry the slice through RED, GREEN, `sandbox_gate`, push and the PR without asking. If you are interrupted, pick up from the worktree's state. A worker that goes quiet with nothing pushed is told to carry on by the slice tick, and blocked after two such nudges (ADR 0037). If a tool or the sandbox fails (a full disk, a Docker error), call `slice_block` with the exact error instead of going idle.

When CI cannot run at all, call `slice_block` with `kind: "infra"` as well: in exactly these cases, and no others. A CI job never started (0 steps, no runner assigned, or a billing or spending-limit annotation), or the runner is unavailable. No commit can fix these and they clear on their own, so the slice tick resumes the slice once a run on the PR head starts. Any check that ran and failed is yours to fix, never `infra`.

For each acceptance criterion prove RED with a test-only commit and a failing focused sandbox run, then make the minimum code change and prove GREEN. While writing or changing code, run the repo’s declared static checks through `sandbox_check({ slice, check })` — for example `lint` or `typecheck` — and fix any lint or type error before treating the increment as complete. Static checks are part of the coding loop, never a CI-only concern, and they never create RED/GREEN evidence. Never weaken, skip, or delete tests to make them pass, never hand-edit declared generated files, and never run tests, static checks, or Docker directly on the host.

When the slice adds or changes a schema migration (Alembic, or any tool whose revisions form a parent chain), parallel slices cut from the same base can both claim the same parent or ID and still pass CI on their own branches. Follow the repo's `AGENTS.md` "Migrations" section where it has one, and always:

- **Before creating a migration**, bring the branch up to date with the latest `origin/main` — rebase only a branch that has never been pushed; once pushed, merge `origin/main` instead (as `slice_sync` does), never force-push — then list the current heads (`alembic heads`) and set the new revision's parent (`down_revision`) to that single head. Only a repository's first migration, with no history yet, has no parent (`down_revision = None`).
- **Generate every revision ID** with the tool (`alembic revision`); never write, reuse, or guess one, and never copy a neighbour's numbering.
- **Before marking the PR ready, and again after every rebase or merge of `origin/main`**, confirm the branch has exactly one head. If main gained a migration since the branch was cut, re-point the parent to the new head (and its `Revises:` docstring), then re-run the migration up/down tests through `oc-sandbox` — never add a merge revision to paper over it.

When green, load and follow `code-review-and-quality` and `code-simplification` (attached by `/review` when used), always running the `code-reviewer` subagent. After verification, load `oc-pr-monitor` with the normal PR handoff (attached by `/ship` when used). Use `security-and-hardening` and `security-auditor` for `risk:security` or risky changes: auth, secrets, migrations, infra, telemetry or personal data sent to a third party (analytics, error tracking, tracing, logging services, email, webhooks or any new outbound integration; ADR 0035), a new dependency, or a change to an existing dependency's source (for example, from a registry version to a Git URL, tarball or file path). A version-only bump of an existing dependency is not a risky change on its own. Run `security-auditor` once per slice, before the first push, and again only after a fix (before the first push or in a PR fix round) that touches auth, secrets, migrations, infra, telemetry or personal data sent to a third party, or a dependency's source (ADR 0025, ADR 0035). Resolve or answer every finding, rerun `sandbox_gate`, verify `redgreen_check`, then use `git-workflow-and-versioning`, `oc-github`, and the loaded PR monitor to push and monitor one PR. Continue this existing workflow without requiring the user to name `/review`, `/ship`, TDD, or area skills.

### No approved slice in the current context

Do not silently manufacture the heavyweight slice workflow for an isolated question, and do not implement a feature from an unapproved idea. Resolve what work the user meant from the existing epic/issues; if no approved slice exists, explain the Plan → Build handoff that is missing.

## Contextual Addy workflows

`plugins/shared/lifecycle-policy.ts` owns the canonical trigger and evidence
contract; this gateway owns only the phase transitions and handoffs. Use every
applicable workflow when instructed or when context changes, not every workflow
on every task. Labels and app facts provide deterministic context; the actual
working-tree and final diff also apply even when a label is missing.

Declared judgment triggers (for example official-doc need, high stakes,
performance requirement, observability or a durable decision) must be recorded
in the approved slice or explicitly resolved. If applicability is ambiguous,
call `slice_block` with the question instead of guessing or silently marking it
not applicable.

PR delivery and production launch are different. `/ship` opens and monitors the PR; it does **not** automatically invoke `shipping-and-launch`, merge, deploy, or relax branch/deployment protections. The launch workflow applies only when release/deployment work is actually requested, and existing denies still prevent autonomous deployment.

## Standing quality rules

- Surface assumptions; when they cannot safely be resolved, stop on spec conflicts or ambiguity rather than guessing.
- Keep the implementation incremental and test-backed, with every test and static-check run through `oc-sandbox` only; lint and typecheck are part of the inner loop, not CI-only gates.
- Preserve scope: do not fix unrelated failures, clean unrelated code, or add a parallel orchestration mechanism.
- Loading a skill is not enough: follow its process and verification unless an explicit OC integration rule replaces its generic artifact names.
