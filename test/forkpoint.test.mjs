import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { installedPackages, evaluate } from "../dist/hook.js";
import { Store, resolveAnswer, letterIndex, rateReason, clientLabel, timeAgo } from "../dist/store.js";
import { stateOf } from "../dist/dashboard.js";
import { identifyProject, normalizeRemote, isUnsafeProjectDir, writeConfig, readConfig, recordEditorRegistration } from "../dist/home.js";
import { detectProject } from "../dist/detect.js";
import { readProfile, record, decisionPolicy, STRONG_AT } from "../dist/profile.js";
import { stats } from "../dist/insights.js";
import { setup, remove, detect, legacyFiles, cleanLegacy, cursorConfigPath, copilotConfigPath, claudeSettingsPath, stripJsonc, vscodeUserDirs, winQuote, launchCommand, cliCommand } from "../dist/setup.js";
import { doctor } from "../dist/doctor.js";
import { INSTRUCTIONS } from "../dist/server.js";

const CLI = resolve("dist/cli.js");
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "forkpoint-")));

/** A fresh home folder for every test: nothing touches the real ~/.forkpoint or editor configs. */
function sandbox() {
  const home = tmp();
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.FORKPOINT_HOME = join(home, ".forkpoint");
  delete process.env.COPILOT_HOME;
  process.env.APPDATA = join(home, "AppData", "Roaming");
  process.env.XDG_CONFIG_HOME = join(home, ".config");
  return home;
}

const env = () => ({ ...process.env });
const run = (args, opts = {}) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: env(), ...opts });

function gitRepo(remote) {
  const dir = tmp();
  mkdirSync(join(dir, ".git"));
  writeFileSync(join(dir, ".git", "config"), `[core]\n\tbare = false\n${remote ? `[remote "origin"]\n\turl = ${remote}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n` : ""}`);
  return dir;
}

const OPTS = [
  { name: "Polling", tradeoff: "simplest, wasteful at scale" },
  { name: "WebSockets", tradeoff: "real-time, more to manage" },
  { name: "SSE", tradeoff: "real-time one-way, simple" },
];

async function connect(cwd, extra = {}) {
  const client = new Client({ name: "test", version: "0.0.0" }, extra.roots ? { capabilities: { roots: { listChanged: true } } } : {});
  if (extra.roots) client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: extra.roots.map((r) => ({ uri: pathToFileURL(r).href })) }));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "serve"], cwd, env: env(), stderr: "pipe" }));
  const call = async (name, args) => (await client.callTool({ name, arguments: args })).content[0].text;
  return { client, call };
}

// ---------------------------------------------------------------------------
// Step 1: fixes

test("a letter answer is saved as the option name", () => {
  const d = { options: OPTS };
  for (const a of ["C", "c", "c.", "(c)", "C)", "option C", "C because it is simple", "c: fine"]) {
    assert.deepEqual(resolveAnswer(d, a), { chosen: "SSE", custom: false }, a);
  }
  assert.deepEqual(resolveAnswer(d, "websockets"), { chosen: "WebSockets", custom: false });
  assert.deepEqual(resolveAnswer(d, "A cache in front of polling"), { chosen: "A cache in front of polling", custom: true });
  assert.equal(letterIndex("D"), 3);
  assert.equal(letterIndex("Do it"), undefined);
});

test("the score is fair: two short decisions are not 'ready'", () => {
  sandbox();
  const store = new Store(tmp());
  for (const [title, reason] of [["Which database?", "it's good"], ["Which cache?", "fast"]]) {
    const d = store.open({ title, category: "database", options: OPTS, keywords: [] });
    store.resolve(d.id, { chosen: "Polling", reason, skipped: false });
  }
  const s = stats(store.all(), store.scenarios(), store.checks());
  assert.equal(s.readiness, "early");
  assert.equal(s.strong, 0, "short reasons without a tradeoff are weak, whatever their length");
  assert.ok(s.defensibility <= 50);
  assert.equal(rateReason("Stateless tokens scale without a session store, but are hard to revoke"), "tradeoff");
  assert.equal(rateReason("I like it a lot really"), "vague");
  assert.equal(rateReason(""), "none");
});

// ---------------------------------------------------------------------------
// Step 2: storage, detection, setup

test("the journal lives in ~/.forkpoint and one repo maps to one journal", () => {
  const home = sandbox();
  const a = gitRepo("git@github.com:Me/App.git");
  const b = gitRepo("https://github.com/me/app");
  assert.equal(normalizeRemote("ssh://git@github.com:22/me/app.git"), "github.com/me/app");
  assert.equal(identifyProject(a).id, identifyProject(b).id, "same remote → same project");
  mkdirSync(join(a, "src", "deep"), { recursive: true });
  assert.equal(identifyProject(join(a, "src", "deep")).id, identifyProject(a).id, "a subfolder belongs to the repo");
  assert.match(identifyProject(a).id, /^app-[0-9a-f]{10}$/);
  assert.notEqual(identifyProject(tmp()).id, identifyProject(tmp()).id, "folders without a remote are told apart by path");

  const store = new Store(a);
  store.open({ title: "Which database?", category: "database", options: OPTS, keywords: [] });
  assert.ok(existsSync(join(home, ".forkpoint", "projects", store.project.id, "decisions.json")));
  assert.ok(!existsSync(join(a, ".forkpoint")), "nothing is written into the project");
  assert.equal(new Store(b).all().length, 1);

  assert.equal(isUnsafeProjectDir(home), true);
  assert.equal(isUnsafeProjectDir(resolve("/")), true);
  assert.equal(isUnsafeProjectDir(a), false);
});

test("a v0.2 .forkpoint folder is imported once, and doctor --fix cleans only Forkpoint's parts", () => {
  sandbox();
  const root = tmp();
  mkdirSync(join(root, ".forkpoint"));
  writeFileSync(join(root, ".forkpoint", "config.json"), JSON.stringify({ version: 1, project: "x", level: "guided", adrDir: "docs/decisions" }));
  writeFileSync(
    join(root, ".forkpoint", "decisions.json"),
    JSON.stringify({
      decisions: [{ id: 1, slug: "db", title: "Which database?", category: "database", context: "", options: [{ name: "PostgreSQL", pros: ["relational"], cons: ["schema work"] }], keywords: [], status: "decided", chosen: "PostgreSQL", reason: "orders need joins and transactions, which a relational database does well", createdAt: "2026-01-01T00:00:00Z", decidedAt: "2026-01-01T00:00:00Z" }],
      scenarios: [],
    }),
  );
  writeFileSync(join(root, "CLAUDE.md"), "# Notes\n\nMine.\n\n<!-- forkpoint:start -->\nrules\n<!-- forkpoint:end -->\n");
  writeFileSync(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { forkpoint: { command: "node" }, other: { command: "x" } } }));
  mkdirSync(join(root, ".cursor", "rules"), { recursive: true });
  writeFileSync(join(root, ".cursor", "rules", "forkpoint.mdc"), "rules");

  const store = new Store(root);
  assert.equal(store.migrated, true);
  assert.equal(store.all()[0].reasonQuality, "tradeoff");
  assert.equal(new Store(root).migrated, false, "imported only once");

  assert.equal(legacyFiles(root).length, 3);
  const res = run(["doctor", "--fix", "--root", root]);
  assert.match(res.stdout, /Removed Forkpoint 0.2 entries/);
  assert.equal(readFileSync(join(root, "CLAUDE.md"), "utf8"), "# Notes\n\nMine.\n");
  assert.deepEqual(JSON.parse(readFileSync(join(root, ".mcp.json"), "utf8")), { mcpServers: { other: { command: "x" } } });
  assert.ok(!existsSync(join(root, ".cursor", "rules", "forkpoint.mdc")));
  assert.match(res.stdout, /Moved the old \.forkpoint\/ folder out of the project/);
  assert.ok(!existsSync(join(root, ".forkpoint")), "the old folder leaves the project");
  const backup = res.stdout.match(/backup of the old folder is in (.+?)\.\n/)[1];
  assert.ok(existsSync(join(backup, "decisions.json")), "a backup is kept");
  assert.equal(new Store(root).all().length, 1, "the journal is intact");
  assert.doesNotMatch(run(["doctor", "--root", root]).stdout, /Files from Forkpoint 0.2/, "nothing left to fix");
});

test("setup registers at user level for each detected tool, and remove undoes it", () => {
  const home = sandbox();
  mkdirSync(join(home, ".cursor"));
  const vscodeDir = vscodeUserDirs()[0]; // per platform: AppData, Library/Application Support or .config
  mkdirSync(vscodeDir, { recursive: true });
  writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { other: { command: "x" } } }));
  const calls = [];
  const fakeClaude = (args) => {
    calls.push(args.join(" "));
    return { status: 0, stdout: "", stderr: "" };
  };
  const launch = { command: process.execPath, args: [CLI] };

  const results = setup({ launch, run: fakeClaude, strict: true });
  assert.ok(results.every((r) => r.ok), JSON.stringify(results));
  assert.ok(calls.includes(`mcp add -s user forkpoint -- ${process.execPath} ${CLI} serve`));
  const cursor = JSON.parse(readFileSync(cursorConfigPath(), "utf8"));
  assert.deepEqual(cursor.mcpServers.forkpoint.args, [CLI, "serve"]);
  assert.ok(cursor.mcpServers.other, "other servers are kept");
  const copilot = JSON.parse(readFileSync(copilotConfigPath(), "utf8"));
  assert.equal(copilot.mcpServers.forkpoint.type, "stdio");
  assert.ok(!existsSync(join(vscodeDir, "mcp.json")), "the older VS Code file only with --vscode-profile");
  const hook = JSON.parse(readFileSync(claudeSettingsPath(), "utf8")).hooks.PreToolUse;
  assert.equal(hook.length, 1);
  setup({ launch, run: fakeClaude, strict: true });
  assert.equal(JSON.parse(readFileSync(claudeSettingsPath(), "utf8")).hooks.PreToolUse.length, 1, "setup is idempotent");

  assert.ok(detect(fakeClaude).find((d) => d.target === "cursor").registered);
  remove(fakeClaude);
  assert.deepEqual(JSON.parse(readFileSync(cursorConfigPath(), "utf8")), { mcpServers: { other: { command: "x" } } });
  assert.equal(JSON.parse(readFileSync(copilotConfigPath(), "utf8")).mcpServers.forkpoint, undefined);
  assert.equal(JSON.parse(readFileSync(claudeSettingsPath(), "utf8")).hooks, undefined);
  assert.ok(calls.some((c) => c === "mcp remove -s user forkpoint"));

  setup({ launch, run: fakeClaude, only: ["vscode"] });
  assert.ok(JSON.parse(readFileSync(join(vscodeDir, "mcp.json"), "utf8")).servers.forkpoint);
  // Run through npx, tools start `npx -y forkpoint-mcp serve` and hints say `npx forkpoint-mcp`.
  const viaNpx = join(tmp(), "_npx", "abc", "node_modules", "forkpoint-mcp", "dist", "cli.js");
  assert.deepEqual(launchCommand(viaNpx), { command: "npx", args: ["-y", "forkpoint-mcp"] });
  assert.equal(cliCommand(viaNpx), "npx forkpoint-mcp");
  assert.equal(cliCommand(CLI), "forkpoint");
  assert.equal(JSON.parse(readFileSync("package.json", "utf8")).bin.forkpoint, "dist/cli.js");
  // Windows command line for the `claude` shim: one quoted string, no args array (avoids Node's DEP0190).
  assert.equal(["claude", "mcp", "add", "--", "C:\\Program Files\\nodejs\\node.exe", 'a"b'].map(winQuote).join(" "), 'claude mcp add -- "C:\\Program Files\\nodejs\\node.exe" "a""b"');
  assert.deepEqual(JSON.parse(stripJsonc('{ // c\n "a": "http://x", /* b */ "b": [1,], }')), { a: "http://x", b: [1] });
});

test("project detection: argument, then roots, then a safe working directory", async () => {
  const home = sandbox();
  const project = tmp();
  assert.deepEqual(await detectProject(project, undefined, home), { root: project, via: "argument" });
  assert.deepEqual(await detectProject(undefined, { list: async () => [project] }, home), { root: project, via: "roots" });
  assert.deepEqual(await detectProject(undefined, { list: async () => undefined }, project), { root: project, via: "cwd" });
  assert.match((await detectProject(undefined, { list: async () => undefined }, home)).error, /project_path/);
  assert.match((await detectProject(join(project, "nope"), undefined, home)).error, /not a folder/);
});

// ---------------------------------------------------------------------------
// Steps 2 and 3: the MCP server

test("MCP server: instructions, 4 capped tools, plan → letter answers → short replies, no duplicates", async () => {
  const home = sandbox();
  const project = gitRepo("https://github.com/me/todo.git");
  writeConfig({ mode: "learn" });
  const { client, call } = await connect(project);
  try {
    assert.equal(client.getInstructions(), INSTRUCTIONS);
    assert.ok(INSTRUCTIONS.split(/\s+/).length <= 190, "instructions stay short");
    const tools = (await client.listTools()).tools;
    assert.deepEqual(tools.map((t) => t.name).sort(), ["forkpoint_check", "forkpoint_decide", "forkpoint_explain", "forkpoint_plan"]);
    const planSchema = tools.find((t) => t.name === "forkpoint_plan").inputSchema;
    const item = planSchema.properties.decisions.items;
    assert.equal(planSchema.properties.decisions.maxItems, 4);
    assert.equal(item.properties.options.maxItems, 3);
    assert.equal(item.properties.options.items.properties.tradeoff.maxLength, 90);

    const block = await call("forkpoint_plan", {
      task: "todo app",
      decisions: [
        { title: "Live updates for the todo list?", topic: "communication", options: OPTS, recommend: "C", major: true },
        { title: "Where do todos live?", topic: "database", options: [{ name: "SQLite", tradeoff: "one file, single writer" }, { name: "PostgreSQL", tradeoff: "robust, needs a server" }], recommend: "SQLite", major: true },
      ],
    });
    // A Markdown list, so chat UIs keep each option on its own line.
    assert.match(block, /🔀 \*\*#1 Live updates for the todo list\?\*\*\n\n- \*\*A\.\*\* Polling: simplest, wasteful at scale\n- \*\*B\.\*\* WebSockets/);
    assert.match(block, /🔀 \*\*#2 Where do todos live\?\*\*/);
    assert.match(block, /Reply with a letter for each/);
    assert.doesNotMatch(block.split("Then call")[0], /recommend|SSE is/i, "the AI's pick stays hidden");
    assert.match(block, /Checks after the feature: communication, database/);

    const ok = await call("forkpoint_decide", { answers: [{ id: 1, answer: "C" }, { id: 2, answer: "B", reason: "we will run several app servers, so a single-writer file won't do", quality: "tradeoff" }] });
    assert.equal(ok.split("\n")[0], "OK #1 → SSE, #2 → PostgreSQL.");
    assert.ok(ok.length < 200, "responses stay short");
    const store = new Store(project);
    assert.equal(store.get(1).chosen, "SSE");
    assert.equal(store.get(1).reasonQuality, "none");
    assert.equal(store.get(2).reasonQuality, "tradeoff");
    assert.equal(readProfile().topics.database.score, 2);
    assert.equal(readProfile().topics.communication.score, 0.5, "deciding with no reason counts half");

    // Asked again later: the server filters it out, no list call needed.
    const again = await call("forkpoint_plan", {
      decisions: [{ title: "Which database stores the todos?", topic: "database", options: [{ name: "PostgreSQL", tradeoff: "x" }, { name: "SQLite", tradeoff: "y" }], recommend: "A", major: true }],
    });
    assert.match(again, /Already decided, reuse: #2/);
    assert.match(again, /Nothing to ask/);
    assert.equal(store.all().length, 2);

    assert.match(await call("forkpoint_decide", { answers: [{ id: 1, answer: "A" }] }), /already decided: SSE/);

    // Mid-build decision, skip, file links.
    const raised = await call("forkpoint_decide", { raise: { title: "Retry failed pushes?", topic: "error-handling", options: [{ name: "No retry", tradeoff: "simple, loses updates" }, { name: "Backoff", tradeoff: "reliable, more code" }], recommend: "B" } });
    assert.match(raised, /🔀 \*\*#3 Retry failed pushes\?/);
    assert.match(await call("forkpoint_decide", { answers: [{ id: 3, answer: "skip" }] }), /#3 skipped[\s\S]*Backoff/);
    assert.equal(readProfile().topics["error-handling"].score, -1);
    assert.match(await call("forkpoint_decide", { link: { id: 1, files: ["src\\events.ts"] } }), /OK linked 1/);
    assert.deepEqual(store.get(1).files, ["src/events.ts"]);

    // The learning loop.
    assert.match(await call("forkpoint_check", { action: "quiz", decision_id: 1, question: "Two tabs open: who gets the update?", result: "correct" }), /OK check #1/);
    assert.equal(readProfile().topics.communication.score, 1.5, "a check is level 1 evidence: one point");
    const scen = await call("forkpoint_check", { action: "scenario" });
    assert.match(scen, /⚡/);
    const sid = Number(scen.match(/scenario_id=(\d+)/)[1]);
    assert.match(await call("forkpoint_check", { action: "scenario", scenario_id: sid, answer: "reconnects storm the server", verdict: "partial", lesson: "Add jitter" }), /OK scenario/);
    assert.match(await call("forkpoint_check", { action: "defend" }), /#3 Retry failed pushes/);
    assert.match(await call("forkpoint_check", { action: "recap", summary: "Built the todo API with live updates.", built: ["SSE endpoint"], review: "Why SSE over WebSockets" }), /OK recap #1/);
    assert.deepEqual(store.recaps()[0].decisionIds, [1, 2, 3]);
    assert.match(await call("forkpoint_check", { action: "mode", mode: "quick" }), /OK mode: quick/);
    assert.equal(readConfig().mode, "quick");

    const tooMany = await client.callTool({ name: "forkpoint_plan", arguments: { decisions: [{ title: "x?", topic: "other", options: [...OPTS, OPTS[0]], recommend: "A" }] } });
    assert.equal(tooMany.isError, true, "more than 3 options is rejected by the schema");
  } finally {
    await client.close();
  }
  assert.ok(!existsSync(join(project, ".forkpoint")));
  assert.ok(existsSync(join(home, ".forkpoint", "profile.json")));
});

test("adaptive mode asks only about weak topics; quick mode asks only major ones", async () => {
  sandbox();
  const project = tmp();
  // Strong needs harder evidence on two different days: three trade-off reasons in one sitting are not enough.
  const yesterday = new Date(Date.now() - 86_400_000);
  for (let i = 0; i < 3; i++) record("caching", { kind: "decided", quality: "tradeoff" }, undefined, yesterday);
  assert.deepEqual(decisionPolicy("adaptive", "caching", true), { ask: true });
  record("caching", { kind: "scenario", verdict: "solid" });
  assert.ok(readProfile().topics.caching.score >= STRONG_AT);
  assert.deepEqual(decisionPolicy("adaptive", "caching", true), { ask: false, reason: "strong-topic" });
  assert.deepEqual(decisionPolicy("learn", "caching", true), { ask: true });
  assert.deepEqual(decisionPolicy("quick", "auth", false), { ask: false, reason: "minor" });

  const { client, call } = await connect(project);
  try {
    const cache = { title: "Cache the todo counts?", topic: "caching", options: [{ name: "Redis", tradeoff: "fast, another service" }, { name: "In-process", tradeoff: "simple, per instance" }], recommend: "Redis" };
    const auth = { title: "How do users log in?", topic: "auth", options: [{ name: "Sessions", tradeoff: "easy revoke, state" }, { name: "JWT", tradeoff: "stateless, hard revoke" }], recommend: "A" };
    const block = await call("forkpoint_plan", { decisions: [cache, auth] });
    assert.match(block, /🔀 \*\*#2 How do users log in\?/);
    assert.doesNotMatch(block, /#1 Cache/);
    assert.match(block, /Decided for you \(you know this topic well\): #1 Redis\. Say "ask me"/);
    assert.match(block, /Checks after the feature: auth\./);
    const store = new Store(project);
    assert.equal(store.get(1).by, "auto");

    // "ask me": the user can still decide an auto-decided one themselves.
    assert.match(await call("forkpoint_decide", { answers: [{ id: 1, answer: "B", reason: "one instance only, so no need for another service", quality: "tradeoff" }] }), /OK #1 → In-process/);
    assert.equal(store.get(1).by, "user");

    writeConfig({ mode: "quick" });
    const quick = await call("forkpoint_plan", { decisions: [{ ...auth, title: "Password hashing library?", topic: "library", major: false }] });
    assert.match(quick, /Decided for you \(minor, quick mode\)/);
    assert.doesNotMatch(quick, /Checks after/);
  } finally {
    await client.close();
  }
});

test("a server started in the home folder finds the project through MCP roots, or asks for project_path", async () => {
  const home = sandbox();
  const project = tmp();
  const plan = { decisions: [{ title: "Which database?", topic: "database", options: OPTS.slice(0, 2), recommend: "A" }] };

  const withRoots = await connect(home, { roots: [project] });
  try {
    assert.match(await withRoots.call("forkpoint_plan", plan), /🔀 \*\*#1/);
  } finally {
    await withRoots.client.close();
  }
  assert.equal(new Store(project).all().length, 1);

  const without = await connect(home);
  try {
    assert.match(await without.call("forkpoint_plan", plan), /project_path/);
    const other = tmp();
    assert.match(await without.call("forkpoint_plan", { ...plan, project_path: other }), /🔀 \*\*#1/);
    assert.equal(new Store(other).all().length, 1);
  } finally {
    await without.client.close();
  }
});

// ---------------------------------------------------------------------------
// CLI

test("export writes DECISIONS.md and a viva pack only when asked", () => {
  sandbox();
  const project = tmp();
  const store = new Store(project);
  const d = store.open({ title: "Live updates?", category: "communication", options: OPTS, keywords: [] });
  store.resolve(d.id, { chosen: "SSE", reason: "one-way pushes are enough, and SSE is simpler than WebSockets", skipped: false });

  assert.equal(run(["export", "--root", project]).status, 0);
  const md = readFileSync(join(project, "DECISIONS.md"), "utf8");
  assert.match(md, /## 1\. Live updates\?/);
  assert.match(md, /\*\*SSE\*\* \(chosen\): real-time one-way, simple/);
  assert.equal(run(["export", "--viva", "--root", project]).status, 0);
  assert.match(readFileSync(join(project, "VIVA-PACK.md"), "utf8"), /Why not Polling\?/);
  assert.match(run(["init"]).stderr, /forkpoint setup/);
  assert.equal(run(["mode", "learn"]).status, 0);
  assert.equal(readConfig().mode, "learn");
});

test("doctor explains what is missing and confirms the server starts", async () => {
  const home = sandbox();
  const project = gitRepo("https://github.com/me/app.git");
  const none = () => ({ status: 1, stdout: "", stderr: "", error: new Error("ENOENT") });
  let findings = await doctor(project, { launch: { command: process.execPath, args: [CLI] }, run: none });
  assert.ok(findings.some((f) => f.ok === false && /not registered in any AI tool/.test(f.title)));
  assert.ok(findings.some((f) => f.ok === true && /server starts and offers 4 tools/.test(f.title)), JSON.stringify(findings));
  assert.ok(findings.some((f) => /Project detected: app/.test(f.title)));

  // Registered by the editor extension: no config file, but doctor still sees it.
  mkdirSync(join(home, ".cursor"));
  recordEditorRegistration({ app: "Grok Build", via: "cursor", version: "0.3.0" });
  findings = await doctor(project, { run: none, skipServer: true });
  assert.ok(findings.some((f) => f.ok === true && f.title === "Grok Build: registered by the Forkpoint extension"));
  assert.ok(!findings.some((f) => /not registered in any AI tool/.test(f.title)));
  assert.ok(!findings.some((f) => /^Cursor: found/.test(f.title)), "the extension covers Cursor");

  setup({ launch: { command: process.execPath, args: [CLI] }, run: none });
  findings = await doctor(project, { run: none, skipServer: true });
  assert.ok(findings.some((f) => f.ok === true && /Cursor: registered/.test(f.title)));
});

// ---------------------------------------------------------------------------
// The optional Claude Code hook (setup --strict)

test("installedPackages parses common package managers", () => {
  assert.deepEqual(installedPackages("npm i -D zod@3 express"), ["zod", "express"]);
  assert.deepEqual(installedPackages("cd api && pnpm add @nestjs/core@10 ioredis"), ["@nestjs/core", "ioredis"]);
  assert.deepEqual(installedPackages("pip install 'fastapi[all]>=0.110' -r requirements.txt"), ["fastapi"]);
  assert.deepEqual(installedPackages("dotnet add package StackExchange.Redis --version 2.7.0"), ["StackExchange.Redis"]);
  assert.deepEqual(installedPackages("go get github.com/redis/go-redis/v9"), ["go-redis"]);
  assert.deepEqual(installedPackages("npm install"), []);
  assert.deepEqual(installedPackages("pip install -r requirements.txt"), []);
});

test("hook blocks undecided dependencies and writes while a decision is pending, only in Forkpoint projects", () => {
  sandbox();
  const root = tmp();
  const store = new Store(root);
  const install = { tool_name: "Bash", tool_input: { command: "npm i ioredis" } };
  assert.equal(evaluate(install, store).block, true);
  assert.equal(evaluate({ tool_name: "Write", tool_input: {} }, store).block, false);

  const d = store.open({ title: "Where should sessions live?", category: "caching", options: [{ name: "Redis", tradeoff: "fast" }, { name: "Postgres table", tradeoff: "no new service" }], keywords: ["ioredis"] });
  const write = evaluate({ tool_name: "Edit", tool_input: {} }, store);
  assert.equal(write.block, true);
  assert.match(write.message, /forkpoint_decide/);
  store.resolve(d.id, { chosen: "Redis", skipped: false });
  assert.equal(evaluate({ tool_name: "Edit", tool_input: {} }, store).block, false);
  assert.equal(evaluate(install, store).block, false);

  const res = run(["hook"], { input: JSON.stringify({ cwd: root, tool_name: "Bash", tool_input: { command: "npm i express" } }) });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /"express"/);
  assert.equal(run(["hook"], { input: JSON.stringify({ cwd: tmp(), tool_name: "Bash", tool_input: { command: "npm i express" } }) }).status, 0, "projects without a journal are never blocked");
});

test("several Forkpoint processes writing one journal at once lose nothing", async () => {
  sandbox();
  const project = tmp();
  const storeUrl = pathToFileURL(resolve("dist/store.js")).href;
  const script = `import { Store } from ${JSON.stringify(storeUrl)};
const s = new Store(${JSON.stringify(project)});
for (let i = 0; i < 40; i++) s.open({ title: "t" + process.argv[1] + "-" + i, category: "other", options: [{ name: "a" }, { name: "b" }], keywords: [] });`;
  const { spawn } = await import("node:child_process");
  const runOne = (tag) =>
    new Promise((done, fail) => {
      const p = spawn(process.execPath, ["--input-type=module", "-e", script, tag], { env: env(), stdio: "inherit" });
      p.on("exit", (code) => (code === 0 ? done() : fail(new Error(`writer ${tag} exited ${code}`))));
    });
  await Promise.all(["a", "b", "c", "d"].map(runOne));
  const ids = new Store(project).all().map((d) => d.id);
  assert.equal(ids.length, 160);
  assert.equal(new Set(ids).size, 160);
  const dir = new Store(project).dir;
  assert.ok(!existsSync(join(dir, "decisions.json.lock")), "lock is released");
});

test("doctor and the dashboard show when the AI last called Forkpoint in a project", async () => {
  sandbox();
  const project = gitRepo("https://github.com/me/used.git");
  const none = () => ({ status: 1, stdout: "", stderr: "", error: new Error("ENOENT") });
  let findings = await doctor(project, { launch: { command: process.execPath, args: [CLI] }, run: none });
  assert.ok(findings.some((f) => f.ok === "warn" && /hasn't called Forkpoint in this project yet/.test(f.title)), "doctor's own server check is not a use");

  const client = new Client({ name: "claude-code", version: "2.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "serve"], cwd: project, env: env(), stderr: "pipe" }));
  try {
    await client.callTool({ name: "forkpoint_plan", arguments: { decisions: [{ title: "Live updates?", topic: "communication", options: OPTS, recommend: "C" }] } });
  } finally {
    await client.close();
  }
  const store = new Store(project);
  assert.deepEqual({ ...store.lastCall(), at: undefined }, { at: undefined, tool: "forkpoint_plan", client: "Claude Code" });
  findings = await doctor(project, { run: none, skipServer: true });
  assert.ok(findings.some((f) => f.ok === true && f.title === "Your AI last used Forkpoint here just now" && f.detail === "Claude Code called forkpoint_plan."));
  assert.equal(stateOf(store).lastCall.client, "Claude Code");

  assert.equal(clientLabel("cursor-vscode"), "Cursor");
  assert.equal(clientLabel("Visual Studio Code"), "VS Code (Copilot)");
  assert.equal(clientLabel(undefined), "Your AI");
  const now = Date.parse("2026-12-11T10:00:00Z");
  assert.equal(timeAgo("2026-12-11T09:59:30Z", now), "just now");
  assert.equal(timeAgo("2026-12-11T09:55:00Z", now), "5 minutes ago");
  assert.equal(timeAgo("2026-12-11T09:00:00Z", now), "1 hour ago");
  assert.equal(timeAgo("2026-12-09T10:00:00Z", now), "2 days ago");
});
