<!-- oc-plan-gateway template — config only (D33). Plan fills it and writes the
     result to the app repo's docs/prd/<slug>.md (ADR 0026). A PRD answers what
     and why; how belongs in its spec(s). Delete this comment and every unused
     optional section. -->

# PRD: {{title}}

**Status:** draft | approved | shipped | superseded
**Date:** {{date}}
**Roadmap item:** {{roadmap_item}}
<!-- docs/roadmap/README.md#<item-id>, or "none yet" (the health check reports it) -->
**Specs:** {{specs}}
<!-- one line per spec: docs/spec/<slug>.md — what part of this PRD it covers -->
**Decisions:** {{adrs}}
<!-- docs/decisions/NNNN-<slug>.md that shape the product, or "none" -->

## Problem

{{problem}}
<!-- who has the problem, what it costs them today, evidence if any -->

## Users

{{users}}

## Goals

{{goals}}

## Success measures

{{success_measures}}
<!-- observable signs it worked; numbers where they exist -->

## User stories

{{user_stories}}
<!-- one per line: "As a <user>, I can <capability>, so that <benefit>." -->

## Scope

{{scope}}
<!-- the capabilities in this PRD. When there are several, list them by the
     module id their spec will use; each module becomes one epic. -->

## Non-goals

{{non_goals}}

## Constraints and dependencies

{{constraints}}
<!-- plans, pricing, legal, other PRDs this waits on -->

## Open questions

{{open_questions}}
