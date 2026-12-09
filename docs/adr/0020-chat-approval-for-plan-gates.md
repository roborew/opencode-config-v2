# 0020 — Approve Plan gates by saying "approve" in chat

Status: accepted (2026-12-09)

## Context

Plan has two human gates: the spec (`SPEC-APPROVED` on the spec PR) and the
slice breakdown (`BREAKDOWN-APPROVED` on the PRD). Before 2026-11-25 a chat
"approve" was enough. `f0ae50a` and `24999f0` moved both gates to durable
GitHub comments the user typed outside agent tools, pinned to the spec commit
SHA and the breakdown's SHA-256 digest. The goals were:

1. a lasting audit record of exactly what was approved, so a changed spec or
   breakdown can't slip through on an old "yes"; and
2. the agent can't approve its own work, e.g. by reading a hedged reply as a yes.

In practice the user copies a 64-character digest and a 40-character SHA into a
GitHub comment for every feature, which breaks the planning flow.

The second goal was also weaker than it looked. Plan runs `gh` with the user's
own `GH_TOKEN` and `gh api *` is auto-allowed, so a comment the model posts is
"owner-authored" too. Only the prompt instruction stopped self-approval.

## Decision

Add the `oc-plan-approval` plugin. In a primary Plan session (no parent, so no
model-written subagent prompt), its `prompt` hook recognises a short, unhedged
user reply such as "approve", "approve spec", "approve the PR", "approve PRD"
or "approve #12". Plugin code, not the model, then:

- reads every repo comment from the last 7 days (all pages) and finds the
  pending `*-APPROVAL-REQUEST`, counting only comments by the user's own gh
  login, so another commenter can neither swap in a request nor hide one; it
  refuses when several are open and the reply names none;
- checks it is current: the spec PR is open and its head is the requested SHA,
  or the breakdown lines in the request hash to the stated digest;
- posts the canonical record with the user's gh login; and
- appends an `[oc-plan-approval]` note so the agent reads it back at once.

Hedged or conditional replies ("approve but…", "approve?") post nothing.
Request comments now have a fixed first line (`requestFormat` in
`lifecycle-policy.ts`) so the plugin can parse them.

As defence in depth, the global policy denies any agent shell command naming
`SPEC-APPROVED` or `BREAKDOWN-APPROVED`, so the model can't post the records
with a plain `gh` call. The watcher's pattern no longer spells the keywords out.

## Consequences

- The user approves in one word in chat and never copies a hash. Commenting on
  GitHub still works.
- The audit trail and the SHA/digest pinning are unchanged, and the read-back
  rules are unchanged.
- The model can no longer post approvals through an ordinary shell command,
  which is stronger than before. It is not airtight: a command that builds
  the keyword indirectly (a body file, string concatenation) is not matched by
  the policy glob. Real separation would need a token the agent cannot use.
- Any future plugin that injects prompts into Plan sessions could forge an
  approval. No plugin does today; keep it that way.
