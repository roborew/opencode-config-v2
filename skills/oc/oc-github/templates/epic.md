<!-- oc-github template — config only (D33), never copied into an app repo.
     Fill every {{...}} placeholder from the approved PRD doc and spec module, delete this comment,
     then create the issue:
     gh issue create --body-file <filled.md> --title "[Epic] <title>" --milestone <item-id>
     and apply the `epic` label. The milestone is the roadmap item (ADR 0027);
     a maintenance epic gets the `maintenance` label and no milestone. -->

## Problem

{{problem}}

## Solution

{{solution}}

## User stories

{{user_stories}}
<!-- one per line: "As a <user>, I can <capability>, so that <benefit>." -->

## Links

- PRD: {{prd_doc}}
- Spec: {{spec_link}} — module `{{module_id}}`
- Decisions: {{adrs}}
- Roadmap item: {{roadmap_item}}
<!-- relative paths in the app repo (ADR 0026): docs/prd/<slug>.md,
     docs/spec/<slug>.md, docs/decisions/NNNN-<slug>.md,
     docs/roadmap/README.md#<item-id> (the same id as the milestone).
     Write "none" for a missing level;
     never leave a placeholder. -->

## Slices

{{slices}}
<!-- auto-filled: "None yet." at creation; oc-github appends "- #N — <title>"
     and re-edits the epic body as each slice issue is created -->

## Out of scope

{{out_of_scope}}
