---
name: repo-setup
description: Scaffolds or upgrades a single-app or multi-app repo using the Project Template guidance, isolated Compose test contract, AGENTS.md front matter and a starting CI workflow. Runs the same read-only project health check Plan uses at Define, shows every change first, and applies nothing without approval.
---

# repo-setup — bring an app repo into the flow

Point this at an app repo (new, or an existing project of any stack). It
proposes changes and applies them **only after each one is approved**. Start
from the repository's real components and preserve its idiomatic structure. The
Project Template guides boundaries and conventions; it never requires a
monorepo, `apps/`, `packages/`, or an API client (D28, D29).

## What it compares against

- The single-app and multi-app architecture guidance in
  `templates/project/TEMPLATE.md`: framework-native source layout, explicit
  component deployment boundaries, shared or generated packages only when
  needed, `docs/roadmap|prd|spec|decisions|deployment`, and `.github/`.
- The actual repo's manifests, framework entry points, existing tests and
  `AGENTS.md`. Identify whether it is a full-stack app, a single-tier project,
  or multiple deployables before proposing directories or stack-specific files.
- The isolated Compose test contract (blueprint §9.2): exactly one root
  `compose.yml` with dev/test/full profiles, test-target images, a throwaway
  `_test` database when a database exists, applicable static-check services for
  the repo’s real lint/typecheck tooling, applicable generation and browser
  E2E services, and a runtime smoke check — nothing from the host, no published
  ports, dummy env committed.

## Project health check (read-only)

Before any proposal or write, run the quick read-only check the Plan gateway
also uses at the start of Define:

1. Parse the repo's `AGENTS.md` front matter and compare its `apps:` entries
   with the repo's real components and scoped skills.
2. Validate the test contract: one root `compose.yml`, `test`/`full` profiles,
   declared commands and services, and `test_globs` matching the repo's test
   paths.
3. Validate `test.checks`: the repo's real lint/typecheck tooling must be
   declared and backed by Compose services. Never invent a check the stack
   does not have.
4. Check the optional `review:` block, if present. Report an unknown `kind`
   (only `threads` and `claude-contract`), empty `authors`, a non-positive
   timeout or request delay, more than one `claude-contract` reviewer, a name
   with characters other than letters, digits, `-` and `_`, or any key under
   `review:` other than `review.reviewers` and `review.owners` (a non-empty
   list of logins whose `Owner decision` / `Owner feedback` PR comments go to
   the worker, ADR 0036). Any of these means the PR monitor
   applies no gates at all. For a valid block, also report: a missing label
   (`gh label list`; the Claude stage needs `status:claude-review`,
   `claude:skip`, `claude:rereview`); a `claude-contract` reviewer whose
   `authors` omits the account `gh api user` reports (opencode's response would
   be ignored); and a `threads` reviewer with no PR review on any of the
   last 5 merged PRs (`gh pr list --state merged --limit 5 --json number`, then
   `gh api repos/{owner}/{repo}/pulls/<n>/reviews`) — probably not installed.
5. Report each missing or stale instruction with its file path. Do not edit
   anything during the check; remediation is a separate, approved action.

## PR reviewers (optional)

When creating or upgrading `AGENTS.md`, ask which PR reviewers the repo uses.
Offer: none (the default), CodeRabbit, Kilo, the Claude review stage, and
another bot (ask for its login).
Only propose entries for reviewers the user confirms are installed. Show the
`review.reviewers` block first and apply it only on approval. With none, write no `review:` block.

- **CodeRabbit:** `kind: threads`, `authors: ["coderabbitai[bot]"]`,
  `request: "@coderabbitai review"`. CodeRabbit reviews on its own when a PR
  opens or its head moves (the repo's `.coderabbit.yaml`); nobody asks then.
  `request:` is the text the shared CodeRabbit queue posts, and only the queue
  posts it, after a rate limit or a missing review (ADR 0032). Drop any
  `request_after_minutes` an older block has. The queue's PRs carry the
  `coderabbit:queued` label.
- **Kilo:** `kind: threads`, `authors: ["kilo-code-bot[bot]"]`. Say that Kilo
  often posts only a summary comment, not a PR review, when it finds nothing;
  READY then waits for the timeout and says Kilo did not review.
- **Another bot:** `kind: threads` with its login in `authors` (apps end in
  `[bot]`).
- **Claude review stage:** `kind: claude-contract`, with `authors` listing the
  GitHub logins that post Claude's comments and opencode's responses. Say that
  it needs the Claude scheduled task, which lives outside this repo, and that
  without it the stage just times out to READY.
- With a reviewer chosen, propose creating the labels it needs
  (`status:claude-review`, `claude:skip`, `claude:rereview` for Claude,
  `coderabbit:queued` for CodeRabbit) with
  `gh label create`, after approval, using the descriptions in oc-github's
  `labels.json`.

The block's shape is shown, commented out, in `templates/repo/AGENTS.md`.

## Schema migrations (optional)

When the repo has a migration tool whose revisions form a parent chain (for
example Alembic), propose the migration add-on; with none, write nothing.
Parallel slices otherwise collide: two branches each add a revision on the same
parent, or hand-number the same ID, and each passes CI on its own. Show each
change first and apply it only on approval:

- **Generated IDs.** Make the tool generate collision-proof revision IDs by
  default: the UTC time to the second plus a short random suffix (for example
  `20261208_021530_a1b2`), with the file name starting with the ID so files sort
  in creation order. For Alembic: `file_template = %%(rev)s_%%(slug)s` and
  `revision_environment = true` in `alembic.ini`, and a
  `process_revision_directives` hook in `env.py` that sets `rev_id`. Never
  rename or re-ID existing revisions.
- **CI backstop.** A `migrations` job in `ci.yml`, required through `ci-ok`, that
  runs on the pull-request merge ref (the PR merged with `main`) and fails when
  there is more than one head or two files declare the same revision ID, naming
  both files. Alembic only warns about a duplicate ID, so the check reads the
  files directly rather than trusting `alembic heads`.
- **The rule in `AGENTS.md`.** Add the commented "Migrations" section from
  `templates/repo/AGENTS.md`, filled in with the repo's real commands: bring the
  branch up to date with `main` (rebase only if never pushed, otherwise merge
  `origin/main`) and check for a single head before creating a migration; check
  again before marking the PR ready and after every rebase or merge of
  `origin/main`, re-pointing the parent if
  `main` moved; never write or guess an ID.

The build gateway applies the same rule to any slice that adds a migration.

## What it writes (after approval)

- The optional `review.reviewers` block (see "PR reviewers" above).
- The optional migration add-on (see "Schema migrations" above).
- The `AGENTS.md` front matter from blueprint §9.3: `apps:` as logical
  components (kind, stack, skills), optional `contract:` for real generated
  artifacts, `test:` (compose, profiles, commands, services, checks) and
  `test_globs`. `checks:` declares the repo’s real lint/typecheck services,
  built from the same Compose test contract; omit checks the stack does not
  have. Repo-specific facts only — **no flow reference material**
  (D33): no issue templates, no PR template, no `labels.json`, no copies of
  flow skills.
- A starting `.github/workflows/ci.yml` running the same isolated Compose
  static-check and test path with a final `ci-ok` aggregate job. The repo owns
  it from then on.
- On an existing repo: propose removing the old `.github/ISSUE_TEMPLATE/*`,
  `pull_request_template.md` and `labels.yml` — delete only after approval;
  keep `ci.yml`, `deploy.yml` and `dependabot.yml`.
- Branch protection on `main` via `gh api`: require `ci-ok`, 1 approving
  review, resolved conversations, no force push.

`templates/repo/` holds the starting `AGENTS.md` skeleton and `ci.yml`.
