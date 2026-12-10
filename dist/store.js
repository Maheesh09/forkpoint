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
    all() {
        const file = join(this.dir, "decisions.json");
        if (!existsSync(file))
            return [];
        return JSON.parse(readFileSync(file, "utf8")).decisions;
    }
    get(id) {
        return this.all().find((d) => d.id === id);
    }
    pending() {
        return this.all().filter((d) => d.status === "pending");
    }
    open(input) {
        const decisions = this.all();
        const id = decisions.reduce((max, d) => Math.max(max, d.id), 0) + 1;
        const decision = {
            ...input,
            id,
            slug: slugify(input.title),
            status: "pending",
            createdAt: new Date().toISOString(),
        };
        decisions.push(decision);
        this.save(decisions);
        return decision;
    }
    resolve(id, update) {
        const decisions = this.all();
        const decision = decisions.find((d) => d.id === id);
        if (!decision)
            throw new Error(`No decision with id ${id}`);
        decision.status = update.skipped ? "skipped" : "decided";
        decision.chosen = update.skipped ? undefined : update.chosen;
        decision.reason = update.skipped ? undefined : update.reason;
        decision.decidedAt = new Date().toISOString();
        this.save(decisions);
        if (decision.status === "decided")
            this.writeAdr(decision);
        return decision;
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
    save(decisions) {
        mkdirSync(this.dir, { recursive: true });
        writeJsonAtomic(join(this.dir, "decisions.json"), { decisions });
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
