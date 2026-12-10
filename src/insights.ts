import { effectiveChoice } from "./scenarios.js";
import { Decision, Scenario, sameChoice } from "./store.js";

export type Strength = "strong" | "weak" | "gap" | "pending";

/** How well the user can defend a decision, judged only from what they recorded. */
export function strength(d: Decision): Strength {
  if (d.status === "pending") return "pending";
  if (d.status === "skipped") return "gap";
  const words = d.reason?.trim().split(/\s+/).filter(Boolean).length ?? 0;
  return words >= 6 ? "strong" : "weak";
}

export interface Stats {
  total: number;
  decided: number;
  skipped: number;
  pending: number;
  strong: number;
  weak: number;
  gap: number;
  /** 0-100: strong decisions count fully, weak ones half, plus credit for reviewed scenarios. */
  defensibility: number;
  byCategory: { category: string; total: number; strong: number; weak: number; gap: number }[];
  scenarios: { open: number; answered: number; solid: number; partial: number; missed: number };
}

export function stats(decisions: Decision[], scenarios: Scenario[]): Stats {
  const resolved = decisions.filter((d) => d.status !== "pending");
  const count = (s: Strength) => decisions.filter((d) => strength(d) === s).length;
  const strong = count("strong");
  const weak = count("weak");
  const reviewed = scenarios.filter((s) => s.verdict);
  const scenarioScore = reviewed.length
    ? reviewed.reduce((sum, s) => sum + (s.verdict === "solid" ? 1 : s.verdict === "partial" ? 0.5 : 0), 0) / reviewed.length
    : undefined;
  const decisionScore = resolved.length ? (strong + weak * 0.5) / resolved.length : 0;
  const defensibility = Math.round(100 * (scenarioScore === undefined ? decisionScore : decisionScore * 0.7 + scenarioScore * 0.3));

  const categories = new Map<string, Stats["byCategory"][number]>();
  for (const d of resolved) {
    const row = categories.get(d.category) ?? { category: d.category, total: 0, strong: 0, weak: 0, gap: 0 };
    row.total++;
    const s = strength(d);
    if (s !== "pending") row[s]++;
    categories.set(d.category, row);
  }

  return {
    total: decisions.length,
    decided: decisions.filter((d) => d.status === "decided").length,
    skipped: decisions.filter((d) => d.status === "skipped").length,
    pending: decisions.filter((d) => d.status === "pending").length,
    strong,
    weak,
    gap: count("gap"),
    defensibility,
    byCategory: [...categories.values()].sort((a, b) => b.total - a.total),
    scenarios: {
      open: scenarios.filter((s) => s.status === "open").length,
      answered: scenarios.filter((s) => s.status !== "open").length,
      solid: scenarios.filter((s) => s.verdict === "solid").length,
      partial: scenarios.filter((s) => s.verdict === "partial").length,
      missed: scenarios.filter((s) => s.verdict === "missed").length,
    },
  };
}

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
      checklist: [...(chosen?.pros ?? []), "Ties the benefit to this project's actual needs"],
    },
  ];
  for (const o of rejected.slice(0, 2)) {
    questions.push({
      question: `Why not ${o.name}?`,
      checklist: [...o.cons.map((c) => `${o.name}: ${c}`), ...o.pros.map((p) => `Be fair: ${o.name} does offer ${p.toLowerCase()}`)],
    });
  }
  questions.push({
    question: `What is the biggest weakness of ${choice}, and when would you switch away from it?`,
    checklist: [...(chosen?.cons ?? []), "Names a concrete trigger (scale, team size, a requirement)"],
  });
  return questions;
}
