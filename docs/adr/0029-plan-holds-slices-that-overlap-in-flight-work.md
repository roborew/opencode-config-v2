# 0029 — Plan holds slices that overlap in-flight work

Status: proposed (2026-12-15).

## Context

Plan orders slices well inside one breakdown ("Blocked by", `slice_create`
and the slice tick), but it never looks at work already open in the repo
from other epics. Two slices from different epics could be planned and built
at once against the same files, with neither naming the other as a blocker.
On 2026-12-15, Fatebox #161 and #133 (PR #193) both changed `models.py`,
`services/sealed.py`, their test and the generated client; Rekalled PRs #284
and #285 both changed `core/config.py` and the lifespan in `main.py`, and
#284 also touched the auth dependency that #234 restructures.

## Decision

In the Plan slices step, before the breakdown is shown:

1. Read the repo's in-flight work over REST: open `slice` issues labelled
   `status:ready`, `status:in-progress` or `status:in-review` (their Files
   likely touched), and open non-draft, non-Dependabot PRs (their changed
   files). Skip the check when there is none.
2. An overlap is the same source file, the same schema, migration or model
   file, the same shared config or entry-point file (settings, `main`,
   routes, auth dependencies, initialisers), or a shared contract change
   (generated client or OpenAPI). Lockfiles, manifests alone and docs-only
   files do not count.
3. Each overlap adds a bare `- #N` to the draft slice's "Blocked by",
   naming the in-flight issue rather than its PR, so the tick releases the
   slice when that work merges. The title stays out of that line, because
   gate-like words in another epic's title would make the tick hold the
   slice for good.
4. Each overlap is shown as `Overlap: slice <n> ↔ #N (<files>) — held until
   #N merges`. The user can call a pair safe, and Plan drops that blocker
   before creating the slices.

## Consequences

- Overlapping work is serialised; work on separate files (front end beside
  back end) stays parallel.
- `slice_create`, the slice tick and the label rules are unchanged; Build and
  the tick do no overlap detection at runtime.
- Forward only: existing slices are not re-checked or backfilled.
- "Files likely touched" is an estimate, so a missed overlap still falls to
  the existing conflict flow.
