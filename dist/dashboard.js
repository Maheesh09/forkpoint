import { createServer } from "node:http";
import { DASHBOARD_HTML } from "./dashboard-ui.js";
import { practiceQuestions, stats, strength } from "./insights.js";
import { nextScenario } from "./scenarios.js";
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
    return {
        project: store.config().project,
        level: store.config().level,
        decisions: decisions.map((d) => ({ ...d, strength: strength(d) })),
        scenarios,
        stats: stats(decisions, scenarios),
    };
}
/** Handle one API request. Exported for tests; returns the JSON body. */
export async function handleApi(store, method, path, body) {
    if (method === "GET" && path === "/api/state")
        return stateOf(store);
    let m = path.match(/^\/api\/decisions\/(\d+)\/practice$/);
    if (method === "GET" && m) {
        const d = store.get(Number(m[1]));
        if (!d || d.status === "pending")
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
function send(res, status, type, body) {
    res.writeHead(status, {
        "Content-Type": type,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:",
    });
    res.end(body);
}
function readBody(req) {
    return new Promise((resolve, reject) => {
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
                return resolve({});
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            }
            catch {
                reject(new HttpError(400, "Invalid JSON"));
            }
        });
        req.on("error", reject);
    });
}
export function createDashboardServer(store) {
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
            if (!url.pathname.startsWith("/api/"))
                throw new HttpError(404, "Not found");
            // Writes need a custom header: browsers cannot send it cross-site without a CORS preflight,
            // which this server never approves, so other websites cannot change your journal.
            if (method !== "GET" && req.headers["x-forkpoint"] !== "1")
                throw new HttpError(403, "Missing X-Forkpoint header");
            const body = method === "POST" ? await readBody(req) : undefined;
            const result = await handleApi(store, method, url.pathname, body);
            send(res, 200, "application/json; charset=utf-8", JSON.stringify(result));
        }
        catch (err) {
            const status = err instanceof HttpError ? err.status : 500;
            const message = err instanceof Error ? err.message : "Server error";
            send(res, status, "application/json; charset=utf-8", JSON.stringify({ error: message }));
        }
    });
}
/** Start on the given port, or the next free one. Resolves with the URL. */
export function startDashboard(store, port = 4777, attempts = 10) {
    return new Promise((resolve, reject) => {
        const server = createDashboardServer(store);
        server.once("error", (err) => {
            if (err.code === "EADDRINUSE" && attempts > 1)
                resolve(startDashboard(store, port + 1, attempts - 1));
            else
                reject(err);
        });
        server.listen(port, "127.0.0.1", () => {
            const actual = server.address().port;
            resolve({ url: `http://localhost:${actual}`, server });
        });
    });
}
