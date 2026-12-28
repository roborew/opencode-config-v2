<!-- oc-github template — config only (D33), never copied into an app repo.
     Fill every {{...}} placeholder per slice, delete this comment, then create
     the issue as a sub-issue of the epic:
     gh issue create --body-file <filled.md> --title "<slice title>" -->

## Parent epic

#{{epic_issue}}

## What to build

{{what_to_build}}
<!-- vertical: every applicable layer in one PR (for example migration → API →
     generated client → web → E2E); never split into tier-only slices. Skip
     layers and generated artifacts the repo or slice does not have. -->

## Acceptance criteria

{{acceptance_criteria}}
<!-- one per line; each gets its own RED (test-only commit, failing) and GREEN
     (code commit, passing) evidence through sandbox_test -->

## Components touched

{{apps_touched}}
<!-- one area:<app> label per logical component touched, taken from AGENTS.md
     front matter apps: keys; plus area:db / area:infra / area:docs /
     risk:security where they apply. These become the issue's labels. -->

## Files likely touched

{{files_likely_touched}}
<!-- from planning-and-task-breakdown: one path per line, regenerated files
     included -->

## Estimated scope

{{estimated_scope}}
<!-- N files: target about 12, over 15 is a signal to split, never over 20
     (the slice-level limit in place of planning-and-task-breakdown's per-task
     count). Tests count; all regenerated output counts as one file. -->

## Lifecycle workflows

{{lifecycle_workflows}}
<!-- additional contextual Addy workflows only, each with its reason. Core
     Build and mandatory Review workflows are already in the standard route.
     Use "None beyond core; declared judgment triggers reviewed as not
     applicable; final diff to recheck" when nothing extra applies. Never omit
     a declared judgment trigger; recheck the final uncommitted and committed
     diff before PR delivery. -->

## Contract change

{{contract_change}}
<!-- no/not applicable, or: yes — the declared contract changes and generated
     artifacts are regenerated through generator_service and committed (never
     hand-edited). A repo without an explicit generated contract says no. -->

## Flag plan

{{flag_plan}}
<!-- none, or: the flag name, its default state, what stays hidden behind it,
     and the flag-removal slice that takes it out -->

## Blocked by

{{blocked_by}}
<!-- none, or the slice issue numbers this one waits on. Always tickets, never
     a pull request: name the ticket the PR closes (ADR 0040). Recorded as GitHub
     blocking relationships where available, with this section as the fallback.
     A blocker can also be in-flight work from another epic that changes the
     same files (ADR 0029), or a `question` issue for a decision the owner still
     has to make (ADR 0030). Never launch, go-live or roadmap order (ADR 0041):
     only a slice that switches something on for real customers waits for launch,
     written `- External: launch`. The tick holds it until the owner deletes that line.
     One plain `- #N` per line; notes go elsewhere.
     A slice with any open blocker is labelled status:blocked (the slice tick flips it
     to status:ready once every blocker is closed); never leave it with no status label. -->

## Deferred requirements

{{deferred_requirements}}
<!-- none, or each requirement that must happen before activation, deployment or
     launch: requirement — target issue #N — target acceptance criterion. The
     source slice cannot close until the target issue contains it. -->
