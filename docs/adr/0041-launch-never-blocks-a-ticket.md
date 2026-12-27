# 0041 — Launch never blocks a ticket

Status: proposed (2026-12-27). Amends [0026](0026-planning-hierarchy.md)
and [0040](0040-dependencies-are-between-tickets.md).

## Context

On 27 Dec 2026 none of myceliatree's nine brain slices (#350–#358) could
start. The first was blocked by #219, the billing go-live epic, and the rest
follow it in a chain. Nothing in the brain needs that code. The block came from
the roadmap, whose brain item said "Depends on: knowledge-model; after go-live
(plans-billing-go-live, landing-page)". Plan turned that timing into a blocker,
and the epic stays open until launch by the owner's own decision, so the slices
would have waited until then.

The owner's rule (27 Dec 2026): launch is a reference for when there are
enough features. Work keeps being added and built, with test payments, and
launch blocks none of it. Switching on live payments is the exception.

## Decision

1. **Launch, go-live and roadmap order are not dependencies.** Neither a
   roadmap item's **Depends on** nor a slice's "Blocked by" may name them. The
   order of the roadmap already says what comes first.
2. **A blocker is something the slice needs:** another ticket's code, an owner
   decision (ADR 0030), or in-flight work on the same files (ADR 0029).
3. **The exception is the switch itself.** A slice that turns something on for
   real customers (live payments, production activation) waits for launch. It
   says so with `- External: launch` under "Blocked by", a gate the tick never
   clears itself (ADR 0037); the owner deletes the line at launch.
4. **Plan corrects old lines.** When it meets a **Depends on** that is only
   timing, it ignores that part, says so, and fixes it on the next doc PR.

## Consequences

- Features are finished before launch, behind flags or in test mode.
- This is guidance to the planner, not a check in the tick: the tick cannot
  tell a go-live epic from any other ticket. The breakdown the owner approves
  still lists every blocker.
