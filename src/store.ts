import { cpSync, existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute, join, relative, resolve } from "node:path";
import { forkpointHome, identifyProject, ProjectInfo, projectsDir, readJson, slug as slugify, withFileLock, writeJsonAtomic } from "./home.js";
import { asArray, asRecord, readVersioned, Schema, upgrade, writeVersioned } from "./schema.js";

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
] as const;
export type Topic = (typeof TOPICS)[number];

export interface Option {
  name: string;
  /** v0.3: one line of tradeoff. */
  tradeoff?: string;
  /** v0.2 journals carried pros and cons lists; kept for imported decisions. */
  pros?: string[];
  cons?: string[];
}

export type Status = "pending" | "decided" | "skipped";
/** How well the user's reason shows understanding, rated by the AI when it records the answer. */
export type ReasonQuality = "none" | "vague" | "tradeoff";
export type CheckResult = "correct" | "partial" | "wrong" | "skipped";
export type Verdict = "solid" | "partial" | "missed";

export interface Review {
  at: string;
  result: Exclude<CheckResult, "skipped">;
}

export interface Decision {
  id: number;
  slug: string;
  title: string;
  /** The topic, used by the skill profile. Called "category" since v0.1. */
  category: string;
  context?: string;
  options: Option[];
  aiRecommendation?: string;
  keywords: string[];
  status: Status;
  chosen?: string;
  reason?: string;
  reasonQuality?: ReasonQuality;
  /** "auto": decided by the AI because the user is strong on the topic (adaptive mode) or it was minor (quick mode). */
  by?: "user" | "auto";
  major?: boolean;
  /** Files that implement the decision, linked by the AI. */
  files?: string[];
  /** Spaced-review answers (dashboard practice). */
  reviews?: Review[];
  createdAt: string;
  decidedAt?: string;
  /** "ai" when raised by an AI assistant, "editor" when recorded from the VS Code extension. */
  source?: "ai" | "editor" | "dashboard";
  /** This decision replaced an earlier one after the code drifted from it (the user changed their mind). */
  supersedes?: number;
  /** A later decision replaced this one. It stays in the journal as history but no longer counts. */
  supersededBy?: number;
}

export type ScenarioStatus = "open" | "answered" | "reviewed";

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

/** A quick recall check asked after a feature. */
export interface Check {
  id: number;
  decisionId?: number;
  topic: string;
  question: string;
  result: CheckResult;
  at: string;
}

export interface Recap {
  id: number;
  at: string;
  summary: string;
  built: string[];
  decisionIds: number[];
  review: string;
}

interface Data {
  version?: 2;
  decisions: Decision[];
  scenarios?: Scenario[];
  checks?: Check[];
}

type Full = Required<Omit<Data, "version">>;

/**
 * decisions.json formats.
 * 1: Forkpoint 0.2 (no version; options with pros/cons, no reason rating, no "by").
 * 2: since 0.3: every resolved decision has reasonQuality and by.
 */
export const DECISIONS_SCHEMA: Schema<Full> = {
  name: "journal",
  current: 2,
  migrations: {
    1: (d) => {
      const data = asRecord<unknown>(d);
      return {
        ...data,
        decisions: asArray<Decision>(data.decisions).map((x) => ({
          ...x,
          keywords: x.keywords ?? [],
          options: x.options ?? [],
          reasonQuality: x.status === "decided" ? x.reasonQuality ?? rateReason(x.reason) : x.reasonQuality,
          by: x.by ?? ("user" as const),
        })),
      };
    },
  },
  normalize: (d) => {
    const data = asRecord<unknown>(d);
    // Unknown top-level fields are kept, so nothing a later version adds is lost on save.
    return { ...data, decisions: asArray(data.decisions), scenarios: asArray(data.scenarios), checks: asArray(data.checks) } as Full;
  },
};

/** recaps.json formats. 1: a bare list (before 0.7). 2: { version, recaps }. */
export const RECAPS_SCHEMA: Schema<{ recaps: Recap[] }> = {
  name: "recaps",
  current: 2,
  migrations: { 1: (d) => ({ recaps: Array.isArray(d) ? d : asArray(asRecord(d).recaps) }) },
  normalize: (d) => ({ ...asRecord(d), recaps: asArray<Recap>(asRecord(d).recaps) }),
};

/** activity.json formats. 1: { last, clients }; a missing version is the same format. */
export const ACTIVITY_SCHEMA: Schema<{ last?: LastCall; clients: Record<string, string> }> = {
  name: "activity",
  current: 1,
  migrations: {},
  normalize: (d) => ({ ...asRecord(d), clients: asRecord<string>(asRecord(d).clients) }),
};

/** The v0.2 per-project folder. Imported once into the home journal, then left alone. */
export const LEGACY_DIR = ".forkpoint";

/**
 * One project's journal, stored under ~/.forkpoint/projects/<name>-<hash>/.
 * Pass the project root (or any folder inside it) or an already identified project.
 */
export class Store {
  readonly project: ProjectInfo;
  readonly dir: string;
  /**
   * The subfolder to explain, relative to the project root with forward slashes ("" = the whole project).
   * Decisions are kept per repository, but a monorepo's `backend/` can be mapped and explained on its own.
   */
  readonly focus: string;
  /** Set when a v0.2 `.forkpoint/` folder was imported by this instance. */
  migrated = false;

  /**
   * Pass a folder (the project root or any folder inside it) or an already identified project.
   * A folder below the repository root becomes the `focus` for `forkpoint explain`.
   */
  constructor(rootOrProject: string | ProjectInfo, focus?: string) {
    this.project = typeof rootOrProject === "string" ? identifyProject(rootOrProject) : rootOrProject;
    this.dir = join(projectsDir(), this.project.id);
    this.focus = subfolder(this.project.root, typeof rootOrProject === "string" ? rootOrProject : focus);
    this.migrateLegacy();
  }

  /** Open a journal by its id (the folder name under ~/.forkpoint/projects), optionally focused on a subfolder. */
  static byId(id: string, focus?: string): Store | undefined {
    if (!/^[a-z0-9-]+$/.test(id)) return undefined;
    const info = readJson<Omit<ProjectInfo, "id">>(join(projectsDir(), id, "project.json"));
    return info ? new Store({ ...info, id }, focus) : undefined;
  }

  get root(): string {
    return this.project.root;
  }

  /** The folder `forkpoint explain` maps: the focused subfolder, or the project root. */
  get focusDir(): string {
    return this.focus ? join(this.root, this.focus) : this.root;
  }

  /** "shop" or, when focused on a subfolder, "shop/backend". */
  get displayName(): string {
    return this.focus ? `${this.project.name}/${this.focus}` : this.project.name;
  }

  /** explain-map.json for the whole project; explain-map.<folder>-<hash>.json for a subfolder. */
  private explainFile(base: "explain-map" | "explain"): string {
    if (!this.focus) return join(this.dir, `${base}.json`);
    const hash = createHash("sha256").update(this.focus).digest("hex").slice(0, 6);
    return join(this.dir, `${base}.${slugify(this.focus) || "sub"}-${hash}.json`);
  }

  /** True once anything has been recorded for this project. */
  exists(): boolean {
    return existsSync(join(this.dir, "decisions.json"));
  }

  private load(): Full {
    return readVersioned(join(this.dir, "decisions.json"), DECISIONS_SCHEMA) ?? { decisions: [], scenarios: [], checks: [] };
  }

  /** Load, change and save the journal under a lock, so other Forkpoint processes can't overwrite the change. */
  private update<T>(change: (data: Full) => T): T {
    return withFileLock(join(this.dir, "decisions.json"), () => {
      const data = this.load();
      const result = change(data);
      this.save(data);
      return result;
    });
  }

  private save(data: Full): void {
    writeJsonAtomic(join(this.dir, "project.json"), {
      name: this.project.name,
      root: this.project.root,
      remote: this.project.remote,
    });
    writeVersioned(join(this.dir, "decisions.json"), DECISIONS_SCHEMA, data);
  }

  /** Write project.json so the dashboard can find this project by id, even before any decision. */
  remember(): void {
    writeJsonAtomic(join(this.dir, "project.json"), { name: this.project.name, root: this.project.root, remote: this.project.remote });
  }

  /** The last time an AI assistant called a Forkpoint tool for this project. */
  lastCall(): LastCall | undefined {
    return readVersioned(join(this.dir, "activity.json"), ACTIVITY_SCHEMA)?.last;
  }

  /**
   * Note that an AI assistant called `tool` for this project, so doctor and the dashboard can show that
   * Forkpoint is really in use (or that the AI never calls it). Never throws: a tool call must not fail on this.
   */
  recordCall(tool: string, client?: string): void {
    const file = join(this.dir, "activity.json");
    try {
      this.remember();
      withFileLock(file, () => {
        const at = new Date().toISOString();
        const old = readVersioned(file, ACTIVITY_SCHEMA);
        const name = clientLabel(client);
        writeVersioned(file, ACTIVITY_SCHEMA, { ...old, last: { at, tool, client: name }, clients: { ...(old?.clients ?? {}), [name]: at } });
      });
    } catch {
      // activity is a hint, not data
    }
  }

  /** The architecture map the user's AI built with forkpoint_explain, if any. */
  explainMap(): import("./explain-map.js").SavedMap | undefined {
    const saved = readJson<import("./explain-map.js").SavedMap>(this.explainFile("explain-map"));
    return saved?.version === 1 && saved.map ? saved : undefined;
  }

  saveExplainMap(saved: import("./explain-map.js").SavedMap): void {
    this.remember();
    writeJsonAtomic(this.explainFile("explain-map"), saved);
  }

  /** Reasons the user confirmed or rewrote on the `forkpoint explain` map, by node id. */
  explainNotes(): Record<string, { reason: string; at: string }> {
    return readJson<Record<string, { reason: string; at: string }>>(this.explainFile("explain")) ?? {};
  }

  setExplainNote(node: string, reason: string | undefined): Record<string, { reason: string; at: string }> {
    const file = this.explainFile("explain");
    this.remember();
    return withFileLock(file, () => {
      const notes = this.explainNotes();
      if (reason) notes[node] = { reason, at: new Date().toISOString() };
      else delete notes[node];
      writeJsonAtomic(file, notes);
      return notes;
    });
  }

  all(): Decision[] {
    return this.load().decisions;
  }

  scenarios(): Scenario[] {
    return this.load().scenarios;
  }

  checks(): Check[] {
    return this.load().checks;
  }

  get(id: number): Decision | undefined {
    return this.all().find((d) => d.id === id);
  }

  pending(): Decision[] {
    return this.all().filter((d) => d.status === "pending");
  }

  open(input: Omit<Decision, "id" | "slug" | "status" | "createdAt">): Decision {
    return this.update((data) => {
      const decision: Decision = {
        ...input,
        id: nextId(data.decisions),
        slug: slugify(input.title) || "decision",
        status: "pending",
        createdAt: new Date().toISOString(),
      };
      data.decisions.push(decision);
      return decision;
    });
  }

  resolve(
    id: number,
    update: { chosen?: string; reason?: string; reasonQuality?: ReasonQuality; skipped: boolean; by?: "user" | "auto" },
  ): Decision {
    return this.mutate(id, (decision) => {
      decision.status = update.skipped ? "skipped" : "decided";
      decision.chosen = update.skipped ? undefined : update.chosen;
      decision.reason = update.skipped ? undefined : update.reason?.trim() || undefined;
      decision.reasonQuality = update.skipped ? undefined : update.reasonQuality ?? rateReason(decision.reason);
      decision.by = update.by ?? "user";
      decision.decidedAt = new Date().toISOString();
    });
  }

  /** Rewrite the reason of a decided decision (the user refining their own words). */
  updateReason(id: number, reason: string): Decision {
    return this.mutate(id, (d) => {
      if (d.status !== "decided") throw new Error(`Decision #${id} is ${d.status}, not decided`);
      d.reason = reason;
      d.reasonQuality = rateReason(reason);
      d.by = "user";
    });
  }

  linkFiles(id: number, files: string[]): Decision {
    return this.mutate(id, (d) => {
      d.files = [...new Set([...(d.files ?? []), ...files.map((f) => f.replace(/\\/g, "/"))])].slice(0, 50);
    });
  }

  addReview(id: number, result: Review["result"]): Decision {
    return this.mutate(id, (d) => {
      if (d.status === "pending") throw new Error(`Decision #${id} is still pending`);
      d.reviews = [...(d.reviews ?? []), { at: new Date().toISOString(), result }].slice(-20);
    });
  }

  /**
   * Replace a decision the code drifted from with a new one: same question, the new choice and the user's
   * reason. The old decision is kept as history and points to the new one. Both change in one locked write.
   */
  supersede(
    id: number,
    update: { chosen: string; reason?: string; reasonQuality?: ReasonQuality; keywords?: string[]; source?: Decision["source"] },
  ): { old: Decision; next: Decision } {
    return this.update((data) => {
      const old = data.decisions.find((d) => d.id === id);
      if (!old) throw new Error(`No decision with id ${id}`);
      if (old.status === "pending") throw new Error(`Decision #${id} is still pending`);
      if (old.supersededBy) throw new Error(`Decision #${id} was already replaced by #${old.supersededBy}`);
      const chosen = update.chosen.trim();
      if (!chosen) throw new Error("Say what the project uses now");
      const before = old.status === "skipped" ? old.aiRecommendation : old.chosen;
      const reason = update.reason?.trim() || undefined;
      const now = new Date().toISOString();
      // Keep the tradeoffs recorded on the old fork when the new choice was one of its options.
      const known = (name: string): Option => {
        const o = old.options.find((x) => sameChoice(x.name, name));
        return o ? { ...o, name } : { name };
      };
      const options = [known(chosen), ...(before && !sameChoice(before, chosen) ? [known(before)] : [])];
      const next: Decision = {
        id: nextId(data.decisions),
        slug: old.slug,
        title: old.title,
        category: old.category,
        context: `Changed from ${before ?? "the earlier choice"} (#${old.id}) after the code changed.`,
        options,
        keywords: [...new Set([...(update.keywords ?? []), chosen])].slice(0, 8),
        status: "decided",
        chosen,
        reason,
        reasonQuality: update.reasonQuality ?? rateReason(reason),
        by: "user",
        major: old.major,
        files: old.files,
        createdAt: now,
        decidedAt: now,
        source: update.source,
        supersedes: old.id,
      };
      data.decisions.push(next);
      old.supersededBy = next.id;
      return { old, next };
    });
  }

  /** Follow "replaced by" links to the decision that holds now. */
  current(d: Decision): Decision {
    const all = this.all();
    let at = d;
    for (let i = 0; at.supersededBy && i < 50; i++) {
      const next = all.find((x) => x.id === at.supersededBy);
      if (!next) break;
      at = next;
    }
    return at;
  }

  private mutate(id: number, edit: (d: Decision) => void): Decision {
    return this.update((data) => {
      const decision = data.decisions.find((d) => d.id === id);
      if (!decision) throw new Error(`No decision with id ${id}`);
      edit(decision);
      return decision;
    });
  }

  addScenario(input: Pick<Scenario, "decisionId" | "title" | "story" | "question">): Scenario {
    return this.update((data) => {
      if (!data.decisions.some((d) => d.id === input.decisionId)) throw new Error(`No decision with id ${input.decisionId}`);
      const scenario: Scenario = { ...input, id: nextId(data.scenarios), status: "open", createdAt: new Date().toISOString() };
      data.scenarios.push(scenario);
      return scenario;
    });
  }

  /** Save the user's answer, and optionally the review (verdict + lesson) from the AI. */
  answerScenario(id: number, update: { answer?: string; verdict?: Verdict; lesson?: string }): Scenario {
    return this.update((data) => {
      const scenario = data.scenarios.find((s) => s.id === id);
      if (!scenario) throw new Error(`No scenario with id ${id}`);
      if (update.answer !== undefined) {
        scenario.answer = update.answer;
        scenario.answeredAt = new Date().toISOString();
      }
      if (update.verdict) scenario.verdict = update.verdict;
      if (update.lesson !== undefined) scenario.lesson = update.lesson;
      scenario.status = scenario.verdict ? "reviewed" : scenario.answer ? "answered" : "open";
      return scenario;
    });
  }

  addCheck(input: Omit<Check, "id" | "at">): Check {
    return this.update((data) => {
      const check: Check = { ...input, id: nextId(data.checks), at: new Date().toISOString() };
      data.checks.push(check);
      return check;
    });
  }

  recaps(): Recap[] {
    return readVersioned(join(this.dir, "recaps.json"), RECAPS_SCHEMA)?.recaps ?? [];
  }

  addRecap(input: Omit<Recap, "id" | "at">): Recap {
    const file = join(this.dir, "recaps.json");
    const recap = withFileLock(file, () => {
      const recaps = this.recaps();
      const recap: Recap = { ...input, id: nextId(recaps), at: new Date().toISOString() };
      recaps.push(recap);
      writeVersioned(file, RECAPS_SCHEMA, { ...readVersioned(file, RECAPS_SCHEMA), recaps });
      return recap;
    });
    if (!this.exists()) this.update(() => undefined);
    return recap;
  }

  /** True when a resolved decision mentions the given term (a package name, a tool). */
  covers(term: string): boolean {
    const needle = normalize(term);
    if (!needle) return true;
    return this.all().some((d) => {
      if (d.status === "pending") return false;
      const haystack = [d.title, d.chosen ?? "", ...d.keywords, ...d.options.map((o) => o.name)].map(normalize).join(" ");
      return haystack.includes(needle);
    });
  }

  /**
   * A decision already on record that asks the same question, so the server can skip it instead of
   * asking twice (and the AI never needs to list decisions itself).
   */
  findSimilar(title: string, topic: string, optionNames: string[] = []): Decision | undefined {
    const words = titleWords(title);
    const names = new Set(optionNames.map(normalize));
    let best: { d: Decision; score: number } | undefined;
    for (const d of this.all()) {
      const sim = jaccard(words, titleWords(d.title));
      const overlap = d.options.filter((o) => names.has(normalize(o.name))).length;
      const sameTopic = d.category === topic;
      const score = sameTopic ? Math.max(sim, overlap >= 2 ? 0.75 : 0) : sim - 0.25;
      if (score >= 0.55 && (!best || score > best.score)) best = { d, score };
    }
    // A decision the user later changed: the question is answered by the newest one.
    return best ? this.current(best.d) : undefined;
  }

  /** Import a v0.2 `.forkpoint/` folder from the project, once. */
  private migrateLegacy(): void {
    const legacy = join(this.project.root, LEGACY_DIR, "decisions.json");
    if (!existsSync(legacy) || this.exists()) return;
    let data: Full;
    try {
      data = upgrade(JSON.parse(readFileSync(legacy, "utf8")), DECISIONS_SCHEMA, legacy);
    } catch {
      return;
    }
    this.migrated = withFileLock(join(this.dir, "decisions.json"), () => {
      if (this.exists()) return false; // another process imported it first
      this.save(data);
      return true;
    });
  }
}

/** The path of a project's v0.2 folder, if it still exists. */
export function legacyFolder(root: string): string | undefined {
  const dir = join(root, LEGACY_DIR);
  return existsSync(join(dir, "decisions.json")) || existsSync(join(dir, "config.json")) ? dir : undefined;
}

/**
 * Move a project's v0.2 `.forkpoint/` folder out of the project, into ~/.forkpoint/backups, once the
 * home journal holds everything it had. Returns the backup path, or undefined if nothing was moved.
 */
export function archiveLegacyFolder(store: Store): string | undefined {
  const dir = legacyFolder(store.root);
  if (!dir) return undefined;
  const old = readJson<Data>(join(dir, "decisions.json"))?.decisions?.length ?? 0;
  if (store.all().length < old) return undefined;
  const dest = join(forkpointHome(), "backups", `${store.project.id}-v0.2-${new Date().toISOString().slice(0, 10)}-${Date.now() % 100000}`);
  // Copy then delete: a rename fails when the project and the home folder are on different drives.
  cpSync(dir, dest, { recursive: true });
  rmSync(dir, { recursive: true, force: true });
  return dest;
}

function nextId(items: { id: number }[]): number {
  return items.reduce((max, x) => Math.max(max, x.id), 0) + 1;
}

const TRADEOFF_HINTS =
  /\b(because|since|so that|but|whereas|instead|than|vs\.?|versus|trade-?off|cost|scale|scaling|latency|throughput|simpl\w*|complex\w*|overhead|consisten\w*|reliab\w*|secur\w*|revok\w*|fast(er)?|slow(er)?|cheap(er)?|expensive|later|team|maintain\w*|stateless|real-?time|offline|memory|bandwidth|downtime|lock-?in|learn\w*|needs?|requir\w*|transaction\w*|joins?|constraint\w*|budget|deadline)\b/i;

/**
 * Fallback rating when the AI did not rate the reason (old journals, the editor, the dashboard).
 * The AI's rating is preferred: it reads meaning, this only reads words.
 */
export function rateReason(reason: string | undefined): ReasonQuality {
  const r = reason?.trim() ?? "";
  if (!r) return "none";
  const words = r.split(/\s+/).length;
  return words >= 5 && TRADEOFF_HINTS.test(r) ? "tradeoff" : "vague";
}

/** Option letter → index: "C", "c.", "(b)", "option B", "B because …". Undefined when it is not a letter answer. */
export function letterIndex(answer: string): number | undefined {
  const m = answer.trim().match(/^\(?(?:option\s+)?([a-d])(?:\)|\.|:|,|-|–|\s+because\b|\s*$)/i);
  return m ? m[1].toLowerCase().charCodeAt(0) - 97 : undefined;
}

/** Map a reply (a letter, an option name, or free text) to what the user chose. */
export function resolveAnswer(d: Pick<Decision, "options">, answer: string): { chosen: string; custom: boolean } {
  const trimmed = answer.trim();
  const i = letterIndex(trimmed);
  if (i !== undefined && d.options[i]) return { chosen: d.options[i].name, custom: false };
  // A short reply naming an option ("the websockets one") picks it; a longer one is the user's own approach.
  const short = trimmed.split(/\s+/).length <= 4;
  const byName =
    d.options.find((o) => normalize(o.name) === normalize(trimmed)) ?? (short ? d.options.find((o) => sameChoice(o.name, trimmed)) : undefined);
  if (byName) return { chosen: byName.name, custom: false };
  return { chosen: trimmed, custom: true };
}

export function sameChoice(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const x = normalize(a);
  const y = normalize(b);
  if (!x || !y) return false;
  return x === y || (y.length >= 3 && x.includes(y)) || (x.length >= 3 && y.includes(x));
}

/** One line describing an option's tradeoff, for both v0.3 and imported v0.2 options. */
export function tradeoffLine(o: Option): string {
  if (o.tradeoff) return o.tradeoff;
  return [...(o.pros ?? []).slice(0, 1), ...(o.cons ?? []).slice(0, 1)].join(", ");
}

/** The known costs of an option. */
export function optionCons(o: Option): string[] {
  if (o.cons?.length) return o.cons;
  const parts = o.tradeoff?.split(/,|;| but /).map((p) => p.trim()).filter(Boolean) ?? [];
  return parts.length > 1 ? parts.slice(1) : parts;
}

/** The known strengths of an option. */
export function optionPros(o: Option): string[] {
  if (o.pros?.length) return o.pros;
  const parts = o.tradeoff?.split(/,|;| but /).map((p) => p.trim()).filter(Boolean) ?? [];
  return parts.length > 1 ? parts.slice(0, 1) : [];
}

export function normalize(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9.+#/@-]+/g, " ").trim();
}

const STOP = new Set(["the", "a", "an", "for", "of", "to", "in", "on", "and", "or", "should", "how", "which", "what", "we", "use", "do", "is", "be", "with"]);

function titleWords(title: string): Set<string> {
  return new Set(
    normalize(title)
      .split(/\s+/)
      .map((w) => w.replace(/s$/, ""))
      .filter((w) => w && !STOP.has(w)),
  );
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  return inter / (a.size + b.size - inter);
}

/** `dir` as a subfolder of `root` with forward slashes, or "" when it is the root, outside it, or not a folder. */
function subfolder(root: string, dir: string | undefined): string {
  if (!dir) return "";
  const abs = resolve(root, dir);
  const rel = relative(root, abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return "";
  try {
    if (!statSync(abs).isDirectory()) return "";
  } catch {
    return "";
  }
  return rel.split("\\").join("/");
}

export interface LastCall {
  at: string;
  tool: string;
  /** The AI tool, e.g. "Claude Code" or "Cursor". */
  client: string;
}

/** A friendly name for the MCP client that called: "claude-code" becomes "Claude Code". */
export function clientLabel(name: string | undefined): string {
  const n = (name ?? "").trim();
  if (!n) return "Your AI";
  if (/claude[- ]?code/i.test(n)) return "Claude Code";
  if (/cursor/i.test(n)) return "Cursor";
  if (/visual studio code|^vscode|copilot/i.test(n)) return "VS Code (Copilot)";
  if (/windsurf/i.test(n)) return "Windsurf";
  return n.slice(0, 40);
}

/** "just now", "5 minutes ago", "3 hours ago", "2 days ago". */
export function timeAgo(iso: string, now = Date.now()): string {
  const s = Math.max(0, (now - Date.parse(iso)) / 1000);
  const unit = (n: number, u: string) => `${n} ${u}${n === 1 ? "" : "s"} ago`;
  if (s < 60) return "just now";
  if (s < 3600) return unit(Math.floor(s / 60), "minute");
  if (s < 86400) return unit(Math.floor(s / 3600), "hour");
  return unit(Math.floor(s / 86400), "day");
}
