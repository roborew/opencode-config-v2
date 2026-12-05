# 0018 — Claude review gate before human READY

Status: accepted (2026-12-05)

## Context

A Claude scheduled task posts an adversarial review on a PR as an ordinary PR
comment. `oc-pr-monitor` read only review threads and `ci-ok`, so it never saw
those findings. On RoborewDev/rekalled#132 the same Required finding (no test
that non-active subscriptions resolve to Free) was raised in four Claude
reviews, was never fixed, and the PR still went READY.

Nothing waited for CodeRabbit either. A slow, rate-limited or skipped review let
a PR reach READY on CI alone. On #132 CodeRabbit runs once per PR: its check
reports `skipped` on every later head, while its real reviews arrive as PR
reviews from `coderabbitai[bot]`.

## Decision

Two optional gates, both declared per repo in the `AGENTS.md` front matter under
`review.reviewers`. With no block, behaviour is unchanged.

1. **Thread reviewers** (`kind: threads`). READY waits until each has submitted a
   PR review, on any head, from an allowed author. The monitor can post one
   request comment, and stops waiting after a timeout. Findings go through the
   existing thread loop.
2. **Claude stage** (`kind: claude-contract`). Once threads are resolved and
   `ci-ok` passed, Claude reviews **once**, opencode answers in one structured
   comment, Claude verifies those answers **once**, and the PR goes to the human
   whatever the result. The comment format is
   [`claude-review-contract.md`](../plan/claude-review-contract.md).

This replaces the commented-out `review.required` (reviewer → current-head check
name). A run-once reviewer reports `skipped` on later heads, so a current-head
check says nothing about whether it ever reviewed. "Reviewed at least once by an
allowed author" is the reliable signal.

The stage is a final check at the human hand-off, not a second review loop: it is
closed once the PR reaches `status:ready` through it (by verdict, verification,
timeout or `claude:skip`). Later commits do not reopen it; only
`claude:rereview` does.

## Consequences

- Claude's scheduled task polls hourly, so each Claude step can add up to an hour.
  A full changes-needed cycle waits on it twice.
- If nothing arrives from Claude within `timeout_hours` (default 3), the PR goes
  to the human with a note saying so. A missed run never blocks.
- Waiting costs nothing: the monitor makes no model calls and wakes no worker.
- Only v1 comments from the reviewer's `authors` are trusted. The account
  opencode posts the response from must be in that list too.
- A bad `review:` block means no gates. Config never blocks a PR; the project
  health check reports it.

## Alternatives considered

- **Claude posts inline review threads:** the existing loop would pick them up
  with no monitor change, but it has no severity, no owner-only items, no
  verification step, and every push invites another round.
- **An event-driven GitHub Action:** lower latency than hourly polling, but it
  needs model credentials and a workflow in every app repo. The scheduled task
  already exists and lives outside the repos.
- **Gate on the reviewer's current-head check:** rejected for the reason above.
