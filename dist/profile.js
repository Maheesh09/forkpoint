import { join } from "node:path";
import { forkpointHome, withFileLock } from "./home.js";
import { asArray, asRecord, readVersioned, writeVersioned } from "./schema.js";
export const STAGE_NAMES = {
    1: "Knows the basics",
    2: "Decides on real code",
    3: "Weighs trade-offs",
    4: "Predicts consequences",
};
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
const POINTS = {
    good: { 1: 1, 2: 1, 3: 2, 4: 3 },
    partial: { 1: 0.5, 2: 0.5, 3: 1, 4: 1.5 },
    miss: { 1: -1, 2: -1, 3: -1, 4: -1 },
};
/** The evidence an event gives, or undefined when it says nothing (a skipped check). */
export function evidenceOf(e) {
    switch (e.kind) {
        case "decided":
            return e.quality === "tradeoff" ? { stage: 3, outcome: "good" } : { stage: 2, outcome: e.quality === "vague" ? "good" : "partial" };
        case "skipped":
            return { stage: 2, outcome: "miss" };
        case "check":
            if (e.result === "skipped")
                return undefined;
            return { stage: 1, outcome: e.result === "correct" ? "good" : e.result === "partial" ? "partial" : "miss" };
        case "scenario":
            return { stage: 4, outcome: e.verdict === "solid" ? "good" : e.verdict === "partial" ? "partial" : "miss" };
    }
}
/** Points an event is worth before fading. */
export function delta(e) {
    const ev = evidenceOf(e);
    return ev ? POINTS[ev.outcome][ev.stage] : 0;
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
/** Turn a format 1 history line ("decided (tradeoff reason)", "scenario solid", …) back into its event. */
function parseEvent(text) {
    let m = text.match(/^decided \((none|vague|tradeoff) reason\)$/);
    if (m)
        return { kind: "decided", quality: m[1] };
    if (text === "skipped")
        return { kind: "skipped" };
    m = text.match(/^quick check (correct|partial|wrong|skipped)$/);
    if (m)
        return { kind: "check", result: m[1] };
    m = text.match(/^scenario (solid|partial|missed)$/);
    if (m)
        return { kind: "scenario", verdict: m[1] };
    return undefined;
}
/**
 * profile.json formats.
 * 1 (0.3 to 0.6): one running score per topic; a few easy answers in one sitting made it "strong".
 * 2 (0.7): evidence per topic with a level and a date, so strength needs harder answers on different days and fades.
 */
export const PROFILE_SCHEMA = {
    name: "skill profile",
    current: 2,
    migrations: {
        1: (d) => {
            const old = asRecord(d);
            const history = asArray(old.history);
            const topics = {};
            for (const [name, t] of Object.entries(asRecord(old.topics))) {
                const evidence = [];
                for (const h of history) {
                    if (h.topic !== name)
                        continue;
                    const e = parseEvent(h.event);
                    const ev = e && evidenceOf(e);
                    if (ev)
                        evidence.push({ at: h.at, ...ev, points: POINTS[ev.outcome][ev.stage] });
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
        const p = asRecord(d);
        const topics = {};
        for (const [name, t] of Object.entries(asRecord(p.topics))) {
            topics[name] = { score: 0, events: 0, updatedAt: new Date(0).toISOString(), ...t, evidence: asArray(t.evidence) };
        }
        return { ...p, version: 2, topics, history: asArray(p.history) };
    },
};
function file() {
    return join(forkpointHome(), "profile.json");
}
export function readProfile() {
    return readVersioned(file(), PROFILE_SCHEMA) ?? { version: 2, topics: {}, history: [] };
}
function fade(at, now) {
    const age = Math.max(0, now - Date.parse(at)) / DAY;
    return Number.isFinite(age) ? Math.pow(0.5, age / HALF_LIFE_DAYS) : 0;
}
/** How a topic stands now, from its evidence. */
export function topicState(t, now = Date.now()) {
    const evidence = t?.evidence ?? [];
    const score = Math.round(evidence.reduce((s, e) => s + e.points * fade(e.at, now), 0) * 10) / 10;
    const recent = evidence.filter((e) => now - Date.parse(e.at) <= RECENT_DAYS * DAY);
    const good = recent.filter((e) => e.outcome === "good");
    const stage = good.reduce((m, e) => (e.stage > m ? e.stage : m), 0);
    const hardDays = new Set(good.filter((e) => e.stage >= 3).map((e) => e.at.slice(0, 10))).size;
    const last = evidence.at(-1);
    const lastMiss = last?.outcome === "miss";
    return { score, stage, hardDays, lastMiss, strong: score >= STRONG_AT && hardDays >= STRONG_DAYS && !lastMiss, lastAt: last?.at };
}
export function scoreOf(topic, profile = readProfile(), now = Date.now()) {
    return topicState(profile.topics[topic], now).score;
}
export function isStrong(topic, profile = readProfile(), now = Date.now()) {
    return topic !== "other" && topicState(profile.topics[topic], now).strong;
}
/** Record one answer. `at` is for tests. Returns the topic's points after the event. */
export function record(topic, event, project, at = new Date()) {
    return withFileLock(file(), () => recordLocked(topic, event, project, at));
}
function recordLocked(topic, event, project, at) {
    const profile = readProfile();
    const now = at.toISOString();
    const t = (profile.topics[topic] ??= { score: 0, events: 0, updatedAt: now, evidence: [] });
    const ev = evidenceOf(event);
    const d = delta(event);
    if (ev)
        t.evidence = [...t.evidence, { at: now, ...ev, points: d }].slice(-EVIDENCE_LIMIT);
    t.events++;
    t.updatedAt = now;
    t.score = topicState(t, at.getTime()).score;
    if (d !== 0)
        profile.history.push({ at: now, topic, event: describe(event), delta: d, project });
    profile.history = profile.history.slice(-HISTORY_LIMIT);
    writeVersioned(file(), PROFILE_SCHEMA, profile);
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
function nextStep(s) {
    if (s.strong)
        return "Forkpoint lets the AI decide this. It asks you again if it fades or you miss one.";
    if (s.lastMiss)
        return "Your last answer missed. Get the next one right.";
    if (s.hardDays === 0)
        return "Next: give a reason that weighs the trade-offs, or answer a scenario.";
    if (s.hardDays < STRONG_DAYS)
        return "Next: weigh the trade-offs again on another day.";
    const need = Math.max(0.5, Math.ceil((STRONG_AT - s.score) * 2) / 2);
    return `Next: ${need} more ${need === 1 ? "point" : "points"} from checks, decisions or scenarios.`;
}
export function summarize(profile = readProfile(), now = Date.now()) {
    return Object.entries(profile.topics)
        .map(([topic, t]) => {
        const s = topicState(t, now);
        const idle = s.lastAt ? Math.floor((now - Date.parse(s.lastAt)) / DAY) : 0;
        return {
            topic,
            score: s.score,
            events: t.events,
            level: (s.strong ? "strong" : s.score >= 2 ? "growing" : "weak"),
            stage: s.stage,
            stageName: s.stage ? STAGE_NAMES[s.stage] : "Not shown yet",
            ...(idle >= 30 && s.score > 0 ? { fadingDays: idle } : {}),
            next: nextStep(s),
        };
    })
        .sort((a, b) => Number(b.level === "strong") - Number(a.level === "strong") || b.score - a.score);
}
