import { practiceQuestions, strength } from "./insights.js";
import { effectiveChoice } from "./scenarios.js";
import { sameChoice, tradeoffLine } from "./store.js";
/** Markdown exports, written into the repo only when the user asks (`forkpoint export`, or the dashboard). */
const WHO = {
    strong: "decided by you",
    weak: "decided by you (reason could be stronger)",
    gap: "skipped: the AI decided",
    auto: "decided by the AI (a topic you know well)",
    pending: "waiting for your answer",
};
function decisionSection(d, viva) {
    const choice = effectiveChoice(d);
    const lines = [
        `## ${d.id}. ${d.title}`,
        "",
        `- **Chosen:** ${d.status === "pending" ? "not decided yet" : choice}`,
        `- **Topic:** ${d.category}`,
        `- **Status:** ${WHO[strength(d)]}`,
        `- **Date:** ${(d.decidedAt ?? d.createdAt).slice(0, 10)}`,
    ];
    if (d.files?.length)
        lines.push(`- **Implemented in:** ${d.files.map((f) => `\`${f}\``).join(", ")}`);
    lines.push("", "**Why (in my own words):** " + (d.reason || "_No reason recorded._"), "", "**Options considered:**", "");
    for (const o of d.options) {
        const chosen = sameChoice(o.name, choice);
        lines.push(`- ${chosen ? "**" + o.name + "** (chosen)" : o.name}: ${tradeoffLine(o) || "no tradeoff recorded"}`);
    }
    lines.push("");
    if (viva && d.status !== "pending") {
        lines.push("**Questions to be ready for:**", "");
        for (const q of practiceQuestions(d)) {
            lines.push(`- ${q.question}`);
            if (q.checklist.length)
                lines.push(`  - A good answer mentions: ${q.checklist.join("; ")}`);
        }
        lines.push("");
    }
    return lines;
}
export function renderDecisions(store) {
    const decisions = store.all();
    return [
        `# Design decisions: ${store.project.name}`,
        "",
        `Exported by Forkpoint on ${new Date().toISOString().slice(0, 10)}. ${decisions.length} decision${decisions.length === 1 ? "" : "s"}.`,
        "",
        ...decisions.flatMap((d) => decisionSection(d, false)),
    ].join("\n");
}
/** Everything needed to prepare for a viva: decisions, alternatives, reasons, questions, scenarios and recaps. */
export function renderViva(store) {
    const decisions = store.all().filter((d) => d.status !== "pending");
    const order = { gap: 0, weak: 1, auto: 2, strong: 3, pending: 4 };
    const sorted = [...decisions].sort((a, b) => order[strength(a)] - order[strength(b)] || a.id - b.id);
    const scenarios = store.scenarios().filter((s) => s.answer);
    const recaps = store.recaps();
    const lines = [
        `# Viva pack: ${store.project.name}`,
        "",
        `Prepared by Forkpoint on ${new Date().toISOString().slice(0, 10)}. Weakest decisions come first.`,
        "",
        ...sorted.flatMap((d) => decisionSection(d, true)),
    ];
    if (scenarios.length) {
        lines.push("# Consequence scenarios", "");
        for (const s of scenarios) {
            lines.push(`## ${s.title}`, "", s.story.replace(/\*\*/g, ""), "", `**My answer:** ${s.answer}`);
            if (s.verdict)
                lines.push("", `**Verdict:** ${s.verdict}${s.lesson ? `. ${s.lesson}` : ""}`);
            lines.push("");
        }
    }
    if (recaps.length) {
        lines.push("# Session recaps", "");
        for (const r of recaps) {
            lines.push(`## ${r.at.slice(0, 10)}`, "", r.summary, "");
            if (r.built.length)
                lines.push(...r.built.map((b) => `- ${b}`), "");
            if (r.review)
                lines.push(`**Review:** ${r.review}`, "");
        }
    }
    return lines.join("\n");
}
