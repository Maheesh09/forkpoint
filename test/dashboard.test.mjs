import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { request } from "node:http";
import { startDashboard } from "../dist/dashboard.js";
import { nextScenario } from "../dist/scenarios.js";
import { stats, practiceQuestions, dueForReview, reviewState } from "../dist/insights.js";
import { writeConfig } from "../dist/home.js";
import { Store } from "../dist/store.js";

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "forkpoint-dash-")));

function sandbox() {
  const home = tmp();
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.FORKPOINT_HOME = join(home, ".forkpoint");
  return home;
}

const OPTS = [
  { name: "JWT", tradeoff: "stateless, hard to revoke before expiry" },
  { name: "Redis sessions", tradeoff: "easy to revoke, an extra service" },
];

function project(root = tmp()) {
  const store = new Store(root);
  const a = store.open({ title: "Where do sessions live?", category: "auth", options: OPTS, keywords: [], aiRecommendation: "JWT" });
  store.resolve(a.id, { chosen: "JWT", reason: "no session storage needed for a stateless API, and revocation can wait", reasonQuality: "tradeoff", skipped: false });
  const b = store.open({ title: "Which database?", category: "database", options: OPTS, keywords: [], aiRecommendation: "Redis sessions" });
  store.resolve(b.id, { skipped: true });
  return store;
}

test("scenarios: built from the user's choice, skipped decisions first, one open at a time", () => {
  sandbox();
  const store = project();
  const first = nextScenario(store);
  assert.equal(first.decisionId, 2, "skipped decisions come first: the user never reasoned about them");
  assert.match(first.story, /The AI chose \*\*Redis sessions\*\*/);
  assert.equal(nextScenario(store).id, first.id, "open scenario is reused, not duplicated");

  store.answerScenario(first.id, { answer: "Add a denylist", verdict: "partial", lesson: "Plan revocation early" });
  const second = nextScenario(store);
  assert.equal(second.decisionId, 1);
  assert.match(second.story, /You chose \*\*JWT\*\*/);
  assert.match(second.story, /hard to revoke/);

  writeConfig({ scenarioDelayHours: 48 });
  store.answerScenario(second.id, { answer: "x" });
  assert.ok("lockedUntil" in nextScenario(store));
});

test("stats use reason quality and practice; spaced review brings weak decisions back after 1, 3, 7 days", () => {
  sandbox();
  const store = project();
  let s = stats(store.all(), store.scenarios(), store.checks());
  assert.equal(s.strong, 1);
  assert.equal(s.gap, 1);
  assert.equal(s.defensibility, 50);
  assert.equal(s.readiness, "early");

  // Five strong decisions, no practice: high score but not "ready" yet.
  for (let i = 0; i < 4; i++) {
    const d = store.open({ title: `Choice ${i}?`, category: "api-style", options: OPTS, keywords: [] });
    store.resolve(d.id, { chosen: "JWT", reason: "x", reasonQuality: "tradeoff", skipped: false });
  }
  s = stats(store.all(), store.scenarios(), store.checks());
  assert.equal(s.readiness, "practice", "a high score still needs some practice before it says ready");
  store.addReview(2, "correct");
  for (let i = 0; i < 2; i++) store.addCheck({ topic: "auth", question: "q", result: "correct" });
  s = stats(store.all(), store.scenarios(), store.checks());
  assert.ok(s.defensibility >= 75, String(s.defensibility));
  assert.equal(s.readiness, "ready");

  const day = 86_400_000;
  const fresh = project(tmp());
  const skipped = fresh.get(2);
  assert.equal(reviewState(fresh.get(1)), undefined, "a decision explained with a tradeoff needs no review");
  assert.equal(dueForReview(fresh.all()).length, 0);
  assert.equal(dueForReview(fresh.all(), Date.now() + day + 1000)[0].decisionId, 2);
  fresh.addReview(2, "correct");
  assert.equal(reviewState(fresh.get(2)).stage, 1);
  assert.ok(Date.parse(reviewState(fresh.get(2)).dueAt) > Date.now() + 2.9 * day);
  fresh.addReview(2, "wrong");
  assert.equal(reviewState(fresh.get(2)).stage, 0, "a wrong answer starts the cycle again");
  assert.ok(skipped);

  const qs = practiceQuestions(store.get(1));
  assert.match(qs[1].question, /Why not Redis sessions\?/);
  assert.ok(qs[1].checklist.some((c) => c.includes("an extra service")));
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

function firstEvent(port, path) {
  return new Promise((resolveEvent, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers: { host: `localhost:${port}` } }, (res) => {
      let data = "";
      res.on("data", (c) => {
        data += c;
        if (data.includes("event: change")) {
          req.destroy();
          resolveEvent(res.headers["content-type"]);
        }
      });
    });
    req.on("error", (e) => (e.code === "ECONNRESET" ? undefined : reject(e)));
    req.end();
  });
}

test("dashboard API: projects, profile, reviews, exports, code links, live events, and security checks", async () => {
  sandbox();
  const root = tmp();
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "auth.ts"), "export {}\n");
  const git = (...args) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q");
  git("-c", "user.name=T", "-c", "user.email=t@example.com", "add", ".");
  git("-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-qm", "Add JWT middleware");
  const store = project(root);
  store.linkFiles(1, ["src/auth.ts", "../outside.txt"]);
  const other = project(tmp());

  const { url, server } = await startDashboard({ port: 0, project: store.project.id });
  const port = Number(new URL(url).port);
  const w = { "x-forkpoint": "1", "content-type": "application/json" };
  const p = `project=${store.project.id}`;
  try {
    const page = await call(port, "GET", "/");
    assert.equal(page.status, 200);
    assert.match(page.headers["content-security-policy"], /default-src 'none'/);

    const projects = await call(port, "GET", "/api/projects");
    assert.equal(projects.json.projects.length, 2);
    assert.equal(projects.json.default, store.project.id);

    const state = await call(port, "GET", `/api/state?${p}`);
    assert.equal(state.json.decisions.length, 2);
    assert.equal(state.json.decisions[0].strength, "strong");
    assert.equal(state.json.stats.readiness, "early");
    assert.equal((await call(port, "GET", `/api/state?project=${other.project.id}`)).json.project.id, other.project.id, "project switcher");
    assert.equal((await call(port, "GET", "/api/state?project=..%2F..%2Fetc")).status, 404);

    const code = await call(port, "GET", `/api/decisions/1/code?${p}`);
    assert.equal(code.json.files[0].exists, true);
    assert.match(code.json.files[0].commits[0].subject, /Add JWT middleware/);
    assert.equal(code.json.files[1].exists, false, "paths outside the project are never read");

    assert.equal((await call(port, "POST", `/api/decisions/1/reason?${p}`, { body: { reason: "x" } })).status, 403, "writes need the custom header");
    assert.equal((await call(port, "GET", "/api/state", { headers: { host: "evil.example:80" } })).status, 403, "foreign Host is rejected");

    // Other websites (and other localhost ports) can't use the API, even for reads.
    const self = `http://localhost:${port}`;
    assert.equal((await call(port, "GET", `/api/state?${p}`, { headers: { origin: "https://evil.example" } })).status, 403, "foreign Origin is rejected");
    assert.equal((await call(port, "GET", `/api/state?${p}`, { headers: { origin: "http://localhost:3000" } })).status, 403, "another local port is another origin");
    assert.equal((await call(port, "POST", "/api/mode", { headers: { ...w, origin: "null" }, body: { mode: "quick" } })).status, 403, "sandboxed or file:// pages can't write");
    assert.equal((await call(port, "GET", `/api/decisions/1/code?${p}`, { headers: { "sec-fetch-site": "cross-site" } })).status, 403, "cross-site reads can't run git");
    assert.equal((await call(port, "GET", `/api/events?${p}`, { headers: { "sec-fetch-site": "same-site" } })).status, 403, "no event streams for other sites");
    assert.equal((await call(port, "GET", `/api/state?${p}`, { headers: { origin: self, "sec-fetch-site": "same-origin" } })).status, 200, "the dashboard's own page works");
    assert.equal((await call(port, "GET", "/", { headers: { "sec-fetch-site": "cross-site" } })).status, 200, "a link from anywhere can still open the page");
    assert.match(page.headers["content-security-policy"], /frame-ancestors 'self' vscode-webview: vscode-file:/, "only the editor may frame the page");
    assert.equal(state.headers["cross-origin-resource-policy"], "same-origin");

    const saved = await call(port, "POST", `/api/decisions/1/reason?${p}`, { headers: w, body: { reason: "Refined reason in my own words" } });
    assert.equal(saved.json.reason, "Refined reason in my own words");

    const reviewed = await call(port, "POST", `/api/decisions/2/review?${p}`, { headers: w, body: { result: "correct" } });
    assert.equal(reviewed.json.review.stage, 1);
    const profile = await call(port, "GET", "/api/profile");
    const db = profile.json.topics.find((t) => t.topic === "database");
    assert.equal(db.score, 1, "a practice answer is level 1: one point");
    assert.equal(db.stageName, "Knows the basics");
    assert.match(db.next, /weighs the trade-offs/);

    const mode = await call(port, "POST", "/api/mode", { headers: w, body: { mode: "learn" } });
    assert.equal(mode.json.mode, "learn");
    assert.equal((await call(port, "POST", "/api/mode", { headers: w, body: { mode: "chaos" } })).status, 400);

    const viva = await call(port, "GET", `/api/export?kind=viva&${p}`);
    assert.equal(viva.json.filename, "VIVA-PACK.md");
    assert.match(viva.json.markdown, /Why not Redis sessions\?/);

    const scen = await call(port, "POST", `/api/scenarios/next?${p}`, { headers: w, body: {} });
    assert.equal(scen.json.status, "open");
    const ans = await call(port, "POST", `/api/scenarios/${scen.json.id}/answer?${p}`, { headers: w, body: { answer: "Revocation list" } });
    assert.equal(ans.json.status, "answered");

    const practice = await call(port, "GET", `/api/decisions/1/practice?${p}`);
    assert.equal(practice.json.questions.length, 3);

    // Live updates: a change in the journal reaches open pages without polling.
    const event = firstEvent(port, `/api/events?${p}`);
    await new Promise((r) => setTimeout(r, 300));
    store.addCheck({ topic: "auth", question: "q", result: "partial" });
    assert.equal(await event, "text/event-stream");
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});
