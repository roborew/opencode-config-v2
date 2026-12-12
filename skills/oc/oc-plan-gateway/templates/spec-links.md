<!-- oc-plan-gateway template — config only (D33). Every spec written under
     docs/spec/ starts with this header and ends with the module table. The
     body between them follows spec-driven-development as usual (ADR 0026). -->

# Spec: {{title}}

**Status:** draft | approved | shipped | superseded
**Date:** {{date}}
**PRD:** {{prd}}
<!-- docs/prd/<slug>.md. A spec never stands without a PRD, except a delta
     inside an existing PRD (name that PRD) or a pre-ADR-0026 combined spec. -->
**Decisions:** {{adrs}}
<!-- docs/decisions/NNNN-<slug>.md this spec relies on, or "none" -->
**Delta of:** {{parent_spec}}
<!-- docs/spec/<slug>.md for a delta spec; delete the line otherwise -->

<!-- spec-driven-development body here -->

## Modules

| Module id | What it delivers | Depends on |
| --- | --- | --- |
| {{module_id}} | {{summary}} | {{depends_on}} |
<!-- One row per independently deliverable module (the capability map). A
     single-capability spec has one row. Each row becomes one epic issue, which
     names the module id; module ids never change once approved. -->
