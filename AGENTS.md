# AGENTS.md — opencode-config-v2

When this repo is the OpenCode config directory (cloned to `~/.config/opencode`
on the Mac, or at `CONFIG_REF` in the opencode-server image), this file is the
global instruction set for every project. The second half covers working on this
config repo itself.

## The delivery flow

Two lifecycle primary modes override OpenCode's built-in agents: **plan** (Define + Plan)
and **build** (Build → Verify → Review → Ship). They are the only selectable primary
agents. Two additional utility subagents stay outside that lifecycle: **matt** runs
explicitly selected Matt Pocock workflows and **skill-admin** performs approval-gated
upstream skill synchronization. Neither utility agent is a delivery-flow gateway, and
neither appears in the primary-agent picker: `/matts-skills` and `/sync-skills` select
them in the current session. The lifecycle follows addy's
agent-skills: Define → Plan → Build → Verify → Review → Ship, trunk-based — one
vertical slice = one issue = one worktree off `origin/main` = one PR to `main`.
The user approves specs and slice breakdowns and merges; agents never merge.

Core rules in every mode:

- Tests run only through the `oc-sandbox` tools, fully isolated in Docker —
  never on the host, never through raw `docker` or `just`.
- Slice worktrees, branches and sandboxes are named `slice/<N>-<slug>`; only
  plugins touch `git worktree` and Docker.
- `.env` values are never printed; worktrees get copies of `.env*` for the user
  only, and tests never depend on them.
- Models come from OpenCode Zen and OpenCode Go only; force-push and
  push-to-main are denied by policy.
- **The main checkout always stays on an up-to-date `main`** (ADR 0033).
  Anything that commits or opens a PR does it from its own worktree under the
  slice worktree root, branched from a fresh `origin/main`: `slice_start` for
  code, `docpr_publish` for PRD, spec, roadmap, decision and doc-audit PRs
  (it removes its worktree and local branch once the PR is open). Never run
  `git checkout`, `git switch`, `git branch <new>`, `git commit` or
  `gh pr checkout` in the main checkout; the oc-worktree guard refuses them.
  At session start and on every slice tick, oc-worktree switches a clean main
  checkout back to `main` and fast-forwards it, and reports a dirty one
  without touching it.
- Scratch notes, diffs (`gh pr diff N > …`) and other working files go in a
  temp directory outside the repo (`mktemp -d`), never in the working tree;
  the guard refuses shell redirects into the main checkout.

## Code index (when available)

On the server, a local `code-index` MCP (codebase-memory-mcp) is attached; on the
Mac it is absent. When it is attached, use it before searching by hand. Its tools
appear either as `code-index_<tool>` or, inside the `execute` tool, as
`tools["code-index"].<tool>(…)`, for example
`tools["code-index"].search_graph({ project, query: "where invites are sent" })`.

- At the start of work in a repo or slice worktree, call `index_status`; if the
  project is missing, call `index_repository` with the worktree's absolute path
  (it takes about a second). Every later call needs that project's name. A refresh loop
  keeps indexed projects current and drops removed worktrees, so don't re-index
  by hand.
- For "where is…" and "how does… work" questions, use `search_graph` with `query`
  first. For structure (callers, callees, call paths), use `search_graph` with
  `name_pattern`, then `trace_path`. Read the files these point to first. The
  index has its own ignore rules, so if results look incomplete or a
  call fails, fall back to the built-in `glob`, `grep` and `read` tools.
- Explore with those built-in tools, not with `grep`, `sed` or `cat` in the shell.
- Use `grep` for literal text (strings, config keys, error messages).

If the tools are absent, carry on with `grep` and file reads as usual. The index
is an aid, never a gate: no lifecycle step depends on it.

## Two gateway modes, then contextual Addy skills

**Plan and Build are the only gateways the flow needs.** The `oc-skills` prompt hook
reads `session.agent` and always attaches `using-agent-skills` plus
`oc-plan-gateway` or `oc-build-gateway`, including sessions without a command.
Commands are explicit/recovery entry points into the same gateways, not a second
workflow. A routing failure rejects prompt admission rather than silently losing
required skills.

The gateways own phase transitions and human handoffs. The canonical skill
owners, triggers, activation phases and evidence requirements live in
`plugins/shared/lifecycle-policy.ts`; do not maintain a second trigger table in
this file, a gateway or a command.

Use `using-agent-skills` whenever context changes and follow the lifecycle
instruction supplied for the current session. Labels and app front matter
supply deterministic context, while the actual working-tree and final diff can
add requirements but never suppress one. Judgment-based triggers are declared
and reviewed explicitly; ambiguity blocks for a coordinator or human decision
rather than becoming “not applicable”. Run every applicable workflow, not every
skill on every task.

The 25-skill policy, mode/gateway permissions, skill files and command
references are regression-tested; config verification enforces missing skill
references.

## App repos

Each project has one app repo, whose internals may be a single application or a
multi-app monorepo. `templates/project/TEMPLATE.md` provides architecture
guidance for both without requiring `apps/`, `packages/`, a separate API or any
particular framework. The test contract and app-repo rules are in
`docs/plan/blueprint.md` §9. App repos hold **facts about themselves only**
(D33): code, `compose.yml`, Dockerfiles, CI, docs, applicable scoped skills and
the `AGENTS.md` front matter. All flow reference material (issue and
PR bodies, labels) lives in this config under `skills/oc/oc-github/templates/`.

---

# Working on this config repo itself

This repository is under construction from a fixed plan pack. If you are an
agent working here, read this half first and follow it.

## What this repo is

- **It is the OpenCode config directory.** It holds no app code (D34) — only
  what OpenCode needs to run, plus config verification.
- **App repos use `templates/project/TEMPLATE.md` as architecture guidance.**
  One repo may hold a root-level single app or several apps; framework-native
  layouts are valid and API/client boundaries apply only when they exist. The
  template covers architecture only; how the flow tests is set by the test
  contract in `docs/plan/blueprint.md` (§7.2, §9.2).

## How work happens here

- The plan pack is the source of truth. Read it in the order given in
  `docs/plan/README.md`: `spec.md` → `blueprint.md` → `commands.md` →
  `decisions.md` → `docs/CONTEXT.md` and `docs/adr/` → the tickets.
- Work is tracked as the local tickets in `.scratch/opencode-v2/issues/`
  (00–12, with no 03), in dependency order (the build order in
  `docs/plan/README.md`). Each ticket names its blockers. Do exactly one ticket
  per session, and stop where the ticket says to stop.
- Anything the spike settled is recorded in `docs/adr/0009-spike-results.md`;
  the blueprint records the confirmed approaches.
- If the spec and the blueprint disagree, the blueprint wins on detail and the
  spec wins on intent (`docs/plan/spec.md`).

## Hard rules

- No GitHub issues are opened before the user explicitly approves. The spec
  branch and its PR are the review surface and may be opened before approval. The
  user merges; agents never merge, never force-push, and never push to `main`.
- Nothing is copied from earlier config repos. The vendored content is addy's
  skills under `skills/addy/` and Matt Pocock's promoted production skills under
  `skills/matt/`, both unmodified at the release/commit pinned in their
  `UPSTREAM.md`. `addy-sync` and `matt-sync` are the only writers; every commit
  touching either tree carries the matching `Addy-Sync: <sha>` or
  `Matt-Sync: <sha>` trailer.
- Matt skills are manual-only. Use `/matts-skills` to browse or select one; no
  Matt skill may appear in the Addy lifecycle policy, Plan/Build permissions,
  `oc-skills` routing, a gateway or a lifecycle command. `/sync-skills` is the
  combined stable-release update path for both upstreams.
- Agents never run raw `docker`, `git worktree` or `sandbox` commands in app
  repos; every test run goes through `oc-sandbox`, fully isolated in Docker.
- Real secrets never enter this repo. CI (gitleaks) scans every commit.

## Conventions

- LF line endings everywhere (`.gitattributes` and `.editorconfig`, enforced
  in CI).
- GitHub Actions are pinned to commit SHAs.
- The glossary is `docs/CONTEXT.md`: terms like _slice_, _epic_, _PRD_ and _sandbox_
  mean exactly what it says there.

## Status

Under construction — see the current ticket for what exists and what is still
to come. The final layout is `docs/plan/blueprint.md` §2. Matt Pocock's promoted
production skills are vendored for manual use through `/matts-skills`; they are
deliberately outside the Addy lifecycle.
