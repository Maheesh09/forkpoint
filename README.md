<p align="center"><img src="assets/logo-512.png" width="96" alt="Forkpoint logo"></p>

# Forkpoint

**You make the design decisions. The AI writes the code.**

AI coding tools make the design choices for you, so you end up with a project you can't defend:
*"Why this database? Why not WebSockets? What breaks at 10x users?"* Forkpoint fixes that without
slowing you down. At the important design forks, your AI assistant shows you short options, you reply
with a letter, and it builds what you chose. It asks less as you learn.

Works with **Claude Code**, **Cursor** and **GitHub Copilot in VS Code** through MCP.

```
🔀 #3 Live updates for the todo list?
A. Polling: simplest, wasteful at scale
B. WebSockets: real-time, more to manage
C. SSE: real-time one-way, simple
Reply with a letter (add "because…" if you like)
```

## Quick start

**VS Code or Cursor:** install the Forkpoint extension. It connects the MCP server to your AI chat by
itself, using the editor's own runtime. No CLI and no Node.js needed.

**Claude Code, as a plugin:** inside Claude Code, run

```
/plugin marketplace add Maheesh09/forkpoint
/plugin install forkpoint@forkpoint
```

Restart Claude Code and build as usual. The plugin starts the same server (`npx forkpoint-mcp`, so
Node.js 20+ is needed) and adds slash commands:

| Command | What it does |
| --- | --- |
| `/forkpoint:explain [subfolder]` | Map the project and open the visual walkthrough |
| `/forkpoint:dashboard` | Open the dashboard |
| `/forkpoint:doctor` | Check that everything works |
| `/forkpoint:mode [quick\|learn\|adaptive]` | Show or change how often Forkpoint stops |

For strict mode, also run `/plugin install forkpoint-strict@forkpoint`. Use either the plugin or
`setup` for Claude Code, not both: with both, every tool shows up twice (`forkpoint doctor` warns
about it, and `forkpoint remove` takes out the `setup` copy).

**Claude Code without the plugin, Cursor, Copilot or any other tool, once per computer:**

```bash
npx forkpoint-mcp setup
```

Or install it once and use the `forkpoint` command:

```bash
npm install -g forkpoint-mcp
forkpoint setup
```

`setup` registers Forkpoint at user level in every tool it finds (Claude Code, Cursor, VS Code
Copilot). **Nothing is written into your projects.** Restart your AI tools and build as usual.
Check everything with `forkpoint doctor` inside a project.

> The npm package is `forkpoint-mcp` (the name `forkpoint` belongs to another package). The command it
> installs is `forkpoint`. To try unreleased changes, install from GitHub with
> `npm install -g https://github.com/Maheesh09/forkpoint/tarball/main`.

## How a session goes

1. **System map first.** The AI gives a 5-line plan: the parts, how they connect, which decisions shape them.
2. **Decisions up front.** The 2–4 big decisions come together in one message. Reply like `3C 4A`.
   A letter is a full answer; a reason is welcome, never required. Then the AI builds without stopping.
3. **Why-notes.** After each step, two lines linking the code to your decision: *"Auth middleware checks
   the JWT on every request, because you chose stateless tokens (#2)."*
4. **One quick check** after a feature, on topics you're still learning. Answer or skip.
5. **A recap** at the end: what was built, the decisions, one thing to review. Saved as viva prep.

## Modes

| Mode | Decisions | Checks |
|---|---|---|
| `adaptive` (default) | Only topics you're still learning. Topics you know well are decided for you with a one-line note ("Say 'ask me' to decide yourself") | Only weak topics |
| `learn` | Every important decision | After every feature |
| `quick` | Major decisions only | Off |

Switch by saying it in chat (*"forkpoint quick mode"*), with `forkpoint mode quick`, or in the dashboard.

## Your skill profile

`~/.forkpoint/profile.json` tracks what you have shown you understand, per topic (database, auth,
caching, …), across all your projects. Each answer counts at one of four levels, and harder ones earn more:

| Level | Shown by | Points |
|---|---|---|
| 1 Knows the basics | a quick check or practice question right (partial: half) | +1 |
| 2 Decides on real code | deciding with a vague reason (no reason: half) | +1 |
| 3 Weighs trade-offs | deciding with a reason that names a real trade-off or constraint | +2 |
| 4 Predicts consequences | a "what happens when…" scenario answered solidly (partial: half) | +3 |
| | any miss: a wrong check, a skipped decision, a missed scenario | −1 |

Points fade: they lose half their weight every 60 days. In adaptive mode a topic is **strong**, and
stops being asked, only when all three hold:

- 8 points or more, after fading
- level 3 or 4 shown on at least 2 different days in the last 120 days (one good session is not enough)
- your latest answer on the topic was not a miss

So a strong topic is asked about again once it fades or you miss one. The AI rates each reason
(`none`, `vague` or `tradeoff`) when it records your answer. The dashboard's **You** tab shows each
topic's level and what it needs next.

## Where things live

```
~/.forkpoint/
  config.json                 mode and settings
  profile.json                skill profile across all projects
  projects/<name>-<hash>/
    project.json              root path, git remote, name
    decisions.json            decisions, checks and scenarios
    recaps.json               session recaps
```

Every file carries a format `version`. When a new Forkpoint changes a format, older files are upgraded
the next time they are saved, and the old file is first copied to
`~/.forkpoint/backups/format-upgrades/`. A file saved by a newer Forkpoint is never overwritten: you
are asked to update instead.

The project id comes from the git remote when there is one, so the same repo cloned twice shares one
journal. Otherwise it comes from the folder path. A v0.2 `.forkpoint/` folder in a project is imported
once, automatically; `forkpoint doctor --fix` then removes Forkpoint's entries from the old
`CLAUDE.md`, `.mcp.json`, `.cursor/…` and `.vscode/…` files (your own content stays).

The server finds your project from, in order: a `project_path` tool argument, the client's MCP roots,
or the folder it was started in (never your home or a system folder).

## Commands

| Command | What it does |
|---|---|
| `forkpoint setup` | Register the server in each AI tool found. `--only claude,cursor,copilot,vscode`, `--vscode-profile` (also the older VS Code profile `mcp.json`), `--strict` (see below) |
| `forkpoint doctor` | Check Node, each tool's registration, that the server starts, project detection, and when your AI last called Forkpoint in this project (registered is not the same as used). `--fix` cleans v0.2 files |
| `forkpoint remove` | Unregister from every tool. Journals are kept |
| `forkpoint mode [quick\|learn\|adaptive]` | Show or change the mode |
| `forkpoint dashboard` | Open the local dashboard. `--port`, `--no-open` |
| `forkpoint explain` | Open the walkthrough of the project you're in: the map your AI made, with requests played through your files. `--root DIR` (a subfolder such as `backend/` is mapped on its own), `--port`, `--no-open`, `--text` or `--json` to print it, `--map FILE` to load a map |
| `forkpoint export` | Write `DECISIONS.md` into the project. `--viva` writes a viva pack, `--out FILE` |
| `forkpoint log` | Print the project's decisions |
| `forkpoint scenario` | Show the next consequence scenario |
| `forkpoint serve` | Run the MCP server (your tools start it) |

### Strict mode (Claude Code)

`forkpoint setup --strict` also adds a Claude Code hook (in `~/.claude/settings.json`) that blocks file
edits while a decision waits for you, and blocks installing a package (`npm i`, `pip install`,
`dotnet add package`, `go get`, `cargo add`, …) that no decision covers. It only acts in projects that
already have a Forkpoint journal. It also blocks installing something that goes against a decision
(say `mongoose` when you chose PostgreSQL) until you say whether you changed your mind.
If you use the Claude Code plugin, install `forkpoint-strict@forkpoint` instead; it adds the same hook.

## When the code drifts from a decision

You chose PostgreSQL, and a month later `mongoose` shows up in `package.json`. Or the package that
implements a choice is removed. Forkpoint compares your decisions with the project's dependency
manifests (`package.json`, `requirements.txt`, `pyproject.toml`, `go.mod`, `Cargo.toml`, `*.csproj`,
compose files) and asks you one question: **was this on purpose?**

- **Yes, I changed my mind:** say what the project uses now and why. That becomes a new decision that
  replaces the old one. The old one stays in the journal as history and stops counting in your score.
- **No, keep it:** the decision stays, and Forkpoint stops asking about that change. Undo it in the code.

You see the question in the VS Code / Cursor extension when a manifest changes, at the top of the
dashboard's "Do this next", in `forkpoint doctor`, and in your AI chat (Forkpoint adds it to its tool
replies, and the AI asks you).

## Dashboard

```bash
forkpoint dashboard
```

A local page (`localhost` only) that costs no AI tokens:

Three tabs:

- **Decisions:** which AI last used Forkpoint and when, a fair score from reason quality and practice (it needs 5 of your own decisions and some
  practice before it says "Ready for questions"), what to do next, then every decision with search and
  filters. Open one for the options that were on the table and the files and commits that implement it.
  Export `DECISIONS.md`, a viva pack in Markdown, or a PDF through your browser's print dialog.
- **Practice:** weak decisions come back after 1, 3 and 7 days, plus what-if scenarios built from your choices.
- **You:** strengths and weak topics across all your projects, and a timeline of this project's sessions.
- Live updates, a project switcher and a mode switch.

## Explain a project you already built

Built it months ago and now an interviewer asks "walk me through it"? Ask the AI assistant in your editor:

> Map this project with Forkpoint

It reads your code and sends Forkpoint the map: the parts, the decision behind each with its reason, groups
(a pipeline's agents, background jobs), who calls whom, and the 1-3 most important request flows with real
files and lines. Forkpoint checks every file and line against your project, shows the real code itself (the
AI can't invent any), saves the map and opens the walkthrough. To open it again later:

```bash
forkpoint explain
```

<p align="center"><img src="assets/explain.png" width="860" alt="The walkthrough: a sheet with the project's parts in columns, groups framed together, the request's path drawn in orange with numbered steps, and the current step's code below"></p>

One screen answers the two questions interviewers ask most:

- **What did you build, and why?** The project drawn as a sheet with columns for clients, server, data and
  outside services. Each part with a decision is a fork: what you chose and what you chose it over. Click a
  part for the reason and where it came from (your code, your docs, a commit, or a guess), then confirm it or
  write your own. Decisions you made with Forkpoint use your recorded reason.
- **How does it work?** Press play and an orange dot carries a real request through the parts, one step at a
  time, with one sentence to say out loud and the exact file and line.

**Save as image** exports the sheet with the numbered path. The page says when the map was made and how many
commits have landed since, so you know when to ask your AI to map it again.

Until your AI has mapped the project, the page shows one step, the sentence to paste into your AI chat, and
turns into the map by itself once the AI sends it. Forkpoint doesn't guess a map on its own: it only collects
plain facts (folders, packages and HTTP routes) to give your AI a head start. `forkpoint explain --map map.json` loads a map from any AI chat, in the
`forkpoint_explain` format. Nothing is run and nothing leaves your machine.

## MCP tools

Rules reach the AI as MCP server instructions (about 150 words), and each tool description carries
the essentials, so nothing is written into your project. Four small tools, short replies:

| Tool | Purpose |
|---|---|
| `forkpoint_plan` | At the start of a task: the batch of decisions (max 4, max 3 options, one line each). The server drops ones already decided and ones on topics you know, and returns the block to show |
| `forkpoint_decide` | Record answers (letters are mapped to option names), raise one new mid-build decision, link files to a decision, or record your answer to drift (`drift`: on purpose or not) |
| `forkpoint_check` | `quiz`, `scenario`, `defend`, `recap`, `mode` |
| `forkpoint_explain` | For a project you already built. Without `map`: what to read and the facts Forkpoint found (folders, packages, routes). With `map` (parts, decisions, groups, edges, flows): checks it against the files, saves it and returns the walkthrough link |

## Development

```bash
npm install
cd extension && npm install && npm run build && cd ..
npm test                              # builds and runs all tests
cd extension && npm run package       # builds forkpoint.vsix
cd extension && npm run test:vscode   # runs the extension in a real VS Code (use xvfb-run on Linux)
```

The Claude Code plugin lives in `.claude-plugin/marketplace.json` and `plugins/`. Its files pin the
npm version (`forkpoint-mcp@x.y.z`); a test fails until they match `package.json`, so bump them with
each release, after the npm publish. Check them with `claude plugin validate .`.

`dist/` is committed on purpose, so installs from GitHub need no build step. CI checks it is up to date.
The dashboard and walkthrough UIs live in `ui/dashboard.html` and `ui/explain.html` and are embedded by `scripts/embed-ui.mjs`. Requires Node.js 20+.

## Roadmap

- Hosted dashboard so a team (or a lecturer) can see a project's decisions
- Scenarios generated from the actual code, not only the recorded tradeoffs
