<img src="https://raw.githubusercontent.com/Maheesh09/forkpoint/main/assets/logo-512.png" width="80" alt="Forkpoint logo">

# Forkpoint for VS Code and Cursor

**You make the design decisions. The AI writes the code.**

This extension connects [Forkpoint](https://github.com/Maheesh09/forkpoint) to your editor's AI chat
(GitHub Copilot in VS Code, or Cursor's agent). At the important design forks, the AI shows you short
options and you reply with a letter. It asks less as you learn.

## Setup

Install the extension. That's it.

- It registers the Forkpoint MCP server for the editor's AI by itself, running it on the editor's own
  runtime, so you need no CLI and no Node.js.
- Nothing is written into your project. Decisions live in `~/.forkpoint`.
- If you already ran `npx forkpoint-mcp setup`, the extension sees it and doesn't register the server twice.
- A short walkthrough opens on first run: check the connection, pick a mode, try a sample decision.

Requires VS Code 1.101 or newer, or a current Cursor.

## What else it does

- **Catches decisions the AI skipped.** When a new dependency or Docker Compose service appears in
  `package.json`, `requirements.txt`, `pyproject.toml`, `*.csproj`, `go.mod`, `Cargo.toml` or a
  compose file, and no decision covers it, it asks *"Why this one?"*.
- **Decision list in the Explorer**, a **status bar score**, and the **dashboard inside the editor**:
  skill profile, recaps, spaced review, scenarios and a viva pack export.

## Commands

| Command | What it does |
|---|---|
| Forkpoint: Get Started | Opens the walkthrough |
| Forkpoint: Check AI Connection | Shows how the server is connected |
| Forkpoint: Set Mode | quick, learn or adaptive |
| Forkpoint: Open Dashboard | Opens the dashboard in the editor |
| Forkpoint: Record a Decision | Records a decision you made yourself |
| Forkpoint: New Consequence Scenario | Stress-tests one of your past decisions |
| Forkpoint: Export DECISIONS.md | Writes your decisions into the project |

## Settings

| Setting | Default | |
|---|---|---|
| `forkpoint.registerMcpServer` | `true` | Register the MCP server for this editor's AI chat |
| `forkpoint.watchDependencies` | `true` | Ask why when a dependency is added without a decision |
| `forkpoint.dashboardInEditor` | `true` | Open the dashboard in Simple Browser instead of your browser |
| `forkpoint.dashboardPort` | `4777` | Local dashboard port (the next free port is used if busy) |

The dashboard only listens on `localhost` and rejects requests from other websites.
