---
name: plan
description: Create or update the buildtrack plan for this project - the phases, steps and estimates that progress and forecasts are measured against. Use when starting to track a build, when scope changes (a new spec, an add-on, a dropped feature), or when the user asks to re-plan or re-estimate.
allowed-tools: Bash(node *), Read, Write, Edit, Glob, Grep
---

# Buildtrack plan

The plan is `.buildtrack/plan.json` in the project root. Everything else (time, cost, forecast) is measured by hooks against the step ids in this file, so the ids are the contract.

## Where the steps come from

Use the first source that exists:

1. A spec pack: `docs/BUILD-ORDER.md` gives the phases and their order, `docs/plan.md` the phase table, and the Model column in `docs/specs/00-index.md` gives each component's tier. One build-order line usually becomes several steps: one per spec section or slice that gets its own session, since that is the unit that is started and finished.
2. Any other plan or roadmap file in the repo.
3. The conversation. Ask the user for the scope in a few sentences and propose the breakdown.

A good step is one session's worth of work with a clear finish (acceptance criteria pass, committed). Aim for steps of roughly 30 minutes to 4 hours of Claude time. Split anything larger.

## File format

```json
{
  "project": "kooy-tms",
  "phases": [
    {
      "id": "1",
      "name": "Foundation",
      "steps": [
        { "id": "1.1", "name": "UI tokens and core primitives", "tier": "build", "spec": "docs/specs/09-design-system.md", "est": { "ai": 90, "me": 25 } }
      ]
    }
  ]
}
```

- `id`: letters, digits, dots, dashes. Unique. Never reused for different work.
- `tier`: `core`, `build` or `fanout` when the project routes models per component, otherwise leave it out. Cost forecasts use it, because a core step costs more per minute.
- `est.ai`: minutes Claude will spend working on the step, summed over sessions and subagent turns.
- `est.me`: minutes of the user's own attention: prompting, reviewing, testing by hand.

## Estimating

Estimate each step on its own, from its spec, and do not pad. Buildtrack compares finished steps with their estimates and scales everything that is left, so a consistent bias corrects itself, while padding hides it. For a project that already has finished steps, run `node ~/.claude/buildtrack/buildtrack.mjs report` first and estimate new steps on the same scale as the old estimates, not the corrected one.

## Updating an existing plan

- Keep every existing id and its estimate. Changing the estimate of a finished or running step rewrites history.
- New scope becomes new steps, in the phase where they will be built.
- Dropped scope: remove steps that were never started. Leave started steps in.

## Finish

1. Write the file, then run `node ~/.claude/buildtrack/buildtrack.mjs validate` from the project root and fix what it reports.
2. Run `node ~/.claude/buildtrack/buildtrack.mjs report` and show the output in a code block.
3. Tell the user the two totals and ask them to correct any step estimate that looks wrong to them. Their feel for their own review time is better than yours.

From then on, when you begin a step run `node ~/.claude/buildtrack/buildtrack.mjs start <id>`, and when it is finished run `... done <id>`. Sessions are reminded of this automatically.
