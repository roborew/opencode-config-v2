# 0031 — Move code-reviewer to GLM 5.3 Flash

Status: proposed (2026-12-17). Amends [0010](0010-model-roster-reassessment.md).

## Context

`code-reviewer` ran on MiniMax M3.1 Flash, about $53 a month. No independent code
review result exists for it; its predecessor M3 found 15.1% of bugs on the
[Kodus benchmark](https://kodus.io/en/best-llms-for-code-review/) (30 merged PRs,
245 bugs, December 2026). The builder has to answer every finding, so false
alarms cost build time as well as review time.

| Model              | Bugs found | Precision | Cost per PR | Go retention |
| ------------------ | ---------- | --------- | ----------- | ------------ |
| Kimi K3.1 Pro      | 51.8%      | 75.2%     | $1.244      | 0 days       |
| Muse Ember 1.1     | 42.0%      | 56.3%     | $0.064      | 30 days      |
| DeepSeek V4.1 Flash 1214 | 37.5% | 66.2%    | $0.136      | not checked  |
| GLM 5.3 Flash      | 30.6%      | 69.4%     | $0.098      | 0 days       |
| MiniMax M3         | 15.1%      | 58.7%     | $0.154      | 0 days       |

## Decision

`code-reviewer` moves to `opencode-go/glm-5.3-flash`.

- Kimi is the strongest but costs over ten times more per PR, and it is the planner's
  family.
- DeepSeek is the builder's family: it tends to miss what it misread when
  writing the code.
- Muse Ember finds more bugs, but nearly half its comments match none, and Meta
  keeps prompts for 30 days.
- MiniMax M4 has no code review result and a $60 monthly limit on Go Plus.

## Consequences

- Same input price as before, cheaper output, dearer cached reads ($0.03 against
  $0.015): roughly $44 to $106 a month at the same volume. Check after a week.
- It is a cheap first pass. CodeRabbit and the Claude review still follow.
- One benchmark, 30 PRs, and intervals that overlap from third place down.
  Compare the first few reviews by hand. Reverting is a one-line change.
- Turn MiniMax M3.1 Flash off in the Go console once this lands.
