# 0035 — Telemetry and personal data are a security trigger

Status: proposed (2026-12-17). Amends the trigger list of
[0025](0025-cut-model-spend.md).

## Context

RoborewDev/fatebox#214 reported API and server-rendering errors to PostHog.
The web side sent exception messages to PostHog with only sealed tokens
scrubbed, so an email or note text in an error would have left our servers.
`security-auditor` reviewed the slice once (it was triggered only by the new
`posthog` dependency) and approved it: its checklist asks about sensitive
fields in "API responses and logs", not about data sent to third parties.
The web reporting was later rewritten in a PR fix round. That fix touched no
auth, secrets, migrations, infra or dependency source, so under ADR 0025 the
auditor did not run again, and CodeRabbit then found two more leak paths in
the rewritten code (error `name`s, and message lines that look like stack
frames). The Claude review caught the original leak at 45%.

## Decision

1. `security-auditor` gains a "Telemetry and Data Sent to Third Parties"
   section: every outbound payload is an allowlist; free text (exception
   messages, names, causes, stack text, URLs, query strings, headers, bodies,
   log lines) is never sent raw; every app meets the same rule; SDK defaults
   are checked; a test proves an email, token and body value never reach the
   payload. A personal-data leak to a third party is at least High.
2. Code that sends telemetry or personal data to a third party (analytics,
   error tracking, tracing, logging services, email, webhooks or any new
   outbound integration) triggers `security-auditor`, alongside auth,
   secrets, migrations, infra and dependency source changes.
3. A fix, before the first push or in a PR fix round, that touches such code
   reruns `security-auditor`, as for the other triggers.

## Consequences

- More auditor runs on observability and integration slices; these are rare
  and carry the highest privacy stakes, so the spend is worth it.
- The rule lives in the auditor prompt, `oc-build-gateway`, `/review` and
  the spec (story 30). Planning labels (`risk:security` for third-party data)
  and repo-level CodeRabbit path instructions are separate follow-ups.
