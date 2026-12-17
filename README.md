# buildtrack

Build tracking for Claude Code: a plan of phases and steps, the time and cost that Claude and you put into each step, a rolling forecast of what is left, and live estimates for running agents. Tracking runs through hooks and the status line, so it uses no tokens. Only `/buildtrack:plan` and `/buildtrack:progress` do.

## Install

Needs Node 18 or newer. In a terminal:

```
claude plugin marketplace add HRToyness/buildtrack
claude plugin install buildtrack@toyness
```

Claude Code asks for your hourly rate, currency and whether to install the status line when the plugin is enabled. Start a new session and it is applied. To change the answers later: `/plugin`, pick buildtrack, configure. If you turn the status line option off, also run `/buildtrack:setup` to remove the line that is already installed.

Update with `claude plugin marketplace update toyness` followed by `claude plugin update buildtrack@toyness`.

In each project you want tracked, run `/buildtrack:plan`. Projects without a `.buildtrack/plan.json` are left alone: the hooks exit at once and the status line prints nothing.

## Daily use

- **Status line**: progress, the step this session is on, time left, AI cost so far plus forecast, finish date. A second line lists running agents and the current turn with an estimate of time left.
- **`/buildtrack:progress`**: the full table. Add `--all` for one line per tracked project.
- **Steps**: Claude is told at session start to run `start <id>` and `done <id>` as it works. You can run them yourself: `node ~/.claude/buildtrack/buildtrack.mjs start 2.3`.
- **Scope changes**: run `/buildtrack:plan` again. The report shows how the plan total has moved since the first version.

## How the numbers are made

| Number | Source |
|---|---|
| Claude time | Every subagent run from start to stop, plus the main session's turns while none of its subagents is running. A subagent is booked on the step whose id is in its description, else on a step started in the same seconds, else on the step the session is on. |
| Your time | The gap between Claude's last activity and your next prompt in the same session. A gap longer than the idle cap (10 minutes by default) counts as two minutes. Parallel sessions never count you twice. |
| AI cost | The session cost Claude Code reports to the status line. Sessions with no status line (headless runs) fall back to transcript tokens times the price list in the script. On a subscription this is an API-equivalent figure, not your bill. Claude Code reports one cost per session, so while subagents run in parallel the cost is shared equally between the steps they are on. |
| Remaining | Estimates of open steps, scaled by actual versus estimate on finished steps, plus the share of work done outside any step. |
| Work and elapsed | Agents that run side by side add up as work, which is what drives cost. Elapsed is the clock time in which any of them was busy. "Left" in the status line is elapsed time, at the average number of agents at once so far. |
| Finish date | Remaining work divided by your average build time per day over the last 14 days. |
| Agent and turn estimates | The median remaining time of past runs of the same agent type that lasted longer than this one already has. Needs three past runs. |

## Limits to know about

- Your time is an estimate from prompt timing. Reviewing for longer than the idle cap without prompting is undercounted; raise the idle cap in the plugin configuration.
- The first forecasts lean on the plan's estimates. They get better with every finished step.
- A cost reported just after a step is marked done lands on the next step or on "outside any step".
- The fallback price list is a snapshot from December 2026. Override it with a `prices` array in `~/.claude/buildtrack/config.json`.

## Files

- `<project>/.buildtrack/plan.json`: the plan. Commit it.
- `<project>/.buildtrack/events.jsonl`: the event log. Ignored by git by default; remove it from `.buildtrack/.gitignore` to share history between machines. Git worktrees log to the main checkout.
- `~/.claude/buildtrack/`: config, cross-project run history, and a copy of the script that the status line and skills call.
