# 0019 — Build runs DeepSeek on Zen; planning stays on Go

Status: accepted (2026-12-09)

## Context

`build` (and the top-level default model) ran `opencode-go/deepseek-v4.1-flash`.
Since about 2026-12-07 DeepSeek sessions on Go have repeatedly stalled: the
stream goes quiet mid-turn and the slice stops making progress. The same model
on OpenCode Zen has been working.

This is not the first DeepSeek-on-Go incident. In August 2026 Go's DeepSeek
Flash route returned HTTP 500s and empty streams, with reports of 25–27 minute
hangs, while other Go models kept answering
([anomalyco/opencode#40480](https://github.com/anomalyco/opencode/issues/40480)).
Go also serves DeepSeek only with the **Global** region opted in, and its
DeepSeek zero-retention agreement is renewed month to month, currently through
2026-12-31 ([Go docs](https://opencode.ai/docs/go/),
[#39845](https://github.com/anomalyco/opencode/issues/39845)). Zen hosts all its
models in the US and EU and needs no opt-in ([Zen docs](https://opencode.ai/docs/zen/)).

A config factor makes any stall much worse: OpenCode's default waits up to
**15 minutes between streamed chunks** and then retries a timed-out request up
to three times ([provider docs](https://opencode.ai/docs/providers/)). A dead
stream can therefore hold a build for most of an hour before anything fails.
Nothing in this config tightened that.

DeepSeek on Zen, checked 2026-12-09:

| Model ID                                   | Per 1M in / out / cached read           | Note                    |
| ------------------------------------------ | --------------------------------------- | ----------------------- |
| `opencode/deepseek-v4.1-flash`             | $0.12 / $0.48 / $0.0024 (60% off promo; list $0.30 / $1.20) | chosen |
| `opencode/deepseek-v4-pro`                 | $1.74 / $3.48 / $0.145                  | larger, ~7–15x the cost |
| `opencode/deepseek-v4.1-flash-ultra-fast`  | $1.20 / $4.80 / $0.024                  | temporary               |
| `opencode/deepseek-v4.1-flash-free`        | free                                    | limited time            |

## Decision

- `build` and the top-level `model` move to `opencode/deepseek-v4.1-flash`
  (Zen). Same model as before, different host, so prompts and behaviour carry
  over.
- Planning stays on Go: `plan`, `matt` and `skill-admin` keep
  `opencode-go/kimi-k3.1-pro`, drawing on the Go Plus allowance. `explore`,
  `general`, `code-reviewer`, `security-auditor` and `title` also stay on Go;
  none of them uses DeepSeek.
- The `opencode` (Zen) provider gets `chunkTimeout: 180000`. DeepSeek streams
  its reasoning, so three silent minutes means the stream is dead; the request
  fails and OpenCode's built-in retry starts a fresh one instead of waiting 15
  minutes. The header wait keeps its default (10 minutes for DeepSeek).
- The provider lock (D27) is unchanged: Zen and Go were both already allowed.
- No automatic Go fallback. OpenCode has no per-agent model fallback, and D7
  rules out fallback agents. Go stays connected, so switching back is a one-line
  change to `agents.build.model`.

## Consequences

- Build spend is now real pay-as-you-go Zen money, not Go Plus allowance. At the
  promo price it is slightly cheaper per token than Go's off-peak DeepSeek rate
  ($0.15 / $0.60) and well under its peak rate; at list price it matches Go's
  peak rate. Watch the promo ending.
- The Go Plus DeepSeek allowance goes unused; the Go plan now pays for Kimi
  (planning), GLM Flash, MiniMax Flash, Qwen and GPT Luna.
- Zen needs billing credit; an empty Zen balance now stops every build.
- `chunkTimeout` on the built-in `opencode` provider is documented provider-wide
  but not yet confirmed at runtime for the built-in Zen provider; check one
  session's logs after deploying.
- If Go's DeepSeek route proves stable again, moving back is a decision on cost,
  not on a config limitation.

## Amendment (2026-12-28, proposed): limit the whole request

From about 13:00 on 26 Dec workers in all three projects went quiet for hours
without an error, and again on 27 Dec after a rebuild and restart. The cause is
not proven: the model settings had not changed since this ADR. DeepSeek
requests that never finish are one suspect, and `chunkTimeout` alone does not
cover them. It says nothing about a request still waiting for its headers (10
minutes for DeepSeek, then retries) and OpenCode has no limit on the whole
request unless one is set
([provider docs](https://opencode.ai/docs/providers/),
[anomalyco/opencode#70482](https://github.com/anomalyco/opencode/issues/70482),
a 62-minute hang).

So the Zen provider also gets `headerTimeout: 180000` and `timeout: 1200000`.
With up to three retries, a request that never answers fails in about 12
minutes instead of 40. One that keeps its stream open is cut at 20 minutes per
attempt. The limits apply to every Zen model, and a real turn longer than 20
minutes would be cut and retried; raise `timeout` if that is ever seen.

This makes a stalled request fail; it does not make a failing provider work. If
DeepSeek on Zen is what stalls, the fix is another model for `build`.
