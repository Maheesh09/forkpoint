import { Decision, Scenario, sameChoice, Store } from "./store.js";

/**
 * Consequence scenarios: realistic "later" events that stress a decision the user made,
 * so they feel the tradeoff instead of only reading about it. Templates are offline and
 * deterministic; the AI assistant can then play the scenario out in more detail.
 */

interface Template {
  title: string;
  event: string;
}

const TEMPLATES: Record<string, Template[]> = {
  library: [
    { title: "Breaking upgrade", event: "A new major version of the library you chose ships, and the version you use stops getting security fixes." },
    { title: "Security advisory", event: "A critical vulnerability is published for this library, and the fix is only in a version with breaking changes." },
  ],
  database: [
    { title: "Reporting request", event: "Management wants a dashboard that joins data across most of your tables, refreshed every minute." },
    { title: "10x data", event: "Your main table grows from 50,000 rows to 5 million, and the most common page now takes 4 seconds to load." },
  ],
  "data-model": [
    { title: "New relationship", event: "Product asks for a feature that turns a one-to-one relationship in your model into many-to-many." },
    { title: "History required", event: "An auditor asks you to show what every record looked like at any point in the last year." },
  ],
  "api-style": [
    { title: "Mobile client", event: "A mobile app team needs one screen that currently takes 7 API calls to render, on slow networks." },
    { title: "Public API", event: "You must open the API to outside developers, with versioning, so old clients keep working." },
  ],
  communication: [
    { title: "5,000 live users", event: "A launch brings 5,000 users online at the same time, all expecting live updates." },
    { title: "Partner outage", event: "A service you call goes down for 10 minutes during peak hours." },
  ],
  auth: [
    { title: "Stolen account", event: "A user reports their account is being used from another country. You need to log them out everywhere, right now." },
    { title: "Second app", event: "A second app needs to use the same user accounts with single sign-on." },
  ],
  caching: [
    { title: "Stale data", event: "Users see an old price for 10 minutes after an admin changes it, and some orders go through at the wrong price." },
    { title: "Cache down", event: "The cache crashes during peak hours and every request now goes straight to the database." },
  ],
  concurrency: [
    { title: "Double booking", event: "Two users book the last item at the exact same moment and both get a confirmation." },
    { title: "Slow job", event: "One background job now takes 3 minutes and blocks everything queued behind it." },
  ],
  architecture: [
    { title: "Second team", event: "A second team joins and needs to ship features in parallel without breaking yours." },
    { title: "Split the hot path", event: "One part of the system gets 90% of the traffic and needs to scale on its own." },
  ],
  "error-handling": [
    { title: "Retry storm", event: "A downstream service slows down, your retries pile up, and the slowdown turns into a full outage." },
    { title: "Silent failure", event: "Some payments failed last night, nobody was alerted, and support found out from angry users." },
  ],
  infrastructure: [
    { title: "Cost spike", event: "Your cloud bill triples this month, and you must cut it in half without slowing the app down." },
    { title: "Region outage", event: "Your cloud provider's region goes down for two hours." },
  ],
  other: [
    { title: "10x growth", event: "Usage grows 10x over three months." },
    { title: "Requirement change", event: "A key requirement you designed around is dropped, and a different one replaces it." },
  ],
};

function templatesFor(category: string): Template[] {
  return TEMPLATES[category] ?? TEMPLATES.other;
}

/** The option the project actually uses: the user's choice, or the AI's pick if they skipped. */
export function effectiveChoice(d: Decision): string {
  return d.status === "skipped" ? d.aiRecommendation ?? "the option the AI picked" : d.chosen ?? "your choice";
}

export function buildScenario(d: Decision, previousCount: number): Pick<Scenario, "decisionId" | "title" | "story" | "question"> {
  const templates = templatesFor(d.category);
  const t = templates[previousCount % templates.length];
  const choice = effectiveChoice(d);
  const chosenOption = d.options.find((o) => sameChoice(o.name, choice));
  const knownCost = chosenOption?.cons.length ? ` When you chose it, the known cost was: ${chosenOption.cons.join("; ")}.` : "";
  const who = d.status === "skipped" ? "The AI chose" : "You chose";
  return {
    decisionId: d.id,
    title: `${t.title}: ${d.title}`,
    story: `${who} **${choice}** for "${d.title}".${knownCost}\n\n${t.event}`,
    question: "Before asking anyone: what breaks first because of this decision, and what exactly would you change?",
  };
}

export function isUnlocked(d: Decision, delayHours: number, now = Date.now()): boolean {
  if (d.status === "pending" || !d.decidedAt) return false;
  return now - Date.parse(d.decidedAt) >= delayHours * 3_600_000;
}

/**
 * The open scenario to work on next, creating one if needed. Prefers decisions with no
 * scenario yet, then skipped decisions (the user never reasoned about them), then the oldest.
 */
export function nextScenario(store: Store, decisionId?: number): Scenario | { lockedUntil: string } | undefined {
  const open = store.scenarios().filter((s) => s.status === "open" && (decisionId === undefined || s.decisionId === decisionId));
  if (open.length) return open[0];

  const delay = store.config().scenarioDelayHours ?? 0;
  const resolved = store.all().filter((d) => d.status !== "pending" && (decisionId === undefined || d.id === decisionId));
  if (!resolved.length) return undefined;
  const unlocked = resolved.filter((d) => isUnlocked(d, delay));
  if (!unlocked.length) {
    const soonest = Math.min(...resolved.map((d) => Date.parse(d.decidedAt!) + delay * 3_600_000));
    return { lockedUntil: new Date(soonest).toISOString() };
  }
  const counts = new Map<number, number>();
  for (const s of store.scenarios()) counts.set(s.decisionId, (counts.get(s.decisionId) ?? 0) + 1);
  const target = [...unlocked].sort(
    (a, b) =>
      (counts.get(a.id) ?? 0) - (counts.get(b.id) ?? 0) ||
      Number(b.status === "skipped") - Number(a.status === "skipped") ||
      a.id - b.id,
  )[0];
  return store.addScenario(buildScenario(target, counts.get(target.id) ?? 0));
}

export function scenarioBrief(s: Scenario, d: Decision): string {
  const others = d.options.filter((o) => !sameChoice(o.name, effectiveChoice(d))).map((o) => o.name);
  return [
    `Play out this consequence scenario with the user. Show the scenario below, then STOP and wait for their`,
    `answer. Do not hint at the answer first. When they answer:`,
    `1. Say what they got right and what they missed, in plain words, grounded in THIS project's code where you can.`,
    `2. Explain what really breaks first and the realistic fix, and whether one of the other options would have`,
    `   avoided it (${others.join(", ") || "none listed"}).`,
    `3. Call record_scenario_answer with id=${s.id}, the user's answer in their words, a verdict`,
    `   (solid | partial | missed) and a one-sentence lesson.`,
    `4. If the user now wants to change the decision, offer to open a new decision for it.`,
    ``,
    `---`,
    `**⚡ Scenario #${s.id}: ${s.title}**`,
    ``,
    s.story,
    ``,
    `**${s.question}**`,
    `---`,
    ``,
    `Decision context: ${d.context}`,
    d.reason ? `The user's original reason: "${d.reason}"` : `The user gave no reason${d.status === "skipped" ? " (they skipped this decision)" : ""}.`,
  ].join("\n");
}
