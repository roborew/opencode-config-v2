---
apps:
  app:
    {
      kind: fullstack,
      stack: nextjs,
      skills: [frontend-ui-engineering, browser-testing-with-devtools],
    }
test:
  compose: compose.yml # always this file
  profiles: { test: test, full: full }
  commands: # what oc-sandbox runs; an optional justfile wraps the same commands
    test: "docker compose -f compose.yml --profile test run --rm {service} {args}"
    full: "docker compose -f compose.yml --profile full up -d --wait"
  services: { all: "test", app: "app-test", e2e: "e2e", smoke: "smoke" }
  checks: { lint: "app-lint", typecheck: "app-typecheck" }
test_globs: ["tests/**", "e2e/**", "src/**/*.test.*"]
# Optional PR reviewer gates (ADR 0018). Uncomment and keep only reviewers
# actually installed on this repository; with no block there are no gates.
# review:
#   reviewers:
#     coderabbit:
#       kind: threads                     # findings arrive as review threads
#       authors: ["coderabbitai[bot]"]    # a PR review by one of these counts as "reviewed"
#       request: "@coderabbitai review"   # only the shared CodeRabbit queue posts it, after a rate limit or a missing review
#       timeout_hours: 1                  # no review, comment or edit by then: the PR joins the queue
#     kilo:
#       kind: threads
#       authors: ["kilo-code-bot[bot]"]
#       timeout_hours: 1
#     claude:
#       kind: claude-contract             # findings arrive as a v1 contract comment
#       authors: [your-github-login]      # GitHub logins whose v1 comments are trusted
#       timeout_hours: 3
---

<!-- Skeleton written by repo-setup (blueprint §9.3). The front matter above is
     a single full-stack Next.js example, not a required stack or layout. Replace
     `apps:`, `test:`, `test_globs:`, `checks:` and optional `review:` with this
     repo's real facts and keep the shape: oc-sandbox, oc-skills,
     oc-pr-monitor and redgreen_check read them. `review.reviewers` names the PR
     reviewers READY waits for; omit it when the repo has none. apps: declares
     logical components; it does not require an apps/ directory. Declare several
     entries for a multi-app repo. Add contract: with generated paths and a
     generator service only when generated artifacts actually exist. checks:
     maps this repo's real lint/typecheck services, built from the same Compose
     test contract; omit checks the stack does not have. This file holds facts
     about this repo only; no issue templates, PR template or labels live here
     (D33). Remove every TODO marker once filled in. -->

# AGENTS.md — TODO(repo): <repo name>

Instructions for this repo's agents. The front matter is the machine-readable
contract (components, any generated paths, test commands, test globs); this body is the
context they work in.

## Components

<!-- TODO(repo): one short section per logical component from the front matter
     apps: keys — what it does, its stack, where its code and tests live, and
     anything an agent must know before changing it. A single root-level app
     needs only one section. Mention generated files and their edit restrictions
     only if this repo has them. -->

<!-- Optional: keep this section only when the repo has schema migrations whose
     revisions form a parent chain (for example Alembic), and replace the
     commands with the repo's own. repo-setup proposes it; see its
     "Schema migrations" section.

## Migrations

Parallel slices can each add a migration on the same parent and still pass CI
on their own branches. The rules:

- Never write or guess a revision ID: create every migration with the tool
  (`alembic revision`), which generates `YYYYMMDD_HHMMSS_xxxx` (UTC time plus
  a random suffix). Existing revisions keep their IDs.
- Before creating a migration, bring the branch up to date with the latest
  `origin/main` (rebase only a branch that has never been pushed; otherwise
  merge `origin/main`, never force-push), run `alembic heads`, and set
  `down_revision` to that single head. Only the first migration, with no
  history yet, has `down_revision = None`.
- Before marking a PR ready, and after every rebase or merge of `origin/main`,
  confirm `alembic heads` shows exactly one head. If main gained a migration
  since the branch was cut, re-point `down_revision` to the new head and
  re-run the migration up/down tests.
- If the repo has the `migrations` CI job, it fails on a duplicate revision ID
  or a second head on the PR merged with main.
-->

## Flag convention

<!-- TODO(repo): this repo's flag convention — flag naming, where flags are
     defined, their default state, and that incomplete behaviour stays behind
     a flag until its flag-removal slice lands. -->

## Docs

- The roadmap lives in `docs/roadmap/README.md` — the build order; each item
  names its PRD(s).
- PRDs live in `docs/prd/` — what is being built and why.
- Specs live in `docs/spec/` — how it is built; each names its PRD and ADRs
  and ends with the Modules table that becomes epic issues.
- Decisions live in `docs/decisions/` — record every non-trivial decision as an
  ADR.
- Deployment docs live in `docs/deployment/`.
