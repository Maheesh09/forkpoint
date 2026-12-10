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
  /** "ai" when opened by an AI assistant, "editor" when recorded from the VS Code extension. */
  source?: "ai" | "editor";
}

export type ScenarioStatus = "open" | "answered" | "reviewed";
export type Verdict = "solid" | "partial" | "missed";

export interface Scenario {
  id: number;
  decisionId: number;
  title: string;
  story: string;
  question: string;
  status: ScenarioStatus;
  answer?: string;
  verdict?: Verdict;
  lesson?: string;
  createdAt: string;
  answeredAt?: string;
}

export interface Config {
  version: 1;
  project: string;
  level: Level;
  adrDir: string;
  /** Hours after a decision before its consequence scenarios unlock. */
  scenarioDelayHours?: number;
}

interface Data {
  decisions: Decision[];
  scenarios?: Scenario[];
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

  private load(): Required<Data> {
    const file = join(this.dir, "decisions.json");
    if (!existsSync(file)) return { decisions: [], scenarios: [] };
    const data = JSON.parse(readFileSync(file, "utf8")) as Data;
    return { decisions: data.decisions ?? [], scenarios: data.scenarios ?? [] };
  }

  all(): Decision[] {
    return this.load().decisions;
  }

  scenarios(): Scenario[] {
    return this.load().scenarios;
  }

  get(id: number): Decision | undefined {
    return this.all().find((d) => d.id === id);
  }

  pending(): Decision[] {
    return this.all().filter((d) => d.status === "pending");
  }

  open(input: Omit<Decision, "id" | "slug" | "status" | "createdAt">): Decision {
    const data = this.load();
    const decisions = data.decisions;
    const id = decisions.reduce((max, d) => Math.max(max, d.id), 0) + 1;
    const decision: Decision = {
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

  resolve(id: number, update: { chosen?: string; reason?: string; skipped: boolean }): Decision {
    const data = this.load();
    const decision = data.decisions.find((d) => d.id === id);
    if (!decision) throw new Error(`No decision with id ${id}`);
    decision.status = update.skipped ? "skipped" : "decided";
    decision.chosen = update.skipped ? undefined : update.chosen;
    decision.reason = update.skipped ? undefined : update.reason;
    decision.decidedAt = new Date().toISOString();
    this.save(data);
    if (decision.status === "decided") this.writeAdr(decision);
    return decision;
  }

  /** Rewrite the reason of a decided decision (the user refining their own words). */
  updateReason(id: number, reason: string): Decision {
    const data = this.load();
    const decision = data.decisions.find((d) => d.id === id);
    if (!decision) throw new Error(`No decision with id ${id}`);
    if (decision.status !== "decided") throw new Error(`Decision #${id} is ${decision.status}, not decided`);
    decision.reason = reason;
    this.save(data);
    this.writeAdr(decision);
    return decision;
  }

  addScenario(input: Pick<Scenario, "decisionId" | "title" | "story" | "question">): Scenario {
    const data = this.load();
    if (!data.decisions.some((d) => d.id === input.decisionId)) throw new Error(`No decision with id ${input.decisionId}`);
    const id = data.scenarios.reduce((max, s) => Math.max(max, s.id), 0) + 1;
    const scenario: Scenario = { ...input, id, status: "open", createdAt: new Date().toISOString() };
    data.scenarios.push(scenario);
    this.save(data);
    return scenario;
  }

  /** Save the user's answer, and optionally the review (verdict + lesson) from the AI. */
  answerScenario(id: number, update: { answer?: string; verdict?: Verdict; lesson?: string }): Scenario {
    const data = this.load();
    const scenario = data.scenarios.find((s) => s.id === id);
    if (!scenario) throw new Error(`No scenario with id ${id}`);
    if (update.answer !== undefined) {
      scenario.answer = update.answer;
      scenario.answeredAt = new Date().toISOString();
    }
    if (update.verdict) scenario.verdict = update.verdict;
    if (update.lesson !== undefined) scenario.lesson = update.lesson;
    scenario.status = scenario.verdict ? "reviewed" : scenario.answer ? "answered" : "open";
    this.save(data);
    return scenario;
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

  private save(data: Required<Data>): void {
    mkdirSync(this.dir, { recursive: true });
    writeJsonAtomic(join(this.dir, "decisions.json"), data satisfies Data);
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
