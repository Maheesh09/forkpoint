import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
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

test("explain: map of parts, each with the decision behind it", () => {
  sandbox();
  const m = explain(shop());
  assert.deepEqual(
    m.nodes.map((n) => n.id),
    ["ui", "state", "api", "auth", "logic", "orm", "db", "cache", "payments", "hosting"],
  );
  assert.equal(byId(m, "ui").fork.chosen, "React");
  assert.equal(byId(m, "api").fork.chosen, "Express");
  assert.equal(byId(m, "db").fork.chosen, "PostgreSQL", "read from the Prisma schema");
  assert.equal(byId(m, "db").fork.evidence[0].where, "server/prisma/schema.prisma");
  assert.equal(byId(m, "orm").fork.status, "inferred");
  assert.deepEqual(byId(m, "orm").fork.alternatives, ["Drizzle", "raw SQL"]);
  assert.match(byId(m, "api").fork.evidence[0].commit.subject, /express with prisma/, "git says when the choice came in");
  assert.equal(byId(m, "hosting").fork.chosen, "Render");
  assert.ok(byId(m, "ui").tech.includes("Tailwind"));
  assert.ok(m.edges.some((e) => e.from === "orm" && e.to === "db"));
  assert.match(m.summary, /React front end talking to an Express server .* PostgreSQL through Prisma/);
});

test("explain: traces one real request from the page to the database and back", () => {
  sandbox();
  const m = explain(shop());
  const flow = m.flows[0];
  assert.equal(flow.title, "POST /api/orders", "the router's mount prefix is joined, and the richest flow comes first");
  const path = flow.steps.map((s) => s.node);
  assert.deepEqual(path, ["ui", "state", "api", "auth", "logic", "logic", "cache", "orm", "db", "payments", "orm", "db", "api", "ui"]);
  const first = flow.steps[0];
  assert.equal(first.file, "web/src/pages/Checkout.tsx");
  assert.match(first.code.lines.join("\n"), /fetch\("\/api\/orders"/);
  const write = flow.steps[10];
  assert.equal(write.file, "server/src/services/orders.ts");
  assert.match(write.say, /writes to the order table/);
  assert.ok(m.flows.some((f) => f.title === "GET /api/products"));
  assert.ok(!m.flows.some((f) => f.path === "/health"), "health checks are not worth playing");
  assert.match(explainText(m), /1\. `Checkout` sends POST \/api\/orders\./);
});

test("explain: Next.js route handlers and FastAPI", () => {
  sandbox();
  const next = write(tmp(), {
    "package.json": JSON.stringify({ dependencies: { next: "15", react: "19", "@prisma/client": "6", "next-auth": "5" }, devDependencies: { prisma: "6" } }),
    "prisma/schema.prisma": 'datasource db {\n  provider = "sqlite"\n  url = "file:dev.db"\n}\n',
    "vercel.json": "{}",
    "src/lib/db.ts": 'import { PrismaClient } from "@prisma/client";\nexport const prisma = new PrismaClient();\n',
    "src/app/api/todos/route.ts":
      'import { prisma } from "@/lib/db";\nimport { NextResponse } from "next/server";\n\nexport async function POST(req: Request) {\n  const body = await req.json();\n  const todo = await prisma.todo.create({ data: body });\n  return NextResponse.json(todo);\n}\n',
    "src/app/page.tsx":
      '"use client";\nexport default function Home() {\n  const add = () => fetch("/api/todos", { method: "POST", body: "{}" });\n  return <button onClick={add}>Add</button>;\n}\n',
  });
  const m = explain(next);
  assert.equal(byId(m, "api").label, "Next.js route handlers");
  assert.equal(byId(m, "db").fork.chosen, "SQLite");
  assert.equal(byId(m, "auth").fork.chosen, "Auth.js");
  assert.equal(byId(m, "hosting").fork.chosen, "Vercel");
  assert.equal(m.flows[0].title, "POST /api/todos");
  assert.deepEqual(m.flows[0].steps.map((s) => s.node), ["ui", "api", "orm", "db", "api", "ui"]);

  const py = write(tmp(), {
    "requirements.txt": "fastapi==0.115\nsqlalchemy>=2\npsycopg2-binary\n",
    "app/main.py":
      'from fastapi import FastAPI\nfrom app.db import session\n\napp = FastAPI()\n\n@app.post("/items")\ndef create_item(name: str):\n    item = Item(name=name)\n    session.add(item)\n    session.commit()\n    return item\n',
    "app/db.py": "session = None\n",
  });
  const p = explain(py);
  assert.equal(byId(p, "api").fork.chosen, "FastAPI");
  assert.equal(byId(p, "db").fork.chosen, "PostgreSQL");
  assert.equal(p.flows[0].title, "POST /items");
  assert.deepEqual(p.flows[0].steps.map((s) => s.node).slice(0, 3), ["api", "orm", "db"]);
});

test("explain: a project with nothing recognisable gives an empty map, not an error", () => {
  sandbox();
  const m = explain(write(tmp(), { "notes.txt": "hello" }));
  assert.equal(m.nodes.length, 0);
  assert.equal(m.flows.length, 0);
});

test("explain: confirmed reasons and decisions recorded with Forkpoint replace the guesses", () => {
  sandbox();
  const root = shop();
  const store = new Store(root);
  const d = store.open({ title: "Which database?", category: "database", options: [{ name: "PostgreSQL", tradeoff: "a" }, { name: "MongoDB", tradeoff: "b" }], keywords: [] });
  store.resolve(d.id, { chosen: "PostgreSQL", reason: "orders and stock need transactions", skipped: false });
  store.setExplainNote("orm", "I wanted typed queries");
  const m = explain(root, store);
  assert.equal(byId(m, "db").fork.status, "decided");
  assert.equal(byId(m, "db").fork.reason, "orders and stock need transactions");
  assert.deepEqual(byId(m, "db").fork.alternatives, ["MongoDB"]);
  assert.equal(byId(m, "orm").fork.status, "confirmed");
  assert.equal(byId(m, "orm").fork.reason, "I wanted typed queries");
  assert.equal(byId(m, "api").fork.status, "inferred");
});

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

test("explain page and API: serves the walkthrough, saves reasons, rejects bad input", async () => {
  sandbox();
  const root = shop();
  const { url, server } = await startDashboard({ port: 0, explainRoot: root });
  const port = Number(new URL(url).port);
  const w = { "x-forkpoint": "1", "content-type": "application/json" };
  try {
    const page = await call(port, "GET", "/explain");
    assert.equal(page.status, 200);
    assert.match(page.json, /How it works/);
    const model = await call(port, "GET", "/api/explain");
    assert.equal(model.json.flows[0].title, "POST /api/orders");

    assert.equal((await call(port, "POST", "/api/explain/note", { body: { node: "db", reason: "x" } })).status, 403, "writes need the custom header");
    assert.equal((await call(port, "POST", "/api/explain/note", { headers: w, body: { node: "../x", reason: "x" } })).status, 400);
    assert.equal((await call(port, "POST", "/api/explain/note", { headers: w, body: { node: "db", reason: "y".repeat(601) } })).status, 400);
    const saved = await call(port, "POST", "/api/explain/note", { headers: w, body: { node: "db", reason: "joins between orders and products" } });
    assert.equal(saved.json.db.reason, "joins between orders and products");
    const after = await call(port, "GET", "/api/explain");
    assert.equal(after.json.nodes.find((n) => n.id === "db").fork.status, "confirmed");
    // Saved per project, so the project shows up by id too.
    const id = new Store(root).project.id;
    assert.equal((await call(port, "GET", `/api/explain?project=${id}`)).json.nodes.find((n) => n.id === "db").fork.status, "confirmed");
    await call(port, "POST", "/api/explain/note", { headers: w, body: { node: "db", reason: "" } });
    assert.equal((await call(port, "GET", "/api/explain")).json.nodes.find((n) => n.id === "db").fork.status, "inferred", "an empty reason goes back to the guess");
  } finally {
    server.close();
  }
});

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
  assert.ok(!m.nodes.some((n) => n.lane === "client"), "the React front end in web/ is not part of server/");
  assert.ok(m.nodes.some((n) => n.id === "api"));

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
