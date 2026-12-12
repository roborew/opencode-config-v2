# 0025 — Scope check and bot findings in the Claude stage

Status: proposed (2026-12-11)

## Context

Two things sent PRs to the owner, or kept them from him, for the wrong
reasons (Rekalled #213 and #214, 11 Dec 2026):

- **Stale bot reviews.** CodeRabbit reviews each PR once. When it submits a
  `CHANGES_REQUESTED` review, that status stays on the PR until CodeRabbit
  approves (it never does) or someone dismisses it, even after every thread
  is resolved and CodeRabbit has confirmed the fixes. The merge gate read the
  status and handed both PRs to the owner after he had signed them off.
- **Bot findings nobody judged.** On #214 CodeRabbit said it was not marking a
  finding addressed (trial accounts get no recovery notice, where it wanted
  trial-specific wording). The thread was resolved, but nobody decided
  whether the finding mattered: it went to the owner as an open question.

Separately, the owner works without slice creep: once a PR is opened, new
work goes in a new issue. A Claude review that asks for a major change undoes
that, and fixes that grow large were never flagged.

## Decision

1. **Scope check (Claude review).** A finding whose fix would be a major
   change rather than a fix (new behaviour the issue doesn't ask for; a
   reworked design, data model or contract; roughly five or more files the
   PR doesn't already touch; or a spec or plan that turns out wrong) is not
   handed to opencode. Claude raises one `human` item recommending either a
   follow-up issue (the PR can merge once the owner agrees) or a return to
   planning (it shouldn't merge), with an owner line starting "Scope:". Fix
   commits, or commits after the sign-off, that grow that much are an open
   item starting "Scope:". There is no separate label: the PR goes to
   `claude:needs-human` through the merge gate, as any owner item does.
2. **Bot findings are Claude's to judge.** For each CodeRabbit or Kilo thread
   whose bot's newest reply says the finding is still not addressed, Claude's
   review, verification or check of new commits gives one verdict in a
   `#### Bot findings judged` section: `required C<n>` (opencode fixes it),
   `follow-up #<n>` (Claude opens the issue, labelled `enhancement`, with no
   `status:*` label so the owner schedules it), `accepted` (with a reason) or
   `human C<n>` (a genuine product decision). The format is in
   `docs/plan/claude-review-contract.md`.
3. **The merge gate's bot rule.** A bot's `CHANGES_REQUESTED` review counts as
   superseded once every thread on the PR is resolved and no thread is left
   with the bot saying the finding is not addressed, unless Claude judged that
   thread `accepted` or `follow-up #<n>`, or the owner's sign-off covered it.
   A person's `CHANGES_REQUESTED` review still needs dismissing.

The Claude review and merge gate are the scheduled tasks described in ADR
0023 (an optional add-on); this ADR records the rules they now follow. The
opencode side is unchanged: `human` items are never acted on by opencode, and
follow-up issues without `status:ready` are not dispatched.

## Consequences

- PRs no longer reach the owner only because of a stale bot status.
- The owner sees scope questions as one decision, not a long fix loop.
- Follow-up issues accumulate without a status label until the owner plans
  them; the Live Board lists them with the PR that raised them.
- CodeRabbit still runs once per PR: fixes after the Claude review are small
  by rule, and Claude confirms them.
