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
- The PRD (`docs/prd/**`, unless an approved one exists) and spec (`docs/spec/**`) must be written after the interview and before their approval gate. Plan publishes them with `docpr_publish` on `spec/<slug>`, which commits and pushes from its own worktree off a fresh `origin/main`, opens one doc PR as the review surface and removes the worktree; the main checkout stays on `main` and is never switched or committed in. That PR may be opened before approval and is never merged by an agent. After the spec read-back, Plan creates one epic per module through `oc-github` (epics are not a gate), then owns the numbered-breakdown gate and GitHub slice issues. Do not hand these writes or GitHub operations to Build.
- The plan record is the PRD + spec + epic + linked issues, not `tasks/plan.md` or `tasks/todo.md`. Only **slice drafting** is read-only: do not edit app implementation or create slice issues before the numbered breakdown is approved. This does not prohibit Define's required PRD and spec writes or the doc branch/PR and epics that Plan owns.
