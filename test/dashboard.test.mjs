import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { request } from "node:http";
import { startDashboard } from "../dist/dashboard.js";
import { nextScenario } from "../dist/scenarios.js";
import { stats, practiceQuestions } from "../dist/insights.js";
import { Store } from "../dist/store.js";

function project() {
  const root = mkdtempSync(join(tmpdir(), "forkpoint-dash-"));
  spawnSync("node", [resolve("dist/cli.js"), "init", "--root", root, "--tools", "claude"]);
  const store = new Store(root);
  const opts = [
    { name: "JWT", pros: ["Stateless"], cons: ["Hard to revoke before expiry"] },
    { name: "Redis sessions", pros: ["Easy to revoke"], cons: ["Extra service"] },
  ];
  const a = store.open({ title: "Where do sessions live?", category: "auth", context: "Web login.", options: opts, keywords: [], aiRecommendation: "JWT" });
  store.resolve(a.id, { chosen: "JWT", reason: "no session storage needed for a stateless API", skipped: false });
  const b = store.open({ title: "Which database?", category: "database", context: "Orders.", options: opts, keywords: [], aiRecommendation: "Redis sessions" });
  store.resolve(b.id, { skipped: true });
  return store;
}

test("scenarios: built from the user's choice, skipped decisions included, one open at a time", () => {
  const store = project();
  const first = nextScenario(store);
  assert.equal(first.decisionId, 2, "skipped decisions come first: the user never reasoned about them");
  assert.match(first.story, /The AI chose \*\*Redis sessions\*\*/);
  assert.equal(nextScenario(store).id, first.id, "open scenario is reused, not duplicated");

  store.answerScenario(first.id, { answer: "Add a denylist", verdict: "partial", lesson: "Plan revocation early" });
  const second = nextScenario(store);
  assert.equal(second.decisionId, 1);
  assert.match(second.story, /You chose \*\*JWT\*\*/);
  assert.match(second.story, /Hard to revoke/);

  store.writeConfig({ ...store.config(), scenarioDelayHours: 48 });
  store.answerScenario(second.id, { answer: "x" });
  assert.ok("lockedUntil" in nextScenario(store));
});

test("stats and practice questions reflect the recorded reasons", () => {
  const store = project();
  const s = stats(store.all(), store.scenarios());
  assert.equal(s.strong, 1);
  assert.equal(s.gap, 1);
  assert.equal(s.defensibility, 50);
  const qs = practiceQuestions(store.get(1));
  assert.match(qs[1].question, /Why not Redis sessions\?/);
  assert.ok(qs[1].checklist.some((c) => c.includes("Extra service")));
});

function call(port, method, path, { headers = {}, body } = {}) {
  return new Promise((resolveRes, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers: { host: `localhost:${port}`, ...headers } }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolveRes({ status: res.statusCode, json: data.startsWith("{") ? JSON.parse(data) : data, headers: res.headers }));
    });
    req.on("error", reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

test("dashboard API: reads, writes, and blocks cross-site and rebinding requests", async () => {
  const store = project();
  const { url, server } = await startDashboard(store, 0);
  const port = Number(new URL(url).port);
  try {
    const page = await call(port, "GET", "/");
    assert.equal(page.status, 200);
    assert.match(page.headers["content-security-policy"], /default-src 'none'/);

    const state = await call(port, "GET", "/api/state");
    assert.equal(state.json.decisions.length, 2);
    assert.equal(state.json.decisions[0].strength, "strong");

    const w = { "x-forkpoint": "1", "content-type": "application/json" };
    assert.equal((await call(port, "POST", "/api/decisions/1/reason", { body: { reason: "x" } })).status, 403, "writes need the custom header");
    assert.equal((await call(port, "GET", "/api/state", { headers: { host: "evil.example:80" } })).status, 403, "foreign Host is rejected");

    const saved = await call(port, "POST", "/api/decisions/1/reason", { headers: w, body: { reason: "Refined reason in my own words" } });
    assert.equal(saved.json.reason, "Refined reason in my own words");
    assert.equal((await call(port, "POST", "/api/decisions/2/reason", { headers: w, body: { reason: "x" } })).status, 500, "skipped decisions have no reason to edit");

    const scen = await call(port, "POST", "/api/scenarios/next", { headers: w, body: {} });
    assert.equal(scen.json.status, "open");
    const ans = await call(port, "POST", `/api/scenarios/${scen.json.id}/answer`, { headers: w, body: { answer: "Revocation list" } });
    assert.equal(ans.json.status, "answered");

    const practice = await call(port, "GET", "/api/decisions/1/practice");
    assert.equal(practice.json.questions.length, 3);
  } finally {
    server.close();
  }
});
