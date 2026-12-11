import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { request } from "node:http";
import { fileURLToPath } from "node:url";
import { explain, explainText } from "../dist/explain.js";
import { startDashboard } from "../dist/dashboard.js";
import { Store } from "../dist/store.js";

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "forkpoint-explain-")));

function sandbox() {
  const home = tmp();
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.FORKPOINT_HOME = join(home, ".forkpoint");
}

function write(root, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/** The sample shop (React + Express + Prisma/Postgres + Stripe + Redis) in a git repo. */
function shop() {
  const root = tmp();
  cpSync(new URL("./fixtures/shop", import.meta.url), root, { recursive: true });
  const git = (...args) => spawnSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: root, encoding: "utf8" });
  git("init", "-q");
  git("add", "server/package.json");
  git("commit", "-qm", "server: express with prisma on postgres");
  git("add", ".");
  git("commit", "-qm", "checkout with stripe");
  return root;
}

const byId = (m, id) => m.nodes.find((n) => n.id === id);

function call(port, method, path, { headers = {}, body } = {}) {
  return new Promise((resolveRes, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers: { host: `localhost:${port}`, ...headers } }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolveRes({ status: res.statusCode, json: data.startsWith("{") ? JSON.parse(data) : data }));
    });
    req.on("error", reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

// ---------------------------------------------------------------------------
// The map your AI builds

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../dist/server.js";
import { aiMapSchema, checkMap } from "../dist/explain-map.js";

const AI_MAP = {
  summary: "A shop: a React checkout calls an Express API, which prices items, charges Stripe and stores orders.",
  groups: [{ id: "orders", label: "Order handling", note: "route, then services" }],
  nodes: [
    { id: "checkout", label: "Checkout page", lane: "client", kind: "ui", role: "Places the order", files: ["web/src/pages/Checkout.tsx"] },
    { id: "orders-route", label: "Orders route", lane: "server", kind: "route", group: "orders", role: "POST /api/orders", files: ["server/src/routes/orders.ts"],
      decision: { question: "Server framework", chosen: "Express", over: ["Fastify"], why: "familiar and small", source: "guess" } },
    { id: "create-order", label: "createOrder", lane: "server", kind: "logic", group: "orders", role: "Prices, charges, saves", files: ["server/src/services/orders.ts", "server/src/missing.ts"] },
    { id: "postgres", label: "PostgreSQL", lane: "data", kind: "db", role: "Keeps orders", files: ["server/prisma/schema.prisma"],
      decision: { question: "Database", chosen: "PostgreSQL", over: ["MongoDB"], why: "orders and stock need transactions", source: "docs", evidence: "README" } },
    { id: "stripe", label: "Stripe", lane: "outside", kind: "external", role: "Takes payment" },
  ],
  edges: [
    { from: "checkout", to: "orders-route" },
    { from: "orders-route", to: "create-order" },
    { from: "create-order", to: "postgres" },
    { from: "create-order", to: "stripe" },
    { from: "create-order", to: "nowhere" },
  ],
  hosting: { name: "Render" },
  flows: [
    { title: "Placing an order", trigger: "The user presses Place order", steps: [
      { node: "checkout", file: "web/src/pages/Checkout.tsx", line: 7, say: "The page posts the cart." },
      { node: "orders-route", file: "server/src/routes/orders.ts", symbol: "ordersRouter.post", say: "Express receives it." },
      { node: "create-order", file: "server/src/services/orders.ts", line: 999, symbol: "createOrder", say: "createOrder does the work." },
      { node: "stripe", file: "server/src/services/orders.ts", line: 7, say: "Stripe charges the card." },
      { node: "postgres", file: "server/src/nope.ts", line: 3, say: "Saved." },
    ] },
  ],
};

test("AI map: checked against the real files, code filled in by Forkpoint", () => {
  sandbox();
  const root = shop();
  const { map, warnings, errors } = checkMap(root, aiMapSchema.parse(AI_MAP));
  assert.deepEqual(map.nodes.find((n) => n.id === "create-order").files, ["server/src/services/orders.ts"], "missing files are dropped");
  assert.ok(warnings.some((w) => /missing\.ts/.test(w)));
  assert.equal(map.edges.length, 4, "edges to unknown nodes are dropped");
  const steps = map.flows[0].steps;
  assert.equal(steps.length, 4, "a step in a file that doesn't exist is dropped");
  assert.ok(errors.some((e) => /nope\.ts/.test(e)));
  assert.equal(steps[1].line, 10, "found by symbol");
  assert.equal(steps[2].line, 5, "an impossible line falls back to the symbol");

  const store = new Store(root);
  store.saveExplainMap({ version: 1, map, at: new Date().toISOString(), warnings });
  store.setExplainNote("postgres", "transactions across orders and stock");
  const m = explain(root, store);
  assert.equal(m.source, "ai");
  assert.equal(m.nodes.length, 6, "hosting becomes a part");
  assert.equal(m.groups[0].label, "Order handling");
  assert.equal(byId(m, "orders-route").group, "orders");
  assert.equal(byId(m, "orders-route").fork.source, "guess");
  assert.equal(byId(m, "postgres").fork.status, "confirmed");
  assert.equal(m.flows[0].trigger, "The user presses Place order");
  assert.match(m.flows[0].steps[3].code.lines.join("\n"), /stripe\.paymentIntents\.create/, "code comes from the file, not the AI");
});

test("AI map: a symlink inside the project that points outside it is never read", (t) => {
  sandbox();
  const root = shop();
  const outside = mkdtempSync(join(tmpdir(), "fp-secret-"));
  writeFileSync(join(outside, "secret.txt"), "TOKEN=hunter2\n");
  try {
    symlinkSync(join(outside, "secret.txt"), join(root, "notes.txt"));
  } catch {
    return t.skip("symlinks need extra rights here");
  }
  const input = aiMapSchema.parse({
    ...AI_MAP,
    flows: [{ title: "Leak", steps: [
      { node: "checkout", file: "web/src/pages/Checkout.tsx", line: 7, say: "The page posts the cart." },
      { node: "orders-route", file: "notes.txt", line: 1, say: "Read the notes." },
    ] }],
  });
  const { map, errors } = checkMap(root, input);
  assert.ok(!map.flows.some((f) => f.steps.some((st) => st.file === "notes.txt")), "the linked file is treated as missing");
  assert.ok(errors.some((e) => /notes\.txt/.test(e)));
});

test("forkpoint_explain: brief first, then the map; saved and drawn", async () => {
  sandbox();
  const root = shop();
  const server = createServer({ root });
  const client = new Client({ name: "test-ai", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (args) => (await client.callTool({ name: "forkpoint_explain", arguments: args })).content[0].text;
  try {
    const brief = await call({});
    assert.match(brief, /Call forkpoint_explain again with `map`/);
    assert.match(brief, /POST \/api\/orders {2}server\/src\/routes\/orders\.ts:10/, "the scan's routes give the AI a head start");
    assert.match(brief, /express \(server\/package\.json\)/);

    const bad = await client.callTool({ name: "forkpoint_explain", arguments: { map: { ...AI_MAP, nodes: [{ ...AI_MAP.nodes[0], lane: "cloud" }] } } });
    assert.ok(bad.isError, "the schema rejects a bad lane");

    const saved = await call({ map: AI_MAP });
    assert.match(saved, /OK saved: 5 parts, 1 flow\(s\), 4 steps/);
    assert.match(saved, /nope\.ts/, "problems are reported so the AI can fix them");
    assert.match(saved, /http:\/\/localhost:\d+\/explain\?project=/);
    const store = new Store(root);
    assert.equal(store.explainMap().by, "test-ai");
    assert.equal(explain(root, store).source, "ai");
  } finally {
    await client.close();
  }
});

test("a subfolder of a repo is explained on its own; decisions stay with the repo", async () => {
  sandbox();
  const root = shop();
  const whole = new Store(root);
  const server = new Store(join(root, "server"));
  assert.equal(server.project.id, whole.project.id, "one journal per repository");
  assert.equal(server.focus, "server");
  assert.equal(server.displayName, `${whole.project.name}/server`);
  assert.equal(new Store(whole.project, "../elsewhere").focus, "", "a focus outside the project is ignored");
  assert.equal(new Store(whole.project, "server/package.json").focus, "", "a focus must be a folder");

  const m = explain(server.focusDir, server);
  assert.ok(!m.facts.packages.includes("react"), "the React front end in web/ is not part of server/");
  assert.ok(m.facts.packages.includes("express"));
  assert.match(explainText(m), new RegExp(`${whole.project.name}/server has no map yet`));

  // Maps are saved per folder, so mapping server/ doesn't replace the whole project's map.
  const { map } = checkMap(server.focusDir, aiMapSchema.parse({ summary: "The API on its own", nodes: [{ id: "api", label: "API", lane: "server", kind: "route", role: "Routes", files: ["src/routes/orders.ts"] }], edges: [], flows: [] }));
  server.saveExplainMap({ version: 1, map, at: new Date().toISOString(), warnings: [] });
  assert.equal(server.explainMap().map.summary, "The API on its own");
  assert.equal(whole.explainMap(), undefined);
  assert.equal(Store.byId(whole.project.id, "server").explainMap().map.summary, "The API on its own");

  // The CLI accepts --root DIR and --root=DIR.
  const cli = (args) => spawnSync(process.execPath, [fileURLToPath(new URL("../dist/cli.js", import.meta.url)), ...args], { encoding: "utf8", env: process.env });
  for (const args of [["--root", join(root, "server")], [`--root=${join(root, "server")}`]]) {
    const out = cli(["explain", ...args, "--text"]);
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /The API on its own/);
  }

  // The page asks with ?project=…&focus=…
  const { url, server: http } = await startDashboard({ port: 0 });
  try {
    const res = await fetch(`${url}/api/explain?project=${whole.project.id}&focus=server`);
    assert.equal((await res.json()).summary, "The API on its own");
  } finally {
    http.close();
  }
});

test("explain: without your AI's map there is no guessed map, only plain facts", () => {
  sandbox();
  const root = shop();
  const m = explain(root, new Store(root));
  assert.equal(m.source, "none");
  assert.equal(m.nodes.length, 0, "Forkpoint does not guess parts or decisions");
  assert.equal(m.flows.length, 0);
  assert.ok(m.facts.files >= 10);
  for (const pkg of ["express", "react", "@prisma/client", "stripe"]) assert.ok(m.facts.packages.includes(pkg), pkg);
  assert.ok(m.facts.routes.some((r) => r.method === "POST" && r.path === "/api/orders" && r.file === "server/src/routes/orders.ts"), "the router's mount prefix is joined");
  const text = explainText(m);
  assert.match(text, /has no map yet/);
  assert.match(text, /Map this project with Forkpoint/);
  assert.match(text, /\d+ code files, \d+ packages and \d+ HTTP routes/);

  const empty = explain(write(tmp(), { "notes.txt": "hello" }));
  assert.equal(empty.source, "none");
  assert.deepEqual([empty.facts.files, empty.facts.packages.length, empty.facts.routes.length], [0, 0, 0], "nothing recognisable is not an error");
});

test("explain facts: routes in Next.js route handlers and FastAPI", () => {
  sandbox();
  const next = write(tmp(), {
    "package.json": JSON.stringify({ dependencies: { next: "15", react: "19" } }),
    "src/app/api/todos/route.ts": 'export async function POST(req: Request) {\n  return Response.json({});\n}\n',
  });
  assert.deepEqual(explain(next).facts.routes.map((r) => `${r.method} ${r.path}`), ["POST /api/todos"]);
  const py = write(tmp(), {
    "requirements.txt": "fastapi==0.115\n",
    "app/main.py": 'from fastapi import FastAPI\n\napp = FastAPI()\n\n@app.post("/items")\ndef create_item(name: str):\n    return name\n',
  });
  const p = explain(py).facts;
  assert.deepEqual(p.routes.map((r) => `${r.method} ${r.path} ${r.line}`), ["POST /items 6"], "points at the def, not the decorator");
  assert.ok(p.packages.includes("fastapi"));
});

function saveAiMap(root) {
  const store = new Store(root);
  const { map, warnings } = checkMap(root, aiMapSchema.parse(AI_MAP));
  store.saveExplainMap({ version: 1, map, at: new Date().toISOString(), warnings });
  return store;
}

test("explain: decisions recorded with Forkpoint and confirmed reasons replace the AI's inferred ones", () => {
  sandbox();
  const root = shop();
  const store = saveAiMap(root);
  const d = store.open({ title: "Which database?", category: "database", options: [{ name: "PostgreSQL", tradeoff: "a" }, { name: "MongoDB", tradeoff: "b" }, { name: "SQLite", tradeoff: "c" }], keywords: [] });
  store.resolve(d.id, { chosen: "PostgreSQL", reason: "orders and stock need transactions together", skipped: false });
  store.setExplainNote("orders-route", "I already knew Express");
  const m = explain(root, store);
  assert.equal(byId(m, "postgres").fork.status, "decided");
  assert.equal(byId(m, "postgres").fork.reason, "orders and stock need transactions together");
  assert.deepEqual(byId(m, "postgres").fork.alternatives, ["MongoDB", "SQLite"]);
  assert.equal(byId(m, "orders-route").fork.status, "confirmed");
  assert.equal(byId(m, "orders-route").fork.reason, "I already knew Express");
});

test("explain page and API: waits for the map, then saves reasons and rejects bad input", async () => {
  sandbox();
  const root = shop();
  const { url, server } = await startDashboard({ port: 0, explainRoot: root });
  const port = Number(new URL(url).port);
  const w = { "x-forkpoint": "1", "content-type": "application/json" };
  try {
    const page = await call(port, "GET", "/explain");
    assert.equal(page.status, 200);
    assert.match(page.json, /Paste this into the AI chat/);
    const before = await call(port, "GET", "/api/explain");
    assert.equal(before.json.source, "none");
    assert.equal(before.json.journal, new Store(root).project.id, "the page can subscribe to live updates");
    assert.ok(before.json.facts.routes.length > 0);

    saveAiMap(root);
    const model = await call(port, "GET", "/api/explain");
    assert.equal(model.json.source, "ai");
    assert.equal(model.json.flows[0].title, "Placing an order");

    assert.equal((await call(port, "POST", "/api/explain/note", { body: { node: "postgres", reason: "x" } })).status, 403, "writes need the custom header");
    assert.equal((await call(port, "POST", "/api/explain/note", { headers: w, body: { node: "../x", reason: "x" } })).status, 400);
    assert.equal((await call(port, "POST", "/api/explain/note", { headers: w, body: { node: "postgres", reason: "y".repeat(601) } })).status, 400);
    const saved = await call(port, "POST", "/api/explain/note", { headers: w, body: { node: "postgres", reason: "joins between orders and products" } });
    assert.equal(saved.json.postgres.reason, "joins between orders and products");
    const statusOf = async (path) => (await call(port, "GET", path)).json.nodes.find((n) => n.id === "postgres").fork.status;
    assert.equal(await statusOf("/api/explain"), "confirmed");
    assert.equal(await statusOf(`/api/explain?project=${new Store(root).project.id}`), "confirmed", "the same journal by id");
    await call(port, "POST", "/api/explain/note", { headers: w, body: { node: "postgres", reason: "" } });
    assert.equal(await statusOf("/api/explain"), "inferred", "an empty reason goes back to the AI's");
  } finally {
    server.close();
  }
});

test("explain page: told to refresh when your AI sends a map", async () => {
  sandbox();
  const root = shop();
  const store = new Store(root);
  store.remember();
  const { url, server } = await startDashboard({ port: 0 });
  const port = Number(new URL(url).port);
  try {
    const got = await new Promise((done, fail) => {
      const req = request({ host: "127.0.0.1", port, path: `/api/events?project=${store.project.id}`, headers: { host: `localhost:${port}` } }, (res) => {
        let data = "";
        res.on("data", (c) => {
          data += c;
          if (data.includes("event: change")) {
            req.destroy();
            done(true);
          }
        });
      });
      req.on("error", (e) => (e.code === "ECONNRESET" ? undefined : fail(e)));
      req.end();
      setTimeout(() => saveAiMap(root), 1200);
      setTimeout(() => {
        req.destroy();
        done(false);
      }, 6000);
    });
    assert.ok(got, "a saved map is a change the page hears about");
  } finally {
    server.close();
  }
});
