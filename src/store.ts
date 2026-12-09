import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";

export type Level = "guided" | "challenge";

export interface Option {
  name: string;
  pros: string[];
  cons: string[];
}

export type Status = "pending" | "decided" | "skipped";

export interface Decision {
  id: number;
  slug: string;
  title: string;
  category: string;
  context: string;
  options: Option[];
  aiRecommendation?: string;
  keywords: string[];
  status: Status;
  chosen?: string;
  reason?: string;
  createdAt: string;
  decidedAt?: string;
}

export interface Config {
  version: 1;
  project: string;
  level: Level;
  adrDir: string;
}

interface Data {
  decisions: Decision[];
}

export const FORKPOINT_DIR = ".forkpoint";

export class Store {
  readonly dir: string;

  constructor(readonly root: string) {
    this.dir = join(root, FORKPOINT_DIR);
  }

  isInitialized(): boolean {
    return existsSync(join(this.dir, "config.json"));
  }

  config(): Config {
    return JSON.parse(readFileSync(join(this.dir, "config.json"), "utf8"));
  }

  writeConfig(config: Config): void {
    mkdirSync(this.dir, { recursive: true });
    writeJsonAtomic(join(this.dir, "config.json"), config);
  }

  all(): Decision[] {
    const file = join(this.dir, "decisions.json");
    if (!existsSync(file)) return [];
    return (JSON.parse(readFileSync(file, "utf8")) as Data).decisions;
  }

  get(id: number): Decision | undefined {
    return this.all().find((d) => d.id === id);
  }

  pending(): Decision[] {
    return this.all().filter((d) => d.status === "pending");
  }

  open(input: Omit<Decision, "id" | "slug" | "status" | "createdAt">): Decision {
    const decisions = this.all();
    const id = decisions.reduce((max, d) => Math.max(max, d.id), 0) + 1;
    const decision: Decision = {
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

  resolve(id: number, update: { chosen?: string; reason?: string; skipped: boolean }): Decision {
    const decisions = this.all();
    const decision = decisions.find((d) => d.id === id);
    if (!decision) throw new Error(`No decision with id ${id}`);
    decision.status = update.skipped ? "skipped" : "decided";
    decision.chosen = update.skipped ? undefined : update.chosen;
    decision.reason = update.skipped ? undefined : update.reason;
    decision.decidedAt = new Date().toISOString();
    this.save(decisions);
    if (decision.status === "decided") this.writeAdr(decision);
    return decision;
  }

  /** True when a resolved decision mentions the given term (a package name, a tool). */
  covers(term: string): boolean {
    const needle = normalize(term);
    if (!needle) return true;
    return this.all().some((d) => {
      if (d.status === "pending") return false;
      const haystack = [d.title, d.chosen ?? "", ...d.keywords, ...d.options.map((o) => o.name)]
        .map(normalize)
        .join(" ");
      return haystack.includes(needle);
    });
  }

  private save(decisions: Decision[]): void {
    mkdirSync(this.dir, { recursive: true });
    writeJsonAtomic(join(this.dir, "decisions.json"), { decisions } satisfies Data);
  }

  private writeAdr(d: Decision): void {
    const dir = join(this.root, this.config().adrDir);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${String(d.id).padStart(4, "0")}-${d.slug}.md`);
    writeFileSync(file, renderAdr(d));
  }
}

export function renderAdr(d: Decision): string {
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
    lines.push(
      "## Questions to be ready for",
      "",
      ...rejected.map((o) => `- Why not ${o.name}?`),
      "- What breaks first if usage grows 10x?",
      "- What would make you change this decision?",
      "",
    );
  }
  return lines.join("\n");
}

export function sameChoice(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const x = normalize(a);
  const y = normalize(b);
  return x === y || x.includes(y) || y.includes(x);
}

function normalize(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9.+#/@-]+/g, " ").trim();
}

function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 50) || "decision"
  );
}

function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  renameSync(tmp, file);
}
