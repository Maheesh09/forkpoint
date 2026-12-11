import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { fromAiMap } from "./explain-map.js";
import { findGitRoot } from "./home.js";
import { Store } from "./store.js";

/**
 * `forkpoint explain`: read an existing project and rebuild the story of how it works.
 *
 *  1. The map: the parts of the system in four layers (client, server, data, outside), each
 *     part labelled with the decision behind it, as an inferred fork: what was chosen, what
 *     it was chosen over, and the most common reason. Inferred until the user confirms it.
 *  2. The flow: one real request traced through the code, file by file and line by line,
 *     so the user can "play" it and say it out loud in an interview.
 *
 * Everything is static analysis plus git history: no code is run and nothing leaves the machine.
 */

export type Lane = "client" | "server" | "data" | "outside";
export const LANES: Lane[] = ["client", "server", "data", "outside"];

export interface Evidence {
  /** Where the choice shows, e.g. "package.json: pg". */
  where: string;
  /** The commit that brought it in, when git knows. */
  commit?: { hash: string; date: string; subject: string };
}

export interface InferredFork {
  /** The question, e.g. "Database". */
  question: string;
  chosen: string;
  alternatives: string[];
  /** The usual reason for this choice (inferred) or the user's own words (confirmed / decided). */
  reason: string;
  /** inferred: guessed from the code. confirmed: the user confirmed or rewrote it. decided: recorded by Forkpoint at the time. */
  status: "inferred" | "confirmed" | "decided";
  /** Where an inferred reason came from: the code, the project's docs, a commit message, or a usual reason (guess). */
  source?: "code" | "docs" | "commit" | "guess";
  evidence: Evidence[];
  decisionId?: number;
}

export interface MapNode {
  id: string;
  lane: Lane;
  label: string;
  /** One plain line: what this part does. */
  role: string;
  kind: string;
  tech: string[];
  files: string[];
  fileCount: number;
  fork?: InferredFork;
  /** A group of parts drawn together, e.g. "Doc pipeline". */
  group?: string;
}

export interface Group {
  id: string;
  label: string;
  note?: string;
}

export interface Edge {
  from: string;
  to: string;
  label?: string;
}

export interface Step {
  node: string;
  file: string;
  line: number;
  /** One short sentence to say out loud. */
  say: string;
  /** A few lines of code around `line`. */
  code: { start: number; lines: string[] };
}

export interface Flow {
  id: string;
  method: string;
  path: string;
  title: string;
  /** What starts it, e.g. "GitHub sends a push event". */
  trigger?: string;
  steps: Step[];
}

export interface ExplainModel {
  version: 1;
  /** "ai": drawn from a map the user's AI built by reading the code. "scan": a quick static scan. */
  source: "ai" | "scan";
  project: { name: string; root: string };
  summary: string;
  nodes: MapNode[];
  groups: Group[];
  edges: Edge[];
  flows: Flow[];
  /** Files read, so the user can trust (or doubt) the map. */
  scanned: number;
  generatedAt: string;
  /** For AI maps: when it was made, at which commit, and how many commits have landed since. */
  mapped?: { at: string; commit?: string; commitsSince?: number; by?: string; warnings: string[] };
}

// ---------------------------------------------------------------------------
// The catalogue: package → the choice it reveals, what it is usually chosen over, and why.

interface Tech {
  name: string;
  group: string;
  alts: string[];
  why: string;
}

const T = (name: string, group: string, alts: string[], why: string): Tech => ({ name, group, alts, why });

/** Groups become nodes. Order within a group in CATALOGUE = priority (first match wins the node's fork). */
const GROUPS: Record<string, { lane: Lane; question: string; label: string; role: string; kind: string }> = {
  ui: { lane: "client", question: "UI framework", label: "Pages", role: "What the user sees and clicks", kind: "ui" },
  state: { lane: "client", question: "Data fetching", label: "Client data", role: "Fetches and caches data for the pages", kind: "state" },
  api: { lane: "server", question: "Server framework", label: "API", role: "Receives requests and sends answers", kind: "api" },
  auth: { lane: "server", question: "Sign-in", label: "Auth", role: "Checks who is calling", kind: "auth" },
  realtime: { lane: "server", question: "Live updates", label: "Realtime", role: "Pushes changes to open pages", kind: "realtime" },
  logic: { lane: "server", question: "", label: "Your logic", role: "The rules of the app, in your own code", kind: "logic" },
  orm: { lane: "data", question: "Data access", label: "Data access", role: "Turns code into database queries", kind: "orm" },
  db: { lane: "data", question: "Database", label: "Database", role: "Keeps the data", kind: "db" },
  cache: { lane: "data", question: "Cache or queue", label: "Cache", role: "Fast memory and background jobs", kind: "cache" },
  payments: { lane: "outside", question: "Payments", label: "Payments", role: "Takes money", kind: "external" },
  ai: { lane: "outside", question: "AI model", label: "AI model", role: "Generates text or answers", kind: "external" },
  email: { lane: "outside", question: "Sending email", label: "Email", role: "Sends email", kind: "external" },
  files: { lane: "outside", question: "File storage", label: "File storage", role: "Keeps uploads", kind: "external" },
  hosting: { lane: "outside", question: "Hosting", label: "Hosting", role: "Where it runs", kind: "hosting" },
};

const CATALOGUE: [string[], Tech][] = [
  // client
  [["next"], T("Next.js", "ui", ["React + Vite", "Remix"], "pages and API in one project, with server rendering for fast first loads")],
  [["nuxt"], T("Nuxt", "ui", ["Vue + Vite", "Next.js"], "pages and server in one Vue project, with server rendering")],
  [["@sveltejs/kit"], T("SvelteKit", "ui", ["Next.js", "Svelte + Vite"], "small bundles and routing, server code next to pages")],
  [["@remix-run/react", "@remix-run/node"], T("Remix", "ui", ["Next.js"], "forms and data loading built on web standards")],
  [["astro"], T("Astro", "ui", ["Next.js", "plain HTML"], "mostly content pages that ship very little JavaScript")],
  [["expo", "react-native"], T("React Native", "ui", ["Flutter", "native apps"], "one codebase for iOS and Android in React")],
  [["@angular/core"], T("Angular", "ui", ["React", "Vue"], "batteries included: router, forms and dependency injection")],
  [["electron"], T("Electron", "ui", ["Tauri", "a web app"], "a desktop app built with web tech")],
  [["vue"], T("Vue", "ui", ["React", "Svelte"], "approachable templates with reactivity built in")],
  [["svelte"], T("Svelte", "ui", ["React", "Vue"], "compiles to small, fast code with little runtime")],
  [["solid-js"], T("SolidJS", "ui", ["React", "Svelte"], "fine-grained reactivity without a virtual DOM")],
  [["react"], T("React", "ui", ["Vue", "Svelte"], "components plus the biggest ecosystem and hiring pool")],
  [["@tanstack/react-query", "@tanstack/vue-query", "react-query"], T("TanStack Query", "state", ["SWR", "fetch in useEffect"], "caches server data and refetches it for you")],
  [["swr"], T("SWR", "state", ["TanStack Query", "fetch in useEffect"], "small hook that caches and revalidates server data")],
  [["@reduxjs/toolkit", "redux"], T("Redux", "state", ["Zustand", "React context"], "one predictable store for complex shared state")],
  [["zustand"], T("Zustand", "state", ["Redux", "React context"], "tiny shared store without boilerplate")],
  [["pinia"], T("Pinia", "state", ["Vuex", "props"], "the standard typed store for Vue")],
  // server
  [["@modelcontextprotocol/sdk"], T("MCP server", "api", ["REST API", "CLI only"], "AI tools like Claude Code and Cursor can call it directly")],
  [["@nestjs/core"], T("NestJS", "api", ["Express", "Fastify"], "modules and dependency injection keep a big codebase organised")],
  [["fastify"], T("Fastify", "api", ["Express", "Hono"], "fast, with request validation built in")],
  [["hono"], T("Hono", "api", ["Express", "Fastify"], "tiny and runs on edge runtimes")],
  [["koa"], T("Koa", "api", ["Express"], "a smaller, async-first take on Express")],
  [["express"], T("Express", "api", ["Fastify", "NestJS"], "minimal and familiar, with middleware for everything")],
  [["fastapi"], T("FastAPI", "api", ["Flask", "Django"], "async, and type hints become validation and API docs")],
  [["django"], T("Django", "api", ["FastAPI", "Flask"], "admin, ORM and auth included")],
  [["flask"], T("Flask", "api", ["FastAPI", "Django"], "small and simple to start")],
  [["github.com/gin-gonic/gin"], T("Gin", "api", ["net/http", "Echo"], "fast routing with little code")],
  [["github.com/labstack/echo/v4"], T("Echo", "api", ["Gin", "net/http"], "fast routing with middleware")],
  [["github.com/gofiber/fiber/v2"], T("Fiber", "api", ["Gin", "net/http"], "Express-like API in Go")],
  [["axum"], T("Axum", "api", ["Actix Web"], "type-safe handlers on Tokio")],
  [["actix-web"], T("Actix Web", "api", ["Axum"], "very fast Rust web server")],
  [["spring-boot"], T("Spring Boot", "api", ["Quarkus", "Micronaut"], "the standard, well-supported Java web stack")],
  [["rails"], T("Rails", "api", ["Sinatra", "Django"], "convention over configuration, everything included")],
  [["next-auth", "@auth/core", "@auth/nextjs"], T("Auth.js", "auth", ["Clerk", "own JWT"], "ready-made sign-in providers and sessions")],
  [["@clerk/nextjs", "@clerk/clerk-react", "@clerk/express", "@clerk/clerk-sdk-node"], T("Clerk", "auth", ["Auth.js", "Auth0"], "hosted sign-in screens and user management")],
  [["better-auth"], T("Better Auth", "auth", ["Auth.js", "Clerk"], "self-hosted auth with plugins")],
  [["lucia"], T("Lucia", "auth", ["Auth.js", "own JWT"], "simple session auth you control")],
  [["passport"], T("Passport", "auth", ["Auth.js", "own JWT"], "plug-in login strategies for Express")],
  [["express-session"], T("Server sessions", "auth", ["JWT"], "easy to revoke: log out means really out")],
  [["jsonwebtoken", "jose", "pyjwt", "python-jose", "djangorestframework-simplejwt"], T("JWT", "auth", ["server sessions"], "stateless tokens, no session store to run")],
  [["flask-login"], T("Flask-Login", "auth", ["JWT"], "session login for Flask")],
  [["socket.io"], T("Socket.IO", "realtime", ["polling", "server-sent events"], "two-way live messages with reconnects handled")],
  [["ws"], T("WebSockets", "realtime", ["polling", "server-sent events"], "two-way live messages")],
  [["pusher", "pusher-js"], T("Pusher", "realtime", ["Socket.IO"], "hosted live updates, no socket server to run")],
  // data
  [["prisma", "@prisma/client"], T("Prisma", "orm", ["Drizzle", "raw SQL"], "typed queries generated from one schema file, plus migrations")],
  [["drizzle-orm"], T("Drizzle", "orm", ["Prisma", "raw SQL"], "SQL-like and light, typed without a generate step")],
  [["typeorm"], T("TypeORM", "orm", ["Prisma", "raw SQL"], "classes with decorators map to tables")],
  [["sequelize"], T("Sequelize", "orm", ["Prisma", "raw SQL"], "a mature ORM with many dialects")],
  [["mongoose"], T("Mongoose", "orm", ["MongoDB driver"], "schemas and validation on top of MongoDB")],
  [["knex"], T("Knex", "orm", ["an ORM", "raw SQL"], "a query builder: close to SQL, still composable")],
  [["sqlalchemy", "flask-sqlalchemy"], T("SQLAlchemy", "orm", ["Django ORM", "raw SQL"], "the standard Python ORM and SQL toolkit")],
  [["gorm.io/gorm"], T("GORM", "orm", ["database/sql", "sqlc"], "an ORM for Go structs")],
  [["@supabase/supabase-js", "supabase"], T("Supabase", "db", ["Firebase", "own Postgres"], "hosted Postgres with auth and an instant API")],
  [["pg", "postgres", "@neondatabase/serverless", "@vercel/postgres", "psycopg2", "psycopg2-binary", "psycopg", "asyncpg", "github.com/lib/pq", "github.com/jackc/pgx/v5"], T("PostgreSQL", "db", ["MySQL", "MongoDB"], "relational data with joins, constraints and transactions")],
  [["mysql2", "mysql", "pymysql", "mysqlclient"], T("MySQL", "db", ["PostgreSQL", "MongoDB"], "a popular relational database, easy to host")],
  [["mongodb", "pymongo", "motor"], T("MongoDB", "db", ["PostgreSQL"], "flexible documents, so the schema can change fast")],
  [["better-sqlite3", "sqlite3", "@libsql/client"], T("SQLite", "db", ["PostgreSQL"], "a single file, no database server to run")],
  [["firebase", "firebase-admin"], T("Firestore", "db", ["Supabase", "MongoDB"], "realtime sync and no server to manage")],
  [["bullmq", "bull", "celery"], T("Job queue", "cache", ["run inline", "cron"], "slow work runs in the background, not in the request")],
  [["ioredis", "redis", "@upstash/redis"], T("Redis", "cache", ["in-memory", "Memcached"], "fast shared memory for sessions, caching or rate limits")],
  // outside
  [["stripe", "@stripe/stripe-js"], T("Stripe", "payments", ["PayPal", "Paddle"], "card payments without storing card numbers")],
  [["openai"], T("OpenAI", "ai", ["Anthropic", "a local model"], "a hosted model behind one API call")],
  [["@anthropic-ai/sdk", "anthropic"], T("Claude API", "ai", ["OpenAI", "a local model"], "a hosted model behind one API call")],
  [["ai"], T("Vercel AI SDK", "ai", ["provider SDK"], "one API across model providers, with streaming")],
  [["resend"], T("Resend", "email", ["SendGrid", "SMTP"], "simple email API")],
  [["@sendgrid/mail"], T("SendGrid", "email", ["Resend", "SMTP"], "email API with delivery stats")],
  [["nodemailer"], T("SMTP (Nodemailer)", "email", ["Resend", "SendGrid"], "any mail server, no vendor lock-in")],
  [["@aws-sdk/client-s3", "boto3"], T("Amazon S3", "files", ["Cloudinary", "local disk"], "cheap, durable storage for files")],
  [["cloudinary"], T("Cloudinary", "files", ["Amazon S3"], "stores images and resizes them on the fly")],
  [["@vercel/blob"], T("Vercel Blob", "files", ["Amazon S3"], "file storage next to a Vercel deploy")],
  [["uploadthing"], T("UploadThing", "files", ["Amazon S3"], "uploads without writing the plumbing")],
];

/** Small chips shown on a node; known, but not big enough to be their own fork. */
const CHIPS: Record<string, [string, string]> = {
  tailwindcss: ["Tailwind", "ui"],
  "styled-components": ["styled-components", "ui"],
  "@mui/material": ["MUI", "ui"],
  "@chakra-ui/react": ["Chakra UI", "ui"],
  "react-router-dom": ["React Router", "ui"],
  vite: ["Vite", "ui"],
  typescript: ["TypeScript", "api"],
  zod: ["Zod", "api"],
  "@trpc/server": ["tRPC", "api"],
  graphql: ["GraphQL", "api"],
  "@apollo/server": ["Apollo", "api"],
  axios: ["axios", "state"],
  pydantic: ["Pydantic", "api"],
  uvicorn: ["Uvicorn", "api"],
  gunicorn: ["Gunicorn", "api"],
  bcrypt: ["bcrypt", "auth"],
  bcryptjs: ["bcrypt", "auth"],
  argon2: ["argon2", "auth"],
};

const HOSTING: [string, Tech][] = [
  ["vercel.json", T("Vercel", "hosting", ["Netlify", "own server"], "push to deploy, made for Next.js")],
  ["netlify.toml", T("Netlify", "hosting", ["Vercel", "own server"], "push to deploy for static sites and functions")],
  ["fly.toml", T("Fly.io", "hosting", ["Render", "a VPS"], "containers close to users, cheap to start")],
  ["render.yaml", T("Render", "hosting", ["Heroku", "Fly.io"], "simple managed hosting for servers and databases")],
  ["railway.json", T("Railway", "hosting", ["Render", "Fly.io"], "deploys from the repo with databases one click away")],
  ["Procfile", T("Heroku", "hosting", ["Render", "Fly.io"], "push and it runs, no servers to manage")],
  ["app.yaml", T("Google App Engine", "hosting", ["Cloud Run"], "managed hosting on Google Cloud")],
  ["Dockerfile", T("Docker", "hosting", ["platform buildpacks", "bare server"], "the same container runs on a laptop and in production")],
];

// ---------------------------------------------------------------------------
// Reading the project

const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "out", ".next", ".nuxt", ".svelte-kit", ".turbo", ".vercel", ".output", "coverage",
  "__pycache__", ".venv", "venv", "env", ".mypy_cache", ".pytest_cache", "target", "vendor", ".idea", ".vscode", "public", "static", ".cache",
]);
const CODE_EXT = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte", ".py", ".go"]);
const MAX_FILES = 3000;
const MAX_BYTES = 256 * 1024;

interface Source {
  rel: string;
  text: string;
  lines: string[];
  side: "client" | "server" | "test" | "config";
}

function walk(root: string): string[] {
  const out: string[] = [];
  const stack = [root];
  while (stack.length && out.length < MAX_FILES) {
    const dir = stack.pop()!;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.name.startsWith(".") && e.name !== ".github") continue;
      const abs = join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) stack.push(abs);
      } else if (e.isFile() && CODE_EXT.has(extname(e.name))) out.push(abs);
    }
  }
  return out;
}

const toPosix = (p: string) => p.split(sep).join("/");

function classify(rel: string): Source["side"] {
  const p = rel.toLowerCase();
  if (/(^|\/)(tests?|__tests__|spec|e2e|cypress|playwright)\//.test(p) || /\.(test|spec)\.[a-z]+$/.test(p)) return "test";
  if (/(^|\/)(scripts|migrations?|seed)\//.test(p) || /\.config\.[a-z]+$/.test(p) || /(^|\/)(vite|next|nuxt|svelte|tailwind|postcss|eslint|jest|vitest)\.config/.test(p)) return "config";
  if (p.endsWith(".py") || p.endsWith(".go")) return "server";
  if (/(^|\/)(pages\/api|app\/api)\//.test(p) || /(^|\/)route\.(t|j)sx?$/.test(p) || /\+server\.(t|j)s$/.test(p) || /\.server\.(t|j)sx?$/.test(p)) return "server";
  if (/(^|\/)(server|backend|api|routes?|controllers?|services?|middlewares?|models?|db|database|repositories|lib\/server|handlers?|functions)\//.test(p)) return "server";
  if (/\.(tsx|jsx|vue|svelte)$/.test(p)) return "client";
  if (/(^|\/)(client|frontend|web|components|pages|app|hooks|views|store|stores)\//.test(p)) return "client";
  return "server";
}

function readSources(root: string): Source[] {
  return walk(root)
    .map((abs) => {
      try {
        if (statSync(abs).size > MAX_BYTES) return undefined;
        const text = readFileSync(abs, "utf8");
        const rel = toPosix(relative(root, abs));
        return { rel, text, lines: text.split(/\r?\n/), side: classify(rel) } satisfies Source;
      } catch {
        return undefined;
      }
    })
    .filter((s): s is Source => !!s);
}

interface Manifest {
  /** dependency name → the manifest file it is listed in */
  deps: Map<string, string>;
  /** files present at the root that reveal hosting */
  rootFiles: Set<string>;
  prismaProvider?: string;
  prismaSchema?: string;
  composeImages: string[];
}

function readText(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/** Manifests at the root and one level down (monorepos: web/, server/, apps/*, packages/*). */
function manifestDirs(root: string): string[] {
  const dirs = [root];
  const add = (d: string) => {
    try {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory() && !SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) dirs.push(join(d, e.name));
      }
    } catch {
      // not a folder
    }
  };
  add(root);
  for (const mono of ["apps", "packages", "services"]) if (existsSync(join(root, mono))) add(join(root, mono));
  return dirs.slice(0, 40);
}

function readManifest(root: string): Manifest {
  const deps = new Map<string, string>();
  const put = (name: string, file: string) => {
    const key = name.trim().toLowerCase();
    if (key && !deps.has(key)) deps.set(key, toPosix(relative(root, file)));
  };
  let prismaProvider: string | undefined;
  let prismaSchema: string | undefined;
  const composeImages: string[] = [];
  for (const dir of manifestDirs(root)) {
    const pkgFile = join(dir, "package.json");
    if (existsSync(pkgFile)) {
      try {
        const pkg = JSON.parse(readText(pkgFile));
        for (const block of ["dependencies", "devDependencies", "peerDependencies"]) {
          for (const name of Object.keys(pkg[block] ?? {})) put(name, pkgFile);
        }
      } catch {
        // invalid package.json: skip it
      }
    }
    const req = join(dir, "requirements.txt");
    if (existsSync(req)) {
      for (const line of readText(req).split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Za-z0-9_.\-]+)(\[[^\]]*\])?/);
        if (m && !line.trim().startsWith("#")) put(m[1], req);
      }
    }
    const pyproject = join(dir, "pyproject.toml");
    if (existsSync(pyproject)) {
      for (const m of readText(pyproject).matchAll(/^\s*"?([A-Za-z0-9_.\-]+)(\[[^\]]*\])?\s*(?:[<>=~^!]|"|=\s*["{])/gm)) put(m[1], pyproject);
    }
    const gomod = join(dir, "go.mod");
    if (existsSync(gomod)) for (const m of readText(gomod).matchAll(/^\s*(?:require\s+)?([a-z0-9.\-]+\.[a-z]+\/[^\s]+)\s+v/gm)) put(m[1], gomod);
    const cargo = join(dir, "Cargo.toml");
    if (existsSync(cargo)) for (const m of readText(cargo).matchAll(/^\s*([a-z0-9_\-]+)\s*=/gm)) put(m[1], cargo);
    for (const jvm of ["pom.xml", "build.gradle", "build.gradle.kts"]) {
      const f = join(dir, jvm);
      if (existsSync(f) && /spring-boot/.test(readText(f))) put("spring-boot", f);
    }
    const gemfile = join(dir, "Gemfile");
    if (existsSync(gemfile)) for (const m of readText(gemfile).matchAll(/^\s*gem\s+['"]([^'"]+)/gm)) put(m[1], gemfile);
    for (const schema of [join(dir, "prisma", "schema.prisma"), join(dir, "schema.prisma")]) {
      const m = readText(schema).match(/datasource\s+\w+\s*{[^}]*provider\s*=\s*"(\w+)"/);
      if (m && !prismaProvider) {
        prismaProvider = m[1];
        prismaSchema = toPosix(relative(root, schema));
      }
    }
    for (const compose of ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"]) {
      for (const m of readText(join(dir, compose)).matchAll(/^\s*image:\s*["']?([a-z0-9_\-/]+)/gm)) composeImages.push(m[1].split("/").pop()!);
    }
  }
  const rootFiles = new Set<string>();
  for (const [file] of HOSTING) if (existsSync(join(root, file))) rootFiles.add(file);
  return { deps, rootFiles, prismaProvider, prismaSchema, composeImages };
}

// ---------------------------------------------------------------------------
// Git: when (and with what message) a choice came in. Commit messages often hold the real reason.

function git(root: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: 4000 });
  return res.status === 0 ? res.stdout : "";
}

function firstCommit(root: string, pickaxe: string | undefined, file: string): Evidence["commit"] {
  const args = ["log", "--reverse", "--format=%h%x09%as%x09%s"];
  if (pickaxe) args.push(`-S${pickaxe}`);
  else args.push("--diff-filter=A");
  const line = git(root, [...args, "--", file]).split("\n").find(Boolean);
  if (!line) return undefined;
  const [hash, date, ...subject] = line.split("\t");
  return { hash, date, subject: subject.join("\t").slice(0, 120) };
}

// ---------------------------------------------------------------------------
// The map

function buildNodes(root: string, man: Manifest, sources: Source[], hasGit: boolean): MapNode[] {
  const picked = new Map<string, { tech: Tech; dep: string; file: string }>();
  const extra = new Map<string, string[]>();
  for (const [names, tech] of CATALOGUE) {
    const dep = names.find((n) => man.deps.has(n));
    if (!dep) continue;
    if (!picked.has(tech.group)) picked.set(tech.group, { tech, dep, file: man.deps.get(dep)! });
    else if (picked.get(tech.group)!.tech.name !== tech.name) (extra.get(tech.group) ?? extra.set(tech.group, []).get(tech.group)!).push(tech.name);
  }
  // Prisma's schema names the real database.
  const providerName: Record<string, string> = { postgresql: "pg", postgres: "pg", mysql: "mysql2", sqlite: "better-sqlite3", mongodb: "mongodb", cockroachdb: "pg", sqlserver: "" };
  if (man.prismaProvider && !picked.has("db")) {
    const dep = providerName[man.prismaProvider];
    const entry = CATALOGUE.find(([names]) => dep && names.includes(dep));
    if (entry) picked.set("db", { tech: entry[1], dep: "", file: man.prismaSchema ?? "schema.prisma" });
  }
  if (picked.get("orm")?.tech.name === "Mongoose" && !picked.has("db")) {
    const entry = CATALOGUE.find(([names]) => names.includes("mongodb"))!;
    picked.set("db", { tech: entry[1], dep: "", file: picked.get("orm")!.file });
  }
  if (!picked.has("db")) {
    const image = man.composeImages.find((i) => ["postgres", "mysql", "mongo", "mariadb"].includes(i));
    const dep = image === "postgres" ? "pg" : image === "mongo" ? "mongodb" : image ? "mysql2" : "";
    const entry = CATALOGUE.find(([names]) => dep && names.includes(dep));
    if (entry) picked.set("db", { tech: entry[1], dep: "", file: "docker-compose.yml" });
  }
  // Django brings its own ORM.
  if (picked.get("api")?.tech.name === "Django" && !picked.has("orm")) {
    picked.set("orm", { tech: T("Django ORM", "orm", ["SQLAlchemy", "raw SQL"], "models, queries and migrations included with Django"), dep: "", file: picked.get("api")!.file });
  }
  // Next.js serves the API too when the project has route handlers.
  const nextApi = sources.some((s) => /(^|\/)(app\/api\/.*route|pages\/api\/)/.test(s.rel));
  if (picked.get("ui")?.tech.name === "Next.js" && !picked.has("api") && nextApi) {
    picked.set("api", { tech: T("Next.js route handlers", "api", ["a separate Express server"], "one project and one deploy for pages and API"), dep: "next", file: picked.get("ui")!.file });
  }
  const sveltekitApi = sources.some((s) => /\+server\.(t|j)s$/.test(s.rel));
  if (picked.get("ui")?.tech.name === "SvelteKit" && !picked.has("api") && sveltekitApi) {
    picked.set("api", { tech: T("SvelteKit endpoints", "api", ["a separate server"], "one project and one deploy for pages and API"), dep: "@sveltejs/kit", file: picked.get("ui")!.file });
  }
  for (const [file, tech] of HOSTING) {
    if (man.rootFiles.has(file) && !picked.has("hosting")) picked.set("hosting", { tech, dep: "", file });
  }

  const nodes: MapNode[] = [];
  const clientFiles = sources.filter((s) => s.side === "client").map((s) => s.rel);
  const serverFiles = sources.filter((s) => s.side === "server").map((s) => s.rel);
  const filesFor = (group: string): string[] => {
    if (group === "ui") return clientFiles;
    if (group === "api") return serverFiles.filter((f) => /route|api|server|app\.|main\.|index\.|controller|handler/i.test(f));
    if (group === "orm") return [...new Set([...sources.filter((s) => /prisma\/schema\.prisma|schema\.(t|j)s|models?\//.test(s.rel)).map((s) => s.rel)])];
    return [];
  };

  for (const [group, { tech, dep, file }] of picked) {
    const g = GROUPS[group];
    const files = filesFor(group);
    const chips = Object.entries(CHIPS)
      .filter(([pkg, [, grp]]) => grp === group && man.deps.has(pkg))
      .map(([, [name]]) => name);
    nodes.push({
      id: group,
      lane: g.lane,
      label: group === "db" || group === "orm" || group === "api" || group === "ui" ? tech.name : tech.name,
      role: g.role,
      kind: g.kind,
      tech: [...new Set([...(extra.get(group) ?? []), ...chips])].slice(0, 5),
      files: files.slice(0, 8),
      fileCount: files.length,
      fork: {
        question: g.question,
        chosen: tech.name,
        alternatives: tech.alts,
        reason: tech.why,
        status: "inferred",
        source: "guess",
        evidence: [{ where: dep ? `${file}: ${dep}` : file, commit: hasGit ? firstCommit(root, dep ? `"${dep}"` : undefined, file) : undefined }],
      },
    });
  }

  // A project with server code but no known framework still has a server.
  if (!nodes.some((n) => n.lane === "server") && serverFiles.length) {
    nodes.push({ id: "api", lane: "server", label: "Server", role: GROUPS.api.role, kind: "api", tech: [], files: serverFiles.slice(0, 8), fileCount: serverFiles.length });
  }
  if (!nodes.some((n) => n.lane === "client") && clientFiles.length) {
    nodes.push({ id: "ui", lane: "client", label: "Pages", role: GROUPS.ui.role, kind: "ui", tech: [], files: clientFiles.slice(0, 8), fileCount: clientFiles.length });
  }
  return nodes;
}

function buildEdges(nodes: MapNode[]): Edge[] {
  const has = (id: string) => nodes.some((n) => n.id === id);
  const edges: Edge[] = [];
  const add = (from: string, to: string) => has(from) && has(to) && edges.push({ from, to });
  const serverEntry = has("api") ? "api" : undefined;
  add("ui", "state");
  if (serverEntry) add(has("state") ? "state" : "ui", serverEntry);
  add("api", "auth");
  add("api", "realtime");
  add("api", "logic");
  const dataFrom = has("logic") ? "logic" : "api";
  if (has("orm")) {
    add(dataFrom, "orm");
    add("orm", "db");
  } else add(dataFrom, "db");
  add(dataFrom, "cache");
  for (const n of nodes) if (n.lane === "outside" && n.kind !== "hosting") add(dataFrom, n.id);
  // A database used straight from the browser (Supabase, Firebase).
  if (!serverEntry && has("db")) add(has("state") ? "state" : "ui", "db");
  if (!serverEntry) for (const n of nodes) if (n.lane === "outside" && n.kind !== "hosting") add("ui", n.id);
  return edges;
}

// ---------------------------------------------------------------------------
// The flow: one request, traced through real files and lines.

interface Route {
  method: string;
  path: string;
  file: Source;
  line: number;
  /** Handlers and middleware named in the route definition, in order. */
  names: string[];
}

const METHODS = ["get", "post", "put", "patch", "delete"];

function findRoutes(sources: Source[]): Route[] {
  const routes: Route[] = [];
  for (const s of sources) {
    if (s.side !== "server") continue;
    const isPy = s.rel.endsWith(".py");
    s.lines.forEach((text, i) => {
      // Express, Koa, Fastify, Hono: app.post("/orders", auth, handler)
      const js = !isPy && text.match(/\b(\w+)\.(get|post|put|patch|delete)\(\s*['"`](\/[^'"`]*)['"`]\s*,?\s*(.*)$/);
      if (js && !/^(axios|http|fetch|api|client|request|supertest|res|req|map|cache|redis|params|headers|searchParams|url)$/i.test(js[1])) {
        const names = [...(js[4] ?? "").matchAll(/(?:^|,)\s*([A-Za-z_$][\w$.]*)\s*(?=,|\)|$)/g)].map((m) => m[1]);
        routes.push({ method: js[2].toUpperCase(), path: js[3], file: s, line: i + 1, names });
      }
      // FastAPI / Flask: @app.post("/orders")  @bp.route("/orders", methods=["POST"])
      const py = isPy && text.match(/^\s*@\w+\.(get|post|put|patch|delete|route)\(\s*['"]([^'"]+)['"](.*)$/);
      if (py) {
        const method = py[1] === "route" ? (py[3].match(/methods\s*=\s*\[\s*['"](\w+)/)?.[1] ?? "GET") : py[1];
        const def = s.lines.slice(i + 1, i + 6).findIndex((l) => /^\s*(async\s+)?def\s+\w+/.test(l));
        routes.push({ method: method.toUpperCase(), path: py[2], file: s, line: def >= 0 ? i + 2 + def : i + 1, names: [] });
      }
      // Next.js app router and SvelteKit: export async function POST(…)
      const handler = !isPy && text.match(/^\s*export\s+(?:async\s+)?(?:function\s+|const\s+)(GET|POST|PUT|PATCH|DELETE)\b/);
      if (handler) {
        const m = s.rel.match(/(?:^|\/)(?:src\/)?app(\/.*)?\/route\.(t|j)sx?$/) ?? s.rel.match(/(?:^|\/)(?:src\/)?routes(\/.*)?\/\+server\.(t|j)s$/);
        if (m) {
          const path = (m[1] ?? "/").replace(/\/\([^)]+\)/g, "").replace(/\[\.\.\.(\w+)\]/g, ":$1*").replace(/\[(\w+)\]/g, ":$1") || "/";
          routes.push({ method: handler[1], path, file: s, line: i + 1, names: [] });
        }
      }
    });
    // Next.js pages router: pages/api/orders.ts → default export handler
    const pages = s.rel.match(/(?:^|\/)(?:src\/)?pages(\/api\/.*?)(?:\/index)?\.(t|j)sx?$/);
    if (pages) {
      const i = s.lines.findIndex((l) => /export\s+default/.test(l));
      const method = (s.text.match(/req\.method\s*===?\s*['"](\w+)['"]/)?.[1] ?? "GET").toUpperCase();
      const path = pages[1].replace(/\[(\w+)\]/g, ":$1");
      if (i >= 0) routes.push({ method, path, file: s, line: i + 1, names: [] });
    }
  }
  return routes.slice(0, 400);
}

/** Join an Express-style router's mount prefix: app.use("/api/orders", ordersRouter). */
function applyMounts(routes: Route[], sources: Source[], byRel: Map<string, Source>, aliases: string[]): void {
  const prefix = new Map<string, string>();
  for (const s of sources) {
    if (s.side !== "server" || s.rel.endsWith(".py")) continue;
    const mounts = [...s.text.matchAll(/\.(?:use|route|register)\(\s*['"`](\/[^'"`]*)['"`]\s*,\s*(?:require\(\s*['"]([^'"]+)['"]\s*\)|([A-Za-z_$][\w$]*))/g)];
    if (!mounts.length) continue;
    const imports = importsOf(s, byRel, aliases);
    for (const m of mounts) {
      const file = m[3] ? imports.get(m[3])?.file : importsOf({ ...s, text: `import x from "${m[2]}"` }, byRel, aliases).get("x")?.file;
      if (file && file !== s) prefix.set(file.rel, m[1].replace(/\/+$/, ""));
    }
  }
  for (const r of routes) {
    const p = prefix.get(r.file.rel);
    if (p) r.path = (p + (r.path === "/" ? "" : r.path)) || "/";
  }
}

/** Lines of the function or call that starts at `line` (1-based), by brace or indent balance. */
function regionOf(s: Source, line: number): [number, number] {
  const start = line - 1;
  if (s.rel.endsWith(".py")) {
    const indent = (l: string) => l.match(/^\s*/)![0].length;
    let i = start;
    while (i < s.lines.length && !/:\s*$/.test(s.lines[i])) i++;
    const base = indent(s.lines[start]);
    let end = i + 1;
    while (end < s.lines.length && (s.lines[end].trim() === "" || indent(s.lines[end]) > base)) end++;
    return [start, Math.min(end, start + 80)];
  }
  let depth = 0;
  let opened = false;
  for (let i = start; i < s.lines.length && i < start + 120; i++) {
    for (const ch of s.lines[i].replace(/(['"`])(?:\\.|(?!\1).)*\1/g, "").replace(/\/\/.*$/, "")) {
      if (ch === "{" || ch === "(") {
        depth++;
        opened = true;
      } else if (ch === "}" || ch === ")") depth--;
    }
    if (opened && depth <= 0) return [start, i + 1];
  }
  return [start, Math.min(s.lines.length, start + 60)];
}

interface Imported {
  file: Source;
  name: string;
}

/** Map local names to the files they are imported from. */
function importsOf(s: Source, byRel: Map<string, Source>, aliases: string[]): Map<string, Imported> {
  const out = new Map<string, Imported>();
  const resolveSpec = (spec: string): Source | undefined => {
    let bases: string[];
    if (spec.startsWith(".")) bases = [toPosix(join(dirname(s.rel), spec))];
    else if (/^[@~]\//.test(spec)) bases = aliases.map((a) => toPosix(join(a, spec.slice(2))));
    else if (s.rel.endsWith(".py")) {
      const p = spec.replace(/^\.+/, "").replace(/\./g, "/");
      bases = [p, toPosix(join(dirname(s.rel), p)), ...aliases.map((a) => toPosix(join(a, p)))];
    } else return undefined;
    for (const base of bases) {
      const clean = base.replace(/^\.\//, "").replace(/\.(m|c)?js$/, "");
      for (const ext of ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".py", "/index.ts", "/index.js", "/__init__.py"]) {
        const hit = byRel.get(clean + ext);
        if (hit) return hit;
      }
    }
    return undefined;
  };
  for (const m of s.text.matchAll(/import\s+(?:type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g)) {
    const file = resolveSpec(m[2]);
    if (!file) continue;
    const clause = m[1];
    const def = clause.match(/^([A-Za-z_$][\w$]*)/);
    if (def) out.set(def[1], { file, name: "default" });
    const ns = clause.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/);
    if (ns) out.set(ns[1], { file, name: "*" });
    const named = clause.match(/{([^}]*)}/);
    if (named) {
      for (const part of named[1].split(",")) {
        const [orig, local] = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/);
        if (orig) out.set((local ?? orig).trim(), { file, name: orig.trim() });
      }
    }
  }
  for (const m of s.text.matchAll(/(?:const|let|var)\s+(?:{([^}]*)}|([A-Za-z_$][\w$]*))\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    const file = resolveSpec(m[3]);
    if (!file) continue;
    if (m[2]) out.set(m[2], { file, name: "default" });
    for (const part of (m[1] ?? "").split(",")) {
      const [orig, local] = part.trim().split(/\s*:\s*/);
      if (orig) out.set((local ?? orig).trim(), { file, name: orig.trim() });
    }
  }
  for (const m of s.text.matchAll(/^\s*from\s+([.\w]+)\s+import\s+([^\n(]+|\([^)]*\))/gm)) {
    const file = resolveSpec(m[1]);
    if (!file) continue;
    for (const part of m[2].replace(/[()]/g, "").split(",")) {
      const [orig, local] = part.trim().split(/\s+as\s+/);
      if (orig) out.set((local ?? orig).trim(), { file, name: orig.trim() });
    }
  }
  return out;
}

function definitionLine(s: Source, name: string): number | undefined {
  if (name === "default") {
    const i = s.lines.findIndex((l) => /export\s+default/.test(l));
    return i >= 0 ? i + 1 : undefined;
  }
  const n = name.replace(/[$]/g, "\\$");
  const re = new RegExp(
    `(?:function\\s*\\*?\\s*${n}\\s*\\(|(?:const|let|var)\\s+${n}\\s*=|^\\s*(?:async\\s+)?def\\s+${n}\\s*\\(|^\\s*(?:public|private|protected|static|async|\\s)*${n}\\s*\\([^)]*\\)\\s*[:{]|^\\s*${n}\\s*:\\s*(?:async\\s*)?(?:function|\\())`,
  );
  const i = s.lines.findIndex((l) => re.test(l));
  return i >= 0 ? i + 1 : undefined;
}

interface Hit {
  node: string;
  line: number;
  say: string;
}

/** Recognise database, cache, auth and outside calls on a line. */
function touches(text: string, nodes: MapNode[]): Hit | undefined {
  const label = (id: string) => nodes.find((n) => n.id === id)?.label;
  const db = label("db") ?? "the database";
  const orm = label("orm");
  const verb = (op: string) =>
    /create|insert|save|add|upsert|set|push/i.test(op) ? "writes to" : /update|patch/i.test(op) ? "updates" : /delete|remove|destroy/i.test(op) ? "deletes from" : "reads from";
  let m: RegExpMatchArray | null;
  if ((m = text.match(/\b(?:prisma|db|tx|client)\.(\w+)\.(findMany|findUnique|findFirst|create|createMany|update|updateMany|upsert|delete|deleteMany|count|aggregate)\s*\(/))) {
    return { node: nodes.some((n) => n.id === "orm") ? "orm" : "db", line: 0, say: `${orm ?? "It"} ${verb(m[2])} the ${m[1]} table in ${db}.` };
  }
  if ((m = text.match(/\b(?:db|tx)\s*\.\s*(select|insert|update|delete)\s*\(/)) || (m = text.match(/\b(?:db|tx)\.query\.(\w+)\.(findMany|findFirst)/))) {
    return { node: nodes.some((n) => n.id === "orm") ? "orm" : "db", line: 0, say: `${orm ?? "The code"} ${verb(m[1])} ${db}.` };
  }
  if ((m = text.match(/\b([A-Z]\w+)\.(find|findOne|findById|create|insertMany|updateOne|updateMany|findByIdAndUpdate|findOneAndUpdate|deleteOne|findByIdAndDelete|aggregate|countDocuments|findAll|findByPk|bulkCreate|destroy)\s*\(/))) {
    if (!/^(Object|Array|Promise|Math|JSON|Date|Number|String|Reflect|Response|NextResponse|URL)$/.test(m[1])) {
      return { node: nodes.some((n) => n.id === "orm") ? "orm" : "db", line: 0, say: `The ${m[1]} model ${verb(m[2])} ${db}.` };
    }
  }
  if ((m = text.match(/\.(save|remove)\(\s*\)/)) && nodes.some((n) => n.id === "orm")) return { node: "orm", line: 0, say: `${orm} ${verb(m[1])} ${db}.` };
  if ((m = text.match(/\b(?:pool|client|conn|connection|db|sql|knex|cursor)\s*\.\s*(query|execute|exec|run|all|get|prepare)\s*\(\s*['"`]?\s*(SELECT|INSERT|UPDATE|DELETE)?/i)) && !/req\.|res\.|params|headers/.test(text)) {
    return { node: nodes.some((n) => n.id === "orm") ? "orm" : "db", line: 0, say: `It runs a SQL query on ${db}.` };
  }
  if ((m = text.match(/\bsql`\s*(SELECT|INSERT|UPDATE|DELETE)/i))) return { node: "db", line: 0, say: `It runs a SQL query on ${db}.` };
  if ((m = text.match(/\bsupabase\s*\.\s*from\(\s*['"](\w+)['"]\s*\)\s*\.?\s*(select|insert|update|upsert|delete)?/))) {
    return { node: "db", line: 0, say: `Supabase ${verb(m[2] ?? "select")} the ${m[1]} table.` };
  }
  if ((m = text.match(/\b(?:collection|doc)\(\s*\w*\s*,?\s*['"](\w+)['"]/)) && /firestore|db/.test(text)) return { node: "db", line: 0, say: `It uses the ${m[1]} collection in ${db}.` };
  if ((m = text.match(/\b(?:session|db\.session)\.(add|query|execute|commit|get|delete|scalars)\(/))) return { node: nodes.some((n) => n.id === "orm") ? "orm" : "db", line: 0, say: `${orm ?? "SQLAlchemy"} ${verb(m[1])} ${db}.` };
  if ((m = text.match(/\b(\w+)\.objects\.(filter|get|create|all|update|delete|exclude)\(/))) return { node: "orm", line: 0, say: `The ${m[1]} model ${verb(m[2])} ${db}.` };
  if ((m = text.match(/\b(?:redis|cache|kv)\s*\.\s*(get|set|setex|incr|del|hget|hset|expire)\s*\(/i))) return { node: "cache", line: 0, say: `It ${m[1].toLowerCase().startsWith("get") ? "checks" : "updates"} the cache in ${label("cache") ?? "Redis"}.` };
  if ((m = text.match(/\b\w*[qQ]ueue\s*\.\s*add\s*\(/))) return { node: "cache", line: 0, say: "It puts a job on the queue to finish later." };
  if (/\bstripe\s*\.\s*\w+/.test(text)) return { node: "payments", line: 0, say: "It asks Stripe to handle the payment." };
  if (/\b(openai|anthropic|client)\s*\.\s*(chat|messages|responses|completions)\b|\b(generateText|streamText)\s*\(/.test(text)) return { node: "ai", line: 0, say: `It asks ${label("ai") ?? "the AI model"} for an answer.` };
  if (/\b(resend\.emails\.send|sgMail\.send|sendMail)\s*\(/.test(text)) return { node: "email", line: 0, say: "It sends an email." };
  if (/\b(PutObjectCommand|GetObjectCommand|uploader\.upload|put)\s*\(/.test(text) && /s3|cloudinary|blob/i.test(text)) return { node: "files", line: 0, say: "It stores the file." };
  if ((m = text.match(/\b(getServerSession|getSession|auth|currentUser|getAuth|verifyToken|requireAuth|requireUser|authenticate|getUser|jwt\.verify|verify)\s*\(/))) {
    return { node: "auth", line: 0, say: `It checks who is calling first (${m[1]}).` };
  }
  if ((m = text.match(/\bio\s*\.\s*(to|emit)\s*\(|\bsocket\.emit\(|\bpusher\.trigger\(/))) return { node: "realtime", line: 0, say: "It pushes the change to open pages." };
  return undefined;
}

const short = (rel: string) => rel.split("/").slice(-2).join("/");
const an = (word: string) => ((/^[aeiou]/i.test(word) && !/^(Uni|Use)/.test(word)) || /^[FHLMNRSX][A-Z]/.test(word) ? "an" : "a");
const server = (label: string) => (/server|handlers|endpoints/i.test(label) ? label : `${label} server`);

export function snippet(s: { lines: string[] }, line: number): Step["code"] {
  const start = Math.max(1, line - 2);
  const lines = s.lines.slice(start - 1, start + 5).map((l) => (l.length > 110 ? l.slice(0, 109) + "…" : l).replace(/\t/g, "  "));
  // Drop shared indentation so short snippets read well.
  const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => l.match(/^ */)![0].length));
  return { start, lines: lines.map((l) => l.slice(Number.isFinite(indent) ? indent : 0)) };
}

function routeRegex(path: string): RegExp {
  const parts = path
    .replace(/\/+$/, "")
    .split("/")
    .map((seg) => (/^[:{\[]|^\*/.test(seg) ? "(?:[^'\"`/?]+|\\$\\{[^}]+\\})" : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  return new RegExp(`['"\`](?:https?://[^'"\`/]+)?(?:\\$\\{[^}]+\\})?${parts.join("/")}/?(?:[?'"\`]|\\$\\{)`);
}

function traceFlow(route: Route, sources: Source[], nodes: MapNode[], byRel: Map<string, Source>, aliases: string[]): Flow {
  const steps: Step[] = [];
  const has = (id: string) => nodes.some((n) => n.id === id);
  const push = (node: string, s: Source, line: number, say: string) => {
    if (!has(node) || steps.length >= 16) return;
    const last = steps[steps.length - 1];
    if (last && last.node === node && last.file === s.rel && !/answer|shows/.test(say)) return;
    steps.push({ node, file: s.rel, line, say, code: snippet(s, line) });
  };

  // 1. Who calls it: a fetch in the client code.
  const re = routeRegex(route.path);
  const caller = sources
    .filter((s) => s.side === "client")
    .flatMap((s) => s.lines.map((l, i) => ({ s, l, i })))
    .find(({ l }) => re.test(l) && /fetch|axios|ky|api|useSWR|useQuery|useFetch|\$fetch|action=|href=|post|get|put|delete|patch/i.test(l));
  if (caller) {
    const page = basename(caller.s.rel).replace(/\.\w+$/, "");
    push("ui", caller.s, caller.i + 1, `${page === "page" || page === "index" ? `The ${dirname(caller.s.rel).split("/").pop()} page` : `\`${page}\``} sends ${route.method} ${route.path}.`);
    const viaState = caller.s.lines.slice(Math.max(0, caller.i - 4), caller.i + 1).join("\n").match(/useSWR|useQuery|useMutation|useFetch|createQuery|createMutation/);
    if (viaState && has("state")) push("state", caller.s, caller.i + 1, `${nodes.find((n) => n.id === "state")!.label} makes the call and caches the answer.`);
  }

  // 2. The server receives it.
  const apiLabel = nodes.find((n) => n.id === "api")?.label ?? "The server";
  push("api", route.file, route.line, `${apiLabel} receives ${route.method} ${route.path} in \`${short(route.file.rel)}\`.`);

  // 3. Follow the code: middleware, handler, the functions it calls, and what they touch.
  const seen = new Set<string>();
  let response: { s: Source; line: number } | undefined;
  const visit = (s: Source, from: number, to: number, depth: number) => {
    const imports = importsOf(s, byRel, aliases);
    for (let i = from; i < to && steps.length < 14; i++) {
      const text = s.lines[i];
      if (/^\s*(\/\/|#|\*)/.test(text)) continue;
      const hit = touches(text, nodes);
      if (hit) {
        const before = steps.length;
        if (hit.node === "orm") {
          push("orm", s, i + 1, hit.say);
          if (has("db")) push("db", s, i + 1, `${nodes.find((n) => n.id === "db")!.label} ${/reads/.test(hit.say) ? "finds the rows and returns them" : "saves the change"}.`);
        } else push(hit.node, s, i + 1, hit.say);
        if (steps.length > before) continue;
      }
      if ((!response || (s === route.file && response.s !== route.file)) && /\b(res\.(json|send|status|render|redirect)|NextResponse\.(json|redirect)|Response\.json|return\s+(json|jsonify|Response|JSONResponse|c\.json|ctx\.body|{)|reply\.send|c\.JSON|jsonify\()/.test(text)) {
        response = { s, line: i + 1 };
      }
      if (depth >= 3) continue;
      for (const m of text.matchAll(/\b([A-Za-z_$][\w$]*)(?:\.([A-Za-z_$][\w$]*))?\s*\(/g)) {
        const imp = imports.get(m[1]);
        if (!imp || imp.file.side !== "server" || imp.file === s) continue;
        const name = imp.name === "*" || imp.name === "default" ? (m[2] ?? imp.name) : imp.name;
        const key = `${imp.file.rel}#${name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const line = definitionLine(imp.file, name);
        if (!line) continue;
        const isAuth = /auth|session|guard|protect|login|token|verify|user/i.test(name) && has("auth");
        const target = isAuth ? "auth" : has("logic") ? "logic" : "api";
        push(target, imp.file, line, isAuth ? `\`${name}\` checks who is calling.` : `It calls \`${name}()\` in \`${short(imp.file.rel)}\`.`);
        const [a, b] = regionOf(imp.file, line);
        visit(imp.file, a, b, depth + 1);
      }
    }
  };

  // Middleware and handlers named in the route definition (router.post("/x", requireAuth, create)).
  const local = importsOf(route.file, byRel, aliases);
  for (const name of route.names) {
    const imp = local.get(name.split(".")[0]);
    const file = imp?.file ?? route.file;
    const fn = imp ? (imp.name === "*" || imp.name === "default" ? name.split(".")[1] ?? imp.name : imp.name) : name;
    const line = definitionLine(file, fn);
    if (!line) continue;
    seen.add(`${file.rel}#${fn}`);
    const isAuth = /auth|session|guard|protect|login|token|verify|user/i.test(fn) && has("auth");
    if (isAuth) push("auth", file, line, `\`${fn}\` checks who is calling first.`);
    else if (file !== route.file) push(has("logic") ? "logic" : "api", file, line, `The work happens in \`${fn}()\` in \`${short(file.rel)}\`.`);
    const [a, b] = regionOf(file, line);
    visit(file, a, b, 1);
  }
  const [a, b] = regionOf(route.file, route.line);
  visit(route.file, a, b, 0);

  // 4. The answer goes back.
  const apiNode = has("api") ? "api" : undefined;
  if (apiNode && steps.length > 1) {
    const r = response ?? { s: route.file, line: route.line };
    push(apiNode, r.s, r.line, "The server sends the answer back.");
  }
  if (caller && steps.length > 2) {
    const shown = caller.s.lines.findIndex((l, i) => i > caller.i && /\{[^}]*\b(data|result|order|items)\b/.test(l) && /</.test(l));
    push("ui", caller.s, (shown >= 0 ? shown : caller.i) + 1, "The page shows the result.");
  }

  return { id: `${route.method} ${route.path}`, method: route.method, path: route.path, title: `${route.method} ${route.path}`, steps };
}

function pickFlows(sources: Source[], nodes: MapNode[], root: string): Flow[] {
  const byRel = new Map(sources.map((s) => [s.rel.replace(/\.(m|c)?(t|j)sx?$|\.py$/, "").replace(/\/index$/, "/index"), s]));
  for (const s of sources) byRel.set(s.rel, s);
  // Path aliases: "@/x" → src/x or ./x (tsconfig paths)
  const aliases = ["src", "", "app"].filter((a) => existsSync(join(root, a)));
  const routes = findRoutes(sources);
  applyMounts(routes, sources, byRel, aliases);
  const flows = routes.map((r) => traceFlow(r, sources, nodes, byRel, aliases));
  const score = (f: Flow) =>
    new Set(f.steps.map((s) => s.node)).size * 3 +
    (f.steps[0]?.node === "ui" ? 4 : 0) +
    (f.steps.some((s) => s.node === "db" || s.node === "orm") ? 4 : 0) +
    (f.method !== "GET" ? 1 : 0) -
    (/health|ping|status|metrics|webhook|cron|auth\/|login|logout|signup|callback/i.test(f.path) ? 6 : 0);
  const best: Flow[] = [];
  for (const f of flows.sort((x, y) => score(y) - score(x))) {
    if (f.steps.length < 2 || best.some((b) => b.id === f.id)) continue;
    best.push(f);
    if (best.length === 4) break;
  }
  return best;
}

// ---------------------------------------------------------------------------

function summarize(name: string, nodes: MapNode[]): string {
  const get = (id: string) => nodes.find((n) => n.id === id)?.label;
  const ui = get("ui");
  const api = get("api");
  const db = get("db");
  const orm = get("orm");
  const host = get("hosting");
  const parts: string[] = [];
  if (ui && api && !api.startsWith(ui)) parts.push(`${an(ui)} ${ui} front end talking to ${an(api)} ${server(api)}`);
  else if (ui) parts.push(`${an(ui)} ${ui} app`);
  else if (api === "Server") parts.push("server-side code");
  else if (api) parts.push(`${an(api)} ${server(api)}`);
  else parts.push("a project");
  if (db) parts.push(`that keeps its data in ${db}${orm && orm !== db ? ` through ${orm}` : ""}`);
  const outside = nodes.filter((n) => n.lane === "outside" && n.kind !== "hosting").map((n) => n.label);
  if (outside.length) parts.push(`and uses ${outside.join(", ").replace(/, ([^,]*)$/, " and $1")}`);
  const sentence = parts.join(" ");
  return `${name} is ${sentence}${host ? `, running on ${host}` : ""}.`;
}

export interface ExplainNote {
  reason: string;
  at: string;
}

/**
 * The model behind `forkpoint explain`: the map your AI built (forkpoint_explain) when there is one,
 * else a quick static scan. Pass a Store to mix in recorded decisions and reasons the user confirmed.
 */
export function explain(rootDir: string, store?: Store): ExplainModel {
  const root = resolve(rootDir);
  const saved = store?.explainMap();
  const model = saved ? fromAiMap(root, saved, store?.displayName ?? basename(root)) : scan(root, store);
  applyReasons(model.nodes, store);
  return model;
}

/** Recorded Forkpoint decisions and the user's confirmed reasons replace inferred ones. */
function applyReasons(nodes: MapNode[], store?: Store): void {
  const notes = store?.explainNotes() ?? {};
  const decisions = store?.exists() ? store.all().filter((d) => d.status === "decided" && d.by !== "auto") : [];
  const topicOf: Record<string, string> = { database: "db", auth: "auth", "api-style": "api", ui: "ui", caching: "cache", infrastructure: "hosting", communication: "realtime" };
  for (const n of nodes) {
    if (!n.fork) continue;
    const name = n.fork.chosen.toLowerCase();
    const d = decisions.find((d) => d.chosen && (d.chosen.toLowerCase().includes(name.split(" ")[0]) || name.includes(d.chosen.toLowerCase()))) ?? decisions.find((d) => topicOf[d.category] === n.id);
    if (d?.reason) {
      n.fork = { ...n.fork, reason: d.reason, status: "decided", decisionId: d.id, alternatives: d.options.map((o) => o.name).filter((o) => o !== d.chosen).slice(0, 3) };
    }
    const note = notes[n.id];
    if (note) n.fork = { ...n.fork, reason: note.reason, status: "confirmed" };
  }
}

/** Quick static scan: packages, configs, routes and imports. */
function scan(rootDir: string, store?: Store): ExplainModel {
  const root = resolve(rootDir);
  const sources = readSources(root);
  const man = readManifest(root);
  const hasGit = findGitRoot(root) !== undefined;
  const nodes = buildNodes(root, man, sources.filter((s) => s.side !== "test"), hasGit);
  const code = sources.filter((s) => s.side === "client" || s.side === "server");
  let flows = pickFlows(code, nodes, root);

  // Server files the flow passes through that aren't routes: "your logic".
  const logicFiles = new Set(flows.flatMap((f) => f.steps.filter((s) => s.node === "api").map((s) => s.file)));
  const wantLogic = flows.some((f) => f.steps.some((s, i) => s.node === "api" && i > 0 && f.steps[i - 1].node === "api" && s.file !== f.steps[i - 1].file));
  const serviceFiles = code.filter((s) => s.side === "server" && /(^|\/)(services?|lib|domain|use-?cases|actions)\//.test(s.rel)).map((s) => s.rel);
  if ((serviceFiles.length || wantLogic) && nodes.some((n) => n.id === "api")) {
    nodes.push({ id: "logic", lane: "server", label: "Your logic", role: GROUPS.logic.role, kind: "logic", tech: [], files: serviceFiles.slice(0, 8), fileCount: serviceFiles.length });
    flows = pickFlows(code, nodes, root);
  }
  void logicFiles;

  // Fill node file lists from the flows, so every node shows the files a request really touches.
  for (const n of nodes) {
    const touched = [...new Set(flows.flatMap((f) => f.steps.filter((s) => s.node === n.id).map((s) => s.file)))];
    n.files = [...new Set([...touched, ...n.files])].slice(0, 8);
    n.fileCount = Math.max(n.fileCount, n.files.length);
  }

  const ordered = nodes.sort((a, b) => LANES.indexOf(a.lane) - LANES.indexOf(b.lane) || ORDER.indexOf(a.id) - ORDER.indexOf(b.id));
  const name = store?.displayName ?? basename(root);
  return {
    version: 1,
    source: "scan",
    project: { name, root },
    summary: summarize(name, ordered),
    nodes: ordered,
    groups: [],
    edges: buildEdges(ordered),
    flows,
    scanned: sources.length,
    generatedAt: new Date().toISOString(),
  };
}

const ORDER = ["ui", "state", "api", "auth", "logic", "realtime", "orm", "db", "cache", "payments", "ai", "email", "files", "hosting"];

/** A plain-text version for the MCP tool and `forkpoint explain --text`. */
export function explainText(m: ExplainModel): string {
  const out: string[] = [m.summary, "", "Parts and the decision behind each (inferred = guessed from the code; confirm with the user):"];
  for (const lane of LANES) {
    const ns = m.nodes.filter((n) => n.lane === lane);
    if (!ns.length) continue;
    out.push(`${lane.toUpperCase()}`);
    for (const n of ns) {
      const f = n.fork;
      out.push(`  - ${n.label}: ${n.role}.` + (f ? ` ${f.question}: ${f.chosen} over ${f.alternatives.join(" / ")}, because ${f.reason} [${f.status}]` : ""));
    }
  }
  for (const f of m.flows.slice(0, 1)) {
    out.push("", `How one request works (${f.title}):`);
    f.steps.forEach((s, i) => out.push(`  ${i + 1}. ${s.say} (${s.file}:${s.line})`));
  }
  if (!m.flows.length) out.push("", "No request flow found (no HTTP routes detected).");
  return out.join("\n");
}

/** What a quick scan sees, for the AI to start from when it builds the real map. */
export function scanFacts(rootDir: string): string {
  const root = resolve(rootDir);
  const sources = readSources(root).filter((s) => s.side !== "test");
  const man = readManifest(root);
  const byRel = new Map(sources.map((s) => [s.rel.replace(/\.(m|c)?(t|j)sx?$|\.py$/, ""), s]));
  for (const s of sources) byRel.set(s.rel, s);
  const aliases = ["src", "", "app"].filter((a) => existsSync(join(root, a)));
  const routes = findRoutes(sources);
  applyMounts(routes, sources, byRel, aliases);
  const dirs = new Map<string, { files: number; lines: number }>();
  for (const s of sources) {
    const d = dirname(s.rel);
    const e = dirs.get(d) ?? { files: 0, lines: 0 };
    e.files++;
    e.lines += s.lines.length;
    dirs.set(d, e);
  }
  const deps = [...man.deps.entries()].map(([d, f]) => `${d} (${f})`);
  const out = [
    `Code files: ${sources.length}. Folders (files, lines):`,
    ...[...dirs.entries()].sort().slice(0, 60).map(([d, e]) => `  ${d}/  ${e.files} files, ${e.lines} lines`),
    `Dependencies: ${deps.slice(0, 80).join(", ") || "none found"}`,
    `Config and hosting files: ${[...man.rootFiles].join(", ") || "none"}${man.prismaProvider ? `; Prisma provider ${man.prismaProvider}` : ""}${man.composeImages.length ? `; compose images ${man.composeImages.join(", ")}` : ""}`,
    `HTTP routes found: ${routes.length ? "" : "none"}`,
    ...routes.slice(0, 60).map((r) => `  ${r.method} ${r.path}  ${r.file.rel}:${r.line}`),
  ];
  return out.join("\n");
}
