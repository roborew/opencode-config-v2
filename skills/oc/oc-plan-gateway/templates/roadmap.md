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

### {{item_id}}

{{item_title}}
<!-- The heading is the bare id so its anchor is exactly #<item-id>; a title
     in the heading would change the anchor. -->

- **Status:** planned | in-progress | shipped | dropped
- **PRD:** {{prd_links}}
  <!-- docs/prd/<slug>.md, one per line; "none yet" until Define writes it -->
- **Depends on:** {{depends_on}}
  <!-- other item ids whose code this item needs, or "none". Never launch,
       go-live or an item that is only planned first (ADR 0041): the order of
       the items already says that, and a line here holds the work back. -->
- **Target:** {{target_date}}
  <!-- YYYY-MM-DD, or "none yet". Becomes the item's GitHub milestone due
       date (ADR 0027). Only a date the owner has given; never invent one. -->
- **Why now:** {{why_now}}

<!-- Item ids are short, stable kebab-case (for example brain-globe or
     v3-launch) and are never reused or renamed: each id is also the title of
     the item's GitHub milestone (ADR 0027). Link to an item as docs/roadmap/README.md#<item-id>.
     Repeat the item block per item, and the phase block per phase. -->
