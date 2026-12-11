import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Store } from "../dist/store.js";
import { readConfig, writeConfig } from "../dist/home.js";
import { readProfile, record, summarize, isStrong, topicState, STRONG_AT } from "../dist/profile.js";
import { versionOf, NewerFormatError } from "../dist/schema.js";

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "forkpoint-schema-")));
const DAY = 86_400_000;

/**
 * test/fixtures/home-0.6.0 is a real ~/.forkpoint written by Forkpoint 0.6.0 (profile format 1,
 * recaps as a bare list, activity without a version). Each test works on a fresh copy.
 */
function oldHome() {
  const home = join(tmp(), ".forkpoint");
  cpSync(resolve("test/fixtures/home-0.6.0"), home, { recursive: true });
  process.env.FORKPOINT_HOME = home;
  return home;
}
const PROJECT = "shop-af153911a7";
const read = (f) => readFileSync(f, "utf8");

test("a 0.6.0 home folder reads fully, and nothing is rewritten just by reading it", () => {
  const home = oldHome();
  const before = read(join(home, "profile.json"));

  assert.equal(readConfig().mode, "learn");
  assert.equal(readConfig().scenarioDelayHours, 2);
  const store = Store.byId(PROJECT);
  assert.equal(store.all().length, 2);
  assert.equal(store.all()[0].chosen, "PostgreSQL");
  assert.equal(store.scenarios().length, 1);
  assert.equal(store.recaps().length, 1);
  assert.equal(store.recaps()[0].summary, "Built checkout");
  assert.equal(store.lastCall().client, "Claude Code");

  const p = readProfile();
  assert.equal(p.version, 2);
  assert.deepEqual(
    p.topics.database.evidence.map((e) => [e.stage, e.outcome]),
    [[3, "good"], [1, "good"], [4, "good"]],
    "each old history line becomes evidence at its level",
  );
  assert.equal(p.topics.auth.evidence[0].outcome, "miss");
  assert.equal(p.history.length, 4, "history is kept");

  assert.equal(read(join(home, "profile.json")), before, "reading never writes");
  assert.ok(!existsSync(join(home, "backups")), "no backup until something is saved");
});

test("the first save upgrades each old file and keeps a copy of the original", () => {
  const home = oldHome();
  const dir = join(home, "projects", PROJECT);
  const oldProfile = read(join(home, "profile.json"));
  const oldRecaps = read(join(dir, "recaps.json"));
  const oldDecisions = read(join(dir, "decisions.json"));

  record("database", { kind: "check", result: "correct" });
  const store = Store.byId(PROJECT);
  store.addRecap({ summary: "Added payments", built: ["stripe webhook"], decisionIds: [1], review: "" });
  store.addCheck({ decisionId: 1, topic: "database", question: "Why a transaction?", result: "correct" });
  store.recordCall("forkpoint_decide", "cursor");
  writeConfig({ mode: "adaptive" });

  const backups = join(home, "backups", "format-upgrades");
  assert.equal(read(join(backups, "profile.v1.json")), oldProfile, "the old profile is kept byte for byte");
  assert.equal(read(join(backups, "projects", PROJECT, "recaps.v1.json")), oldRecaps);
  assert.ok(!existsSync(join(backups, "projects", PROJECT, "decisions.v2.json")), "a current file is not backed up");
  assert.ok(!existsSync(join(backups, "config.v2.json")));

  const profile = JSON.parse(read(join(home, "profile.json")));
  assert.equal(profile.version, 2);
  assert.equal(profile.topics.database.evidence.length, 4);
  assert.equal(typeof profile.topics.database.score, "number", "older Forkpoint versions can still read a score");
  const recaps = JSON.parse(read(join(dir, "recaps.json")));
  assert.equal(recaps.version, 2);
  assert.deepEqual(recaps.recaps.map((r) => r.summary), ["Built checkout", "Added payments"]);
  assert.equal(JSON.parse(read(join(dir, "activity.json"))).version, 1);
  assert.equal(JSON.parse(read(join(dir, "decisions.json"))).version, 2);
  assert.equal(JSON.parse(oldDecisions).decisions.length, store.all().length, "no decision lost");

  // A second save does not touch the backup.
  record("database", { kind: "check", result: "wrong" });
  assert.equal(read(join(backups, "profile.v1.json")), oldProfile);
});

test("a 0.2-format journal (no version) in the home folder is upgraded on save", () => {
  const home = oldHome();
  const dir = join(home, "projects", PROJECT);
  const v02 = {
    decisions: [
      { id: 1, slug: "db", title: "Which database?", category: "database", context: "", options: [{ name: "PostgreSQL", pros: ["relational"], cons: ["schema work"] }], keywords: [], status: "decided", chosen: "PostgreSQL", reason: "orders need joins and transactions, which a relational database does well", createdAt: "2026-01-01T00:00:00Z", decidedAt: "2026-01-01T00:00:00Z" },
    ],
  };
  writeFileSync(join(dir, "decisions.json"), JSON.stringify(v02));
  const store = Store.byId(PROJECT);
  assert.equal(store.all()[0].reasonQuality, "tradeoff");
  assert.equal(store.all()[0].by, "user");
  assert.deepEqual(store.checks(), []);
  store.addCheck({ decisionId: 1, topic: "database", question: "q", result: "correct" });
  assert.equal(JSON.parse(read(join(dir, "decisions.json"))).version, 2);
  assert.deepEqual(JSON.parse(read(join(home, "backups", "format-upgrades", "projects", PROJECT, "decisions.v1.json"))), v02);
});

test("a file from a newer Forkpoint is read but never overwritten", () => {
  const home = oldHome();
  const future = { version: 9, topics: { database: { score: 12, events: 5, updatedAt: "2027-01-01T00:00:00Z", evidence: [], somethingNew: true } }, history: [] };
  writeFileSync(join(home, "profile.json"), JSON.stringify(future));
  assert.equal(readProfile().topics.database.events, 5, "still readable");
  assert.throws(() => record("database", { kind: "check", result: "correct" }), (err) => err instanceof NewerFormatError && /newer Forkpoint/.test(err.message) && /Update Forkpoint/.test(err.message));
  assert.deepEqual(JSON.parse(read(join(home, "profile.json"))), future, "untouched");

  const dir = join(home, "projects", PROJECT);
  const journal = JSON.parse(read(join(dir, "decisions.json")));
  writeFileSync(join(dir, "decisions.json"), JSON.stringify({ ...journal, version: 3 }));
  assert.throws(() => Store.byId(PROJECT).addCheck({ topic: "x", question: "q", result: "correct" }), NewerFormatError);
});

test("an unreadable journal is copied aside before anything is saved over it", () => {
  const home = oldHome();
  const dir = join(home, "projects", PROJECT);
  writeFileSync(join(dir, "decisions.json"), "{ this is not json");
  const store = Store.byId(PROJECT);
  assert.deepEqual(store.all(), []);
  store.open({ title: "Which queue?", category: "infrastructure", options: [{ name: "SQS" }, { name: "RabbitMQ" }], keywords: [] });
  const backupDir = join(home, "backups", "format-upgrades", "projects", PROJECT);
  const copy = readdirSync(backupDir).find((f) => f.startsWith("decisions.unreadable-"));
  assert.equal(read(join(backupDir, copy)), "{ this is not json");
  assert.equal(store.all().length, 1);
});

test("versionOf: no version, bare lists and junk are format 1", () => {
  assert.equal(versionOf([1, 2]), 1);
  assert.equal(versionOf({}), 1);
  assert.equal(versionOf({ version: "2" }), 1);
  assert.equal(versionOf({ version: 3 }), 3);
  assert.equal(versionOf(null), 1);
});

// ---------------------------------------------------------------------------
// Skill scoring

function freshHome() {
  process.env.FORKPOINT_HOME = join(tmp(), ".forkpoint");
}
const daysAgo = (n) => new Date(Date.now() - n * DAY);

test("one good sitting is not 'strong': the old profile's strong database topic is now growing", () => {
  oldHome();
  const db = summarize(readProfile(), Date.parse("2026-12-11T12:00:00Z")).find((t) => t.topic === "database");
  assert.equal(db.level, "growing", "0.6.0 called this strong after three answers in one minute");
  assert.equal(db.stage, 4);
  assert.equal(db.stageName, "Predicts consequences");
  assert.match(db.next, /weigh the trade-offs again on another day/);
});

test("strong needs harder evidence on two days, and drops after a miss or with time", () => {
  freshHome();
  for (let i = 0; i < 6; i++) record("auth", { kind: "check", result: "correct" }, undefined, daysAgo(3));
  assert.equal(isStrong("auth"), false, "easy checks alone never make a topic strong");
  assert.equal(summarize().find((t) => t.topic === "auth").stageName, "Knows the basics");

  record("auth", { kind: "decided", quality: "tradeoff" }, undefined, daysAgo(2));
  assert.equal(isStrong("auth"), false, "level 3 on one day only");
  record("auth", { kind: "decided", quality: "tradeoff" }, undefined, daysAgo(1));
  assert.ok(readProfile().topics.auth.score >= STRONG_AT);
  assert.equal(isStrong("auth"), true);
  assert.match(summarize()[0].next, /asks you again if it fades or you miss one/);

  record("auth", { kind: "check", result: "wrong" });
  assert.equal(isStrong("auth"), false, "a miss means Forkpoint asks again");
  assert.match(summarize()[0].next, /last answer missed/);
  record("auth", { kind: "check", result: "correct" });
  assert.equal(isStrong("auth"), true, "and one right answer earns it back");

  const later = Date.now() + 150 * DAY;
  assert.equal(isStrong("auth", readProfile(), later), false, "five months without practice: it fades");
  const s = summarize(readProfile(), later)[0];
  assert.ok(s.fadingDays >= 150);
  assert.ok(s.score < 4);
});

test("points: harder levels earn more, partial answers earn half", () => {
  freshHome();
  assert.equal(record("db", { kind: "check", result: "correct" }), 1);
  assert.equal(record("db", { kind: "decided", quality: "vague" }), 2);
  assert.equal(record("db", { kind: "decided", quality: "tradeoff" }), 4);
  assert.equal(record("db", { kind: "scenario", verdict: "solid" }), 7);
  assert.equal(record("db", { kind: "scenario", verdict: "partial" }), 8.5);
  assert.equal(record("db", { kind: "decided", quality: "none" }), 9);
  assert.equal(record("db", { kind: "skipped" }), 8);
  assert.equal(record("db", { kind: "check", result: "skipped" }), 8, "a skipped check says nothing");
  assert.equal(topicState(readProfile().topics.db).hardDays, 1);
});
