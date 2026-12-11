import { join } from "node:path";
import { forkpointHome, readJson, withFileLock, writeJsonAtomic } from "./home.js";
/** A topic at or above this score is "strong": adaptive mode stops asking about it. */
export const STRONG_AT = 6;
const HISTORY_LIMIT = 300;
export function delta(e) {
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
function describe(e) {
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
function file() {
    return join(forkpointHome(), "profile.json");
}
export function readProfile() {
    const p = readJson(file());
    return { version: 1, topics: p?.topics ?? {}, history: p?.history ?? [] };
}
export function scoreOf(topic, profile = readProfile()) {
    return profile.topics[topic]?.score ?? 0;
}
export function isStrong(topic, profile = readProfile()) {
    return topic !== "other" && scoreOf(topic, profile) >= STRONG_AT;
}
export function record(topic, event, project) {
    return withFileLock(file(), () => recordLocked(topic, event, project));
}
function recordLocked(topic, event, project) {
    const d = delta(event);
    const profile = readProfile();
    const now = new Date().toISOString();
    const t = (profile.topics[topic] ??= { score: 0, events: 0, updatedAt: now });
    // Scores stay in a sensible band so one bad week (or a long streak) doesn't dominate.
    t.score = Math.max(-5, Math.min(20, t.score + d));
    t.events++;
    t.updatedAt = now;
    if (d !== 0)
        profile.history.push({ at: now, topic, event: describe(event), delta: d, project });
    profile.history = profile.history.slice(-HISTORY_LIMIT);
    writeJsonAtomic(file(), profile);
    return t.score;
}
/** Should the user be asked this decision in the current mode? */
export function decisionPolicy(mode, topic, major, profile = readProfile()) {
    if (mode === "learn")
        return { ask: true };
    if (mode === "quick")
        return major ? { ask: true } : { ask: false, reason: "minor" };
    // adaptive: major decisions on strong topics and all minor ones on strong topics are auto-decided.
    return isStrong(topic, profile) ? { ask: false, reason: "strong-topic" } : { ask: true };
}
/** Should a quick check follow work on these topics? */
export function checkTopics(mode, topics, profile = readProfile()) {
    if (mode === "quick")
        return [];
    if (mode === "learn")
        return [...new Set(topics)];
    return [...new Set(topics.filter((t) => !isStrong(t, profile)))];
}
export function summarize(profile = readProfile()) {
    return Object.entries(profile.topics)
        .map(([topic, t]) => ({
        topic,
        score: t.score,
        events: t.events,
        level: (t.score >= STRONG_AT ? "strong" : t.score >= 2 ? "growing" : "weak"),
    }))
        .sort((a, b) => b.score - a.score);
}
