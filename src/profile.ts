import { join } from "node:path";
import { forkpointHome, Mode, readJson, withFileLock, writeJsonAtomic } from "./home.js";
import type { CheckResult, ReasonQuality, Verdict } from "./store.js";

/**
 * The skill profile: one score per topic, across all projects. It decides what Forkpoint asks
 * about in adaptive mode, so the user is asked less as they learn.
 */

export type ProfileEvent =
  | { kind: "decided"; quality: ReasonQuality }
  | { kind: "skipped" }
  | { kind: "check"; result: CheckResult }
  | { kind: "scenario"; verdict: Verdict };

export interface TopicScore {
  score: number;
  events: number;
  updatedAt: string;
}

export interface HistoryEntry {
  at: string;
  topic: string;
  event: string;
  delta: number;
  project?: string;
}

export interface Profile {
  version: 1;
  topics: Record<string, TopicScore>;
  history: HistoryEntry[];
}

/** A topic at or above this score is "strong": adaptive mode stops asking about it. */
export const STRONG_AT = 6;
const HISTORY_LIMIT = 300;

export function delta(e: ProfileEvent): number {
  switch (e.kind) {
    case "decided":
      return e.quality === "tradeoff" ? 2 : 1;
    case "skipped":
      return -1;
    case "check":
      return e.result === "correct" ? 2 : e.result === "partial" ? 1 : e.result === "wrong" ? -1 : 0;
    case "scenario":
      return e.verdict === "solid" ? 2 : e.verdict === "partial" ? 1 : -1;
  }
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

function file(): string {
  return join(forkpointHome(), "profile.json");
}

export function readProfile(): Profile {
  const p = readJson<Profile>(file());
  return { version: 1, topics: p?.topics ?? {}, history: p?.history ?? [] };
}

export function scoreOf(topic: string, profile = readProfile()): number {
  return profile.topics[topic]?.score ?? 0;
}

export function isStrong(topic: string, profile = readProfile()): boolean {
  return topic !== "other" && scoreOf(topic, profile) >= STRONG_AT;
}

export function record(topic: string, event: ProfileEvent, project?: string): number {
  return withFileLock(file(), () => recordLocked(topic, event, project));
}

function recordLocked(topic: string, event: ProfileEvent, project?: string): number {
  const d = delta(event);
  const profile = readProfile();
  const now = new Date().toISOString();
  const t = (profile.topics[topic] ??= { score: 0, events: 0, updatedAt: now });
  // Scores stay in a sensible band so one bad week (or a long streak) doesn't dominate.
  t.score = Math.max(-5, Math.min(20, t.score + d));
  t.events++;
  t.updatedAt = now;
  if (d !== 0) profile.history.push({ at: now, topic, event: describe(event), delta: d, project });
  profile.history = profile.history.slice(-HISTORY_LIMIT);
  writeJsonAtomic(file(), profile);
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
}

export function summarize(profile = readProfile()): TopicSummary[] {
  return Object.entries(profile.topics)
    .map(([topic, t]) => ({
      topic,
      score: t.score,
      events: t.events,
      level: (t.score >= STRONG_AT ? "strong" : t.score >= 2 ? "growing" : "weak") as TopicSummary["level"],
    }))
    .sort((a, b) => b.score - a.score);
}
