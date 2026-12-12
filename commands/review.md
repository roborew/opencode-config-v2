---
description: Review — local persona review before the PR
agent: build
---

@code-review-and-quality @code-simplification

Run the code-reviewer subagent on `git diff origin/main...HEAD`. If the slice has `risk:security`, or the diff touches auth, secrets, migrations or infra, or adds a new dependency, also run security-auditor in parallel. A version bump of an existing dependency (manifest and lockfile only) does not trigger it on its own. Run security-auditor once per slice, before the first push; in PR fix rounds run it again only if a fix itself touches auth, secrets, migrations or infra (ADR 0025). Fix every Critical/Required finding or answer it with a reason, re-run sandbox_gate, then run redgreen_check. Summarise the findings for the PR.
