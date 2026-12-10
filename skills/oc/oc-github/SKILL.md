---
name: oc-github
description: GitHub integration for the delivery flow — PRD and slice issues with full bodies from this config's templates, labels created on demand, and PRs opened with gh pr create --body-file. Use whenever work needs an issue, a label, or a PR.
---

# oc-github — GitHub for the flow

All issue and PR bodies come from this config's templates in
`skills/oc/oc-github/templates/` (D33) — never from the app repo. App repos hold
no flow reference material.

## Creating the PRD issue (after spec approval)

The spec PR is the review surface and may be opened before approval. The PRD is
not a gate: create it immediately after the single `SPEC-APPROVED` comment on the
spec PR has been read back.

1. Fill `templates/prd.md` (Problem, Solution, User stories, Spec link, Slices
   — left as "auto-filled" for now, Out of scope) from the approved spec.
2. Create it with `gh issue create --body-file <filled.md> --title "<PRD title>"`,
   then apply the `prd` label (`gh issue edit <n> --add-label prd`). Create any
   missing label first with `gh label create <name> --force` — idempotent.

## Creating slice issues (after breakdown approval)

Approval evidence is read-only to agents. Before creating anything, verify the
PRD contains the user's current
`BREAKDOWN-APPROVED: <sha256> @ <full spec commit SHA> — <user>` comment with the
correct digest and spec revision. GitHub's `created_at` on that comment is the
authoritative timestamp; the record carries no typed timestamp. Accept any
owner-authored comment containing the keyword and matching digest, including
one `oc-plan-approval` posted when the user replied "approve" in chat. Agents may
post the labelled `BREAKDOWN-APPROVAL-REQUEST` record, but it is never approval
evidence: never post or edit the approval record, and reject a missing, stale,
superseded or bot-authored one. Standalone maintenance slices are exempt from
PRD approval but still need their complete issue.

1. Fill `templates/slice.md` per slice: Parent PRD, What to build, Acceptance
   criteria, Apps touched, Size, Lifecycle workflows, Contract change, Flag
   plan, Blocked by, Deferred requirements. The lifecycle section lists only
   additional contextual workflows/reasons and explicitly considers declared
   judgment triggers. Every deferral names its target issue and target
   acceptance criterion.
2. Create issues in dependency order as sub-issues of the PRD
   (`gh issue create` then the GitHub sub-issue API via `gh api`), label each
   `slice` plus one `area:<app>` per app it touches — the app names come from
   the repo's `AGENTS.md` `apps:` keys — plus `area:db` / `area:infra` /
   `risk:security` / `flag-removal` where they apply, and `status:ready`.
3. Record dependencies as GitHub blocking relationships where available;
   otherwise as the "Blocked by" section of the body.
4. Append `- #<n> — <title>` to the PRD issue's Slices section (`gh issue edit
   <prd> --body-file`) as each slice is created. Before closing a source slice,
   verify every deferred requirement now exists in its named target's
   acceptance criteria.

## Slice size

Every slice is planned as a **small**: one incremental change that one developer
could reasonably finish, and a reviewer could check in one sitting. Plan
t-shirt sizes each slice from the files and code it will touch, conservatively:
count regenerated code in the estimate, round up, and when unsure between two
sizes pick the larger.

- **S**: up to about 300 production lines across about 20 production files.
- **M**: up to about twice that. Split it into two S slices.
- **L**: anything bigger. Split it into several S slices.

Production is everything except tests (the repo's `test_globs`), generated code
(its `contract` generated globs, such as a generated API client) and docs.
Splits are vertical: each slice ships working, tested behavior. Split by layer
(an API slice, then a UI slice) only when the API change is useful on its own.
Issues and PRs carry one size line, estimated on the issue and measured on the
PR:

`Size: S · Production: N lines / M files · Tests: N lines · Generated: N lines`

To measure a branch, fill in the globs from `AGENTS.md` (lines are added plus
deleted):

```sh
git fetch origin main
sum() { git diff --numstat origin/main...HEAD -- "$@" | awk '{n+=$1+$2; f++} END {print n+0" lines / "f+0" files"}'; }
sum . ':(exclude,glob)docs/**' ':(exclude,glob)**/*.md' \
  ':(exclude,glob)<each test glob>' ':(exclude,glob)<each generated glob>'  # production
sum ':(glob)<each test glob>'       # tests
sum ':(glob)<each generated glob>'  # generated
```

## Opening the PR

Push the slice branch, then `gh pr create --body-file <filled pr.md>` with the
branch's changes: `Closes #N`, `Part of #PRD`, the measured size line, what changed, contract change and
any regenerated artifacts, red/green evidence, `sandbox_gate` result, review summary,
flag state, and Deploy notes.

## Labels

The full set lives in `templates/labels.json` (config only): `prd`, `slice`,
`area:<app>`, `area:db`, `area:infra`, `area:docs`, `risk:security`,
`status:ready|in-progress|in-review|claude-review|blocked|cleanup-pending`,
`claude:skip`, `claude:rereview` (Claude stage only), `flag-removal`. Missing labels are
created on first use; `area:<app>` names always come from the target repo's
`AGENTS.md`. The `_generated` key in `labels.json` is a hint about those
on-demand `area:<app>` labels, not a label — skip every key starting with `_`
when creating labels.

When a PRD's last slice merges, close the PRD issue (`gh issue close <prd>`).
