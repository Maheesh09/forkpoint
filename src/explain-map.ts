import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { z } from "zod";
import type { ExplainModel, Flow, Group, InferredFork, Lane, MapNode } from "./explain.js";
import { LANES, snippet } from "./explain.js";

/**
 * The map your AI builds. A static scan only sees packages and routes; the AI assistant already in the
 * user's editor can read the code and say what the system really is: its parts, the pipelines, the
 * services it talks to, and the reasons behind each choice. Forkpoint asks for it in this shape,
 * checks it against the real files, fills in the code itself (so no code is invented), and draws it.
 */

const id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "lowercase letters, digits and dashes");
const KINDS = ["ui", "api", "route", "middleware", "auth", "logic", "agent", "worker", "queue", "db", "cache", "storage", "external", "ai", "hosting", "other"] as const;

const decisionSchema = z.object({
  question: z.string().min(2).max(40).describe("The choice in a few words, e.g. 'Database' or 'Background work'"),
  chosen: z.string().min(1).max(40),
  over: z.array(z.string().min(1).max(40)).min(1).max(3).describe("Realistic alternatives the developer passed on"),
  why: z.string().min(5).max(220).describe("The reason, in plain words: what it gave, what it cost"),
  source: z
    .enum(["code", "docs", "commit", "guess"])
    .describe("Where the reason comes from: a code comment, the project's docs, a commit message, or your own guess"),
  evidence: z.string().max(160).optional().describe("file:line or a short quote that shows the reason"),
});

const nodeSchema = z.object({
  id,
  label: z.string().min(1).max(28).describe("Short name, e.g. 'Webhook router', 'Doc Writer agent', 'MongoDB'"),
  lane: z.enum(["client", "server", "data", "outside"]).describe("client: who starts requests (browser, app, a webhook sender). server: the project's own code. data: its stores. outside: other companies' services"),
  kind: z.enum(KINDS),
  role: z.string().min(3).max(90).describe("One plain line: what it does"),
  group: id.optional().describe("Group id, for parts that belong together (e.g. the agents of a pipeline)"),
  files: z.array(z.string().max(200)).max(8).default([]).describe("Main files, relative to the project root"),
  decision: decisionSchema.optional().describe("Only for a real choice the developer made"),
});

const stepSchema = z.object({
  node: id,
  file: z.string().max(200).describe("File the step happens in, relative to the project root"),
  line: z.number().int().min(1).optional(),
  symbol: z.string().max(80).optional().describe("Function or class name; Forkpoint finds its line if `line` is off"),
  say: z.string().min(5).max(150).describe("One sentence the developer can say out loud"),
});

export const aiMapSchema = z.object({
  summary: z.string().min(10).max(320).describe("Two sentences: what the project is and how it works"),
  nodes: z.array(nodeSchema).min(1).max(32),
  groups: z.array(z.object({ id, label: z.string().min(1).max(40), note: z.string().max(80).optional() })).max(8).default([]),
  edges: z.array(z.object({ from: id, to: id, label: z.string().max(40).optional() })).max(80).default([]),
  hosting: z.object({ name: z.string().min(1).max(40), decision: decisionSchema.optional() }).optional(),
  flows: z
    .array(
      z.object({
        title: z.string().min(3).max(60).describe("e.g. 'A push becomes a docs PR'"),
        trigger: z.string().max(90).optional(),
        steps: z.array(stepSchema).min(2).max(16),
      }),
    )
    .max(4)
    .default([])
    .describe("The most important paths through the system, most important first"),
});

export type AiMap = z.infer<typeof aiMapSchema>;

export interface SavedMap {
  version: 1;
  map: AiMap;
  at: string;
  commit?: string;
  by?: string;
  warnings: string[];
}

interface File {
  lines: string[];
}

function inside(root: string, rel: string): string | undefined {
  const abs = resolve(root, rel);
  const r = relative(root, abs);
  if (!r || r.startsWith("..") || isAbsolute(r)) return undefined;
  // Follow symlinks too: a link inside the project that points elsewhere (say ~/.ssh) is not read.
  try {
    const real = relative(realpathSync(root), realpathSync(abs));
    if (!real || real.startsWith("..") || isAbsolute(real)) return undefined;
  } catch {
    return undefined;
  }
  return abs;
}

function readFile(root: string, rel: string, cache: Map<string, File | null>): File | null {
  if (cache.has(rel)) return cache.get(rel)!;
  const abs = inside(root, rel);
  let file: File | null = null;
  try {
    if (abs && statSync(abs).isFile() && statSync(abs).size < 1024 * 1024) file = { lines: readFileSync(abs, "utf8").split(/\r?\n/) };
  } catch {
    file = null;
  }
  cache.set(rel, file);
  return file;
}

function findSymbol(f: File, symbol: string): number | undefined {
  const name = symbol.replace(/\(\)$/, "").split(".").pop()!.replace(/[^\w$]/g, "");
  if (!name) return undefined;
  const def = new RegExp(`\\b(def|class|function|func|fn|const|let|var|async def|interface|type)\\s+${name}\\b|\\b${name}\\s*[:=]\\s*(async\\s*)?(\\(|function)`);
  let i = f.lines.findIndex((l) => def.test(l));
  if (i < 0) i = f.lines.findIndex((l) => new RegExp(`\\b${name}\\b`).test(l));
  return i >= 0 ? i + 1 : undefined;
}

const norm = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "");

/** Check a map against the project's files. Fixes what it safely can and lists the rest, so the AI can resend. */
export function checkMap(root: string, input: AiMap): { map: AiMap; warnings: string[]; errors: string[] } {
  const warnings: string[] = [];
  const errors: string[] = [];
  const cache = new Map<string, File | null>();
  const map: AiMap = JSON.parse(JSON.stringify(input));

  const seen = new Set<string>();
  map.nodes = map.nodes.filter((n) => {
    if (seen.has(n.id)) {
      warnings.push(`Dropped a second node with id "${n.id}".`);
      return false;
    }
    seen.add(n.id);
    return true;
  });
  const groupIds = new Set(map.groups.map((g) => g.id));
  for (const n of map.nodes) {
    if (n.group && !groupIds.has(n.group)) {
      map.groups.push({ id: n.group, label: n.group.replace(/-/g, " ") });
      groupIds.add(n.group);
    }
    const kept = n.files.map(norm).filter((f) => readFile(root, f, cache));
    if (kept.length < n.files.length) warnings.push(`Node "${n.id}": ${n.files.length - kept.length} file(s) not found: ${n.files.map(norm).filter((f) => !kept.includes(f)).join(", ")}.`);
    n.files = kept;
  }
  map.groups = map.groups.filter((g) => map.nodes.some((n) => n.group === g.id));
  const before = map.edges.length;
  map.edges = map.edges.filter((e) => seen.has(e.from) && seen.has(e.to) && e.from !== e.to);
  if (map.edges.length < before) warnings.push(`Dropped ${before - map.edges.length} edge(s) that name unknown nodes.`);

  map.flows = map.flows.map((f) => {
    const steps = f.steps.filter((s, i) => {
      const where = `Flow "${f.title}" step ${i + 1}`;
      if (!seen.has(s.node)) {
        errors.push(`${where}: unknown node "${s.node}".`);
        return false;
      }
      s.file = norm(s.file);
      const file = readFile(root, s.file, cache);
      if (!file) {
        errors.push(`${where}: file not found: ${s.file}.`);
        return false;
      }
      const bySymbol = s.symbol ? findSymbol(file, s.symbol) : undefined;
      if (s.line && s.line <= file.lines.length) {
        // Trust the line, unless a named symbol is nowhere near it.
        if (bySymbol && !file.lines.slice(Math.max(0, s.line - 4), s.line + 3).some((l) => l.includes(s.symbol!.split(".").pop()!.replace(/\(\)$/, "")))) s.line = bySymbol;
      } else if (bySymbol) s.line = bySymbol;
      else if (s.line) {
        errors.push(`${where}: ${s.file} has ${file.lines.length} lines, not ${s.line}.`);
        return false;
      } else s.line = 1;
      return true;
    });
    return { ...f, steps };
  });
  map.flows = map.flows.filter((f) => f.steps.length >= 2);
  return { map, warnings, errors };
}

function git(root: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: 4000 });
  return res.status === 0 ? res.stdout.trim() : "";
}

export function headCommit(root: string): string | undefined {
  return existsSync(resolve(root, ".git")) ? git(root, ["rev-parse", "--short=10", "HEAD"]) || undefined : undefined;
}

const fork = (d: NonNullable<AiMap["nodes"][number]["decision"]>): InferredFork => ({
  question: d.question,
  chosen: d.chosen,
  alternatives: d.over,
  reason: d.why,
  status: "inferred",
  source: d.source,
  evidence: d.evidence ? [{ where: d.evidence }] : [],
});

/** Turn a saved AI map into the model the page draws. Code is always read fresh from the files. */
export function fromAiMap(root: string, saved: SavedMap, name: string): ExplainModel {
  const cache = new Map<string, File | null>();
  const map = saved.map;
  const nodes: MapNode[] = map.nodes.map((n) => ({
    id: n.id,
    lane: n.lane as Lane,
    label: n.label,
    role: n.role.replace(/\.$/, ""),
    kind: n.kind,
    tech: [],
    files: n.files.filter((f) => readFile(root, f, cache)),
    fileCount: n.files.length,
    group: n.group,
    fork: n.decision ? fork(n.decision) : undefined,
  }));
  if (map.hosting) {
    nodes.push({
      id: "hosting",
      lane: "outside",
      label: map.hosting.name,
      role: "Where it runs",
      kind: "hosting",
      tech: [],
      files: [],
      fileCount: 0,
      fork: map.hosting.decision ? fork(map.hosting.decision) : undefined,
    });
  }
  const flows: Flow[] = map.flows.map((f) => ({
    id: f.title,
    method: "",
    path: "",
    title: f.title,
    trigger: f.trigger,
    steps: f.steps
      .map((s) => {
        const file = readFile(root, s.file, cache);
        if (!file) return undefined;
        const line = Math.min(Math.max(1, s.line ?? 1), file.lines.length);
        return { node: s.node, file: s.file, line, say: s.say, code: snippet(file, line) };
      })
      .filter((s): s is Flow["steps"][number] => !!s),
  }));
  const groups: Group[] = map.groups;
  const commitsSince = saved.commit ? Number(git(root, ["rev-list", "--count", `${saved.commit}..HEAD`]) || NaN) : NaN;
  return {
    version: 1,
    source: "ai",
    project: { name, root },
    summary: map.summary,
    nodes: nodes.sort((a, b) => LANES.indexOf(a.lane) - LANES.indexOf(b.lane)),
    groups,
    edges: map.edges,
    flows,
    scanned: new Set(map.nodes.flatMap((n) => n.files)).size,
    generatedAt: saved.at,
    mapped: { at: saved.at, commit: saved.commit, commitsSince: Number.isFinite(commitsSince) ? commitsSince : undefined, by: saved.by, warnings: saved.warnings },
  };
}

/** The instructions the AI gets when it asks for a map: what to read, and what to send back. */
export function mapBrief(name: string, facts: string, existing?: SavedMap): string {
  return [
    `Forkpoint draws ${name} as a walkthrough the user can explain in an interview. You build the map; Forkpoint checks it against the files and draws it.`,
    existing ? `A map from ${existing.at.slice(0, 10)}${existing.commit ? ` (commit ${existing.commit})` : ""} exists; send a full new one to replace it.` : "",
    "",
    "1. Read the project: README and docs, entry points, routers, the modules they call, background jobs, and clients for outside services. Read real code, not only names.",
    "2. Call forkpoint_explain again with `map`:",
    "   - nodes: every part that matters, 8-25 for a real project. Split big parts (each router, each agent or worker, each outside service). lane: client = who starts requests (browser, mobile app, a webhook sender, a scheduler); server = this project's code; data = its databases, caches, queues it owns; outside = other companies' services.",
    "   - decision on each part that was a real choice: what was chosen, 1-3 realistic alternatives, and why. Prefer reasons stated in code comments, docs or commits, and say which (source). Use source \"guess\" when you infer it.",
    "   - groups for parts that belong together (a pipeline's agents, background jobs). edges for who calls whom.",
    "   - flows: the 1-3 most important paths, 6-14 steps each, from the trigger to the result. Each step: the node, the file and line where it happens (or the function name as symbol), and one plain sentence to say out loud.",
    "Do not invent files or lines: Forkpoint rejects steps it cannot find, and shows the real code itself.",
    "",
    "What Forkpoint found, to start from:",
    facts,
  ]
    .filter((l, i, a) => l || a[i - 1])
    .join("\n");
}
