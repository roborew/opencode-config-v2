<!-- oc-plan-gateway template — config only (D33). Plan fills it and writes the
     result to the app repo's docs/roadmap/README.md (ADR 0026). The roadmap
     orders the work; it holds no requirements of its own. Every item links
     down to its PRD(s), and planning follows those links. Delete this comment. -->

# Roadmap

**Updated:** {{date}}

{{summary}}
<!-- two or three sentences: what the product is heading towards and the
     order of the phases -->

## Phase {{n}}: {{phase_name}}

{{phase_goal}}
<!-- one or two sentences: why this phase comes now -->

**Exit criteria:** {{exit_criteria}}
<!-- what has to be true before the next phase starts -->

### {{item_id}}: {{item_title}}

- **Status:** planned | in-progress | shipped | dropped
- **PRD:** {{prd_links}}
  <!-- docs/prd/<slug>.md, one per line; "none yet" until Define writes it -->
- **Depends on:** {{depends_on}}
  <!-- other item ids, or "none" -->
- **Why now:** {{why_now}}

<!-- Item ids are short and stable (for example 2.3 or brain-globe) and are
     never reused. Link to an item as docs/roadmap/README.md#<item-id>.
     Repeat the item block per item, and the phase block per phase. -->
