# Forkpoint for VS Code and Cursor

**You make the design decisions. The AI writes the code.**

This extension is the editor side of [Forkpoint](https://github.com/Maheesh09/forkpoint). It works
alongside the Forkpoint MCP server that your AI assistant (Copilot, Claude Code, Cursor) already uses.

## What it does

- **Catches decisions the AI skipped.** When a new dependency or Docker Compose service appears in
  `package.json`, `requirements.txt`, `pyproject.toml`, `*.csproj`, `go.mod`, `Cargo.toml` or a
  compose file, and no decision covers it, it asks *"Why this one?"*. You can record your reason in
  three short questions, ask your AI to open a proper decision, or ignore it.
- **Decision list in the Explorer.** Every decision with its status: ✅ you can defend it,
  ⚠️ weak reason, ❌ the AI decided, 🕐 waiting for you. Click one to open its decision record.
- **Status bar score.** How defensible your project is, and a warning when a decision is waiting.
- **Dashboard inside the editor.** Journal, defensibility score, consequence scenarios and practice
  questions.

## Setup

1. Install the Forkpoint CLI and run `forkpoint init` in your project (see the main README).
2. Install this extension from the `.vsix` file: **Extensions** view → `···` → **Install from VSIX...**
3. Reload the window.

## Commands

| Command | What it does |
|---|---|
| Forkpoint: Open Dashboard | Opens the dashboard in the editor |
| Forkpoint: Record a Decision | Records a decision you made yourself |
| Forkpoint: New Consequence Scenario | Stress-tests one of your past decisions |
| Forkpoint: Set Up in This Workspace | Runs `forkpoint init` in a terminal |

## Settings

| Setting | Default | |
|---|---|---|
| `forkpoint.watchDependencies` | `true` | Ask why when a dependency is added without a decision |
| `forkpoint.dashboardInEditor` | `true` | Open the dashboard in Simple Browser instead of your browser |
| `forkpoint.dashboardPort` | `4777` | Local dashboard port (the next free port is used if busy) |

The dashboard only listens on `localhost` and rejects requests from other websites.
