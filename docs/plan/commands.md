# Command template drafts

These are drafts of the files in `commands/`. They are adapted from addy's `commands/*.toml` at commit `39b723c` (MIT); the output paths and GitHub integration are our changes. Ticket 01 confirms that `@skill-id` loads inside a template. If it doesn't, the `oc-skills` hook adds the same skills.

## commands/spec.md

```markdown
---
description: Define — explicit entry to run the project health check, interview, write the PRD and spec, and open the epic issues
agent: plan
---

@using-agent-skills @oc-plan-gateway @interview-me @spec-driven-development @oc-github

Idea: $ARGUMENTS

This is an explicit Define-only entry into `oc-plan-gateway`; it is not an extra gateway the user must invoke before `/plan`.

1. Follow the gateway's Define workflow, including the applicable Addy clarification and contextual skills. If the idea is vague, load @idea-refine; for contract changes, load @api-and-interface-design.
2. Run the quick read-only project health check on the repo's `AGENTS.md` front matter, test contract, and `test.checks` static-check declarations. Record any missing or stale instruction as an explicit remediation item in the spec; never edit the app repo directly from Plan.
3. Read the repo's AGENTS.md front matter and architecture, then write the PRD to `docs/prd/<slug>.md` (unless an approved PRD already covers the idea) and the spec to `docs/spec/<slug>.md` with its PRD link and Modules table (ADR 0026; delta specs remain separate). Use explore/general subagents for repo research.
4. **The files must exist before approval.** After the interview, commit the PRD and spec on `spec/<slug>` and open one doc PR; the doc PR is the review surface and may be opened before approval. Show its path and a faithful summary, plus open questions, in chat as the review invitation. A chat-only draft is not a written PRD or spec.
5. Post the labelled `SPEC-APPROVAL-REQUEST` comment naming the spec path and full commit SHA, then start the read-only watcher. The single owner-authored `SPEC-APPROVED` comment on that PR is the approval; when the user replies "approve" in chat, the `oc-plan-approval` plugin posts it for them. Read it back with read-only GitHub access before acting.
6. After the read-back, create one epic per row of the spec's Modules table immediately through oc-github; epics are not a gate. Planning then continues to the separate numbered-slice-breakdown gate before issues are created. Request required shell approval rather than handing this work to Build.
```

## commands/plan.md

```markdown
---
description: Plan — enter Define (with its project health check) for new work or split an approved spec into vertical-slice issues
agent: plan
---

@using-agent-skills @oc-plan-gateway @interview-me @spec-driven-development @planning-and-task-breakdown @oc-github

Work: $ARGUMENTS (an idea, change, PRD or spec path, epic number, roadmap item id, or `roadmap` for the next item; none of them is required)

Follow `oc-plan-gateway` as the canonical workflow.

- A new idea or significant change without an approved spec starts **Define** automatically. Do not ask the user to invoke `/spec` and do not jump straight to slicing. At the start of Define, run the quick read-only project health check on the repo's `AGENTS.md` front matter, test contract, and `test.checks` static-check declarations, and record any gap as an explicit remediation item in the spec.
- A roadmap item id or `roadmap` follows the gateway's **Plan from the roadmap**: resolve item → PRD → spec → ADRs → epics, show the trail, stop on a named gap, then continue at the first unfinished step.
- An approved spec, or an epic with verified linked-spec approval, resumes at **Plan slices**. An existing epic without verified spec approval stays in Define. Follow each document's links (ADR 0026) and report a missing one.
- The PRD (`docs/prd/**`, unless an approved one exists) and spec (`docs/spec/**`) must be written after the interview and before their approval gate. Plan commits them on `spec/<slug>` and opens one doc PR as the review surface; that PR may be opened before approval and is never merged by an agent. After the spec read-back, Plan creates one epic per module through `oc-github` (epics are not a gate), then owns the numbered-breakdown gate and GitHub slice issues. Do not hand these writes or GitHub operations to Build.
- The plan record is the PRD + spec + epic + linked issues, not `tasks/plan.md` or `tasks/todo.md`. Only **slice drafting** is read-only: do not edit app implementation or create slice issues before the numbered breakdown is approved. This does not prohibit Define's required PRD and spec writes or the doc branch/PR and epics that Plan owns.
```

## commands/build.md

```markdown
---
description: Build — explicit entry to coordinate slices (main checkout) or build one slice (#N)
agent: build
---

@using-agent-skills @oc-build-gateway @oc-worktree @oc-github

Arguments: $ARGUMENTS

Follow `oc-build-gateway` as the canonical workflow; it is also injected when Build is selected without this command.

- With no `#N` in the main checkout, execute the gateway's complete coordinator algorithm: cleanup-pending recovery, verified-merge reconciliation, synchronization, epic closure, worker recovery/dispatch, and status reporting. Never implement in main.
- With `#N` in that slice's worktree, execute the gateway's slice workflow using the base/area skills already attached by oc-skills. Start `sandbox_up`; follow RED/GREEN for every acceptance criterion; run the repo's declared static checks through `sandbox_check` while writing or changing code; keep implementation inside the approved layers; run `sandbox_gate`; use @debugging-and-error-recovery on failure; call `slice_block` with an actionable reason after three failed attempts rather than inventing requirements.
- Use the gateway's context-sensitive Addy workflows throughout implementation and review. /review and /ship remain explicit/recovery forms of its review and PR-delivery stages, not extra phase commands the user must remember.
- When slice_message or slice_resume wakes an existing worker, continue in that worktree, branch, session and PR; restart prmon_watch after pushing the fix or opening the PR. For all worker feedback, recovery and dispatch, route through the gateway—never centrally fix a slice or create replacement sessions/PRs.

Never edit, weaken, skip or delete tests to make them pass. Never run tests or Docker directly on the host; use oc-sandbox. The user merges; agents never merge.
```

## commands/review.md

```markdown
---
description: Review — local persona review before the PR
agent: build
---

@code-review-and-quality @code-simplification

Run the code-reviewer subagent on `git diff origin/main...HEAD`. If the slice has `risk:security`, or the diff touches auth, secrets, migrations, infra, or telemetry or personal data sent to a third party (analytics, error tracking, tracing, logging services, email, webhooks or any new outbound integration; ADR 0035), adds a new dependency, or changes an existing dependency's source (for example, from a registry version to a Git URL, tarball or file path), also run security-auditor in parallel. A version-only bump of an existing dependency (manifest and lockfile only) does not trigger it on its own. Run security-auditor once per slice, before the first push, and again only after a fix (before the first push or in a PR fix round) that touches auth, secrets, migrations, infra, telemetry or personal data sent to a third party, or a dependency's source (ADR 0025, ADR 0035). Fix every Critical/Important finding or answer it with a reason, re-run sandbox_gate, then run redgreen_check. Summarise the findings for the PR.
```

## commands/ship.md

```markdown
---
description: Ship — push, open the PR, start the PR monitor
agent: build
---

@git-workflow-and-versioning @oc-github @oc-pr-monitor

Push `slice/<N>-<slug>`. Check for an existing OPEN PR on the branch first; if present, push the fix and call prmon_watch instead of creating another PR. Otherwise open a PR to main with `gh pr create --body-file`, using oc-github's `pr.md` template (from the config, not the repo): Closes #N, Part of #<epic>, what changed, contract change and any regenerated artifacts, the redgreen_check and sandbox_gate output, the review summary, the flag state. Call prmon_watch, then go idle. When the monitor wakes you: fix each listed item (commit, push) or reply "Won't fix, because…" and resolve it. Never merge. The user merges.
```

## commands/doc-audit.md

```markdown
---
description: Doc audit — read-only check of this repo's roadmap, PRDs, specs, ADRs and epic issues against ADR 0026, then a migration spec to approve
agent: plan
---

@using-agent-skills @oc-plan-gateway @oc-doc-audit @oc-github

Scope: $ARGUMENTS (optional: a docs path or "issues only")

Follow `oc-doc-audit`. Inventory the repo read-only, then write `docs/spec/doc-audit-<YYYY-MM-DD>[-n].md` and open its doc PR for approval through the gateway's spec gate. Change no file, label or issue before the `SPEC-APPROVED` read-back. If the repo already matches ADR 0026, report that and stop.
```
