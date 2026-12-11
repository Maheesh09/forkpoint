import { join } from "node:path";
import { forkpointHome, Mode, withFileLock } from "./home.js";
import { asArray, asRecord, readVersioned, Schema, writeVersioned } from "./schema.js";
import type { CheckResult, ReasonQuality, Verdict } from "./store.js";

/**
 * The skill profile: what the user has shown they understand, per topic, across all projects.
 * It decides what Forkpoint asks about in adaptive mode, so the user is asked less as they learn.
 *
 * Every answer is evidence at one of four levels, from easiest to hardest:
 *   1 Knows the basics        answered a quick check or practice question
 *   2 Decides on real code    made the decision in a real project
 *   3 Weighs trade-offs       gave a reason that compares the options
 *   4 Predicts consequences   answered a "what happens when…" scenario well
 *
 * Harder evidence earns more points, and points fade: they lose half their weight every 60 days.
 * A topic is "strong" (adaptive mode stops asking) only when all three hold:
 *   - at least STRONG_AT points, after fading
 *   - level 3 or 4 shown on at least 2 different days in the last 120 days (not one lucky session)
 *   - the latest answer on the topic was not a miss
 * So a strong topic is asked again once it fades or the user misses one.
 */

export type ProfileEvent =
  | { kind: "decided"; quality: ReasonQuality }
  | { kind: "skipped" }
  | { kind: "check"; result: CheckResult }
  | { kind: "scenario"; verdict: Verdict };

export type Stage = 1 | 2 | 3 | 4;
export type Outcome = "good" | "partial" | "miss";

export const STAGE_NAMES: Record<Stage, string> = {
  1: "Knows the basics",
  2: "Decides on real code",
  3: "Weighs trade-offs",
  4: "Predicts consequences",
};

/** One answer, as evidence of understanding. */
export interface Evidence {
  at: string;
  stage: Stage;
  outcome: Outcome;
  points: number;
}

export interface TopicScore {
  /** Points after fading, at the last save. Kept so older Forkpoint versions can still read the file. */
  score: number;
  events: number;
  updatedAt: string;
  evidence: Evidence[];
  /** The score from the format 1 profile, when its history no longer held every event. */
  v1Score?: number;
}

export interface HistoryEntry {
  at: string;
  topic: string;
  event: string;
  delta: number;
  project?: string;
}

export interface Profile {
  version: 2;
  topics: Record<string, TopicScore>;
  history: HistoryEntry[];
}

/** Points needed (after fading) for a topic to be strong. */
export const STRONG_AT = 8;
/** Level 3+ evidence must come from this many different days. */
export const STRONG_DAYS = 2;
/** Points lose half their weight over this many days. */
export const HALF_LIFE_DAYS = 60;
/** Only evidence from this window counts towards the level and the days. */
export const RECENT_DAYS = 120;
const HISTORY_LIMIT = 300;
const EVIDENCE_LIMIT = 60;
const DAY = 86_400_000;

const POINTS: Record<Outcome, Record<Stage, number>> = {
  good: { 1: 1, 2: 1, 3: 2, 4: 3 },
  partial: { 1: 0.5, 2: 0.5, 3: 1, 4: 1.5 },
  miss: { 1: -1, 2: -1, 3: -1, 4: -1 },
};

/** The evidence an event gives, or undefined when it says nothing (a skipped check). */
export function evidenceOf(e: ProfileEvent): { stage: Stage; outcome: Outcome } | undefined {
  switch (e.kind) {
    case "decided":
      return e.quality === "tradeoff" ? { stage: 3, outcome: "good" } : { stage: 2, outcome: e.quality === "vague" ? "good" : "partial" };
    case "skipped":
      return { stage: 2, outcome: "miss" };
    case "check":
      if (e.result === "skipped") return undefined;
      return { stage: 1, outcome: e.result === "correct" ? "good" : e.result === "partial" ? "partial" : "miss" };
    case "scenario":
      return { stage: 4, outcome: e.verdict === "solid" ? "good" : e.verdict === "partial" ? "partial" : "miss" };
  }
}

/** Points an event is worth before fading. */
export function delta(e: ProfileEvent): number {
  const ev = evidenceOf(e);
  return ev ? POINTS[ev.outcome][ev.stage] : 0;
}

function describe(e: ProfileEvent): string {
  switch (e.kind) {
    case "decided":
      return `decided (${e.quality} reason)`;
    case "skipped":
      return "skipped";
    case "check":
      return `quick check ${e.result}`;
    case "scenario":
      return `scenario ${e.verdict}`;
  }
}

/** Turn a format 1 history line ("decided (tradeoff reason)", "scenario solid", …) back into its event. */
function parseEvent(text: string): ProfileEvent | undefined {
  let m = text.match(/^decided \((none|vague|tradeoff) reason\)$/);
  if (m) return { kind: "decided", quality: m[1] as ReasonQuality };
  if (text === "skipped") return { kind: "skipped" };
  m = text.match(/^quick check (correct|partial|wrong|skipped)$/);
  if (m) return { kind: "check", result: m[1] as CheckResult };
  m = text.match(/^scenario (solid|partial|missed)$/);
  if (m) return { kind: "scenario", verdict: m[1] as Verdict };
  return undefined;
}

/**
 * profile.json formats.
 * 1 (0.3 to 0.6): one running score per topic; a few easy answers in one sitting made it "strong".
 * 2 (0.7): evidence per topic with a level and a date, so strength needs harder answers on different days and fades.
 */
export const PROFILE_SCHEMA: Schema<Profile> = {
  name: "skill profile",
  current: 2,
  migrations: {
    1: (d) => {
      const old = asRecord<unknown>(d);
      const history = asArray<HistoryEntry>(old.history);
      const topics: Record<string, TopicScore> = {};
      for (const [name, t] of Object.entries(asRecord<Partial<TopicScore>>(old.topics))) {
        const evidence: Evidence[] = [];
        for (const h of history) {
          if (h.topic !== name) continue;
          const e = parseEvent(h.event);
          const ev = e && evidenceOf(e);
          if (ev) evidence.push({ at: h.at, ...ev, points: POINTS[ev.outcome][ev.stage] });
        }
        const fromHistory = evidence.reduce((s, x) => s + x.points, 0);
        const v1 = typeof t.score === "number" ? t.score : 0;
        topics[name] = {
          score: v1,
          events: t.events ?? evidence.length,
          updatedAt: t.updatedAt ?? new Date(0).toISOString(),
          evidence: evidence.slice(-EVIDENCE_LIMIT),
          // The history is capped, so very old events may be gone. Keep the old total rather than lose it.
          ...(Math.abs(fromHistory - v1) > 0.01 ? { v1Score: v1 } : {}),
        };
      }
      return { ...old, topics, history };
    },
  },
  normalize: (d) => {
    const p = asRecord<unknown>(d);
    const topics: Record<string, TopicScore> = {};
    for (const [name, t] of Object.entries(asRecord<Partial<TopicScore>>(p.topics))) {
      topics[name] = { score: 0, events: 0, updatedAt: new Date(0).toISOString(), ...t, evidence: asArray<Evidence>(t.evidence) };
    }
    return { ...p, version: 2, topics, history: asArray<HistoryEntry>(p.history) } as Profile;
  },
};

function file(): string {
  return join(forkpointHome(), "profile.json");
}

export function readProfile(): Profile {
  return readVersioned(file(), PROFILE_SCHEMA) ?? { version: 2, topics: {}, history: [] };
}

// ---------------------------------------------------------------------------
// Scoring

export interface TopicState {
  /** Points after fading, one decimal. */
  score: number;
  /** The hardest level shown recently (0 = none yet). */
  stage: 0 | Stage;
  /** Different days with level 3+ evidence, recently. */
  hardDays: number;
  lastMiss: boolean;
  strong: boolean;
  lastAt?: string;
}

function fade(at: string, now: number): number {
  const age = Math.max(0, now - Date.parse(at)) / DAY;
  return Number.isFinite(age) ? Math.pow(0.5, age / HALF_LIFE_DAYS) : 0;
}

/** How a topic stands now, from its evidence. */
export function topicState(t: TopicScore | undefined, now = Date.now()): TopicState {
  const evidence = t?.evidence ?? [];
  const score = Math.round(evidence.reduce((s, e) => s + e.points * fade(e.at, now), 0) * 10) / 10;
  const recent = evidence.filter((e) => now - Date.parse(e.at) <= RECENT_DAYS * DAY);
  const good = recent.filter((e) => e.outcome === "good");
  const stage = good.reduce<0 | Stage>((m, e) => (e.stage > m ? e.stage : m), 0);
  const hardDays = new Set(good.filter((e) => e.stage >= 3).map((e) => e.at.slice(0, 10))).size;
  const last = evidence.at(-1);
  const lastMiss = last?.outcome === "miss";
  return { score, stage, hardDays, lastMiss, strong: score >= STRONG_AT && hardDays >= STRONG_DAYS && !lastMiss, lastAt: last?.at };
}

export function scoreOf(topic: string, profile = readProfile(), now = Date.now()): number {
  return topicState(profile.topics[topic], now).score;
}

export function isStrong(topic: string, profile = readProfile(), now = Date.now()): boolean {
  return topic !== "other" && topicState(profile.topics[topic], now).strong;
}

/** Record one answer. `at` is for tests. Returns the topic's points after the event. */
export function record(topic: string, event: ProfileEvent, project?: string, at: Date = new Date()): number {
  return withFileLock(file(), () => recordLocked(topic, event, project, at));
}

function recordLocked(topic: string, event: ProfileEvent, project: string | undefined, at: Date): number {
  const profile = readProfile();
  const now = at.toISOString();
  const t = (profile.topics[topic] ??= { score: 0, events: 0, updatedAt: now, evidence: [] });
  const ev = evidenceOf(event);
  const d = delta(event);
  if (ev) t.evidence = [...t.evidence, { at: now, ...ev, points: d }].slice(-EVIDENCE_LIMIT);
  t.events++;
  t.updatedAt = now;
  t.score = topicState(t, at.getTime()).score;
  if (d !== 0) profile.history.push({ at: now, topic, event: describe(event), delta: d, project });
  profile.history = profile.history.slice(-HISTORY_LIMIT);
  writeVersioned(file(), PROFILE_SCHEMA, profile);
  return t.score;
}

export interface Policy {
  ask: boolean;
  reason?: "strong-topic" | "minor";
}

/** Should the user be asked this decision in the current mode? */
export function decisionPolicy(mode: Mode, topic: string, major: boolean, profile = readProfile()): Policy {
  if (mode === "learn") return { ask: true };
  if (mode === "quick") return major ? { ask: true } : { ask: false, reason: "minor" };
  // adaptive: major decisions on strong topics and all minor ones on strong topics are auto-decided.
  return isStrong(topic, profile) ? { ask: false, reason: "strong-topic" } : { ask: true };
}

/** Should a quick check follow work on these topics? */
export function checkTopics(mode: Mode, topics: string[], profile = readProfile()): string[] {
  if (mode === "quick") return [];
  if (mode === "learn") return [...new Set(topics)];
  return [...new Set(topics.filter((t) => !isStrong(t, profile)))];
}

export interface TopicSummary {
  topic: string;
  score: number;
  events: number;
  level: "strong" | "growing" | "weak";
  /** The hardest level shown recently, 0 to 4, and its name. */
  stage: 0 | Stage;
  stageName: string;
  /** Days since the last answer on this topic, when its points are fading noticeably (30+ days). */
  fadingDays?: number;
  /** One plain sentence: what it takes to become strong, or what keeps it strong. */
  next: string;
}

function nextStep(s: TopicState): string {
  if (s.strong) return "Forkpoint lets the AI decide this. It asks you again if it fades or you miss one.";
  if (s.lastMiss) return "Your last answer missed. Get the next one right.";
  if (s.hardDays === 0) return "Next: give a reason that weighs the trade-offs, or answer a scenario.";
  if (s.hardDays < STRONG_DAYS) return "Next: weigh the trade-offs again on another day.";
  const need = Math.max(0.5, Math.ceil((STRONG_AT - s.score) * 2) / 2);
  return `Next: ${need} more ${need === 1 ? "point" : "points"} from checks, decisions or scenarios.`;
}

export function summarize(profile = readProfile(), now = Date.now()): TopicSummary[] {
  return Object.entries(profile.topics)
    .map(([topic, t]) => {
      const s = topicState(t, now);
      const idle = s.lastAt ? Math.floor((now - Date.parse(s.lastAt)) / DAY) : 0;
      return {
        topic,
        score: s.score,
        events: t.events,
        level: (s.strong ? "strong" : s.score >= 2 ? "growing" : "weak") as TopicSummary["level"],
        stage: s.stage,
        stageName: s.stage ? STAGE_NAMES[s.stage] : "Not shown yet",
        ...(idle >= 30 && s.score > 0 ? { fadingDays: idle } : {}),
        next: nextStep(s),
      };
    })
    .sort((a, b) => Number(b.level === "strong") - Number(a.level === "strong") || b.score - a.score);
}
