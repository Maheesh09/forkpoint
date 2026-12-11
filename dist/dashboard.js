import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { isAbsolute, join, relative, resolve } from "node:path";
import { DASHBOARD_HTML, EXPLAIN_HTML } from "./dashboard-ui.js";
import { answerDrift, findDrift } from "./drift.js";
import { explain } from "./explain.js";
import { renderDecisions, renderViva } from "./export.js";
import { forkpointHome, listProjects, MODES, readConfig, writeConfig } from "./home.js";
import { practiceQuestions, reviewState, stats, strength } from "./insights.js";
import { HALF_LIFE_DAYS, readProfile, record, STAGE_NAMES, STRONG_AT, STRONG_DAYS, summarize } from "./profile.js";
import { nextScenario } from "./scenarios.js";
import { Store } from "./store.js";
const MAX_BODY = 64 * 1024;
const ALLOWED_HOSTS = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
class HttpError extends Error {
    status;
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}
export function stateOf(store) {
    const decisions = store.all();
    const scenarios = store.scenarios();
    const checks = store.checks();
    return {
        project: { id: store.project.id, name: store.project.name, root: store.project.root, remote: store.project.remote },
        mode: readConfig().mode,
        decisions: decisions.map((d) => ({ ...d, strength: strength(d), review: reviewState(d) })),
        scenarios,
        checks,
        recaps: store.recaps(),
        lastCall: store.lastCall(),
        drift: safeDrift(store),
        stats: stats(decisions, scenarios, checks),
    };
}
function safeDrift(store) {
    try {
        return findDrift(store);
    }
    catch {
        return [];
    }
}
function storeOf(query, fallback, focus) {
    const id = query.get("project") || fallback || listProjects()[0]?.id;
    const store = id ? Store.byId(id, focus) : undefined;
    if (!store)
        throw new HttpError(404, "No project yet. Make a decision with your AI assistant first.");
    return store;
}
/** Recent commits touching each linked file, so a decision links to the code that implements it. */
export function codeLinks(store, files) {
    const root = store.root;
    return files.map((file) => {
        const abs = resolve(root, file);
        const inside = !relative(root, abs).startsWith("..") && !isAbsolute(relative(root, abs));
        const exists = inside && existsSync(abs);
        let commits = [];
        if (exists && existsSync(join(root, ".git"))) {
            const res = spawnSync("git", ["log", "-n", "3", "--format=%h%x09%as%x09%s", "--", abs], { cwd: root, encoding: "utf8", timeout: 5000 });
            if (res.status === 0) {
                commits = res.stdout
                    .trim()
                    .split("\n")
                    .filter(Boolean)
                    .map((line) => {
                    const [hash, date, ...subject] = line.split("\t");
                    return { hash, date, subject: subject.join("\t") };
                });
            }
        }
        return { path: file, exists, commits };
    });
}
/** Handle one API request. Exported for tests; returns the JSON body (or a string for exports). */
export async function handleApi(method, path, query, body, fallbackProject, explainRoot) {
    if (method === "GET" && path === "/api/projects") {
        return { projects: listProjects(), default: fallbackProject ?? listProjects()[0]?.id };
    }
    if (method === "GET" && path === "/api/profile") {
        const p = readProfile();
        return {
            topics: summarize(p),
            history: p.history.slice(-60).reverse(),
            strongAt: STRONG_AT,
            strongDays: STRONG_DAYS,
            halfLifeDays: HALF_LIFE_DAYS,
            stages: Object.values(STAGE_NAMES),
            mode: readConfig().mode,
        };
    }
    if (method === "POST" && path === "/api/mode") {
        if (!MODES.includes(body?.mode))
            throw new HttpError(400, `mode must be one of ${MODES.join(", ")}`);
        return writeConfig({ mode: body.mode });
    }
    if (path === "/api/explain" || path === "/api/explain/note") {
        // The folder comes from the command line or a known journal, never from the page, so a page can't read other folders.
        // A focus (subfolder) is checked by the Store: it must be a folder inside the project.
        const store = query.get("project") || !explainRoot ? storeOf(query, fallbackProject, query.get("focus") ?? undefined) : new Store(explainRoot);
        // `journal` lets the page subscribe to live updates even when it was opened without ?project=.
        if (method === "GET" && path === "/api/explain")
            return { ...explain(store.focusDir, store), journal: store.project.id };
        if (method === "POST") {
            const node = typeof body?.node === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/.test(body.node) ? body.node : "";
            if (!node)
                throw new HttpError(400, "node is required");
            const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
            if (reason.length > 600)
                throw new HttpError(400, "reason is too long");
            return store.setExplainNote(node, reason || undefined);
        }
    }
    const store = storeOf(query, fallbackProject);
    if (method === "GET" && path === "/api/state")
        return stateOf(store);
    if (method === "GET" && path === "/api/export") {
        const kind = query.get("kind") === "viva" ? "viva" : "decisions";
        return { filename: kind === "viva" ? "VIVA-PACK.md" : "DECISIONS.md", markdown: kind === "viva" ? renderViva(store) : renderDecisions(store) };
    }
    let m = path.match(/^\/api\/decisions\/(\d+)\/(practice|code)$/);
    if (method === "GET" && m) {
        const d = store.get(Number(m[1]));
        if (!d)
            throw new HttpError(404, "No decision with that id");
        if (m[2] === "code")
            return { files: codeLinks(store, d.files ?? []) };
        if (d.status === "pending")
            throw new HttpError(404, "No resolved decision with that id");
        return { decision: d, questions: practiceQuestions(d) };
    }
    m = path.match(/^\/api\/decisions\/(\d+)\/reason$/);
    if (method === "POST" && m) {
        const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
        if (!reason)
            throw new HttpError(400, "reason is required");
        if (reason.length > 2000)
            throw new HttpError(400, "reason is too long");
        return store.updateReason(Number(m[1]), reason);
    }
    m = path.match(/^\/api\/decisions\/(\d+)\/drift$/);
    if (method === "POST" && m) {
        if (typeof body?.intentional !== "boolean")
            throw new HttpError(400, "intentional must be true or false");
        if (!body.intentional)
            return answerDrift(store, Number(m[1]), { intentional: false });
        const now = typeof body?.now === "string" ? body.now.trim() : "";
        const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
        if (!now)
            throw new HttpError(400, "Say what the project uses now");
        if (now.length > 80 || reason.length > 2000)
            throw new HttpError(400, "Too long");
        const r = answerDrift(store, Number(m[1]), { intentional: true, now, reason, source: "dashboard" });
        if ("next" in r)
            record(r.next.category, { kind: "decided", quality: r.next.reasonQuality ?? "none" }, store.project.id);
        return r;
    }
    m = path.match(/^\/api\/decisions\/(\d+)\/review$/);
    if (method === "POST" && m) {
        const result = body?.result;
        if (!["correct", "partial", "wrong"].includes(result))
            throw new HttpError(400, "result must be correct, partial or wrong");
        const d = store.addReview(Number(m[1]), result);
        record(d.category, { kind: "check", result }, store.project.id);
        return { ...d, strength: strength(d), review: reviewState(d) };
    }
    if (method === "POST" && path === "/api/scenarios/next") {
        const id = body?.decisionId;
        const next = nextScenario(store, typeof id === "number" ? id : undefined);
        if (!next)
            throw new HttpError(404, "Make a decision first. Scenarios are built from your decisions.");
        return next;
    }
    m = path.match(/^\/api\/scenarios\/(\d+)\/answer$/);
    if (method === "POST" && m) {
        const answer = typeof body?.answer === "string" ? body.answer.trim() : "";
        if (!answer)
            throw new HttpError(400, "answer is required");
        if (answer.length > 4000)
            throw new HttpError(400, "answer is too long");
        return store.answerScenario(Number(m[1]), { answer });
    }
    throw new HttpError(404, "Not found");
}
const SECURITY_HEADERS = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    // frame-ancestors: other websites can't frame the dashboard to trick clicks (clickjacking).
    // VS Code's Simple Browser (and its forks, like Cursor) show it in a webview frame, so those stay allowed.
    "Content-Security-Policy": "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; " +
        "base-uri 'none'; form-action 'none'; frame-ancestors 'self' vscode-webview: vscode-file:",
    "Cross-Origin-Opener-Policy": "same-origin",
    // Other sites can't pull API responses in with <script> or <img> tags.
    "Cross-Origin-Resource-Policy": "same-origin",
};
function send(res, status, type, body) {
    res.writeHead(status, { "Content-Type": type, ...SECURITY_HEADERS });
    res.end(body);
}
function readBody(req) {
    return new Promise((resolveBody, reject) => {
        let size = 0;
        const chunks = [];
        req.on("data", (c) => {
            size += c.length;
            if (size > MAX_BODY) {
                reject(new HttpError(413, "Body too large"));
                req.destroy();
            }
            else
                chunks.push(c);
        });
        req.on("end", () => {
            if (!chunks.length)
                return resolveBody({});
            try {
                resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            }
            catch {
                reject(new HttpError(400, "Invalid JSON"));
            }
        });
        req.on("error", reject);
    });
}
/** A fingerprint of the files behind a project's view; when it changes, open pages are told to refresh. */
function fingerprint(projectId) {
    const files = [join(forkpointHome(), "profile.json"), join(forkpointHome(), "config.json")];
    if (projectId && /^[a-z0-9-]+$/.test(projectId)) {
        const dir = join(forkpointHome(), "projects", projectId);
        files.push(join(dir, "decisions.json"), join(dir, "recaps.json"), join(dir, "activity.json"), join(dir, "drift.json"));
        // Explain maps and notes (one pair per mapped folder), so the walkthrough appears when the AI sends it.
        try {
            for (const f of readdirSync(dir).sort())
                if (/^explain.*\.json$/.test(f))
                    files.push(join(dir, f));
        }
        catch {
            // no journal yet
        }
    }
    return files
        .map((f) => {
        try {
            const s = statSync(f);
            return `${s.mtimeMs}:${s.size}`;
        }
        catch {
            return "-";
        }
    })
        .join("|");
}
/** Server-sent events: live updates instead of polling from the page. */
function events(req, res, projectId) {
    res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "keep-alive", ...SECURITY_HEADERS });
    res.write("retry: 2000\n\n");
    let last = fingerprint(projectId);
    let idle = 0;
    const timer = setInterval(() => {
        const now = fingerprint(projectId);
        if (now !== last) {
            last = now;
            idle = 0;
            res.write(`event: change\ndata: {}\n\n`);
        }
        else if (++idle >= 25) {
            idle = 0;
            res.write(": ping\n\n");
        }
    }, 1000);
    req.on("close", () => clearInterval(timer));
}
/**
 * The API only answers the dashboard's own pages. Browsers say where a request comes from
 * (Origin, Sec-Fetch-Site); a request from any other site, or another localhost port, is refused,
 * so a web page can't read your journal, run git or the project scan, or hold event streams open.
 * Tools that send neither header (curl, scripts) are not browsers and are let through.
 */
function checkSameOrigin(req) {
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== `http://${req.headers.host}`)
        throw new HttpError(403, "Forbidden origin");
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin" && site !== "none")
        throw new HttpError(403, "Forbidden cross-site request");
}
export function createDashboardServer(opts = {}) {
    return createServer(async (req, res) => {
        try {
            // Only answer requests addressed to localhost (blocks DNS-rebinding attacks).
            if (!ALLOWED_HOSTS.test(req.headers.host ?? ""))
                throw new HttpError(403, "Forbidden host");
            const url = new URL(req.url ?? "/", "http://localhost");
            const method = req.method ?? "GET";
            if (method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
                return send(res, 200, "text/html; charset=utf-8", DASHBOARD_HTML);
            }
            if (method === "GET" && url.pathname === "/explain")
                return send(res, 200, "text/html; charset=utf-8", EXPLAIN_HTML);
            if (!url.pathname.startsWith("/api/"))
                throw new HttpError(404, "Not found");
            checkSameOrigin(req);
            if (method === "GET" && url.pathname === "/api/events")
                return events(req, res, url.searchParams.get("project") || opts.project || null);
            // Writes need a custom header: browsers cannot send it cross-site without a CORS preflight,
            // which this server never approves, so other websites cannot change your journal.
            if (method !== "GET" && req.headers["x-forkpoint"] !== "1")
                throw new HttpError(403, "Missing X-Forkpoint header");
            const body = method === "POST" ? await readBody(req) : undefined;
            const result = await handleApi(method, url.pathname, url.searchParams, body, opts.project, opts.explainRoot);
            send(res, 200, "application/json; charset=utf-8", JSON.stringify(result));
        }
        catch (err) {
            const status = err instanceof HttpError ? err.status : 500;
            const message = err instanceof Error ? err.message : "Server error";
            if (!res.headersSent)
                send(res, status, "application/json; charset=utf-8", JSON.stringify({ error: message }));
        }
    });
}
/** Start on the given port, or the next free one. Resolves with the URL. */
export function startDashboard(opts = {}, attempts = 10) {
    const port = opts.port ?? 4777;
    return new Promise((resolveStart, reject) => {
        const server = createDashboardServer(opts);
        server.once("error", (err) => {
            if (err.code === "EADDRINUSE" && attempts > 1)
                resolveStart(startDashboard({ ...opts, port: port + 1 }, attempts - 1));
            else
                reject(err);
        });
        server.listen(port, "127.0.0.1", () => {
            const actual = server.address().port;
            resolveStart({ url: `http://localhost:${actual}`, server });
        });
    });
}
