---
name: oc-doc-audit
description: Read-only audit of an app repo's planning documents and issues against ADR 0026 (roadmap, PRD, spec, ADR, epic, slice). Produces a migration spec on a doc PR for the user to approve; the approved spec then flows through the normal epic, slice and Build steps. Use when the user runs /doc-audit, asks to align a repo with the planning hierarchy, or wants a routine check that the docs and folders still match it.
---

# Doc audit — align a repo with ADR 0026

A standing check, not a one-off: run it to migrate an older repo, and again
whenever the planning documents may have drifted (after a big planning round,
before a release, or when a new spec feels hard to place). Each run writes a
new dated spec; a clean run writes nothing.

Plan runs this. It changes nothing in the repo or on GitHub until the user
approves the migration spec it writes. Use read-only `explore`/`general`
research for the inventory.

## 1. Inventory (read-only)

Record what exists, with paths and issue numbers:

- **Roadmap:** `docs/roadmap/README.md`, or wherever the repo keeps one today
  (for example `docs/plan/`). Its phases and items, and whether each item
  links to a PRD.
- **PRDs:** files under `docs/prd/`, and their roadmap and spec links.
- **Specs:** every file under `docs/spec/`. For each, classify it:
  - **split:** it holds both what/why (problem, users, goals, stories) and
    how (behaviour, data, contracts). Propose a PRD for the what/why part.
  - **spec only:** it is already a how document. Name the PRD it belongs to,
    or the PRD that has to be written for it.
  - **delta:** it changes another spec. Name its parent.
  - **keep combined:** small or shipped and not worth splitting. Say why.
  Also record whether it has a module table and its ADR links.
- **ADRs:** where they live (`docs/decisions/` expected) and which specs
  cite them.
- **Issues:** open and closed issues labelled `prd` or `epic` (title, state,
  spec link, sub-issues). Note several issues fed by one spec, and slices whose
  `Part of #N` or sub-issue parent is missing.
- **Milestones (ADR 0027):** open epics without their roadmap item's
  milestone (unless labelled `maintenance`).
- **GitHub Projects:** any board view, field or automation that filters on
  the `prd` label (`gh project list`, then the project's fields and views).
- **Flow files in the repo:** `AGENTS.md` docs section, and any leftover
  issue forms or labels files that D33 retired.

## 2. Write the migration spec

Write `docs/spec/doc-audit-<YYYY-MM-DD>[-n].md` with the `spec-links.md`
header (PRD: `none — maintenance under ADR 0026`) and these sections:

1. **Findings:** the inventory, as tables.
2. **Target layout:** the repo's roadmap, PRDs, specs and ADRs after
   migration, with every link filled in.
3. **Document changes:** each spec to split, move or keep; each PRD to write;
   the roadmap move (for example `docs/plan/` → `docs/roadmap/`) and its
   item-to-PRD links; updated `AGENTS.md` docs section. Group these into
   modules small enough to be slices (about 12 files each).
4. **GitHub changes**, applied by Plan after approval, not by Build:
   - rename the label: `gh label edit prd --name epic` (every issue keeps it);
   - retitle open `[PRD] …` issues to `[Epic] …` (closed ones stay as they
     are unless the user asks);
   - add a Links section to each open epic naming its PRD, spec, module and
     ADRs;
   - repair any missing slice parent link;
   - the Projects changes found in step 1, as instructions for the user.
5. **Risks:** anything that could orphan an open slice or break a running
   pipeline step, and how the order of changes avoids it.
6. **Modules** table: one row per group of document changes. These become
   the epics and slices of the migration.

Add `-2`, `-3` to the date when a spec from the same day exists. Publish it
with `docpr_publish` on `spec/doc-audit-<YYYY-MM-DD>[-n]` (its own worktree off
a fresh `origin/main`, removed once the PR is open; the main checkout stays on
`main`), and request the spec approval exactly as `oc-plan-gateway` describes.
Never apply a change before the read-back. Keep inventory notes and any diffs
in a temp directory outside the repo (`mktemp -d`), never in the working tree.

## 3. After approval

- Apply the **GitHub changes** in the order the spec gives, asking for shell
  approval where the permission rules require it, and report each result.
- Create the epics from the Modules table and continue with the normal
  breakdown gate. Build carries out the document slices.

## Rules

- Never switch, branch or commit in the main checkout; `docpr_publish` is the
  only way the audit reaches GitHub.
- Read-only until the `SPEC-APPROVED` read-back. No label, title or file
  changes before it.
- Never rewrite closed issues, merged PRs or shipped ADRs; link to them.
- A pre-ADR-0026 combined spec stays valid input while the migration runs.
- If the repo already matches ADR 0026, say so and write no spec. Small drift
  (one missing link, one misplaced file) may go into a single maintenance
  slice instead of a full spec, if the user prefers.
