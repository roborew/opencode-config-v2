# 0028 — Move security-auditor to Qwen4 Max

Status: proposed (2026-12-14). Amends [0010](0010-model-roster-reassessment.md)
and follows [0025](0025-cut-model-spend.md).

## Context

On 2026-12-14 the Go console showed `qwen3.8-max` (security-auditor only) as the
largest line in the current usage view: 154 requests for $7.93, about $0.05 a
request. Over the same period, `deepseek-v4.1-flash` handled 803 requests for
$2.22 and `minimax-m3.1-flash` handled 268 requests for $0.76. Each audit reads
about 110k tokens of context. Go Plus stood at 80% of the 5-hour window and 66%
of the monthly allowance, with 25 days of the month still to go.

ADR 0025 limited when the audit runs. The model it runs on was left unchanged.
The Go Plus usage table (2026-12-14) gives Qwen3.8 Max about 162 requests per
5 hours and 647 a month. It gives Qwen4 Max (`opencode-go/qwen4-max`, on the
Go models endpoint) about 463 and 1,850, both at the same $15 / $60 limit.
Qwen4 Max is the newer flagship. Alibaba reports it ahead of Qwen3.8 Max on
every benchmark they share, including secure-code generation, with about 35%
fewer reasoning tokens. Those figures are mostly the vendor's own runs.

## Decision

1. `security-auditor` moves from `opencode-go/qwen3.8-max` to
   `opencode-go/qwen4-max`. Its prompt, permissions and triggers (ADR 0025)
   are unchanged.
2. The auditor stays off the DeepSeek family. `build` runs on DeepSeek, so a
   DeepSeek auditor would be the same family reviewing its own output, which
   weakens the adversarial check.
3. Turn Qwen3.8 Max off in the Go console once this lands, so that nothing
   falls back to it.

## Consequences

- One audit should use about a third as much of the Go allowance (going by the
  console's request estimates).
- Quality is checked by hand: compare the first few Qwen4 Max audits with
  recent Qwen3.8 Max findings on similar diffs. Revert is a one-line change.
- If spend is still too high after a week, the next lever is the audit's input
  (the diff plus the files it touches, not the wider repo), not a cheaper model.
