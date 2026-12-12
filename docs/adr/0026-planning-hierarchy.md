# 0026 — Planning hierarchy: roadmap, PRD, spec, ADR, epic, slice

Status: proposed (2026-12-12). Amends [0001](0001-github-issues-are-the-tracker.md).

## Context

The flow's planning words don't mean what they mean elsewhere, so a project
reads oddly to anyone new, person or agent:

- **`docs/spec/` files do two jobs.** Define writes one spec holding the
  problem, the users, the behaviour, the design and often a capability map of
  modules. That is a PRD and a spec in one document.
- **The issue labelled `prd` is an epic.** It is one deliverable chunk, the
  parent of slices, never merged as one unit, closed when its last slice
  merges. Everywhere else a PRD is the document that explains what and why.
- **There is no roadmap level.** App repos write roadmaps by hand (Rekalled's
  `docs/plan/`), outside the flow. "Plan the next roadmap stage" has no defined
  trail from a roadmap item to its PRD, specs and ADRs, so the planner has to
  search `docs/` and can miss a spec.
- **One spec is assumed to give one `prd` issue.** In practice one spec feeds
  several: Rekalled's advanced card types spec has five (#145, #147, #148,
  #149, #150), one per module of its capability map.

## Decision

### 1. Six levels, each with one meaning

| Level | Lives in | Answers | Approved by |
| --- | --- | --- | --- |
| **Roadmap** | `docs/roadmap/README.md` in the app repo | What order, which phase, what has to be true before moving on | A PR |
| **PRD** | `docs/prd/<slug>.md` | What and why: problem, users, goals, success measures, user stories, scope and non-goals | The doc PR, with its spec |
| **Spec** | `docs/spec/<slug>.md` | How: behaviour, data, contracts, testing, rollout, and the module table that becomes epics | The doc PR (`SPEC-APPROVED`) |
| **ADR** | `docs/decisions/NNNN-<slug>.md` | One decision, its options and consequences | A PR |
| **Epic** | GitHub issue, label `epic` | One deliverable module of a spec; parent of its slices | Not a gate |
| **Slice** | GitHub issue, label `slice` | One vertical change, mergeable to `main` on its own | The breakdown approval on its epic |

"Spec" keeps its current home, so existing links into `docs/spec/` stay valid.
App repos keep ADRs in `docs/decisions/` (Rekalled already does). This config
repo keeps its own `docs/adr/`.

### 2. Links run one-to-many, top to bottom

One roadmap item → one or more PRDs → one or more specs → one or more epics →
slices. Every level links to its parent:

- a roadmap item names its PRD(s);
- a PRD names its roadmap item and lists its specs;
- a spec names its PRD and the ADRs it relies on, and holds the module table;
- an epic links its PRD, its spec (and module) and the ADRs;
- a slice says `Part of #<epic>`.

A link that is missing is a gap the planner reports, never something it
guesses around.

### 3. Epics come from the spec's module table

Addy's capability map is the spec's module table. Each module becomes one
epic. A spec with no table (a single capability) gives one epic.

### 4. Still two human gates

Separate documents do not add approvals:

1. **Doc PR.** The PRD and its spec (or specs) are written on one
   `spec/<slug>` branch and approved together with the single `SPEC-APPROVED`
   comment. A PRD may be approved alone when its specs come later; each later
   spec then has its own doc PR.
2. **Slice breakdown**, on the epic, as today (`BREAKDOWN-APPROVED`).

### 5. When levels can be skipped

- Standalone maintenance slices keep today's exemption: no PRD, spec or epic.
- A small change inside an existing PRD needs only a spec (or a spec delta)
  that names that PRD.
- A project with no roadmap yet can still plan from a PRD; the health check
  reports the missing roadmap as a gap, not a block.

### 6. Transition

- Until the rename lands (#38), the epic is still created with the `prd`
  label. The slice pipeline does not depend on that label: the tick selects
  `slice` + `status:*`, and parents are found through `Part of #N` and
  sub-issue links.
- Existing combined `docs/spec/` files stay valid approved input, read as "PRD
  and spec in one", until a repo's migration (#41) splits them or marks them
  to stay combined.
- "approve PRD" keeps working in chat as an alias of "approve epic".

## Consequences

- Define writes two documents instead of one (#39): more writing per feature,
  no extra approval.
- Plan gains a roadmap entry point that follows the links and stops on a gap
  (#40).
- Every app repo needs a one-off audit and migration plan (#41) before its
  documents and labels match.
- The glossary (`docs/CONTEXT.md`) defines each level once; "PRD (umbrella)"
  is retired.

## Options considered

- **Keep the current names and only document them.** Cheapest, but the flow
  keeps a meaning of "PRD" nobody else uses, and it fixes neither the missing
  roadmap level nor the one-spec-many-epics case.
- **Rename `docs/spec/` to `docs/prd/` and the issues to epics, with no
  separate spec.** One document per feature, but it hides the how inside the
  PRD and gives the builder no clear technical document to follow.
- **Chosen: separate PRD and spec documents, epics as issues, a roadmap on
  top.** Matches common practice, keeps two gates, and gives every level one
  meaning.
