---
name: setup
description: Change buildtrack settings or the status line by hand - hourly rate, currency, idle cap, install or remove the status line. Use when the user asks to reconfigure buildtrack or when the status line is missing.
allowed-tools: Bash(node *)
---

Buildtrack normally needs no setup: the hourly rate, currency and status line are asked for in Claude Code's plugin configuration (`/plugin`, then buildtrack, then configure) and applied at the next session start. Values set there win over values set here at every session start, so for a lasting change send the user there first.

For a manual change, run `node ~/.claude/buildtrack/buildtrack.mjs setup` with the options that apply, and show what it prints:

- `--rate <n>`, `--currency <EUR|USD|GBP>`, `--fx <value of 1 USD>`, `--idle-cap <minutes>`
- `--statusline` installs the status line. It changes `statusLine` in the user's Claude Code settings, writes a backup next to it, and keeps an existing status line above the buildtrack line. Say so before running it.
- `--remove-statusline` takes it out again and restores the previous one.

If the script is missing, the plugin has not started a session yet: ask the user to start a new session once.
