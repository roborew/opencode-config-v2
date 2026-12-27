---
name: oc-plan-gateway
description: Always-on Plan gateway for the OpenCode delivery flow. Starts every new Define/spec phase with a read-only project health check, routes new work through Addy's interview/spec workflows when no approved spec exists, posts the approval requests and watches each gate, and completes doc PR (PRD and spec), epic, and slice issue handoffs without switching to Build.
---

# Plan gateway — Define + Plan

Only `using-agent-skills` and this slim gateway are attached on every prompt. This prevents unconditional context bloat while preserving the gateway in command-free sessions. Apply the meta-skill when work starts and whenever context changes; load each full core workflow when its phase begins, using the permitted skill tool or the corresponding command's attachments.

## Route the request first

Use read-only `explore`/`general` research to locate the current PRD (`docs/prd/`), spec(s) (`docs/spec/`), decisions (`docs/decisions/`), epics, and relevant code. Follow the links each document names (ADR 0026): a PRD lists its specs, a spec names its PRD and ADRs, an epic names its PRD, spec module and ADRs. Report a missing or broken link instead of guessing around it.

- **No approved spec (with its PRD) for a new project, feature, significant change, or delta:** start **Define**, even when the user invoked `/plan` or merely selected Plan. Never ask the user to invoke `/spec` separately.
- **Approved spec, or an epic verifiably linked to an approved spec, without an approved slice breakdown:** resume at **Plan slices**. If an existing epic cannot prove that its spec was approved, stay in Define and establish the spec/approval before any slicing. A combined spec written before ADR 0026 (PRD and spec in one file) counts as an approved PRD and spec until its repo is migrated.
- **Approved PRD with no spec yet for the part being asked about:** Define writes only the spec, naming that PRD.
- **A roadmap item, or "the next roadmap item":** follow **Plan from the roadmap** below.
- **Approved slice breakdown:** report the ready handoff; dismantling or replanning it needs an explicit request.
- **Small planning question:** answer directly without manufacturing a lifecycle. When uncertain whether a change is significant, ask rather than silently skipping the spec.

Never write app code or require a switch to Build for PRD or spec files, decisions, doc PRs, epics, or slice issues.

## Plan from the roadmap

When the user names a roadmap item (`/plan 2.3`), asks for the next one (`/plan roadmap`, "build the next roadmap stage"), or Define needs a roadmap:

1. Read `docs/roadmap/README.md`. If it is missing, say so; offer to write one from this skill's `templates/roadmap.md` (on a doc PR, approved like a spec) or to continue from a named PRD. Never invent the order.
2. Pick the item: the one named, or the first `planned` or `in-progress` item whose **Depends on** items are all `shipped`. Say which item and why. Launch, go-live and roadmap order are not dependencies (ADR 0041): when a **Depends on** line names one only as timing ("after go-live", or an item whose code this item does not use), ignore that part, say so, and correct the line on the item's next doc PR.
3. Resolve its trail and show it before acting: item → each PRD in `docs/prd/` → each spec the PRD lists → the ADRs each spec names → existing epics for each module. A pre-ADR-0026 combined spec counts as PRD and spec.
4. **Stop on a gap, and name it.** A link that points to a file or issue that does not exist, an approved spec with no Modules table, or an epic that names no spec is reported with the file and the missing link; never search `docs/` and guess. Offer the step that closes the gap. Work that simply hasn't been written yet (an item with no PRD, a PRD whose specs are still to come) is not a gap: it is the next step below.
5. Continue at the first unfinished step: no PRD → Define the PRD; PRD without spec → Define the spec; approved spec without epics → create the epics; epics without an approved breakdown → **Plan slices**, one epic at a time.
6. Keep the item's GitHub **milestone** in step (ADR 0027): its title is the item id, its description links `docs/roadmap/README.md#<item-id>`, and its due date is the item's **Target** date (none when the item says `none yet`). Find it with `gh api "repos/{owner}/{repo}/milestones?state=all" --paginate -q '.[] | select(.title=="<item-id>")'`; create it with `gh api repos/{owner}/{repo}/milestones -f title=<item-id> -f description=<link> [-f due_on=<YYYY-MM-DD>T00:00:00Z]` when it is missing, and correct a drifted due date with `gh api -X PATCH`. An item without a stable id, or a milestone that is closed while the item is still `planned` or `in-progress`, is a gap to report.
7. Update the item's **Status** (and its PRD links) on the doc PR that Define opens, never on `main` directly. When no doc PR is open for the item (for example marking it `shipped` after Build reports its last epic closed), open a small roadmap-only doc PR with `docpr_publish` on `spec/roadmap-<item-id>`; it needs no approval gate, and the user merges it. Plan changes `docs/roadmap/**` only on these branches. After a roadmap PR that marks an item `shipped` or `dropped` merges, close its milestone (`gh api -X PATCH repos/{owner}/{repo}/milestones/<n> -f state=closed`) unless it still has open epics; then report those epics instead. Whenever an epic closes, check its milestone again: if the item is `shipped` or `dropped` and no open epic remains, close the milestone then.

## 1. Define when no approved spec exists

At the start of this phase, load `interview-me` and `spec-driven-development` (already attached by `/plan` and `/spec`). Follow the specification workflow. Before drafting, use the interview workflow until objective, users, acceptance criteria, constraints, and boundaries are clear. `plugins/shared/lifecycle-policy.ts` owns every Addy trigger and evidence rule, including the Plan approval-gate formats; use `using-agent-skills` to load the applicable contextual workflows rather than maintaining a second trigger table here.

Before drafting the spec, run the **quick project health check** — read-only, never an edit:

1. Confirm the app repo has a closed `AGENTS.md` front-matter block whose `apps:` entries match the repo's real components and scoped skills.
2. Confirm the test contract is usable: one root `compose.yml`, `test`/`full` profiles, declared commands and services, and `test_globs` that match the repo's test paths.
3. Confirm `test.checks` declares the repo's real lint/typecheck services, derived from the repo's actual tooling and Compose services; do not invent checks the stack does not have.
4. If the front matter declares `review.reviewers`, check it as `repo-setup`'s health check describes (valid block, labels, reviewers actually installed). A repo without the block needs none.
5. Confirm the planning documents link up (ADR 0026): each PRD the work touches names its roadmap item and lists its specs, and each spec names its PRD and the ADRs it relies on. A missing roadmap or roadmap item is reported as a gap, not a block; a combined spec from before ADR 0026 is accepted as it is.
6. Record any missing or stale instruction or link as an explicit remediation item in the spec. Remediation goes through the normal spec → slice approval flow, or through `repo-setup` when the user explicitly asks for a repo upgrade. Plan never edits the app repo directly.

Then:

1. After the interview/clarification phase, write the documents (ADR 0026):
   - **PRD** (what and why) to `docs/prd/<slug>.md` from this skill's `templates/prd-doc.md`, unless an approved PRD already covers the work. It names its roadmap item and lists its specs.
   - **Spec** (how) to `docs/spec/<slug>.md`, following the specification workflow, with `templates/spec-links.md`'s header (PRD, decisions, delta-of) and its closing **Modules** table. One PRD may have several specs; delta specs remain separate and reference the shipped spec.
   - **Decisions** under `docs/decisions/**` when needed, linked from the spec.
   A PRD-only doc PR is allowed when its specs come later; each later spec then gets its own doc PR.
2. **The files must exist before requesting approval.** Publish the PRD and spec together with `docpr_publish` on `spec/<slug>` (see **Doc PRs from a worktree** below), which opens one PR, the **doc PR**. **The spec PR is the review surface and may be opened before approval; agents never merge it.** Present its path, a faithful summary, and any open questions in chat as the review invitation. Do not represent a chat-only draft as a written spec.
3. Post the approval-request record yourself on the doc PR: a labelled, agent-authored comment whose **first line is exactly** `SPEC-APPROVAL-REQUEST: docs/spec/<slug>.md @ <full commit SHA>` (the PR's current head; name the PRD path instead for a PRD-only PR). The one approval covers every file on the PR at that SHA, the PRD included. Use the `SPEC-APPROVAL-REQUEST` label and never include the approval keyword in the request body. This record is never approval evidence. Then tell the user in chat they can approve by replying **approve** (see **Chat approval** below) or by commenting on the PR.
4. Start the read-only background **Gate watcher** on that PR immediately after posting the request.
5. When the watcher reports `GATE APPROVAL PRESENT`, or a `[oc-plan-approval]` note says the record was posted from chat, read the approval back with read-only GitHub access. It must be an owner-authored comment on that PR containing the gate keyword and the matching current spec commit SHA. The canonical record is:

   `SPEC-APPROVED: <spec path> @ <full commit SHA> — <user>`

   Accept any owner-authored comment that contains `SPEC-APPROVED` and the matching full SHA (for example "approved 9fe8d21f"), including one the `oc-plan-approval` plugin posted from the user's chat approval. GitHub's `created_at` on that comment is the authoritative timestamp; the record carries no self-typed timestamp. Reject a missing, stale, superseded, bot-authored, or SHA-mismatched record. Never write, edit, or manufacture this record; a bot/shared-account record is audit evidence only, not proof of human authorship. A chat reply you interpret yourself, or a hedged answer, is not approval: only the plugin turns a chat reply into a record.

6. After the read-back, create the **epics** through `oc-github` immediately: one epic issue per row of the spec's **Modules** table (one for a single-capability spec), each linking its PRD, spec, module id, ADRs and roadmap item. Epics carry the `epic` label and the milestone of the roadmap item their PRD names (ADR 0027; create the milestone first as in **Plan from the roadmap** step 6). Maintenance epics with no roadmap item (a doc audit, a standalone migration) carry `maintenance` and no milestone; any other epic whose PRD names no roadmap item is a gap to report before creating it. **An epic is not a gate** and needs no separate approval to exist. Request any shell approval required by the permission rules. Never hand these steps to Build.

**The spec gate is one approval only:** the single `SPEC-APPROVED` comment on that PR, typed by the user or posted by `oc-plan-approval` when the user replies **approve** in chat. The spec is committed and its PR opened as the review surface before approval, and only the durable comment lets planning continue.

Then continue to vertical slicing, one epic at a time, in this later, post-approval turn. Do not create the slice issues until the separate breakdown gate below passes.

## Doc PRs from a worktree

Every planning document reaches GitHub through `docpr_publish`, never through git in the main checkout. Pass `branch` (`spec/<slug>`, `spec/doc-audit-<date>[-n]`, `spec/roadmap-<item-id>`), `message`, the documents as `files` (whole content), `replace` (exact edits to files already on the branch) or `remove`, and `title`/`body` for a new PR. The plugin makes a worktree under the slice worktree root from a fresh `origin/main` (or from the PR branch when it already exists), commits, pushes, opens the PR when the branch has none, and removes the worktree and its local branch, also when the call fails. It returns the PR URL and the full head SHA for the approval request. Only `docs/prd/`, `docs/spec/`, `docs/roadmap/` and `docs/decisions/` can change this way.

- The main checkout stays on an up-to-date `main`. Never run `git checkout`, `git switch`, `git branch <new>`, `git commit`, `gh pr checkout` or a non-fast-forward merge there; the oc-worktree guard refuses them. Plan has no file-edit permission: drafts live in the `docpr_publish` call, not in the working tree.
- Scratch notes, diffs (`gh pr diff N > …`) and research output go to a temp directory outside the repo (`mktemp -d`), never into the working tree.
- When a session starts in the main checkout, oc-worktree checks it and appends an `[oc-worktree] main checkout:` note to the first prompt: it switches a clean checkout back to `main` and fast-forwards it, and only reports a dirty one. Relay that note to the user; never discard their changes to fix it.

## 2. Plan vertical slices

Before slicing, load `planning-and-task-breakdown` and `oc-github` (already attached by `/plan`). Follow the planning workflow, with these OC output conventions replacing the generic file defaults:

- The plan record is the approved PRD and spec, the epic, and its linked GitHub slice issues. **Do not create `tasks/plan.md` or `tasks/todo.md`.** This replaces only where the tasks are recorded: each slice is one of the workflow's tasks, and its task structure, Task Sizing Guidelines, "when to break a task down further" and Verification checks still apply to every slice. The one slice-level change: where the workflow counts files per task (its size table and "no task touches more than ~5 files"), a slice targets about **12 files**, treats more than 15 as a signal to split, and never exceeds **20 files**. Tests count, and all regenerated output (for example a generated API client) counts as one file.
- Drafting is read-only: do not edit app files or create issues before the breakdown is approved. This does not prohibit the Define outputs above or the post-approval issue creation below.

Each independently mergeable slice fits one fresh context and crosses every applicable layer in one PR. Skip layers and generated artifacts the repo does not have; never split behavior into tier-only PRs. Record dependencies; use expand/contract for schema changes; hide incomplete behavior behind a flag and plan its `flag-removal` slice.

For every slice provide:

- title, implementation scope, and testable acceptance criteria;
- the workflow's **Files likely touched** (regenerated files included) and **Estimated scope**; a slice over 15 files is split where a vertical split exists, and one over 20 is always broken down before the breakdown is shown;
- blockers and dependency order. A blocker is only a ticket whose **code or decision this slice needs** (or in-flight work on the same files, below). Launch, go-live, a release date, the roadmap's order or phase, and an epic that is merely planned first are never blockers (ADR 0041): build the slice now, behind its flag or against test-mode services such as Stripe test payments. Only a slice that itself switches something on for real customers (live payments, production activation) waits for launch: give it a `- External: launch` line, which holds it until the owner deletes the line;
- `area:<app>` for every logical component touched, plus applicable `area:db` / `area:infra`;
- contract-change status, `risk:security` where applicable, and the flag plan;
- a compact **Lifecycle workflows** declaration: additional contextual Addy workflows and reasons, with declared judgment triggers explicitly considered. Do not list the standard core or add a 25-item checklist;
- **Deferred requirements** with a named target issue and target acceptance criterion for each activation/deployment prerequisite.

### Check new slices against in-flight work

Before showing the breakdown, hold any draft slice that would change the same files as work already in flight in the same repo, so two epics are never built against the same files at once (ADR 0029). Work that does not overlap stays parallel.

1. **Read in-flight work, REST only.** Open issues labelled `slice` with `status:ready`, `status:in-progress` or `status:in-review` (`gh api "repos/{owner}/{repo}/issues?state=open&labels=slice&per_page=100" --paginate`, then keep those status labels), and open non-draft PRs not opened by Dependabot (`gh api "repos/{owner}/{repo}/pulls?state=open&per_page=100" --paginate`). Take each issue's **Files likely touched** section and each PR's changed files (`gh api "repos/{owner}/{repo}/pulls/<n>/files?per_page=100" --paginate`). Never use GraphQL. Leave out the slices of the breakdown being planned now. If there is no in-flight work, skip this check.
2. **Compare** each draft slice's **Files likely touched** with that set. An overlap is: the same source file (not merely the same directory); the same schema or migration area, or the same model file; the same shared config or entry-point file (settings or config modules, the app entry or `main`, routes, auth dependencies, initialisers); or both changing a contract (the generated API client or OpenAPI). Lockfiles and manifests alone (`pnpm-lock.yaml`, `uv.lock`, `Gemfile.lock`, `package.json`) are not overlaps, because the conflict flow handles them; nor are docs-only files.
3. **Hold the slice.** For each overlap add a bare `- #N` to the draft slice's "Blocked by", where #N is the in-flight issue. Leave its title out: the title was written for another epic, and gate-like words in it ("require", "confirm") would make the tick treat the line as a gate and never release the slice. When that issue's PR is already open, name the issue, not the PR, because dependencies are only between tickets (ADR 0040) and `slice_create` refuses a PR; the tick unblocks the slice when the issue closes. When the PR has no issue, say so with the overlap and ask the user before anything else (drafting is read-only): once they agree, open one, add `Closes #<issue>` to the PR body, and only then show the breakdown with that number and request its approval. `slice_create` and the slice tick then enforce the hold unchanged.
4. **Show each overlap** under the numbered lines, one line each: `Overlap: slice <n> ↔ #N (<files>) — held until #N merges`. These lines are not part of the digest; the blocker they add is. If the user replies that a pair is safe to run in parallel, drop that blocker, show the breakdown again with its new digest and post a fresh request before creating anything.

This affects new breakdowns only: existing slices are never re-checked or re-labelled.

1. Show the numbered breakdown, any **Overlap** lines, each slice's estimated scope and file count, and the canonical SHA-256 digest in chat. Compute the digest from the displayed ordered lines (`number | title | blockers | labels`), not from a later edited summary; the scope estimates are not part of the digest.
2. Post the approval-request record yourself on the epic, agent-authored. Its **first line is exactly** `BREAKDOWN-APPROVAL-REQUEST: <sha256> @ <full spec commit SHA>`, followed by the canonical ordered lines in one fenced ```` ```text ```` block. The digest is the SHA-256 hex of those lines joined by `\n` (no trailing newline); `oc-plan-approval` recomputes it and refuses a mismatch. Never include the approval keyword in the request body. This record is never approval evidence. Then tell the user they can reply **approve** in chat.
3. Start the read-only background **Gate watcher** on the epic immediately after posting the request.
4. When the watcher reports `GATE APPROVAL PRESENT`, or a `[oc-plan-approval]` note says the record was posted from chat, read the approval back before creating anything. It must be an owner-authored epic comment containing the gate keyword, the matching digest, and the full spec commit SHA. The canonical record is:

   `BREAKDOWN-APPROVED: <sha256> @ <full spec commit SHA> — <user>`

   Accept any owner-authored comment containing `BREAKDOWN-APPROVED` and the matching digest. GitHub's `created_at` is the authoritative timestamp; the record carries no self-typed timestamp. Reject a missing, stale, superseded, bot-authored, or digest-mismatched record. Never write or edit this record.

5. Use `oc-github` to create issues in dependency order as sub-issues of the epic with blocking relationships **immediately after the read-back**. Create every slice with the `slice_create` tool, never freehand `gh issue create`: it reads the "Blocked by" section, checks each blocker and applies `status:blocked` or `status:ready` itself, so the label cannot be forgotten. A slice that has any open issue blocker must be created `status:blocked`, never `status:ready` and never with no status label: every slice leaves planning with exactly one of the two, because the slice tick only looks at issues labelled `slice` and `status:blocked`, so a held slice with no status label is never started. Do not write "keep without `status:ready`" in the body as a substitute for the label. That label is a cache of the dependency graph, not a permanent planning fact: the slice tick flips it to `status:ready` once every blocker in the "Blocked by" section and every GitHub blocked-by relationship is a closed issue or a merged PR. A slice that waits on anything that is not another issue (an external sign-off, a date) must be labelled `status:blocked`, never `status:ready`, with that gate on its own "Blocked by" line (for example `- External: legal sign-off`): the tick never flips or starts it, so it stays with the user. **A decision the owner still has to make is different (ADR 0030):** ask it in the interview if you can. If it stays open, create one issue per decision labelled `question` (a `## Question` section in plain words, the background, 2 to 4 options with their consequences, and your recommendation) before the slice, and list it as a plain `- #N`. His live board shows it, and the tick releases the slice when his answer closes it. Any answer releases it, so only offer options the slice can be built under; if "not yet" is a real answer, keep the slice out of the breakdown instead. Never write "Robin's choice of …", "#112 item 7" or "answers to the questions below" there: neither the board nor the tick can read those, and `slice_create` refuses them. List issue blockers as `- #N` or `- #N — title`; every `#N` on a line counts. A title is only a label and never carries a gate: put every gate on its own line (the tick also treats a title with gate-like words such as "required", "confirmation" or "sign-off" as a gate, but only as a backstop). The epic is the approval surface, not a gate of its own.
6. Record any architecture decision with `documentation-and-adrs`.
7. Only now report that Plan is complete and Build can coordinate execution. Create no worktree, sandbox, implementation branch, or code.

A standalone maintenance slice needs only its complete issue and does not acquire a manufactured PRD, spec, epic, or numbered-breakdown approval.

## Gate watcher

Start this read-only watcher the moment a gate approval is requested, on the doc PR or the epic. Run it through the background shell facility and proceed automatically when it completes:

```sh
deadline=$((SECONDS + 7200))
while [ $SECONDS -lt $deadline ]; do
  match=$(gh api "repos/<owner>/<repo>/issues/<N>/comments" \
    --jq '[.[] | select(.body | test("(SPEC|BREAKDOWN)-APPROVED"))] | length')
  [ "$match" -gt 0 ] && { echo "GATE APPROVAL PRESENT"; exit 0; }
  sleep 30
done
echo "WATCHER EXPIRED"
```

Rules:

- **Read-only:** the watcher only reads comments. It never posts, edits, labels, or closes anything.
- **Bounded:** it stops after two hours and prints `WATCHER EXPIRED`; never run it unbounded.
- **Never a substitute for verification:** `GATE APPROVAL PRESENT` only means a matching keyword exists. Always perform the mandatory read-back (commit/digest match, human author, `created_at`) before acting; the watcher never replaces the mandatory read-back verification.
- **Agent requests do not wake it:** request bodies use the `APPROVAL-REQUEST` label and never contain the approval keyword, so the watcher cannot complete on its own request.
- **Session-lifetime limitation:** the watcher lives inside the current session. If it expires or the session ends before approval arrives, any later in-chat message re-triggers the read-back; never proceed on an old unverified observation. A server-side webhook is the eventual permanent fix and is out of scope here.

## Chat approval

The user does not have to visit GitHub. When a request is pending and the user replies with a short, unhedged **approve** in this Plan session (optionally naming the gate or number: "approve spec", "approve doc", "approve the PR", "approve epic" (or the older "approve PRD"), "approve #12"), the `oc-plan-approval` plugin — plugin code acting on the user's own message, not the model — checks the request is current (spec PR head or breakdown digest), posts the canonical record with the user's GitHub login, and appends a `[oc-plan-approval]` note to the message.

- **Posted:** do the mandatory read-back and continue at once; no watcher wait is needed.
- **NOT recorded:** the note says why (stale request, digest mismatch, several open requests). Tell the user, fix or refresh the request, and ask again. Never treat that reply as approval.
- **No note:** the reply was not a recognised approval (hedged, conditional, or a change request). Act on what the user said; it is not approval.
- You can never post or edit an approval record yourself: a policy denies any shell command naming either approval keyword. Read approvals back by listing the issue's comments without naming the keywords in the command.

## Non-negotiable gates

- **Two mandatory human approvals, each exactly one owner-authored GitHub comment:** the written PRD and spec on their doc PR, then the numbered slice breakdown on the epic. The user gives each one either by replying **approve** in chat (posted by `oc-plan-approval`) or by commenting on GitHub.
- **The spec gate is collapsed to one approval.** The spec PR is the review surface and may be opened before approval; the single `SPEC-APPROVED` comment on that PR is the approval. The epics are created immediately after the spec read-back and are not a gate.
- **The breakdown gate is one approval.** Present the canonical ordered lines and digest, post the labelled request, watch, read back, then create the slice issues immediately in dependency order.
- **The agent posts every approval request and presentation record.** The user only says approve, so the user never copies a template, hash or SHA.
- **Agents never author or edit approval records.** They post only labelled, agent-authored approval-request records, which are never approval evidence. Only the user or `oc-plan-approval`, acting on the user's own chat message, creates an approval record.
- **Read-back verification is mandatory.** Reject a missing, stale, superseded, bot-authored, or digest-mismatched record. Never assume a watcher hit is valid.
- **No GitHub issues before the relevant approval; no merges, no force-push, and no push to `main`.** The spec branch and its PR are the review surface.
- Every activation/deployment deferral has a named target issue and acceptance criterion before its source slice can close.
- Do not skip Addy's applicable interviews, clarification, verification, or contextual workflows merely because `/plan` was used.
- Git, PR, or other shell operations that require approval should be requested, not avoided.
