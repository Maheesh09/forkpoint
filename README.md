# Forkpoint

**You make the design decisions. The AI writes the code.**

AI coding tools make the design choices for you, so you end up with a project you can't defend:
*"Why this database? Why not WebSockets? What breaks at 10x users?"* Forkpoint fixes that without
slowing you down. At every important design fork, your AI assistant stops, shows you the options with
honest tradeoffs, and lets **you** choose. Then it builds what you chose.

Everything you decide becomes a decision journal (ADRs) in your repo, in your own words, ready for a
viva, a code review or an interview.

Works with **Claude Code**, **Cursor** and **GitHub Copilot (VS Code agent mode)** through MCP.

## Quick start

Forkpoint is not on npm yet. Install it from GitHub once (recommended, especially on Windows):

```bash
npm install -g https://github.com/Maheesh09/forkpoint/tarball/main

# then, inside the project you are building
forkpoint init
```

Use the tarball URL above, not `github:Maheesh09/forkpoint`: npm has a bug with global installs from git URLs.

To update later, run the same install command again.

Restart your AI tool, then build as usual. When the AI hits a real design choice you'll see:

```
🔀 Decision #3: How should clients receive live updates?
A dashboard needs order status updates within a second.

A. Polling             + simple          − wasteful at scale
B. WebSockets          + real-time       − connection state to manage
C. Server-Sent Events  + simple push     − one direction only

Which would you pick, and why? (one line is enough)
```

Reply with your pick and one line of why. Reply `skip` to let the AI decide (it's tracked).

## Levels

| Level | What you see |
|---|---|
| `guided` (default) | Options and tradeoffs, then you choose |
| `challenge` | Only the question. You answer first, then compare with the options |

```bash
npx forkpoint level challenge
```

The AI's own recommendation is always hidden until you decide, so you think first.

## Commands

| Command | What it does |
|---|---|
| `forkpoint init` | Sets up MCP config + rules for Claude Code, Cursor and Copilot, and a Claude Code hook. Options: `--level`, `--tools claude,cursor,copilot`, `--no-hooks`, `--root` |
| `forkpoint log` | Prints your decision journal |
| `forkpoint level <guided\|challenge>` | Changes the level |
| `forkpoint serve --root DIR` | Runs the MCP server (your editor starts it) |
| `forkpoint hook` | Claude Code `PreToolUse` hook (set up by `init`) |

## Preparing for a viva or interview

Ask your assistant: *"Quiz me on my project decisions."* It calls `defend_decision` and examines you
on your **own** recorded reasons: why not the alternatives, what breaks under load, and what changes
when a new feature arrives. Skipped decisions and decisions with weak reasons come first.

## What `init` writes

| File | For |
|---|---|
| `.forkpoint/config.json`, `.forkpoint/decisions.json` | Settings and the decision journal |
| `docs/decisions/NNNN-*.md` | One ADR per decision (written as you decide) |
| `.mcp.json`, `CLAUDE.md`, `.claude/settings.json` | Claude Code: MCP server, rules, hook |
| `.cursor/mcp.json`, `.cursor/rules/forkpoint.mdc` | Cursor |
| `.vscode/mcp.json`, `.github/copilot-instructions.md` | GitHub Copilot in VS Code |

Existing files are merged, not overwritten. Running `init` again is safe. Commit `.forkpoint/` and
`docs/decisions/` so your journal lives with the code.

> The generated MCP configs contain the absolute path to your project. If teammates clone the repo,
> each person runs `forkpoint init` once.

## How enforcement works

- **Rules** (all tools): instruct the agent to call `open_decision` before design choices and wait.
- **Claude Code hook** (strongest): blocks file edits while a decision is waiting for you, and blocks
  installing a dependency (`npm i`, `pip install`, `dotnet add package`, `go get`, `cargo add`, …)
  that no decision covers.
- Cursor and Copilot rely on the rules today. A VS Code extension that watches for unrecorded design
  changes is planned.

## MCP tools

| Tool | Purpose |
|---|---|
| `open_decision` | Opens a decision with 2–4 options; returns the message to show you |
| `record_decision` | Saves your choice and reason (or `skipped`), writes the ADR |
| `list_decisions` | The journal, so the AI doesn't re-ask |
| `defend_decision` | Examiner brief built from your recorded reasons |

## Development

```bash
npm install
npm test        # builds and runs the test suite
```

Requires Node.js 18+.

## Roadmap

- VS Code extension: catches design changes the AI made without asking
- Web dashboard: journal, defend mode, progress by decision category
- Consequence scenarios: "your polling choice now meets 5,000 users", tied to your real decisions
