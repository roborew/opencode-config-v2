---
name: oc-github
description: GitHub integration for the delivery flow — epic and slice issues with full bodies from this config's templates, labels created on demand, and PRs opened with gh pr create --body-file. Use whenever work needs an issue, a label, or a PR.
---

# oc-github — GitHub for the flow

All issue and PR bodies come from this config's templates in
`skills/oc/oc-github/templates/` (D33) — never from the app repo. App repos hold
no flow reference material.

## Creating epic issues (after spec approval)

The doc PR (PRD and spec) is the review surface and may be opened before
approval. It is opened with `docpr_publish` from its own worktree, never by
switching or committing in the main checkout. Epics are not a gate: create them immediately after the single
`SPEC-APPROVED` comment on the doc PR has been read back (ADR 0026).

1. Create **one epic per row** of the approved spec's **Modules** table (one
   epic for a single-capability spec). Fill `templates/epic.md` per epic
   (Problem, Solution, User stories, Links, Slices — left as "auto-filled"
   for now, Out of scope) from the PRD doc and that module of the spec.
   Links names the PRD doc, the spec and module id, the ADRs and the roadmap
   item, as relative paths in the app repo.
   The roadmap line is always `docs/roadmap/README.md#<item-id>`, never
   prose.
2. Make sure the roadmap item's milestone exists (ADR 0027): its title is the
   item id exactly. Look it up with
   `gh api "repos/{owner}/{repo}/milestones?state=all" --paginate -q '.[] | select(.title=="<item-id>") | "\(.number) \(.state)"'`
   and, when none exists, create it with
   `gh api repos/{owner}/{repo}/milestones -f title=<item-id> -f description="docs/roadmap/README.md#<item-id>"`,
   adding `-f due_on=<YYYY-MM-DD>T00:00:00Z` when the item has a **Target**
   date. A closed milestone means the item is shipped or dropped: stop and
   report it rather than reopening it.
3. Create the epic with `gh issue create --body-file <filled.md> --title "<epic title>" --milestone <item-id>`,
   then apply the `epic` label (`gh issue edit <n> --add-label epic`). A
   maintenance epic with no roadmap item (doc audit, standalone migration)
   gets `--label maintenance` instead of a milestone and writes `none` on its
   roadmap line. Create any missing label first with
   `gh label create <name> --force` — idempotent.
4. Create epics in the module table's dependency order, and record a
   dependency between epics as a GitHub blocking relationship. Only a real
   code dependency counts: launch, go-live and roadmap order never block an
   epic (ADR 0041).

## Creating slice issues (after breakdown approval)

Approval evidence is read-only to agents. Before creating anything, verify the
epic contains the user's current
`BREAKDOWN-APPROVED: <sha256> @ <full spec commit SHA> — <user>` comment with the
correct digest and spec revision. GitHub's `created_at` on that comment is the
authoritative timestamp; the record carries no typed timestamp. Accept any
owner-authored comment containing the keyword and matching digest, including
one `oc-plan-approval` posted when the user replied "approve" in chat. Agents may
post the labelled `BREAKDOWN-APPROVAL-REQUEST` record, but it is never approval
evidence: never post or edit the approval record, and reject a missing, stale,
superseded or bot-authored one. Standalone maintenance slices are exempt from
breakdown approval but still need their complete issue.

1. Fill `templates/slice.md` per slice: Parent epic, What to build, Acceptance
   criteria, Files likely touched, Estimated scope, Apps touched, Lifecycle
   workflows, Contract change, Flag plan, Blocked by, Deferred requirements. The lifecycle section lists only
   additional contextual workflows/reasons and explicitly considers declared
   judgment triggers. Every deferral names its target issue and target
   acceptance criterion.
2. Create issues in dependency order as sub-issues of the epic
   (the `slice_create` tool, which decides the status label from the body's "Blocked by" section and refuses a body without one, and copies the parent epic's milestone, or its `maintenance` label, onto the slice (ADR 0027); pass `maintenance` yourself for a standalone maintenance slice; never freehand `gh issue create` for a slice; then the GitHub sub-issue API via `gh api`), label each
   `slice` plus one `area:<app>` per app it touches — the app names come from
   the repo's `AGENTS.md` `apps:` keys — plus `area:db` / `area:infra` /
   `risk:security` / `flag-removal` where they apply, and exactly one status label: `status:ready`, or `status:blocked` when the slice has an open blocker (never leave a slice without one).
3. Record dependencies as GitHub blocking relationships where available;
   otherwise as the "Blocked by" section of the body. A blocker is always a
   ticket, never a PR: name the ticket the PR closes (ADR 0040). Launch,
   go-live and roadmap order are never blockers (ADR 0041), except on a slice
   that itself switches something on for real customers (live payments,
   production activation): write `- External: launch` there.
4. Append `- #<n> — <title>` to the epic issue's Slices section (`gh issue edit
   <epic> --body-file`) as each slice is created. Before closing a source slice,
   verify every deferred requirement now exists in its named target's
   acceptance criteria.

## Opening the PR

Push the slice branch, then `gh pr create --body-file <filled pr.md>` with the
branch's changes: `Closes #N` (always: never `Part of #N` for the slice itself; manual QA and evidence go on the Trello QA card, not the issue, ADR 0038), `Part of #<epic>`, the size line, what changed, contract change and
any regenerated artifacts, red/green evidence, `sandbox_gate` result, review summary,
flag state, and Deploy notes.

The size line is measured, not estimated, so the owner can compare it with
the issue's Estimated scope. Lines are added plus deleted; production excludes
the repo's `test_globs`, its generated globs and docs. Measure it again and
edit the PR body after any later push that changes the diff, such as a review
fix. A repo with no generated globs reports `Generated: 0 lines` and skips that
`sum`, which with no pathspec would count the whole diff:

```sh
git fetch origin main || exit 1
sum() { out=$(git diff --numstat origin/main...HEAD -- "$@") || return 1
  printf '%s\n' "$out" | awk 'NF {n+=$1+$2; f++} END {print n+0" lines / "f+0" files"}'; }
sum . ':(exclude,glob)docs/**' ':(exclude,glob)**/*.md' \
  ':(exclude,glob)<each test glob>' ':(exclude,glob)<each generated glob>'  # production
sum ':(glob)<each test glob>'       # tests
sum ':(glob)<each generated glob>'  # generated, only when the repo has some
```

## Labels

The full set lives in `templates/labels.json` (config only): `epic`, `slice`,
`maintenance`, `area:<app>`, `area:db`, `area:infra`, `area:docs`, `risk:security`,
`status:ready|in-progress|in-review|claude-review|blocked|cleanup-pending`,
`claude:skip`, `claude:rereview` (Claude stage only), `flag-removal`. Missing labels are
created on first use; `area:<app>` names always come from the target repo's
`AGENTS.md`. The `_generated` key in `labels.json` is a hint about those
on-demand `area:<app>` labels, not a label — skip every key starting with `_`
when creating labels.

When an epic's last slice merges, close the epic issue (`gh issue close <epic>`).
