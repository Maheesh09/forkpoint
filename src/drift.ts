import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { isManifest, parseDependencies } from "./deps.js";
import { withFileLock } from "./home.js";
import { asArray, asRecord, readVersioned, Schema, writeVersioned } from "./schema.js";
import { Decision, ReasonQuality, Store } from "./store.js";

/**
 * Drift: the code no longer matches a recorded decision. The decision says PostgreSQL and a MongoDB driver
 * appears, or the package that implements the choice is removed. Forkpoint flags it once and asks the
 * developer whether the change was on purpose. "Yes" records a new decision that replaces the old one;
 * "no" keeps the decision and stops flagging that change.
 *
 * Only dependency manifests are compared (the same files the editor extension watches): they are cheap to
 * read, and a dependency is where most design decisions become visible in the code.
 */

interface Tech {
  name: string;
  /** Techs in the same family replace each other: a project normally uses one. */
  family?: string;
  /** Words that name this tech in an option, e.g. "postgres" in "PostgreSQL with Prisma". */
  words: string[];
  /** Package, module and container image names, lower case. */
  packages: string[];
}

const TECHS: Tech[] = [
  // Databases. Redis and Memcached are caches, so adding one next to Postgres is not drift.
  { name: "PostgreSQL", family: "database", words: ["postgres", "postgresql", "psql", "pg", "neon"], packages: ["pg", "postgres", "pg-promise", "@neondatabase/serverless", "@vercel/postgres", "psycopg", "psycopg2", "psycopg2-binary", "asyncpg", "npgsql", "npgsql.entityframeworkcore.postgresql", "pgx", "pq", "tokio-postgres", "postgis"] },
  { name: "MySQL", family: "database", words: ["mysql", "mariadb"], packages: ["mysql", "mysql2", "pymysql", "mysqlclient", "mysql-connector-python", "aiomysql", "mariadb", "pomelo.entityframeworkcore.mysql", "mysql.data"] },
  { name: "MongoDB", family: "database", words: ["mongo", "mongodb"], packages: ["mongodb", "mongoose", "pymongo", "motor", "mongo", "mongodb.driver", "mongo-driver", "mongoengine", "beanie", "@typegoose/typegoose"] },
  { name: "SQLite", family: "database", words: ["sqlite"], packages: ["sqlite3", "better-sqlite3", "sqlite", "aiosqlite", "@libsql/client", "microsoft.entityframeworkcore.sqlite", "go-sqlite3", "rusqlite"] },
  { name: "DynamoDB", family: "database", words: ["dynamodb", "dynamo"], packages: ["@aws-sdk/client-dynamodb", "@aws-sdk/lib-dynamodb", "dynamoose", "pynamodb"] },
  { name: "Firestore", family: "database", words: ["firestore", "firebase"], packages: ["firebase", "firebase-admin", "@google-cloud/firestore"] },
  { name: "Redis", family: "cache", words: ["redis", "valkey"], packages: ["redis", "ioredis", "@upstash/redis", "stackexchange.redis", "go-redis", "valkey"] },
  { name: "Memcached", family: "cache", words: ["memcached", "memcache"], packages: ["memcached", "memjs", "pymemcache"] },
  // ORMs and query builders
  { name: "Prisma", family: "orm", words: ["prisma"], packages: ["prisma", "@prisma/client"] },
  { name: "Drizzle", family: "orm", words: ["drizzle"], packages: ["drizzle-orm"] },
  { name: "TypeORM", family: "orm", words: ["typeorm"], packages: ["typeorm"] },
  { name: "Sequelize", family: "orm", words: ["sequelize"], packages: ["sequelize"] },
  { name: "Knex", family: "orm", words: ["knex"], packages: ["knex"] },
  { name: "MikroORM", family: "orm", words: ["mikroorm", "mikro-orm"], packages: ["@mikro-orm/core"] },
  { name: "SQLAlchemy", family: "orm-py", words: ["sqlalchemy"], packages: ["sqlalchemy", "sqlmodel"] },
  { name: "Tortoise ORM", family: "orm-py", words: ["tortoise"], packages: ["tortoise-orm"] },
  { name: "Peewee", family: "orm-py", words: ["peewee"], packages: ["peewee"] },
  // Servers
  { name: "Express", family: "node-server", words: ["express"], packages: ["express"] },
  { name: "Fastify", family: "node-server", words: ["fastify"], packages: ["fastify"] },
  { name: "Koa", family: "node-server", words: ["koa"], packages: ["koa"] },
  { name: "Hapi", family: "node-server", words: ["hapi"], packages: ["@hapi/hapi"] },
  { name: "NestJS", family: "node-server", words: ["nest", "nestjs"], packages: ["@nestjs/core"] },
  { name: "Hono", family: "node-server", words: ["hono"], packages: ["hono"] },
  { name: "Django", family: "python-web", words: ["django"], packages: ["django"] },
  { name: "Flask", family: "python-web", words: ["flask"], packages: ["flask"] },
  { name: "FastAPI", family: "python-web", words: ["fastapi"], packages: ["fastapi"] },
  // Live updates and messaging
  { name: "Socket.IO", family: "realtime", words: ["socket.io", "socketio"], packages: ["socket.io", "socket.io-client", "python-socketio", "flask-socketio"] },
  { name: "WebSockets (ws)", family: "realtime", words: ["websocket", "websockets", "ws"], packages: ["ws", "websockets", "isomorphic-ws"] },
  { name: "Pusher", family: "realtime", words: ["pusher"], packages: ["pusher", "pusher-js"] },
  { name: "Ably", family: "realtime", words: ["ably"], packages: ["ably"] },
  { name: "BullMQ", family: "queue", words: ["bullmq", "bull"], packages: ["bullmq", "bull"] },
  { name: "RabbitMQ", family: "queue", words: ["rabbitmq", "amqp"], packages: ["amqplib", "pika", "aio-pika", "rabbitmq"] },
  { name: "Kafka", family: "queue", words: ["kafka"], packages: ["kafkajs", "kafka-python", "confluent-kafka", "kafka"] },
  { name: "Celery", family: "queue-py", words: ["celery"], packages: ["celery"] },
  // Front end
  { name: "Redux", family: "state", words: ["redux"], packages: ["redux", "@reduxjs/toolkit", "react-redux"] },
  { name: "Zustand", family: "state", words: ["zustand"], packages: ["zustand"] },
  { name: "MobX", family: "state", words: ["mobx"], packages: ["mobx", "mobx-react-lite"] },
  { name: "Jotai", family: "state", words: ["jotai"], packages: ["jotai"] },
  { name: "Recoil", family: "state", words: ["recoil"], packages: ["recoil"] },
  { name: "Tailwind CSS", family: "css", words: ["tailwind"], packages: ["tailwindcss"] },
  { name: "styled-components", family: "css", words: ["styled-components", "styled components"], packages: ["styled-components"] },
  { name: "Emotion", family: "css", words: ["emotion"], packages: ["@emotion/react", "@emotion/styled"] },
  // Tests
  { name: "Jest", family: "test-js", words: ["jest"], packages: ["jest"] },
  { name: "Vitest", family: "test-js", words: ["vitest"], packages: ["vitest"] },
  { name: "Mocha", family: "test-js", words: ["mocha"], packages: ["mocha"] },
  // Auth: no family, they are often combined. Only an option the user turned down counts as drift.
  { name: "JWT", words: ["jwt", "json web token", "json web tokens"], packages: ["jsonwebtoken", "jose", "pyjwt", "python-jose", "@nestjs/jwt"] },
  { name: "Server sessions", words: ["session", "sessions"], packages: ["express-session", "cookie-session", "iron-session", "@fastify/session"] },
  { name: "Passport", words: ["passport"], packages: ["passport"] },
  { name: "Auth.js", words: ["next-auth", "nextauth", "auth.js"], packages: ["next-auth", "@auth/core"] },
  { name: "Clerk", words: ["clerk"], packages: ["@clerk/nextjs", "@clerk/clerk-sdk-node", "@clerk/express", "@clerk/clerk-react"] },
  { name: "Auth0", words: ["auth0"], packages: ["auth0", "@auth0/nextjs-auth0", "@auth0/auth0-react"] },
  { name: "HTTP client (axios)", words: ["axios"], packages: ["axios"] },
  { name: "Zod", words: ["zod"], packages: ["zod"] },
  { name: "Yup", words: ["yup"], packages: ["yup"] },
  { name: "Joi", words: ["joi"], packages: ["joi"] },
];

const WALK_SKIP = new Set(["node_modules", ".git", "dist", "build", "out", "bin", "obj", "target", ".venv", "venv", "vendor", "coverage", "__pycache__"]);

/** Every dependency named in the project's manifests, lower case, with the first manifest that names it. */
export function projectDependencies(root: string, maxDepth = 5, maxEntries = 5000): Map<string, string> {
  const found = new Map<string, string>();
  let seen = 0;
  const walk = (dir: string, depth: number) => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (++seen > maxEntries) return;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < maxDepth && !WALK_SKIP.has(e.name) && !e.name.startsWith(".")) walk(full, depth + 1);
      } else if (e.isFile() && isManifest(e.name)) {
        let content: string;
        try {
          if (statSync(full).size > 1_000_000) continue;
          content = readFileSync(full, "utf8");
        } catch {
          continue;
        }
        const rel = relative(root, full).split("\\").join("/");
        for (const name of parseManifest(e.name, content)) if (!found.has(name)) found.set(name, rel);
      }
    }
  };
  walk(root, 0);
  return found;
}

function parseManifest(file: string, content: string): string[] {
  return parseDependencies(file, content).map((n) => n.toLowerCase());
}

function techsNamedIn(text: string): Tech[] {
  const t = ` ${text.toLowerCase().replace(/[()\[\],;:/+]/g, " ")} `;
  return TECHS.filter((tech) => tech.words.some((w) => t.includes(` ${w} `) || t.includes(` ${w}.`) || t.includes(` ${w}-`)));
}

/** "Next.js" → "next", "Socket.IO" → "socket.io": an option name that may itself be a package name. */
function asPackage(name: string): string | undefined {
  const n = name.trim().toLowerCase().replace(/\.js$/, "");
  return /^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(n) && n.length >= 2 ? n : undefined;
}

function choiceOf(d: Decision): string | undefined {
  return d.status === "skipped" ? d.aiRecommendation : d.chosen;
}

/** The packages that implement a decision's choice, and the ones that would go against it. */
export function decisionPackages(d: Decision): { chosen: Set<string>; against: Map<string, string> } {
  const choice = choiceOf(d) ?? "";
  const chosenTechs = techsNamedIn(choice);
  const chosen = new Set<string>(chosenTechs.flatMap((t) => t.packages));
  const own = asPackage(choice);
  if (own) chosen.add(own);
  const rejectedOptions = d.options.filter((o) => o.name.trim().toLowerCase() !== choice.trim().toLowerCase());
  const against = new Map<string, string>(); // package → the tech it stands for
  for (const o of rejectedOptions) {
    const techs = techsNamedIn(o.name).filter((t) => !chosenTechs.includes(t));
    for (const t of techs) for (const p of t.packages) against.set(p, t.name);
    const p = asPackage(o.name);
    if (p && !chosen.has(p) && !techs.length) against.set(p, o.name);
  }
  // Keywords are package names the AI linked to the decision; a keyword that names a turned-down option is not ours.
  for (const k of d.keywords) {
    const p = k.trim().toLowerCase();
    if (p && !against.has(p)) chosen.add(p);
  }
  const families = new Set(chosenTechs.map((t) => t.family).filter(Boolean));
  for (const t of TECHS) {
    if (!t.family || !families.has(t.family) || chosenTechs.includes(t)) continue;
    for (const p of t.packages) if (!against.has(p)) against.set(p, t.name);
  }
  for (const p of chosen) against.delete(p);
  return { chosen, against };
}

/** Packages about to be installed that go against a decision on record (for the strict Claude Code hook). */
export function conflicts(store: Store, packages: string[]): { decision: Decision; name: string; tech: string }[] {
  const out: { decision: Decision; name: string; tech: string }[] = [];
  const active = store.all().filter((d) => d.status !== "pending" && !d.supersededBy && choiceOf(d));
  for (const name of packages.map((p) => p.toLowerCase())) {
    for (const d of active) {
      const tech = decisionPackages(d).against.get(name);
      if (tech) {
        out.push({ decision: d, name, tech });
        break;
      }
    }
  }
  return out;
}

export interface Drift {
  decisionId: number;
  title: string;
  /** What the decision says, e.g. "PostgreSQL". */
  chosen: string;
  /** Packages that go against the decision and are in the project now. */
  added: { name: string; file: string; tech: string }[];
  /** Packages that implemented the decision and are gone. */
  removed: string[];
  /** A guess at what the project uses now, e.g. "MongoDB". */
  now?: string;
  /** One plain sentence. */
  summary: string;
}

interface DriftState {
  /** Packages seen implementing each decision, so their removal can be noticed. */
  seen: Record<string, string[]>;
  /** Changes the user said were not on purpose ("keep the decision"), so they are not asked about again. */
  dismissed: string[];
  /** Packages already present when a decision replaced an older one (the move is in progress). */
  known: Record<string, string[]>;
}

function stateFile(store: Store): string {
  return join(store.dir, "drift.json");
}

/** drift.json formats. 1: { seen, dismissed, known }; a missing version is the same format. */
export const DRIFT_SCHEMA: Schema<DriftState> = {
  name: "drift state",
  current: 1,
  migrations: {},
  normalize: (d) => {
    const s = asRecord<unknown>(d);
    return { ...s, seen: asRecord<string[]>(s.seen), dismissed: asArray<string>(s.dismissed), known: asRecord<string[]>(s.known) };
  },
};

function readState(store: Store): DriftState {
  return readVersioned(stateFile(store), DRIFT_SCHEMA) ?? { seen: {}, dismissed: [], known: {} };
}

function driftKey(d: Pick<Drift, "decisionId" | "added" | "removed">): string {
  return `${d.decisionId}:+${d.added.map((a) => a.name).sort().join(",")}:-${[...d.removed].sort().join(",")}`;
}

function listNames(names: string[]): string {
  const q = names.map((n) => `"${n}"`);
  return q.length <= 1 ? q.join("") : `${q.slice(0, -1).join(", ")} and ${q.at(-1)}`;
}

/**
 * Compare the project's dependencies with its decisions. Remembers which packages implement each decision
 * (written only when that changes), and returns every drift the user has not answered yet.
 */
export function findDrift(store: Store, deps: Map<string, string> = projectDependencies(store.root)): Drift[] {
  if (!store.exists()) return [];
  const decisions = store.all().filter((d) => d.status !== "pending" && !d.supersededBy && choiceOf(d));
  const state = readState(store);
  const seenNow: Record<string, string[]> = {};
  const out: Drift[] = [];
  for (const d of decisions) {
    const { chosen, against } = decisionPackages(d);
    const present = [...chosen].filter((p) => deps.has(p)).sort();
    const before = state.seen[d.id] ?? [];
    seenNow[d.id] = present.length ? present : before;
    const known = new Set(state.known[d.id] ?? []);
    const added = [...against.entries()]
      .filter(([p]) => deps.has(p) && !known.has(p))
      .map(([name, tech]) => ({ name, tech, file: deps.get(name)! }));
    const removed = before.length && !present.length ? before : [];
    if (!added.length && !removed.length) continue;
    const drift: Drift = { decisionId: d.id, title: d.title, chosen: choiceOf(d)!, added, removed, summary: "" };
    if (state.dismissed.includes(driftKey(drift))) continue;
    drift.now = added[0]?.tech;
    const parts = [
      added.length ? `${listNames(added.map((a) => a.name))} ${added.length === 1 ? "was" : "were"} added (${[...new Set(added.map((a) => a.file))].join(", ")})` : "",
      removed.length ? `${listNames(removed)} ${removed.length === 1 ? "was" : "were"} removed` : "",
    ].filter(Boolean);
    drift.summary = `#${d.id} says ${drift.chosen}, but ${parts.join(" and ")}.`;
    out.push(drift);
  }
  if (JSON.stringify(seenNow) !== JSON.stringify(state.seen)) {
    try {
      withFileLock(stateFile(store), () => writeVersioned(stateFile(store), DRIFT_SCHEMA, { ...readState(store), seen: seenNow }));
    } catch {
      // Drift tracking is a hint; never fail a tool call or a page over it.
    }
  }
  return out;
}

export type DriftAnswer =
  | { intentional: true; now: string; reason?: string; reasonQuality?: ReasonQuality; source?: Decision["source"] }
  | { intentional: false };

/**
 * Record the user's answer to a drift. On purpose: a new decision replaces the old one. Not on purpose:
 * the decision stays, and this exact change is not flagged again.
 */
export function answerDrift(store: Store, decisionId: number, answer: DriftAnswer, deps: Map<string, string> = projectDependencies(store.root)): { kept: Decision } | { old: Decision; next: Decision } {
  const drift = findDrift(store, deps).find((x) => x.decisionId === decisionId);
  const d = store.get(decisionId);
  if (!d) throw new Error(`No decision with id ${decisionId}`);
  if (!answer.intentional) {
    if (drift) {
      withFileLock(stateFile(store), () => {
        const s = readState(store);
        writeVersioned(stateFile(store), DRIFT_SCHEMA, { ...s, dismissed: [...new Set([...s.dismissed, driftKey(drift)])].slice(-200) });
      });
    }
    return { kept: d };
  }
  const result = store.supersede(decisionId, {
    chosen: answer.now,
    reason: answer.reason,
    reasonQuality: answer.reasonQuality,
    keywords: drift?.added.map((a) => a.name) ?? [],
    source: answer.source,
  });
  // Packages of the old choice that are still installed are a move in progress, not new drift.
  const { against } = decisionPackages(result.next);
  const still = [...against.keys()].filter((p) => deps.has(p));
  withFileLock(stateFile(store), () => {
    const s = readState(store);
    writeVersioned(stateFile(store), DRIFT_SCHEMA, { ...s, known: { ...s.known, [result.next.id]: still } });
  });
  return result;
}

/** Lines for an MCP tool reply, telling the AI to ask the user. Empty when nothing drifted. */
export function driftNote(drifts: Drift[]): string {
  if (!drifts.length) return "";
  return [
    "Drift: the code no longer matches a decision. Ask the user if this was on purpose, then record it with forkpoint_decide drift (intentional: true with now and reason, or false to keep the decision and undo the change):",
    ...drifts.slice(0, 3).map((x) => `- ${x.summary}${x.now ? ` Looks like ${x.now} now.` : ""}`),
  ].join("\n");
}
