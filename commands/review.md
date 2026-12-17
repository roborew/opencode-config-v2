---
description: Review — local persona review before the PR
agent: build
---

@code-review-and-quality @code-simplification

Run the code-reviewer subagent on `git diff origin/main...HEAD`. If the slice has `risk:security`, or the diff touches auth, secrets, migrations, infra, or telemetry or personal data sent to a third party (analytics, error tracking, tracing, logging services, email, webhooks or any new outbound integration; ADR 0035), adds a new dependency, or changes an existing dependency's source (for example, from a registry version to a Git URL, tarball or file path), also run security-auditor in parallel. A version-only bump of an existing dependency (manifest and lockfile only) does not trigger it on its own. Run security-auditor once per slice, before the first push, and again only after a fix (before the first push or in a PR fix round) that touches auth, secrets, migrations, infra, telemetry or personal data sent to a third party, or a dependency's source (ADR 0025, ADR 0035). Fix every Critical/Required finding or answer it with a reason, re-run sandbox_gate, then run redgreen_check. Summarise the findings for the PR.
