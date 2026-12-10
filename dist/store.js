import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
export const FORKPOINT_DIR = ".forkpoint";
export class Store {
    root;
    dir;
    constructor(root) {
        this.root = root;
        this.dir = join(root, FORKPOINT_DIR);
    }
    isInitialized() {
        return existsSync(join(this.dir, "config.json"));
    }
    config() {
        return JSON.parse(readFileSync(join(this.dir, "config.json"), "utf8"));
    }
    writeConfig(config) {
        mkdirSync(this.dir, { recursive: true });
        writeJsonAtomic(join(this.dir, "config.json"), config);
    }
    load() {
        const file = join(this.dir, "decisions.json");
        if (!existsSync(file))
            return { decisions: [], scenarios: [] };
        const data = JSON.parse(readFileSync(file, "utf8"));
        return { decisions: data.decisions ?? [], scenarios: data.scenarios ?? [] };
    }
    all() {
        return this.load().decisions;
    }
    scenarios() {
        return this.load().scenarios;
    }
    get(id) {
        return this.all().find((d) => d.id === id);
    }
    pending() {
        return this.all().filter((d) => d.status === "pending");
    }
    open(input) {
        const data = this.load();
        const decisions = data.decisions;
        const id = decisions.reduce((max, d) => Math.max(max, d.id), 0) + 1;
        const decision = {
            ...input,
            id,
            slug: slugify(input.title),
            status: "pending",
            createdAt: new Date().toISOString(),
        };
        decisions.push(decision);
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
        decision.reason = update.skipped ? undefined : update.reason;
        decision.decidedAt = new Date().toISOString();
        this.save(data);
        if (decision.status === "decided")
            this.writeAdr(decision);
        return decision;
    }
    /** Rewrite the reason of a decided decision (the user refining their own words). */
    updateReason(id, reason) {
        const data = this.load();
        const decision = data.decisions.find((d) => d.id === id);
        if (!decision)
            throw new Error(`No decision with id ${id}`);
        if (decision.status !== "decided")
            throw new Error(`Decision #${id} is ${decision.status}, not decided`);
        decision.reason = reason;
        this.save(data);
        this.writeAdr(decision);
        return decision;
    }
    addScenario(input) {
        const data = this.load();
        if (!data.decisions.some((d) => d.id === input.decisionId))
            throw new Error(`No decision with id ${input.decisionId}`);
        const id = data.scenarios.reduce((max, s) => Math.max(max, s.id), 0) + 1;
        const scenario = { ...input, id, status: "open", createdAt: new Date().toISOString() };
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
    /** True when a resolved decision mentions the given term (a package name, a tool). */
    covers(term) {
        const needle = normalize(term);
        if (!needle)
            return true;
        return this.all().some((d) => {
            if (d.status === "pending")
                return false;
            const haystack = [d.title, d.chosen ?? "", ...d.keywords, ...d.options.map((o) => o.name)]
                .map(normalize)
                .join(" ");
            return haystack.includes(needle);
        });
    }
    save(data) {
        mkdirSync(this.dir, { recursive: true });
        writeJsonAtomic(join(this.dir, "decisions.json"), data);
    }
    writeAdr(d) {
        const dir = join(this.root, this.config().adrDir);
        mkdirSync(dir, { recursive: true });
        const file = join(dir, `${String(d.id).padStart(4, "0")}-${d.slug}.md`);
        writeFileSync(file, renderAdr(d));
    }
}
export function renderAdr(d) {
    const rejected = d.options.filter((o) => !sameChoice(o.name, d.chosen));
    const lines = [
        `# ${d.id}. ${d.title}`,
        "",
        `- **Status:** accepted`,
        `- **Date:** ${(d.decidedAt ?? d.createdAt).slice(0, 10)}`,
        `- **Category:** ${d.category}`,
        "",
        "## Context",
        "",
        d.context,
        "",
        "## Decision",
        "",
        `We chose **${d.chosen}**.`,
        "",
        "## Why (in my own words)",
        "",
        d.reason || "_No reason given._",
        "",
        "## Options considered",
        "",
        ...d.options.flatMap((o) => [
            `### ${o.name}${sameChoice(o.name, d.chosen) ? " (chosen)" : ""}`,
            "",
            ...o.pros.map((p) => `- ✅ ${p}`),
            ...o.cons.map((c) => `- ⚠️ ${c}`),
            "",
        ]),
    ];
    if (rejected.length) {
        lines.push("## Questions to be ready for", "", ...rejected.map((o) => `- Why not ${o.name}?`), "- What breaks first if usage grows 10x?", "- What would make you change this decision?", "");
    }
    return lines.join("\n");
}
export function sameChoice(a, b) {
    if (!a || !b)
        return false;
    const x = normalize(a);
    const y = normalize(b);
    return x === y || x.includes(y) || y.includes(x);
}
function normalize(s) {
    return s.toLowerCase().replace(/[^a-z0-9.+#/@-]+/g, " ").trim();
}
function slugify(s) {
    return (s
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 50) || "decision");
}
function writeJsonAtomic(file, value) {
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
    renameSync(tmp, file);
}
