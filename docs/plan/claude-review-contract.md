# Claude review contract (v1)

How the Claude adversarial review talks to opencode and to the human owner on a PR. Both sides use this file as the single source of truth: the Claude scheduled task writes the review and the verification, and opencode's `oc-pr-monitor` reads them and writes the response. The stage runs only in repos whose AGENTS.md front matter declares a reviewer with `kind: claude-contract`.

## Lifecycle

```
opencode opens PR
  → CodeRabbit (once) + CI loop, handled by oc-pr-monitor (review threads + ci-ok)
  → threads resolved + ci-ok green
  → label status:claude-review            (monitor sets it)
  → Claude: ONE full adversarial review    (comment kind=review)
       verdict "clear"            → monitor sets status:ready (human)
       verdict "changes-needed"   → monitor wakes the worker with the items
  → worker fixes or declines each item, pushes, posts ONE response comment
  → ci-ok green again → label status:claude-review
  → Claude: verification pass only         (comment kind=verify; no new review)
  → monitor hands the PR to the human, whatever the verify result
  → new commits after Claude's sign-off (any, even an empty retrigger)
       → label status:claude-review again
       → Claude: verification of the new head (comment kind=verify, sha=<new head>)
  → human reviews, tests and merges
```

Rules:
- Claude does one full review per PR. It never re-reviews because of new commits. The only way to get a second full review is the human adding the label `claude:rereview`.
- **A sign-off covers one head.** Claude's sign-off is the newest verification of the newest review (its `sha=`), or a `clear` review (its `sha=`). When the PR head moves past that SHA, the monitor and the slice tick put `status:claude-review` back. Claude then posts another verification (same `review_sha`, `sha=` the new head) that checks only the commits since the last signed-off SHA: did they regress a verified item, or add something that would have been `required`? The merge gate only acts on a PR whose head is covered.
- PRs labelled `claude:skip` (e.g. docs-only) go straight from CodeRabbit-READY to `status:ready`.
- If no Claude review arrives within 3 hours of `status:claude-review` being set, the monitor goes to `status:ready` anyway and says so in its READY comment, so a missed or failed Claude run never blocks the human. If it arrives later it is still acted on, and the timeout's `claude:needs-human` comes off (ADR 0034): a late review reopens the stage and sends its items to the worker; a late verification of the head that timed out is read for its result like any verification, so open items still go to the owner and never start another fix loop.
- Items with severity `human` are never acted on by opencode; they are for the owner (merge order, spec contradictions, product decisions).
- **Scope check (ADR 0025).** Findings whose fix would be a major change rather than a fix (new behaviour the issue doesn't ask for, a reworked design, data model or contract, roughly five or more files the PR doesn't touch, or a spec or plan that turns out wrong) are never `required` or `recommended`. Claude raises one `human` item (category `spec`) recommending a follow-up issue or a return to planning, and says so on the owner line starting "Scope:". Fix commits or later commits that grow that much are an open item starting "Scope:" in the verification or check of new commits.
- **Bot findings the bot didn't accept (ADR 0025).** For each CodeRabbit or Kilo thread whose bot's newest reply says the finding is still not addressed, Claude gives one verdict in a `#### Bot findings judged` section of its review, verification or check of new commits: `required C<n>` (opencode fixes it), `follow-up #<n>` (Claude opens the issue, labelled `enhancement`, no `status:*` label), `accepted` (one-line reason) or `human C<n>`. The merge gate treats `accepted` and `follow-up #<n>` as settling that thread.

## Markers

Every comment ends with exactly one marker line, which is how each side finds the others' comments:

| Comment | Author | Marker |
|---|---|---|
| Review | Claude | `<!-- claude-review v1 kind=review sha=<reviewed head sha> -->` |
| Response | opencode | `<!-- claude-review v1 kind=response review_sha=<sha from the review> head=<head sha after fixes> -->` |
| Verification | Claude | `<!-- claude-review v1 kind=verify review_sha=<sha> sha=<verified head sha> -->` |

The old marker `<!-- claude-adversarial-review sha=... -->` is legacy: neither side treats it as a v1 review.

## Comment layout

Each comment has a human part, then a machine part folded in `<details>`. The JSON in the machine part is authoritative; the human part is written from it and must say the same thing.

### Review (Claude)

````markdown
### 🤖 Claude adversarial review · PR #132 · `4d8edcc`
**Verdict:** Changes needed: 2 required, 1 recommended · **Score:** 78%
**For opencode:** fix C1 and C2; fix C3 or decline it with a reason. Leave C4 and C5 to the owner.
**For the owner:** decide C4 (merge order with #134) before merging. C5 is a product decision.

#### Required (opencode fixes)
**C1 · Test that non-active statuses resolve to Free** · `apps/api/tests/test_entitlements.py`
Problem: … · Fix: … · Done when: …

#### Recommended (opencode fixes or declines)
**C3 · …**

#### For the owner (opencode does not act)
**C4 · …**

#### Spec alignment
- Requirement … — met | partial | missing

#### Security · CI
- …

<details><summary>Machine-readable (opencode reads this)</summary>

```json
{ …review JSON… }
```
</details>

<!-- claude-review v1 kind=review sha=4d8edcc4b27be11e85d077fc61f232046babf1db -->
````

Review JSON:

```json
{
  "schema": "claude-review/v1",
  "kind": "review",
  "repo": "RoborewDev/rekalled",
  "pr": 132,
  "reviewed_sha": "4d8edcc4b27be11e85d077fc61f232046babf1db",
  "score": 78,
  "verdict": "changes-needed",
  "items": [
    {
      "id": "C1",
      "severity": "required",
      "category": "test",
      "file": "apps/api/tests/test_entitlements.py",
      "line": null,
      "title": "Test that non-active statuses resolve to Free",
      "problem": "No test creates a canceled, unpaid, past_due or trialing subscription, so removing the status filter in _active_subscription leaves every test green.",
      "fix": "Add one parametrised test: each non-granting status resolves to Free.",
      "done_when": "A test fails if GRANTING_STATUSES is widened or the status filter is deleted."
    }
  ]
}
```

Field rules:
- `verdict`: `"clear"` when there are no `required` or `recommended` items; otherwise `"changes-needed"`.
- `severity`:
  - `required`: opencode must fix it.
  - `recommended`: opencode fixes it or declines it with a reason.
  - `human`: for the owner; opencode never acts on it.
  - `fyi`: no action.
- `category`: one of `spec`, `bug`, `security`, `test`, `data`, `contract`, `performance`, `maintainability`, `ci`.
- `file` and `line` are optional (`null` when the item is not about one place).
- `id`s are `C1`, `C2`, … in the order shown and never reused within a PR.

### Response (opencode)

One comment after the worker has handled every `required` and `recommended` item:

````markdown
### 🔧 Response to Claude review `4d8edcc` · head now `9f1e2ab`
| Item | Status | Where |
|---|---|---|
| C1 | Fixed | `9f1e2ab` |
| C3 | Deferred | Operator-only tool; tracked in #140 |

<details><summary>Machine-readable</summary>

```json
{
  "schema": "claude-review/v1",
  "kind": "response",
  "review_sha": "4d8edcc4b27be11e85d077fc61f232046babf1db",
  "head_sha": "9f1e2ab…",
  "items": [
    { "id": "C1", "status": "fixed", "commits": ["9f1e2ab"], "note": "test_non_granting_statuses_resolve_to_free" },
    { "id": "C3", "status": "deferred", "issue": 140, "reason": "Operator-only tool; tracked in #140" }
  ]
}
```
</details>

<!-- claude-review v1 kind=response review_sha=4d8edcc… head=9f1e2ab… -->
````

`status` is one of:
- `fixed`: needs `commits`.
- `declined`: needs `reason`, and allowed only for `recommended` items.
- `deferred`: needs `issue` (a new issue opened for it) and `reason`.

`required` items may only be `fixed` or `deferred`.

### Verification (Claude)

````markdown
### ✅ Claude verification · PR #132 · `9f1e2ab`
**Result:** All required items verified · ready for your review
**For the owner:** C4 (merge order with #134) still needs your decision.

| Item | Claimed | Verified | Note |
|---|---|---|---|
| C1 | Fixed `9f1e2ab` | ✅ Verified | … |
| C3 | Deferred to #140 | ✅ Accepted | … |

<details><summary>Machine-readable</summary>

```json
{
  "schema": "claude-review/v1",
  "kind": "verify",
  "review_sha": "4d8edcc…",
  "verified_sha": "9f1e2ab…",
  "result": "all-verified",
  "items": [
    { "id": "C1", "check": "verified", "note": "…" },
    { "id": "C3", "check": "decline-accepted", "note": "…" }
  ]
}
```
</details>

<!-- claude-review v1 kind=verify review_sha=4d8edcc… sha=9f1e2ab… -->
````

- `check` is one of `verified`, `not-addressed`, `regressed`, `decline-accepted` or `decline-disputed`. The two `decline-` values apply to both declined and deferred items.
- `result` is one of `all-verified` or `open-items`. With `open-items`, the human part names each open item.

- The `sha=` attribute (and `verified_sha` in the JSON, which must match it) is required: it is how the merge gate and the monitor know which head is covered.
- A head-drift verification after a `clear` review uses that review's SHA as `review_sha` and lists no items unless the new commits need one.

Whatever the result, the PR goes to the human next. Verification never starts another fix loop on its own.

### Bot findings judged (Claude)

In a review, verification or check of new commits, after the Risk section (or the table) and before `#### QA needed`, one line per bot thread the bot didn't accept:

```markdown
#### Bot findings judged
- [thread](https://github.com/RoborewDev/rekalled/pull/214#discussion_r4880548945) · follow-up #218 · trial-specific recovery wording is new copy beyond #200's acceptance criteria
```

The verdict is exactly one of `required C<n>`, `follow-up #<n>`, `accepted` or `human C<n>`. The newest comment for the head repeats the verdicts that still stand. The section is left out when there are none.

## A stage label at every step (ADR 0023)

The slice tick owns the PR's stage label. Every 10 minutes, autopilot on or off, every open non-draft PR (bots other than Dependabot and Renovate excepted, ADR 0024) gets exactly one, read off GitHub and swapped in one edit:

| Where the PR is | Label |
|---|---|
| threads open, `ci-ok` not green, thread reviewers pending | `status:in-review` |
| conflicts with main | `status:conflict` |
| no review yet; or a response with no verification; or head past the sign-off | `status:claude-review` |
| changes-needed and no valid response | `status:changes-requested` |
| clear review or all-verified verification at the head | `status:merge-gate` (the merge gate decides) |
| merge gate `decision=human` for the head; open items at verification; Claude timeout; `claude:skip`; no Claude stage | `claude:needs-human` |

The ticker labels; it never decides. For a PR at `status:merge-gate`, the Claude merge gate is the only decider: it merges, or swaps `status:merge-gate` for `claude:needs-human` with its `<!-- claude-merge-gate v1 decision=human sha=<head> -->` comment. When the head moves past a hand-off, `claude:needs-human` comes off and the PR goes back to `status:claude-review`. A `claude:needs-human` with no hand-off on record is the owner's hold and is kept.

`owner:approved` (added with the owner's sign-off comment) records that the owner answered what the PR was handed to him for. After rework, Claude verifies only the new commits, and the merge gate treats the signed-off items and sensitive areas as settled; anything new still goes to the owner (ADR 0023).

The issues a PR with no slice record closes (closing keywords, or the `slice/<n>-` branch) that are slices still at `status:ready` or `status:in-progress` move to `status:in-review`.
