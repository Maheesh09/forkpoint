import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { installedPackages, evaluate } from "../dist/hook.js";
import { Store } from "../dist/store.js";

const CLI = resolve("dist/cli.js");
const tmp = () => mkdtempSync(join(tmpdir(), "forkpoint-"));
const run = (args, opts = {}) => spawnSync("node", [CLI, ...args], { encoding: "utf8", ...opts });

test("init writes configs for all tools and keeps existing content", () => {
  const root = tmp();
  writeFileSync(join(root, "CLAUDE.md"), "# My project\n\nExisting notes.\n");
  mkdirSync(join(root, ".claude"));
  writeFileSync(join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: ["Bash(ls)"] } }));

  const res = run(["init", "--root", root]);
  assert.equal(res.status, 0, res.stderr);

  const mcp = JSON.parse(readFileSync(join(root, ".mcp.json"), "utf8"));
  assert.deepEqual(mcp.mcpServers.forkpoint.args.slice(-3), ["serve", "--root", root]);
  assert.ok(JSON.parse(readFileSync(join(root, ".cursor", "mcp.json"), "utf8")).mcpServers.forkpoint);
  assert.equal(JSON.parse(readFileSync(join(root, ".vscode", "mcp.json"), "utf8")).servers.forkpoint.type, "stdio");
  assert.match(readFileSync(join(root, ".cursor", "rules", "forkpoint.mdc"), "utf8"), /alwaysApply: true/);
  assert.match(readFileSync(join(root, ".github", "copilot-instructions.md"), "utf8"), /open_decision/);

  const claudeMd = readFileSync(join(root, "CLAUDE.md"), "utf8");
  assert.match(claudeMd, /Existing notes/);
  assert.match(claudeMd, /forkpoint:start/);

  const settings = JSON.parse(readFileSync(join(root, ".claude", "settings.json"), "utf8"));
  assert.deepEqual(settings.permissions.allow, ["Bash(ls)"]);
  assert.equal(settings.hooks.PreToolUse.length, 1);

  // Re-running is idempotent: no duplicated rules block or hook.
  assert.equal(run(["init", "--root", root, "--level", "challenge"]).status, 0);
  const again = readFileSync(join(root, "CLAUDE.md"), "utf8");
  assert.equal(again.split("forkpoint:start").length - 1, 1);
  assert.equal(JSON.parse(readFileSync(join(root, ".claude", "settings.json"), "utf8")).hooks.PreToolUse.length, 1);
  assert.equal(new Store(root).config().level, "challenge");
});

test("installedPackages parses common package managers", () => {
  assert.deepEqual(installedPackages("npm i -D zod@3 express"), ["zod", "express"]);
  assert.deepEqual(installedPackages("cd api && pnpm add @nestjs/core@10 ioredis"), ["@nestjs/core", "ioredis"]);
  assert.deepEqual(installedPackages("pip install 'fastapi[all]>=0.110' -r requirements.txt"), ["fastapi"]);
  assert.deepEqual(installedPackages("dotnet add package StackExchange.Redis --version 2.7.0"), ["StackExchange.Redis"]);
  assert.deepEqual(installedPackages("go get github.com/redis/go-redis/v9"), ["go-redis"]);
  assert.deepEqual(installedPackages("npm install"), []);
  assert.deepEqual(installedPackages("npm run build"), []);
  assert.deepEqual(installedPackages("pip install -r requirements.txt"), []);
});

test("hook blocks undecided dependencies and writes while a decision is pending", () => {
  const root = tmp();
  run(["init", "--root", root, "--tools", "claude"]);
  const store = new Store(root);

  const install = { tool_name: "Bash", tool_input: { command: "npm i ioredis" } };
  assert.equal(evaluate(install, store).block, true);
  assert.equal(evaluate({ tool_name: "Bash", tool_input: { command: "ls -la" } }, store).block, false);
  assert.equal(evaluate({ tool_name: "Write", tool_input: {} }, store).block, false);

  const d = store.open({
    title: "Where should sessions live?",
    category: "caching",
    context: "Login sessions for the API.",
    options: [
      { name: "Redis", pros: ["fast"], cons: ["extra service"] },
      { name: "Postgres table", pros: ["no new service"], cons: ["slower"] },
    ],
    keywords: ["ioredis"],
  });
  const write = evaluate({ tool_name: "Edit", tool_input: {} }, store);
  assert.equal(write.block, true);
  assert.match(write.message, /waiting for the user/);

  store.resolve(d.id, { chosen: "Redis", reason: "sessions are hot reads", skipped: false });
  assert.equal(evaluate({ tool_name: "Edit", tool_input: {} }, store).block, false);
  assert.equal(evaluate(install, store).block, false);

  // Through the real CLI: exit code 2 with the reason on stderr.
  const res = run(["hook"], { input: JSON.stringify({ cwd: root, tool_name: "Bash", tool_input: { command: "npm i express" } }) });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /"express"/);
  // Outside a Forkpoint project the hook never blocks.
  assert.equal(run(["hook"], { input: JSON.stringify({ cwd: tmp(), tool_name: "Write" }) }).status, 0);
});

test("MCP server: open → record → list → defend, with ADR written", async () => {
  const root = tmp();
  run(["init", "--root", root, "--tools", "claude"]);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(new StdioClientTransport({ command: "node", args: [CLI, "serve", "--root", root] }));
  try {
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(tools, ["consequence_scenario", "defend_decision", "list_decisions", "open_decision", "record_decision", "record_scenario_answer"]);

    const call = async (name, args) => (await client.callTool({ name, arguments: args })).content[0].text;

    const opened = await call("open_decision", {
      title: "How should clients receive live updates?",
      category: "communication",
      context: "A dashboard needs order status updates within a second.",
      options: [
        { name: "Polling", pros: ["simple"], cons: ["wasteful at scale"] },
        { name: "WebSockets", pros: ["real-time, two-way"], cons: ["connection state to manage"] },
        { name: "Server-Sent Events", pros: ["simple one-way push"], cons: ["one direction only"] },
      ],
      ai_recommendation: "Server-Sent Events",
    });
    assert.match(opened, /Decision #1/);
    assert.match(opened, /B\. WebSockets/);
    assert.doesNotMatch(opened.split("---")[1], /Server-Sent Events.*recommend/i);

    const second = await call("open_decision", {
      title: "x", category: "other", context: "y",
      options: [{ name: "a", pros: ["p"], cons: ["c"] }, { name: "b", pros: ["p"], cons: ["c"] }],
    });
    assert.match(second, /still waiting/);

    const recorded = await call("record_decision", { id: 1, chosen: "Polling", reason: "easiest for the demo" });
    assert.match(recorded, /differs from your recommendation/);

    assert.match(await call("list_decisions", {}), /#1 \[communication\].*Polling/);
    const brief = await call("defend_decision", {});
    assert.match(brief, /Why not WebSockets\?/);
    assert.match(brief, /easiest for the demo/);

    const adrs = readdirSync(join(root, "docs", "decisions"));
    assert.equal(adrs.length, 1);
    const adr = readFileSync(join(root, "docs", "decisions", adrs[0]), "utf8");
    assert.match(adr, /We chose \*\*Polling\*\*/);
    assert.match(adr, /### Polling \(chosen\)/);
  } finally {
    await client.close();
  }
});

test("challenge level hides options until the user answers", async () => {
  const root = tmp();
  run(["init", "--root", root, "--tools", "claude", "--level", "challenge"]);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(new StdioClientTransport({ command: "node", args: [CLI, "serve", "--root", root] }));
  try {
    const res = await client.callTool({
      name: "open_decision",
      arguments: {
        title: "Which database?", category: "database", context: "Orders and users.",
        options: [{ name: "PostgreSQL", pros: ["relational"], cons: ["schema work"] }, { name: "MongoDB", pros: ["flexible"], cons: ["joins are harder"] }],
      },
    });
    const text = res.content[0].text;
    assert.match(text, /what would you do here/);
    assert.doesNotMatch(text, /MongoDB/);
  } finally {
    await client.close();
  }
  assert.ok(existsSync(join(root, ".forkpoint", "decisions.json")));
});
