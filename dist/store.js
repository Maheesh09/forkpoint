import { cpSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { forkpointHome, identifyProject, projectsDir, readJson, slug as slugify, writeJsonAtomic } from "./home.js";
export const TOPICS = [
    "library",
    "database",
    "data-model",
    "api-style",
    "communication",
    "auth",
    "caching",
    "concurrency",
    "architecture",
    "error-handling",
    "testing",
    "infrastructure",
    "ui",
    "other",
];
/** The v0.2 per-project folder. Imported once into the home journal, then left alone. */
export const LEGACY_DIR = ".forkpoint";
/**
 * One project's journal, stored under ~/.forkpoint/projects/<name>-<hash>/.
 * Pass the project root (or any folder inside it) or an already identified project.
 */
export class Store {
    project;
    dir;
    /** Set when a v0.2 `.forkpoint/` folder was imported by this instance. */
    migrated = false;
    constructor(rootOrProject) {
        this.project = typeof rootOrProject === "string" ? identifyProject(rootOrProject) : rootOrProject;
        this.dir = join(projectsDir(), this.project.id);
        this.migrateLegacy();
    }
    /** Open a journal by its id (the folder name under ~/.forkpoint/projects). */
    static byId(id) {
        if (!/^[a-z0-9-]+$/.test(id))
            return undefined;
        const info = readJson(join(projectsDir(), id, "project.json"));
        return info ? new Store({ ...info, id }) : undefined;
    }
    get root() {
        return this.project.root;
    }
    /** True once anything has been recorded for this project. */
    exists() {
        return existsSync(join(this.dir, "decisions.json"));
    }
    load() {
        const data = readJson(join(this.dir, "decisions.json"));
        return { decisions: data?.decisions ?? [], scenarios: data?.scenarios ?? [], checks: data?.checks ?? [] };
    }
    save(data) {
        writeJsonAtomic(join(this.dir, "project.json"), {
            name: this.project.name,
            root: this.project.root,
            remote: this.project.remote,
        });
        writeJsonAtomic(join(this.dir, "decisions.json"), { version: 2, ...data });
    }
    /** Write project.json so the dashboard can find this project by id, even before any decision. */
    remember() {
        writeJsonAtomic(join(this.dir, "project.json"), { name: this.project.name, root: this.project.root, remote: this.project.remote });
    }
    /** The architecture map the user's AI built with forkpoint_explain, if any. */
    explainMap() {
        const saved = readJson(join(this.dir, "explain-map.json"));
        return saved?.version === 1 && saved.map ? saved : undefined;
    }
    saveExplainMap(saved) {
        this.remember();
        writeJsonAtomic(join(this.dir, "explain-map.json"), saved);
    }
    /** Reasons the user confirmed or rewrote on the `forkpoint explain` map, by node id. */
    explainNotes() {
        return readJson(join(this.dir, "explain.json")) ?? {};
    }
    setExplainNote(node, reason) {
        const notes = this.explainNotes();
        if (reason)
            notes[node] = { reason, at: new Date().toISOString() };
        else
            delete notes[node];
        this.remember();
        writeJsonAtomic(join(this.dir, "explain.json"), notes);
        return notes;
    }
    all() {
        return this.load().decisions;
    }
    scenarios() {
        return this.load().scenarios;
    }
    checks() {
        return this.load().checks;
    }
    get(id) {
        return this.all().find((d) => d.id === id);
    }
    pending() {
        return this.all().filter((d) => d.status === "pending");
    }
    open(input) {
        const data = this.load();
        const id = nextId(data.decisions);
        const decision = {
            ...input,
            id,
            slug: slugify(input.title) || "decision",
            status: "pending",
            createdAt: new Date().toISOString(),
        };
        data.decisions.push(decision);
        this.save(data);
        return decision;
    }
    resolve(id, update) {
        const data = this.load();
        const decision = data.decisions.find((d) => d.id === id);
        if (!decision)
            throw new Error(`No decision with id ${id}`);
        decision.status = update.skipped ? "skipped" : "decided";
        decision.chosen = update.skipped ? undefined : update.chosen;
        decision.reason = update.skipped ? undefined : update.reason?.trim() || undefined;
        decision.reasonQuality = update.skipped ? undefined : update.reasonQuality ?? rateReason(decision.reason);
        decision.by = update.by ?? "user";
        decision.decidedAt = new Date().toISOString();
        this.save(data);
        return decision;
    }
    /** Rewrite the reason of a decided decision (the user refining their own words). */
    updateReason(id, reason) {
        return this.mutate(id, (d) => {
            if (d.status !== "decided")
                throw new Error(`Decision #${id} is ${d.status}, not decided`);
            d.reason = reason;
            d.reasonQuality = rateReason(reason);
            d.by = "user";
        });
    }
    linkFiles(id, files) {
        return this.mutate(id, (d) => {
            d.files = [...new Set([...(d.files ?? []), ...files.map((f) => f.replace(/\\/g, "/"))])].slice(0, 50);
        });
    }
    addReview(id, result) {
        return this.mutate(id, (d) => {
            if (d.status === "pending")
                throw new Error(`Decision #${id} is still pending`);
            d.reviews = [...(d.reviews ?? []), { at: new Date().toISOString(), result }].slice(-20);
        });
    }
    mutate(id, edit) {
        const data = this.load();
        const decision = data.decisions.find((d) => d.id === id);
        if (!decision)
            throw new Error(`No decision with id ${id}`);
        edit(decision);
        this.save(data);
        return decision;
    }
    addScenario(input) {
        const data = this.load();
        if (!data.decisions.some((d) => d.id === input.decisionId))
            throw new Error(`No decision with id ${input.decisionId}`);
        const scenario = { ...input, id: nextId(data.scenarios), status: "open", createdAt: new Date().toISOString() };
        data.scenarios.push(scenario);
        this.save(data);
        return scenario;
    }
    /** Save the user's answer, and optionally the review (verdict + lesson) from the AI. */
    answerScenario(id, update) {
        const data = this.load();
        const scenario = data.scenarios.find((s) => s.id === id);
        if (!scenario)
            throw new Error(`No scenario with id ${id}`);
        if (update.answer !== undefined) {
            scenario.answer = update.answer;
            scenario.answeredAt = new Date().toISOString();
        }
        if (update.verdict)
            scenario.verdict = update.verdict;
        if (update.lesson !== undefined)
            scenario.lesson = update.lesson;
        scenario.status = scenario.verdict ? "reviewed" : scenario.answer ? "answered" : "open";
        this.save(data);
        return scenario;
    }
    addCheck(input) {
        const data = this.load();
        const check = { ...input, id: nextId(data.checks), at: new Date().toISOString() };
        data.checks.push(check);
        this.save(data);
        return check;
    }
    recaps() {
        return readJson(join(this.dir, "recaps.json")) ?? [];
    }
    addRecap(input) {
        const recaps = this.recaps();
        const recap = { ...input, id: nextId(recaps), at: new Date().toISOString() };
        recaps.push(recap);
        writeJsonAtomic(join(this.dir, "recaps.json"), recaps);
        if (!this.exists())
            this.save(this.load());
        return recap;
    }
    /** True when a resolved decision mentions the given term (a package name, a tool). */
    covers(term) {
        const needle = normalize(term);
        if (!needle)
            return true;
        return this.all().some((d) => {
            if (d.status === "pending")
                return false;
            const haystack = [d.title, d.chosen ?? "", ...d.keywords, ...d.options.map((o) => o.name)].map(normalize).join(" ");
            return haystack.includes(needle);
        });
    }
    /**
     * A decision already on record that asks the same question, so the server can skip it instead of
     * asking twice (and the AI never needs to list decisions itself).
     */
    findSimilar(title, topic, optionNames = []) {
        const words = titleWords(title);
        const names = new Set(optionNames.map(normalize));
        let best;
        for (const d of this.all()) {
            const sim = jaccard(words, titleWords(d.title));
            const overlap = d.options.filter((o) => names.has(normalize(o.name))).length;
            const sameTopic = d.category === topic;
            const score = sameTopic ? Math.max(sim, overlap >= 2 ? 0.75 : 0) : sim - 0.25;
            if (score >= 0.55 && (!best || score > best.score))
                best = { d, score };
        }
        return best?.d;
    }
    /** Import a v0.2 `.forkpoint/` folder from the project, once. */
    migrateLegacy() {
        const legacy = join(this.project.root, LEGACY_DIR, "decisions.json");
        if (!existsSync(legacy) || this.exists())
            return;
        let data;
        try {
            data = JSON.parse(readFileSync(legacy, "utf8"));
        }
        catch {
            return;
        }
        const decisions = (data.decisions ?? []).map((d) => ({
            ...d,
            reasonQuality: d.status === "decided" ? d.reasonQuality ?? rateReason(d.reason) : undefined,
            by: d.by ?? "user",
        }));
        this.save({ decisions, scenarios: data.scenarios ?? [], checks: data.checks ?? [] });
        this.migrated = true;
    }
}
/** The path of a project's v0.2 folder, if it still exists. */
export function legacyFolder(root) {
    const dir = join(root, LEGACY_DIR);
    return existsSync(join(dir, "decisions.json")) || existsSync(join(dir, "config.json")) ? dir : undefined;
}
/**
 * Move a project's v0.2 `.forkpoint/` folder out of the project, into ~/.forkpoint/backups, once the
 * home journal holds everything it had. Returns the backup path, or undefined if nothing was moved.
 */
export function archiveLegacyFolder(store) {
    const dir = legacyFolder(store.root);
    if (!dir)
        return undefined;
    const old = readJson(join(dir, "decisions.json"))?.decisions?.length ?? 0;
    if (store.all().length < old)
        return undefined;
    const dest = join(forkpointHome(), "backups", `${store.project.id}-v0.2-${new Date().toISOString().slice(0, 10)}-${Date.now() % 100000}`);
    // Copy then delete: a rename fails when the project and the home folder are on different drives.
    cpSync(dir, dest, { recursive: true });
    rmSync(dir, { recursive: true, force: true });
    return dest;
}
function nextId(items) {
    return items.reduce((max, x) => Math.max(max, x.id), 0) + 1;
}
const TRADEOFF_HINTS = /\b(because|since|so that|but|whereas|instead|than|vs\.?|versus|trade-?off|cost|scale|scaling|latency|throughput|simpl\w*|complex\w*|overhead|consisten\w*|reliab\w*|secur\w*|revok\w*|fast(er)?|slow(er)?|cheap(er)?|expensive|later|team|maintain\w*|stateless|real-?time|offline|memory|bandwidth|downtime|lock-?in|learn\w*|needs?|requir\w*|transaction\w*|joins?|constraint\w*|budget|deadline)\b/i;
/**
 * Fallback rating when the AI did not rate the reason (old journals, the editor, the dashboard).
 * The AI's rating is preferred: it reads meaning, this only reads words.
 */
export function rateReason(reason) {
    const r = reason?.trim() ?? "";
    if (!r)
        return "none";
    const words = r.split(/\s+/).length;
    return words >= 5 && TRADEOFF_HINTS.test(r) ? "tradeoff" : "vague";
}
/** Option letter → index: "C", "c.", "(b)", "option B", "B because …". Undefined when it is not a letter answer. */
export function letterIndex(answer) {
    const m = answer.trim().match(/^\(?(?:option\s+)?([a-d])(?:\)|\.|:|,|-|–|\s+because\b|\s*$)/i);
    return m ? m[1].toLowerCase().charCodeAt(0) - 97 : undefined;
}
/** Map a reply (a letter, an option name, or free text) to what the user chose. */
export function resolveAnswer(d, answer) {
    const trimmed = answer.trim();
    const i = letterIndex(trimmed);
    if (i !== undefined && d.options[i])
        return { chosen: d.options[i].name, custom: false };
    // A short reply naming an option ("the websockets one") picks it; a longer one is the user's own approach.
    const short = trimmed.split(/\s+/).length <= 4;
    const byName = d.options.find((o) => normalize(o.name) === normalize(trimmed)) ?? (short ? d.options.find((o) => sameChoice(o.name, trimmed)) : undefined);
    if (byName)
        return { chosen: byName.name, custom: false };
    return { chosen: trimmed, custom: true };
}
export function sameChoice(a, b) {
    if (!a || !b)
        return false;
    const x = normalize(a);
    const y = normalize(b);
    if (!x || !y)
        return false;
    return x === y || (y.length >= 3 && x.includes(y)) || (x.length >= 3 && y.includes(x));
}
/** One line describing an option's tradeoff, for both v0.3 and imported v0.2 options. */
export function tradeoffLine(o) {
    if (o.tradeoff)
        return o.tradeoff;
    return [...(o.pros ?? []).slice(0, 1), ...(o.cons ?? []).slice(0, 1)].join(", ");
}
/** The known costs of an option. */
export function optionCons(o) {
    if (o.cons?.length)
        return o.cons;
    const parts = o.tradeoff?.split(/,|;| but /).map((p) => p.trim()).filter(Boolean) ?? [];
    return parts.length > 1 ? parts.slice(1) : parts;
}
/** The known strengths of an option. */
export function optionPros(o) {
    if (o.pros?.length)
        return o.pros;
    const parts = o.tradeoff?.split(/,|;| but /).map((p) => p.trim()).filter(Boolean) ?? [];
    return parts.length > 1 ? parts.slice(0, 1) : [];
}
export function normalize(s) {
    return s.toLowerCase().replace(/[^a-z0-9.+#/@-]+/g, " ").trim();
}
const STOP = new Set(["the", "a", "an", "for", "of", "to", "in", "on", "and", "or", "should", "how", "which", "what", "we", "use", "do", "is", "be", "with"]);
function titleWords(title) {
    return new Set(normalize(title)
        .split(/\s+/)
        .map((w) => w.replace(/s$/, ""))
        .filter((w) => w && !STOP.has(w)));
}
function jaccard(a, b) {
    if (!a.size || !b.size)
        return 0;
    let inter = 0;
    for (const w of a)
        if (b.has(w))
            inter++;
    return inter / (a.size + b.size - inter);
}
