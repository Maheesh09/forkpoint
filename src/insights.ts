import { effectiveChoice } from "./scenarios.js";
import { Check, Decision, optionCons, optionPros, rateReason, Scenario, sameChoice } from "./store.js";

export type Strength = "strong" | "weak" | "gap" | "auto" | "pending";

/**
 * How well the user can defend a decision, judged from the reason quality the AI rated when the
 * answer was recorded (not from word count), and from later spaced-review answers.
 */
export function strength(d: Decision): Strength {
  if (d.status === "pending") return "pending";
  if (d.status === "skipped") return "gap";
  if (d.by === "auto") return "auto";
  const last = d.reviews?.[d.reviews.length - 1];
  if (last?.result === "correct") return "strong";
  const q = d.reasonQuality ?? rateReason(d.reason);
  return q === "tradeoff" && last?.result !== "wrong" ? "strong" : "weak";
}

/** Below this many decisions the score is shown but never called "ready". */
export const MIN_DECISIONS = 5;
/** Practice items (checks, scenarios, reviews) needed before "Ready for questions". */
export const MIN_PRACTICE = 3;

export type Readiness = "early" | "practice" | "ready" | "gaps" | "ai";

export interface Stats {
  total: number;
  decided: number;
  skipped: number;
  auto: number;
  pending: number;
  strong: number;
  weak: number;
  gap: number;
  /** 0-100, from reason quality and practice results. */
  defensibility: number;
  readiness: Readiness;
  readinessLabel: string;
  practice: { count: number; score?: number };
  byCategory: { category: string; total: number; strong: number; weak: number; gap: number; auto: number }[];
  scenarios: { open: number; answered: number; solid: number; partial: number; missed: number };
  due: number;
}

const READINESS_LABEL: Record<Readiness, string> = {
  early: "Not enough decisions yet",
  practice: "Practise before calling it ready",
  ready: "Ready for questions",
  gaps: "Some weak spots",
  ai: "Mostly the AI's project so far",
};

function decisionPoints(d: Decision): number {
  const s = strength(d);
  if (s === "strong") return 1;
  if (s === "gap") return 0;
  return (d.reasonQuality ?? rateReason(d.reason)) === "none" ? 0.25 : 0.5;
}

const RESULT_POINTS: Record<string, number> = { correct: 1, solid: 1, partial: 0.5, wrong: 0, missed: 0 };

export function stats(all: Decision[], scenarios: Scenario[], checks: Check[] = [], now = Date.now()): Stats {
  // A decision the user later replaced is history: only the one that holds now counts.
  const decisions = all.filter((d) => !d.supersededBy);
  // Auto-decided decisions are on topics the user already knows: they neither help nor hurt.
  const counted = decisions.filter((d) => d.status !== "pending" && strength(d) !== "auto");
  const count = (s: Strength) => decisions.filter((d) => strength(d) === s).length;

  const practiceResults = [
    ...scenarios.filter((s) => s.verdict).map((s) => s.verdict as string),
    ...checks.filter((c) => c.result !== "skipped").map((c) => c.result as string),
    ...decisions.flatMap((d) => d.reviews?.map((r) => r.result as string) ?? []),
  ];
  const practiceScore = practiceResults.length
    ? practiceResults.reduce((sum, r) => sum + (RESULT_POINTS[r] ?? 0), 0) / practiceResults.length
    : undefined;
  const decisionScore = counted.length ? counted.reduce((sum, d) => sum + decisionPoints(d), 0) / counted.length : 0;
  const defensibility = Math.round(100 * (practiceScore === undefined ? decisionScore : decisionScore * 0.7 + practiceScore * 0.3));

  let readiness: Readiness;
  if (counted.length < MIN_DECISIONS) readiness = "early";
  else if (defensibility >= 75) readiness = practiceResults.length >= MIN_PRACTICE ? "ready" : "practice";
  else readiness = defensibility >= 45 ? "gaps" : "ai";

  const categories = new Map<string, Stats["byCategory"][number]>();
  for (const d of decisions.filter((x) => x.status !== "pending")) {
    const row = categories.get(d.category) ?? { category: d.category, total: 0, strong: 0, weak: 0, gap: 0, auto: 0 };
    row.total++;
    const s = strength(d);
    if (s !== "pending") row[s]++;
    categories.set(d.category, row);
  }

  return {
    total: decisions.length,
    decided: decisions.filter((d) => d.status === "decided" && d.by !== "auto").length,
    skipped: decisions.filter((d) => d.status === "skipped").length,
    auto: count("auto"),
    pending: count("pending"),
    strong: count("strong"),
    weak: count("weak"),
    gap: count("gap"),
    defensibility,
    readiness,
    readinessLabel: READINESS_LABEL[readiness],
    practice: { count: practiceResults.length, score: practiceScore === undefined ? undefined : Math.round(practiceScore * 100) },
    byCategory: [...categories.values()].sort((a, b) => b.total - a.total),
    scenarios: {
      open: scenarios.filter((s) => s.status === "open").length,
      answered: scenarios.filter((s) => s.status !== "open").length,
      solid: scenarios.filter((s) => s.verdict === "solid").length,
      partial: scenarios.filter((s) => s.verdict === "partial").length,
      missed: scenarios.filter((s) => s.verdict === "missed").length,
    },
    due: dueForReview(decisions, now).length,
  };
}

// ---------------------------------------------------------------------------
// Spaced review: weak decisions come back after 1, 3 and 7 days.

export const REVIEW_DAYS = [1, 3, 7];
const DAY = 86_400_000;

export interface ReviewState {
  decisionId: number;
  /** Index into REVIEW_DAYS of the next review; REVIEW_DAYS.length means done. */
  stage: number;
  dueAt?: string;
}

/** Only decisions the user could not defend well enter the review cycle. */
export function needsReview(d: Decision): boolean {
  if (d.status === "pending" || d.by === "auto" || d.supersededBy) return false;
  if (d.status === "skipped") return true;
  return (d.reasonQuality ?? rateReason(d.reason)) !== "tradeoff";
}

export function reviewState(d: Decision): ReviewState | undefined {
  if (!needsReview(d) || !d.decidedAt) return undefined;
  let stage = 0;
  let last = Date.parse(d.decidedAt);
  for (const r of d.reviews ?? []) {
    stage = r.result === "wrong" ? 0 : Math.min(stage + 1, REVIEW_DAYS.length);
    last = Date.parse(r.at);
  }
  if (stage >= REVIEW_DAYS.length) return { decisionId: d.id, stage };
  return { decisionId: d.id, stage, dueAt: new Date(last + REVIEW_DAYS[stage] * DAY).toISOString() };
}

export function dueForReview(decisions: Decision[], now = Date.now()): ReviewState[] {
  return decisions
    .map(reviewState)
    .filter((r): r is ReviewState => !!r?.dueAt && Date.parse(r.dueAt) <= now)
    .sort((a, b) => a.dueAt!.localeCompare(b.dueAt!));
}

// ---------------------------------------------------------------------------

export interface PracticeQuestion {
  question: string;
  /** Points a good answer should touch, shown after the user answers. */
  checklist: string[];
}

/** Viva-style questions for one decision, built from the tradeoffs on record (no AI needed). */
export function practiceQuestions(d: Decision): PracticeQuestion[] {
  const choice = effectiveChoice(d);
  const chosen = d.options.find((o) => sameChoice(o.name, choice));
  const rejected = d.options.filter((o) => o !== chosen);
  const questions: PracticeQuestion[] = [
    {
      question: `In one or two sentences: why is ${choice} the right fit for "${d.title}" in this project?`,
      checklist: [...(chosen ? optionPros(chosen) : []), "Ties the benefit to this project's actual needs"],
    },
  ];
  for (const o of rejected.slice(0, 2)) {
    questions.push({
      question: `Why not ${o.name}?`,
      checklist: [...optionCons(o).map((c) => `${o.name}: ${c}`), ...optionPros(o).map((p) => `Be fair: ${o.name} does offer ${p.toLowerCase()}`)],
    });
  }
  questions.push({
    question: `What is the biggest weakness of ${choice}, and when would you switch away from it?`,
    checklist: [...(chosen ? optionCons(chosen) : []), "Names a concrete trigger (scale, team size, a requirement)"],
  });
  return questions;
}
