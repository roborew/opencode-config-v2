# 0007 — Models from OpenCode Go and Zen only

Status: accepted (2026-11-14)

Planning pays for expertise (Claude Opus 5.5, Zen). Building, review and PR fixes run on Go models: DeepSeek V4.1 Flash, MiniMax M3 and Qwen3.8 Max. This is enforced with `policies` on `provider.use`. DeepSeek needs the Global region turned on in Go privacy settings.

Amended 2026-11-16 by [0010](0010-model-roster-reassessment.md): planning now runs on Kimi K3.1 Pro and review on MiniMax M3.1 Flash (both Go); the provider lock itself is unchanged.

Amended 2026-12-09 by [0019](0019-build-on-zen-deepseek.md): `build` runs DeepSeek V4.1 Flash on Zen instead of Go; the provider lock is unchanged.
