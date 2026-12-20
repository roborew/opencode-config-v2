# 0039 — Issues made outside planning are triaged by the tick

Status: proposed (2026-12-20). Amends [0021](0021-scheduled-slice-reconciler.md).

## Context

The tick only starts issues labelled `slice` and `status:ready`, and only
`/plan` puts those labels on. Many issues are now made elsewhere: Claude
reviews and the merge gate open follow-ups from owner decisions, and Claude
chat threads open issues by hand. On 20 Dec 2026 six such issues had sat
unlabelled for up to nine days (myceliatree #293; blocshed #106, #168, #172,
#176, #177), though most were fully specified and only waited on merged PRs.
Nothing ever looked at them.

## Decision

Every tick, before the unblock pass, each open issue that an owner opened
(the repo's `review.owners`, else its Claude review authors) and that has no
planning label
(`slice`, `epic`, `prd`, `question`, `dependencies`, `ops:manual`,
`needs-decisions`, `claude:needs-human`, `needs-planning`, or any `status:*`)
is triaged once:

- **Buildable** when it names a parent epic or PRD (`Part of #N`, or a
  `## Parent …` section whose first line is `#N`), has an `## Acceptance`
  section with at least one item, and has a `## Blocked by` section with no
  gate the tick cannot check. It gets `slice` plus `status:ready` (every
  blocker closed or merged) or `status:blocked` (the unblock pass releases it
  later), and one comment saying so.
- **Otherwise** it gets `needs-planning` and one comment listing what is
  missing. Removing the label after fixing the issue puts it back in triage.

Issues opened by anyone else are never triaged: a `slice` label lets a worker
start, so issue text from outside must not earn one. Labels are read again
just before an issue is labelled, so an `ops:manual` added in the meantime
wins. A repo with no slices, owed work or ready/blocked issues still ticks
when it has an issue to triage, so idle repos are not skipped.

## Consequences

- Follow-ups from reviews start without anyone relabelling them.
- Ideas and vague issues are flagged once instead of sitting unseen.
- On first run the tick triages every existing unlabelled issue in the repo.
