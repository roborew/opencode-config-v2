# 0027 — Roadmap items are GitHub milestones

Status: proposed (2026-12-12). Amends [0026](0026-planning-hierarchy.md).

## Context

ADR 0026 put a roadmap on top of the planning hierarchy, but the roadmap
only exists in `docs/roadmap/README.md`. On GitHub an epic names its roadmap
item only as a line of text in its Links section, so nothing can filter,
group or count epics by roadmap item:

- The org Project board shows epics, but not which roadmap item each one
  serves or how far along that item is.
- The Live Board shows PRs and slices, but not which roadmap items are being
  worked on.
- The Links line is free text, so it drifts. In the 2026-12-12 audits,
  Blocshed and Fatebox wrote `docs/roadmap/README.md#<item-id>` while
  Rekalled wrote phase prose such as "Phase 4 — Library".
- Migration and other maintenance epics sit among product epics with nothing
  telling them apart.

## Decision

1. **One milestone per roadmap item, per app repo.** The milestone title is
   the item id exactly as the README heading gives it (for example
   `v3-launch`, `tenant-isolation-audit`). Its description links
   `docs/roadmap/README.md#<item-id>`. The README stays the source of truth;
   the milestone is the item's handle on GitHub.
2. **Due date from the roadmap.** A roadmap item may carry
   `Target: <YYYY-MM-DD>`, which becomes the milestone's due date. "none yet"
   leaves the milestone undated. Dates are never invented.
3. **Plan sets the milestone on every epic it creates.** It finds the
   milestone by title, creates it if it is missing, and creates the epic with
   `--milestone <item-id>`. An epic whose PRD names no roadmap item is a gap
   that Plan reports, not one it guesses around (ADR 0026 §2).
4. **Slices take their epic's milestone.** `slice_create` reads the epic from
   the slice body's Parent epic section and copies its milestone, so an
   item's milestone progress counts slices as well as epics.
5. **Maintenance work carries `maintenance` and no milestone.** Doc
   migrations, audits and other epics with no roadmap item are labelled
   `maintenance`, so boards can leave them out of roadmap views.
6. **Closing follows the README.** When an item is marked `shipped` or
   `dropped` on its roadmap doc PR, Plan closes the milestone after that PR
   merges. A milestone is never closed while it has open epics.
7. **Forward only.** The config applies this to new planning. Issues
   created before this ADR are brought into line once, by hand, outside the
   config; the doc audit only reports an open epic that lacks its milestone.

## Consequences

- Boards can group epics by roadmap item, show progress per item, and put
  milestone due dates on a timeline view.
- Existing app repos get a one-off backfill done outside the config (create
  the milestones from the README, set them on open epics and slices, label
  maintenance epics). The config carries no backfill logic.
- Roadmap item ids must be stable, because renaming one now means renaming a
  milestone. Item ids were already meant to be stable and never reused
  (`templates/roadmap.md`).
- An epic can only have one milestone. That matches ADR 0026, where each
  epic serves one roadmap item through its PRD.
- A PRD that serves several roadmap items still gives each epic exactly one
  item; the epic's PRD and spec stay in its Links section.

## Options considered

- **Labels such as `roadmap:<item-id>`.** Cheap and filterable, but no
  progress, no dates and many extra labels per repo.
- **A Project single-select field.** Groups well, but its options are
  per-Project, must be kept in sync with three READMEs by hand, and opencode
  would need Project write access.
- **A roadmap issue above the epics (sub-issue tree).** Clearest tree, but
  it puts non-code items in the backlog and duplicates the README.
- **Chosen: milestones.** Native per repo, progress built in, due dates feed
  the Project timeline, and opencode already has the `gh` access to set
  them.
