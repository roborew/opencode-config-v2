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
4. **The files must exist before approval.** After the interview, call `docpr_publish` with `branch: "spec/<slug>"`, the PRD and spec as `files`, a commit message, and the PR `title` and `body`. It writes, commits and pushes them from its own worktree off a fresh `origin/main`, opens the one doc PR, then removes that worktree and its local branch; the main checkout stays on `main`. Never run `git checkout`, `git switch`, `git branch` or `git commit` in the main checkout (the oc-worktree guard refuses them), and never draft the files there. Revise the open PR by calling `docpr_publish` again on the same branch (`replace` for small edits). The doc PR is the review surface and may be opened before approval. Show its path and a faithful summary, plus open questions, in chat as the review invitation. A chat-only draft is not a written PRD or spec.
5. Post the labelled `SPEC-APPROVAL-REQUEST` comment naming the spec path and the full head SHA that `docpr_publish` returned, then start the read-only watcher. The single owner-authored `SPEC-APPROVED` comment on that PR is the approval; when the user replies "approve" in chat, the `oc-plan-approval` plugin posts it for them. Read it back with read-only GitHub access before acting.
6. After the read-back, create one epic per row of the spec's Modules table immediately through oc-github; epics are not a gate. Planning then continues to the separate numbered-slice-breakdown gate before issues are created. Request required shell approval rather than handing this work to Build.
