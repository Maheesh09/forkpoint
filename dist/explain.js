import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { fromAiMap } from "./explain-map.js";
export const LANES = ["client", "server", "data", "outside"];
// ---------------------------------------------------------------------------
// Reading the project
/** Files at the root that say where the project runs. */
const HOSTING_FILES = ["vercel.json", "netlify.toml", "fly.toml", "render.yaml", "railway.json", "Procfile", "app.yaml", "Dockerfile"];
const SKIP_DIRS = new Set([
    "node_modules", ".git", "dist", "build", "out", ".next", ".nuxt", ".svelte-kit", ".turbo", ".vercel", ".output", "coverage",
    "__pycache__", ".venv", "venv", "env", ".mypy_cache", ".pytest_cache", "target", "vendor", ".idea", ".vscode", "public", "static", ".cache",
]);
const CODE_EXT = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte", ".py", ".go"]);
const MAX_FILES = 3000;
const MAX_BYTES = 256 * 1024;
function walk(root) {
    const out = [];
    const stack = [root];
    while (stack.length && out.length < MAX_FILES) {
        const dir = stack.pop();
        let entries;
        try {
            entries = readdirSync(dir, { withFileTypes: true });
        }
        catch {
            continue;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const e of entries) {
            if (e.name.startsWith(".") && e.name !== ".github")
                continue;
            const abs = join(dir, e.name);
            if (e.isDirectory()) {
                if (!SKIP_DIRS.has(e.name))
                    stack.push(abs);
            }
            else if (e.isFile() && CODE_EXT.has(extname(e.name)))
                out.push(abs);
        }
    }
    return out;
}
const toPosix = (p) => p.split(sep).join("/");
function classify(rel) {
    const p = rel.toLowerCase();
    if (/(^|\/)(tests?|__tests__|spec|e2e|cypress|playwright)\//.test(p) || /\.(test|spec)\.[a-z]+$/.test(p))
        return "test";
    if (/(^|\/)(scripts|migrations?|seed)\//.test(p) || /\.config\.[a-z]+$/.test(p) || /(^|\/)(vite|next|nuxt|svelte|tailwind|postcss|eslint|jest|vitest)\.config/.test(p))
        return "config";
    if (p.endsWith(".py") || p.endsWith(".go"))
        return "server";
    if (/(^|\/)(pages\/api|app\/api)\//.test(p) || /(^|\/)route\.(t|j)sx?$/.test(p) || /\+server\.(t|j)s$/.test(p) || /\.server\.(t|j)sx?$/.test(p))
        return "server";
    if (/(^|\/)(server|backend|api|routes?|controllers?|services?|middlewares?|models?|db|database|repositories|lib\/server|handlers?|functions)\//.test(p))
        return "server";
    if (/\.(tsx|jsx|vue|svelte)$/.test(p))
        return "client";
    if (/(^|\/)(client|frontend|web|components|pages|app|hooks|views|store|stores)\//.test(p))
        return "client";
    return "server";
}
function readSources(root) {
    return walk(root)
        .map((abs) => {
        try {
            if (statSync(abs).size > MAX_BYTES)
                return undefined;
            const text = readFileSync(abs, "utf8");
            const rel = toPosix(relative(root, abs));
            return { rel, text, lines: text.split(/\r?\n/), side: classify(rel) };
        }
        catch {
            return undefined;
        }
    })
        .filter((s) => !!s);
}
function readText(file) {
    try {
        return readFileSync(file, "utf8");
    }
    catch {
        return "";
    }
}
/** Manifests at the root and one level down (monorepos: web/, server/, apps/*, packages/*). */
function manifestDirs(root) {
    const dirs = [root];
    const add = (d) => {
        try {
            for (const e of readdirSync(d, { withFileTypes: true })) {
                if (e.isDirectory() && !SKIP_DIRS.has(e.name) && !e.name.startsWith("."))
                    dirs.push(join(d, e.name));
            }
        }
        catch {
            // not a folder
        }
    };
    add(root);
    for (const mono of ["apps", "packages", "services"])
        if (existsSync(join(root, mono)))
            add(join(root, mono));
    return dirs.slice(0, 40);
}
function readManifest(root) {
    const deps = new Map();
    const put = (name, file) => {
        const key = name.trim().toLowerCase();
        if (key && !deps.has(key))
            deps.set(key, toPosix(relative(root, file)));
    };
    let prismaProvider;
    let prismaSchema;
    const composeImages = [];
    for (const dir of manifestDirs(root)) {
        const pkgFile = join(dir, "package.json");
        if (existsSync(pkgFile)) {
            try {
                const pkg = JSON.parse(readText(pkgFile));
                for (const block of ["dependencies", "devDependencies", "peerDependencies"]) {
                    for (const name of Object.keys(pkg[block] ?? {}))
                        put(name, pkgFile);
                }
            }
            catch {
                // invalid package.json: skip it
            }
        }
        const req = join(dir, "requirements.txt");
        if (existsSync(req)) {
            for (const line of readText(req).split(/\r?\n/)) {
                const m = line.match(/^\s*([A-Za-z0-9_.\-]+)(\[[^\]]*\])?/);
                if (m && !line.trim().startsWith("#"))
                    put(m[1], req);
            }
        }
        const pyproject = join(dir, "pyproject.toml");
        if (existsSync(pyproject)) {
            for (const m of readText(pyproject).matchAll(/^\s*"?([A-Za-z0-9_.\-]+)(\[[^\]]*\])?\s*(?:[<>=~^!]|"|=\s*["{])/gm))
                put(m[1], pyproject);
        }
        const gomod = join(dir, "go.mod");
        if (existsSync(gomod))
            for (const m of readText(gomod).matchAll(/^\s*(?:require\s+)?([a-z0-9.\-]+\.[a-z]+\/[^\s]+)\s+v/gm))
                put(m[1], gomod);
        const cargo = join(dir, "Cargo.toml");
        if (existsSync(cargo))
            for (const m of readText(cargo).matchAll(/^\s*([a-z0-9_\-]+)\s*=/gm))
                put(m[1], cargo);
        for (const jvm of ["pom.xml", "build.gradle", "build.gradle.kts"]) {
            const f = join(dir, jvm);
            if (existsSync(f) && /spring-boot/.test(readText(f)))
                put("spring-boot", f);
        }
        const gemfile = join(dir, "Gemfile");
        if (existsSync(gemfile))
            for (const m of readText(gemfile).matchAll(/^\s*gem\s+['"]([^'"]+)/gm))
                put(m[1], gemfile);
        for (const schema of [join(dir, "prisma", "schema.prisma"), join(dir, "schema.prisma")]) {
            const m = readText(schema).match(/datasource\s+\w+\s*{[^}]*provider\s*=\s*"(\w+)"/);
            if (m && !prismaProvider) {
                prismaProvider = m[1];
                prismaSchema = toPosix(relative(root, schema));
            }
        }
        for (const compose of ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"]) {
            for (const m of readText(join(dir, compose)).matchAll(/^\s*image:\s*["']?([a-z0-9_\-/]+)/gm))
                composeImages.push(m[1].split("/").pop());
        }
    }
    const rootFiles = new Set();
    for (const file of HOSTING_FILES)
        if (existsSync(join(root, file)))
            rootFiles.add(file);
    return { deps, rootFiles, prismaProvider, prismaSchema, composeImages };
}
function findRoutes(sources) {
    const routes = [];
    for (const s of sources) {
        if (s.side !== "server")
            continue;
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
            if (i >= 0)
                routes.push({ method, path, file: s, line: i + 1, names: [] });
        }
    }
    return routes.slice(0, 400);
}
/** Join an Express-style router's mount prefix: app.use("/api/orders", ordersRouter). */
function applyMounts(routes, sources, byRel, aliases) {
    const prefix = new Map();
    for (const s of sources) {
        if (s.side !== "server" || s.rel.endsWith(".py"))
            continue;
        const mounts = [...s.text.matchAll(/\.(?:use|route|register)\(\s*['"`](\/[^'"`]*)['"`]\s*,\s*(?:require\(\s*['"]([^'"]+)['"]\s*\)|([A-Za-z_$][\w$]*))/g)];
        if (!mounts.length)
            continue;
        const imports = importsOf(s, byRel, aliases);
        for (const m of mounts) {
            const file = m[3] ? imports.get(m[3])?.file : importsOf({ ...s, text: `import x from "${m[2]}"` }, byRel, aliases).get("x")?.file;
            if (file && file !== s)
                prefix.set(file.rel, m[1].replace(/\/+$/, ""));
        }
    }
    for (const r of routes) {
        const p = prefix.get(r.file.rel);
        if (p)
            r.path = (p + (r.path === "/" ? "" : r.path)) || "/";
    }
}
/** Map local names to the files they are imported from. */
function importsOf(s, byRel, aliases) {
    const out = new Map();
    const resolveSpec = (spec) => {
        let bases;
        if (spec.startsWith("."))
            bases = [toPosix(join(dirname(s.rel), spec))];
        else if (/^[@~]\//.test(spec))
            bases = aliases.map((a) => toPosix(join(a, spec.slice(2))));
        else if (s.rel.endsWith(".py")) {
            const p = spec.replace(/^\.+/, "").replace(/\./g, "/");
            bases = [p, toPosix(join(dirname(s.rel), p)), ...aliases.map((a) => toPosix(join(a, p)))];
        }
        else
            return undefined;
        for (const base of bases) {
            const clean = base.replace(/^\.\//, "").replace(/\.(m|c)?js$/, "");
            for (const ext of ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".py", "/index.ts", "/index.js", "/__init__.py"]) {
                const hit = byRel.get(clean + ext);
                if (hit)
                    return hit;
            }
        }
        return undefined;
    };
    for (const m of s.text.matchAll(/import\s+(?:type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g)) {
        const file = resolveSpec(m[2]);
        if (!file)
            continue;
        const clause = m[1];
        const def = clause.match(/^([A-Za-z_$][\w$]*)/);
        if (def)
            out.set(def[1], { file, name: "default" });
        const ns = clause.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/);
        if (ns)
            out.set(ns[1], { file, name: "*" });
        const named = clause.match(/{([^}]*)}/);
        if (named) {
            for (const part of named[1].split(",")) {
                const [orig, local] = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/);
                if (orig)
                    out.set((local ?? orig).trim(), { file, name: orig.trim() });
            }
        }
    }
    for (const m of s.text.matchAll(/(?:const|let|var)\s+(?:{([^}]*)}|([A-Za-z_$][\w$]*))\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
        const file = resolveSpec(m[3]);
        if (!file)
            continue;
        if (m[2])
            out.set(m[2], { file, name: "default" });
        for (const part of (m[1] ?? "").split(",")) {
            const [orig, local] = part.trim().split(/\s*:\s*/);
            if (orig)
                out.set((local ?? orig).trim(), { file, name: orig.trim() });
        }
    }
    for (const m of s.text.matchAll(/^\s*from\s+([.\w]+)\s+import\s+([^\n(]+|\([^)]*\))/gm)) {
        const file = resolveSpec(m[1]);
        if (!file)
            continue;
        for (const part of m[2].replace(/[()]/g, "").split(",")) {
            const [orig, local] = part.trim().split(/\s+as\s+/);
            if (orig)
                out.set((local ?? orig).trim(), { file, name: orig.trim() });
        }
    }
    return out;
}
export function snippet(s, line) {
    const start = Math.max(1, line - 2);
    const lines = s.lines.slice(start - 1, start + 5).map((l) => (l.length > 110 ? l.slice(0, 109) + "…" : l).replace(/\t/g, "  "));
    // Drop shared indentation so short snippets read well.
    const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => l.match(/^ */)[0].length));
    return { start, lines: lines.map((l) => l.slice(Number.isFinite(indent) ? indent : 0)) };
}
/**
 * The model behind `forkpoint explain`: the map your AI built with forkpoint_explain. Until there is one,
 * an empty map with the plain facts Forkpoint found. Pass a Store to mix in recorded decisions and
 * reasons the user confirmed.
 */
export function explain(rootDir, store) {
    const root = resolve(rootDir);
    const name = store?.displayName ?? basename(root);
    const saved = store?.explainMap();
    if (!saved) {
        const facts = collectFacts(root);
        return { version: 1, source: "none", project: { name, root }, summary: "", nodes: [], groups: [], edges: [], flows: [], scanned: facts.files, facts, generatedAt: new Date().toISOString() };
    }
    const model = fromAiMap(root, saved, name);
    applyReasons(model.nodes, store);
    return model;
}
/** Recorded Forkpoint decisions and the user's confirmed reasons replace inferred ones. */
function applyReasons(nodes, store) {
    const notes = store?.explainNotes() ?? {};
    const decisions = store?.exists() ? store.all().filter((d) => d.status === "decided" && d.by !== "auto") : [];
    const topicOf = { database: "db", auth: "auth", "api-style": "api", ui: "ui", caching: "cache", infrastructure: "hosting", communication: "realtime" };
    for (const n of nodes) {
        if (!n.fork)
            continue;
        const name = n.fork.chosen.toLowerCase();
        const d = decisions.find((d) => d.chosen && (d.chosen.toLowerCase().includes(name.split(" ")[0]) || name.includes(d.chosen.toLowerCase()))) ?? decisions.find((d) => topicOf[d.category] === n.id);
        if (d?.reason) {
            n.fork = { ...n.fork, reason: d.reason, status: "decided", decisionId: d.id, alternatives: d.options.map((o) => o.name).filter((o) => o !== d.chosen).slice(0, 3) };
        }
        const note = notes[n.id];
        if (note)
            n.fork = { ...n.fork, reason: note.reason, status: "confirmed" };
    }
}
/** A plain-text version for the MCP tool and `forkpoint explain --text`. */
export function explainText(m) {
    if (m.source === "none") {
        const f = m.facts;
        return [
            `${m.project.name} has no map yet.`,
            `Ask the AI assistant in your editor: "${ASK_AI}". It reads the code and sends Forkpoint the map.`,
            f ? `Forkpoint found ${plural(f.files, "code file")}, ${plural(f.packages.length, "package")} and ${plural(f.routes.length, "HTTP route")} to start it from.` : "",
        ].filter(Boolean).join("\n");
    }
    const out = [m.summary, "", "Parts and the decision behind each (inferred = guessed from the code; confirm with the user):"];
    for (const lane of LANES) {
        const ns = m.nodes.filter((n) => n.lane === lane);
        if (!ns.length)
            continue;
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
    if (!m.flows.length)
        out.push("", "The map has no request flow.");
    return out.join("\n");
}
/** What the user types to their AI to get a map. */
export const ASK_AI = "Map this project with Forkpoint";
const plural = (n, one) => `${n} ${one}${n === 1 ? "" : "s"}`;
/** Code files outside tests, packages, and HTTP routes with router prefixes joined in. */
function readFacts(root) {
    const sources = readSources(root).filter((s) => s.side !== "test");
    const man = readManifest(root);
    const byRel = new Map(sources.map((s) => [s.rel.replace(/\.(m|c)?(t|j)sx?$|\.py$/, ""), s]));
    for (const s of sources)
        byRel.set(s.rel, s);
    const aliases = ["src", "", "app"].filter((a) => existsSync(join(root, a)));
    const routes = findRoutes(sources);
    applyMounts(routes, sources, byRel, aliases);
    return { sources, man, routes };
}
function collectFacts(root) {
    const { sources, man, routes } = readFacts(root);
    return {
        files: sources.length,
        packages: [...man.deps.keys()].slice(0, 200),
        routes: routes.slice(0, 100).map((r) => ({ method: r.method, path: r.path, file: r.file.rel, line: r.line })),
    };
}
/** The facts as text, for the AI to start from when it builds the map. */
export function scanFacts(rootDir) {
    const root = resolve(rootDir);
    const { sources, man, routes } = readFacts(root);
    const dirs = new Map();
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
