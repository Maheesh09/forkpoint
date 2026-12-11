import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../dist/store.js";
import { findDrift, answerDrift, conflicts, decisionPackages, projectDependencies, driftNote } from "../dist/drift.js";
import { evaluate } from "../dist/hook.js";
import { handleApi, stateOf } from "../dist/dashboard.js";
import { doctor } from "../dist/doctor.js";
import { stats } from "../dist/insights.js";

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "forkpoint-drift-")));

function sandbox() {
  const home = tmp();
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.FORKPOINT_HOME = join(home, ".forkpoint");
  process.env.APPDATA = join(home, "AppData", "Roaming");
  process.env.XDG_CONFIG_HOME = join(home, ".config");
  return home;
}

function project(deps) {
  const dir = tmp();
  mkdirSync(join(dir, ".git"));
  writeFileSync(join(dir, ".git", "config"), "[core]\n\tbare = false\n");
  writePkg(dir, deps);
  return dir;
}

const writePkg = (dir, deps) => writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "shop", dependencies: Object.fromEntries(deps.map((d) => [d, "1.0.0"])) }));

/** A decided "where do orders live" decision: PostgreSQL over MongoDB. */
function decideDatabase(store) {
  const d = store.open({
    title: "Where do orders live?",
    category: "database",
    options: [
      { name: "PostgreSQL", tradeoff: "relations and transactions, needs a server" },
      { name: "MongoDB", tradeoff: "flexible documents, weaker joins" },
    ],
    keywords: [],
    source: "ai",
  });
  return store.resolve(d.id, { chosen: "PostgreSQL", reason: "orders need transactions across tables", skipped: false });
}

test("a decision knows which packages implement it and which go against it", () => {
  const { chosen, against } = decisionPackages({
    options: [{ name: "PostgreSQL with Prisma" }, { name: "MongoDB" }],
    chosen: "PostgreSQL with Prisma",
    status: "decided",
    keywords: ["@prisma/client"],
  });
  assert.ok(chosen.has("pg") && chosen.has("@prisma/client"));
  assert.equal(against.get("mongoose"), "MongoDB", "a turned-down option");
  assert.equal(against.get("mysql2"), "MySQL", "another database of the same kind");
  assert.equal(against.get("drizzle-orm"), "Drizzle", "another ORM");
  assert.ok(!against.has("redis") && !against.has("ioredis"), "a cache next to a database is not drift");
  assert.ok(!against.has("pg"));
});

test("no drift while the code matches; adding a competitor is flagged once with where it was added", () => {
  sandbox();
  const dir = project(["express", "pg"]);
  const store = new Store(dir);
  decideDatabase(store);
  assert.deepEqual(findDrift(store), []);

  writePkg(dir, ["express", "pg", "mongoose"]);
  const [drift] = findDrift(store);
  assert.equal(drift.decisionId, 1);
  assert.deepEqual(drift.added, [{ name: "mongoose", tech: "MongoDB", file: "package.json" }]);
  assert.equal(drift.now, "MongoDB");
  assert.match(drift.summary, /#1 says PostgreSQL, but "mongoose" was added \(package\.json\)/);
  assert.match(driftNote([drift]), /Ask the user if this was on purpose/);
});

test("removing the package that implements a decision is drift too", () => {
  sandbox();
  const dir = project(["express", "pg"]);
  const store = new Store(dir);
  decideDatabase(store);
  findDrift(store); // Forkpoint sees pg implementing #1
  writePkg(dir, ["express"]);
  const [drift] = findDrift(store);
  assert.deepEqual(drift.removed, ["pg"]);
  assert.deepEqual(drift.added, []);
});

test("'not on purpose' keeps the decision and stops asking about that change", () => {
  sandbox();
  const dir = project(["pg", "mongoose"]);
  const store = new Store(dir);
  decideDatabase(store);
  assert.equal(findDrift(store).length, 1);
  const r = answerDrift(store, 1, { intentional: false });
  assert.equal(r.kept.chosen, "PostgreSQL");
  assert.deepEqual(findDrift(store), []);
  // A different change to the same decision is asked about again.
  writePkg(dir, ["pg", "mongoose", "mysql2"]);
  assert.deepEqual(findDrift(store)[0].added.map((a) => a.name).sort(), ["mongoose", "mysql2"]);
});

test("'on purpose' records a new decision that replaces the old one", () => {
  sandbox();
  const dir = project(["pg", "mongoose"]);
  const store = new Store(dir);
  decideDatabase(store);
  const r = answerDrift(store, 1, { intentional: true, now: "MongoDB", reason: "a fixed schema slowed us down because order items differ per seller" });
  assert.equal(r.next.id, 2);
  assert.equal(r.next.chosen, "MongoDB");
  assert.equal(r.next.supersedes, 1);
  assert.equal(r.next.title, "Where do orders live?");
  assert.equal(r.next.reasonQuality, "tradeoff");
  assert.deepEqual(r.next.options.map((o) => o.name), ["MongoDB", "PostgreSQL"]);
  assert.equal(store.get(1).supersededBy, 2);
  // pg still being installed is a move in progress, not new drift against #2.
  assert.deepEqual(findDrift(store), []);
  // Only the new decision counts.
  const s = stats(store.all(), [], []);
  assert.equal(s.total, 1);
  // Asking the same question again reuses the new answer.
  assert.equal(store.findSimilar("Where do orders live?", "database").id, 2);
  assert.throws(() => store.supersede(1, { chosen: "MySQL" }), /already replaced by #2/);
});

test("strict hook blocks installing something that goes against a decision", () => {
  sandbox();
  const dir = project(["pg"]);
  const store = new Store(dir);
  decideDatabase(store);
  assert.equal(conflicts(store, ["mongoose"])[0].decision.id, 1);
  const r = evaluate({ tool_name: "Bash", tool_input: { command: "npm install mongoose" } }, store);
  assert.equal(r.block, true);
  assert.match(r.message, /"mongoose" \(MongoDB\) goes against decision #1/);
  assert.match(r.message, /forkpoint_decide drift/);
});

test("dashboard shows drift and records either answer", async () => {
  sandbox();
  const dir = project(["pg", "mongoose"]);
  const store = new Store(dir);
  decideDatabase(store);
  const q = new URLSearchParams({ project: store.project.id });
  assert.equal(stateOf(store).drift.length, 1);
  await assert.rejects(handleApi("POST", "/api/decisions/1/drift", q, { intentional: true, now: "" }), /uses now/);
  const r = await handleApi("POST", "/api/decisions/1/drift", q, { intentional: true, now: "MongoDB", reason: "flexible order items" });
  assert.equal(r.next.chosen, "MongoDB");
  const state = stateOf(store);
  assert.equal(state.drift.length, 0);
  assert.equal(state.decisions.find((d) => d.id === 1).supersededBy, 2);
});

test("doctor warns about drift; manifests in subfolders count, dependency folders don't", async () => {
  sandbox();
  const dir = project(["pg"]);
  mkdirSync(join(dir, "api"));
  writeFileSync(join(dir, "api", "requirements.txt"), "pymongo==4.0\n");
  mkdirSync(join(dir, "node_modules", "x"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "x", "package.json"), JSON.stringify({ dependencies: { mysql2: "1" } }));
  const deps = projectDependencies(dir);
  assert.equal(deps.get("pymongo"), "api/requirements.txt");
  assert.ok(!deps.has("mysql2"));
  const store = new Store(dir);
  decideDatabase(store);
  const findings = await doctor(dir, { skipServer: true, run: () => ({ status: 1, stdout: "", stderr: "" }) });
  const f = findings.find((x) => /no longer matches decision #1/.test(x.title));
  assert.ok(f, "drift finding");
  assert.equal(f.ok, "warn");
  assert.match(f.detail, /"pymongo" was added \(api\/requirements\.txt\)/);
});

test("MCP: tool replies report drift, and forkpoint_decide drift records the answer", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  sandbox();
  const dir = project(["pg", "mongoose"]);
  decideDatabase(new Store(dir));
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(process.cwd(), "dist/cli.js"), "serve"], cwd: dir, env: { ...process.env }, stderr: "pipe" }));
  const call = async (args) => (await client.callTool({ name: "forkpoint_decide", arguments: args })).content[0].text;
  try {
    const linked = await call({ link: { id: 1, files: ["src/db.ts"] } });
    assert.match(linked, /Drift: the code no longer matches a decision/);
    assert.match(linked, /#1 says PostgreSQL, but "mongoose" was added/);
    assert.match(await call({ drift: { id: 1, intentional: true } }), /Ask the user what the project uses now/);
    const done = await call({ drift: { id: 1, intentional: true, now: "MongoDB", reason: "flexible order items", quality: "vague" } });
    assert.match(done, /OK #2 → MongoDB replaces #1 \(PostgreSQL\)/);
    assert.doesNotMatch(done, /Drift:/);
  } finally {
    await client.close();
  }
});
