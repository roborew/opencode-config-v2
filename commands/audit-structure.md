---
description: Audit — read-only check of this repo's roadmap, PRDs, specs, ADRs and epic issues against ADR 0026, then a migration spec to approve
agent: plan
---

@using-agent-skills @oc-plan-gateway @oc-structure-audit @oc-github

Scope: $ARGUMENTS (optional: a docs path or "issues only")

Follow `oc-structure-audit`. Inventory the repo read-only, then write `docs/spec/planning-hierarchy-migration.md` and open its doc PR for approval through the gateway's spec gate. Change no file, label or issue before the `SPEC-APPROVED` read-back. If the repo already matches ADR 0026, report that and stop.
