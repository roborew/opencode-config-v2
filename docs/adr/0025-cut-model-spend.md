# 0025 — Cut model spend: narrow the security audit, move skill-admin to Flash

Status: proposed (2026-12-12)

## Context

Month-to-date spend (1–12 Dec 2026, OpenCode console) was $219.66, and the Go
Plus weekly allowance was used up, so further Go usage is drawn from credits.
By model:

| Model                       | Role in this config             | Requests | Cost   |
| --------------------------- | ------------------------------- | -------- | ------ |
| `qwen3.8-max`               | security-auditor                | 1,607    | $63.23 |
| `kimi-k3.1-pro`             | plan, matt, skill-admin         | 789      | $54.79 |
| DeepSeek V4.1 Flash (Go+Zen)| build                           | 24,941   | $59.69 |
| `minimax-m3.1-flash`        | code-reviewer                   | 5,327    | $21.23 |
| `claude-haiku-5-5`          | not in this config              | 274      | $12.18 |
| `glm-5.3` (non-flash)       | not in this config (Zed)        | 132      | $6.31  |
| `glm-5.3-flash`, `gpt-6-luna` | explore/general, title        | 913      | $2.23  |

ADR 0010 kept `security-auditor` on Qwen3.8 Max because it "runs only when
risky paths change", but it is now the largest single line item. Its trigger
includes **dependency manifests**, and since ADR 0024 every Dependabot and
Renovate bump goes through the pipeline, so routine version bumps buy a full
Qwen Max audit. Nothing in the trigger text limits it to one run per slice,
so PR fix rounds can run it again.

Kimi K3.1 Pro sent 8.7M uncached input tokens ($2 per 1M), against 9.6k for
Qwen. Part of that is `skill-admin`, which only synchronises vendored skills
and starts cold each time.

## Decision

1. `security-auditor` runs when the slice has `risk:security`, or the diff
   touches auth, secrets, migrations or infra, **adds a new dependency**, or
   **changes an existing dependency's source** (for example, from a registry
   version to a Git URL, tarball or file path). A version-only bump of an
   existing dependency (manifest and lockfile only) no longer triggers it on
   its own.
2. `security-auditor` runs **once per slice**, before the first push. It runs
   again only after a fix that touches auth, secrets, migrations, infra or a
   dependency's source, whether the fix is made before the first push (for
   example, answering a code-reviewer finding) or in a PR fix round.
3. `skill-admin` moves from `opencode-go/kimi-k3.1-pro` to
   `opencode-go/glm-5.3-flash`. Its work is mechanical and approval-gated.
4. Unchanged on purpose: `plan` and `matt` (Kimi K3.1 Pro), `build`
   (DeepSeek V4.1 Flash on Zen) and `code-reviewer` (MiniMax M3.1 Flash).
   These carry code and planning quality, and `build` is already about
   $0.002 per request.

## Consequences

- Dependency bumps still pass CI, the PR reviewers, Claude review and the
  merge gate's hard gate 6, which hands every dependency PR to the owner.
  Known-vulnerability coverage for bumps comes from GitHub's Dependabot
  alerts; app repos may add a free audit step (`npm audit`, osv-scanner) in
  CI. That is app-repo work (D33), not part of this config.
- Expected: roughly half the Qwen spend, plus a small Kimi saving. This is
  an estimate; re-check the console's per-model costs after a week.
- `build` on Zen uses a 60%-off DeepSeek promo (ADR 0019). When it ends,
  build cost rises about 2.5x; revisit then.
- The `claude-haiku-5-5` usage does not come from this config: one CLI
  session on the server key ran on Haiku from 8 Dec 15:50 to 9 Dec 14:23,
  with no failed requests before the switch, while DeepSeek on Go was
  stalling. Haiku and every other Go model this config does not use are now
  switched off in the Go settings (13 of 37 on: the roster, GLM-5.3 for Zed,
  and the decision and embedding models). Newly added Go models arrive
  switched on, so check that list from time to time.
- No automatic model fallback is added (D7 and ADR 0019 stand). Stalls fail
  fast through `chunkTimeout`, a slice that won't converge calls
  `slice_block`, and moving `build` to the other DeepSeek host is a one-line
  change.
