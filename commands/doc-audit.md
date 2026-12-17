---
description: Doc audit — read-only check of this repo's roadmap, PRDs, specs, ADRs and epic issues against ADR 0026, then a migration spec to approve
agent: plan
---

@using-agent-skills @oc-plan-gateway @oc-doc-audit @oc-github

Scope: $ARGUMENTS (optional: a docs path or "issues only")

Follow `oc-doc-audit`. Inventory the repo read-only, then publish `docs/spec/doc-audit-<YYYY-MM-DD>[-n].md` with `docpr_publish` on `spec/doc-audit-<YYYY-MM-DD>[-n]` (its own worktree off a fresh `origin/main`; the main checkout stays on `main`) and request approval through the gateway's spec gate. Write any scratch notes or diffs to a temp directory outside the repo (`mktemp -d`), never into the working tree. Change no file, label or issue before the `SPEC-APPROVED` read-back. If the repo already matches ADR 0026, report that and stop.
