---
name: progress
description: Show the build progress report for this project - phases and steps, time and cost spent by Claude and by the user, the rolling forecast and what is running now. Use for "how far are we", "what is left", "when is this done". Pass "--all" for every tracked project.
allowed-tools: Bash(node *)
---

Run `node ~/.claude/buildtrack/buildtrack.mjs report $ARGUMENTS` and show its output exactly as printed, in one code block.

After the block add at most two sentences: the finish forecast, and the one step that is furthest over its estimate if any step is more than 1.5 times over. Add nothing else and do not restate the table.

If the command says there is no plan, say so and offer `/buildtrack:plan`.
