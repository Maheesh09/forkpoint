import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { nextScenario, scenarioBrief } from "./scenarios.js";
import { sameChoice } from "./store.js";
import { VERSION } from "./version.js";
const CATEGORIES = [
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
    "infrastructure",
    "other",
];
const text = (t) => ({ content: [{ type: "text", text: t }] });
export function createServer(store) {
    const server = new McpServer({ name: "forkpoint", version: VERSION });
    server.registerTool("open_decision", {
        title: "Open a design decision",
        description: "Call BEFORE implementing any important design choice (library, database, data model, API style, " +
            "communication pattern, auth, caching, concurrency, architecture, error handling, infrastructure). " +
            "Returns a message to show the user. After calling it, show the message, STOP and wait for the " +
            "user's reply. Do not write code for this part until record_decision has been called.",
        inputSchema: {
            title: z.string().describe("The question, e.g. 'How should clients receive live updates?'"),
            category: z.enum(CATEGORIES),
            context: z.string().describe("1-3 sentences: what is being built and what constraints matter"),
            options: z
                .array(z.object({
                name: z.string(),
                pros: z.array(z.string()).min(1),
                cons: z.array(z.string()).min(1),
            }))
                .min(2)
                .max(4)
                .describe("2-4 real alternatives with honest tradeoffs"),
            ai_recommendation: z
                .string()
                .optional()
                .describe("Which option you would pick and why. Hidden from the user until they decide."),
            keywords: z
                .array(z.string())
                .optional()
                .describe("Package or tool names involved, e.g. ['redis', 'ioredis']"),
        },
    }, async (args) => {
        const existing = store.pending();
        if (existing.length) {
            return text(`Decision #${existing[0].id} ("${existing[0].title}") is still waiting for the user. ` +
                `Show it again and wait for their answer before opening a new one.`);
        }
        const d = store.open({
            title: args.title,
            category: args.category,
            context: args.context,
            options: args.options,
            aiRecommendation: args.ai_recommendation,
            keywords: args.keywords ?? [],
        });
        return text(presentDecision(d, store.config().level));
    });
    server.registerTool("record_decision", {
        title: "Record the user's decision",
        description: "Call after the user answers an open decision. Record their choice and their reason in their own words " +
            "(do not improve or rewrite their reason). If the user says skip, set skipped=true.",
        inputSchema: {
            id: z.number().int(),
            chosen: z.string().optional().describe("The option or approach the user picked"),
            reason: z.string().optional().describe("The user's reason, as they wrote it"),
            skipped: z.boolean().default(false),
        },
    }, async ({ id, chosen, reason, skipped }) => {
        const before = store.get(id);
        if (!before)
            return text(`No decision with id ${id}. Call list_decisions to see ids.`);
        if (before.status !== "pending")
            return text(`Decision #${id} is already ${before.status}.`);
        if (!skipped && !chosen)
            return text("Provide `chosen` (or set skipped=true).");
        const d = store.resolve(id, { chosen, reason, skipped });
        const resolvedCount = store.all().filter((x) => x.status !== "pending").length;
        return text(afterDecision(d, resolvedCount));
    });
    server.registerTool("list_decisions", {
        title: "List project decisions",
        description: "Show the project's decision journal. Use it to avoid re-asking decisions already made.",
        inputSchema: {},
    }, async () => {
        const all = store.all();
        if (!all.length)
            return text("No decisions recorded yet.");
        return text(all.map(summaryLine).join("\n"));
    });
    server.registerTool("defend_decision", {
        title: "Quiz the user on a decision",
        description: "Use when the user wants to be quizzed, prepare for a viva or interview, or defend their design. " +
            "Returns examiner instructions grounded in the user's own recorded reasons.",
        inputSchema: {
            id: z.number().int().optional().describe("Decision id. Omit to pick the weakest one."),
        },
    }, async ({ id }) => {
        const decided = store.all().filter((d) => d.status !== "pending");
        if (!decided.length)
            return text("No decisions recorded yet, so there is nothing to defend.");
        const target = id !== undefined ? decided.find((d) => d.id === id) : pickWeakest(decided);
        if (!target)
            return text(`No resolved decision with id ${id}.`);
        return text(examinerBrief(target));
    });
    server.registerTool("consequence_scenario", {
        title: "Play a consequence scenario",
        description: "Use when the user asks for a scenario, a challenge, or 'what could go wrong', or when record_decision " +
            "suggests one. Returns a realistic later event that stresses one of the user's recorded decisions, with " +
            "instructions for playing it out.",
        inputSchema: {
            decision_id: z.number().int().optional().describe("Target a specific decision. Omit to pick the best next one."),
        },
    }, async ({ decision_id }) => {
        const next = nextScenario(store, decision_id);
        if (!next)
            return text("No decisions have been made yet, so there is nothing to stress-test.");
        if ("lockedUntil" in next) {
            return text(`Scenarios unlock some time after a decision is made. The next one unlocks at ${next.lockedUntil}.`);
        }
        const decision = store.get(next.decisionId);
        return text(scenarioBrief(next, decision));
    });
    server.registerTool("record_scenario_answer", {
        title: "Record a scenario answer and review",
        description: "Save the user's answer to a consequence scenario, with your verdict and a one-sentence lesson.",
        inputSchema: {
            id: z.number().int(),
            answer: z.string().describe("The user's answer, in their words"),
            verdict: z.enum(["solid", "partial", "missed"]),
            lesson: z.string().describe("One sentence the user should remember"),
        },
    }, async ({ id, answer, verdict, lesson }) => {
        if (!store.scenarios().some((s) => s.id === id))
            return text(`No scenario with id ${id}.`);
        const s = store.answerScenario(id, { answer, verdict, lesson });
        return text(`Scenario #${s.id} recorded as ${verdict}. Lesson saved. The user can review it in the dashboard (forkpoint dashboard).`);
    });
    return server;
}
export async function serve(store) {
    if (!store.isInitialized()) {
        console.error(`forkpoint: ${store.root} is not initialized. Run \`forkpoint init\` there first.`);
        process.exit(1);
    }
    const server = createServer(store);
    await server.connect(new StdioServerTransport());
}
export function presentDecision(d, level) {
    const header = [
        `Show the user the following decision point exactly, then STOP and wait for their reply.`,
        `Do not reveal your own recommendation yet. Do not write code for this part yet.`,
        ``,
        `---`,
        `**🔀 Decision #${d.id}: ${d.title}**`,
        ``,
        d.context,
        ``,
    ];
    if (level === "challenge") {
        return [
            ...header,
            `Before seeing any options: **what would you do here, and why?** (one or two lines)`,
            `_Reply "skip" to let the AI decide._`,
            `---`,
            ``,
            `When the user answers, call record_decision with id=${d.id}, chosen=<their approach>, reason=<their words>.`,
        ].join("\n");
    }
    return [
        ...header,
        ...d.options.flatMap((o, i) => [
            `**${String.fromCharCode(65 + i)}. ${o.name}**`,
            ...o.pros.map((p) => `  + ${p}`),
            ...o.cons.map((c) => `  − ${c}`),
            ``,
        ]),
        `**Which would you pick, and why?** (one line is enough)`,
        `_Reply "skip" to let the AI decide._`,
        `---`,
        ``,
        `When the user answers, call record_decision with id=${d.id}, chosen=<their option>, reason=<their words>.`,
    ].join("\n");
}
const SCENARIO_EVERY = 3;
function scenarioNudge(resolvedCount) {
    return resolvedCount > 0 && resolvedCount % SCENARIO_EVERY === 0
        ? [
            `After finishing this part, offer the user a short consequence scenario (one line, e.g. "Want a quick`,
            `'what could go wrong' scenario on one of your decisions?"). If they say yes, call consequence_scenario.`,
        ]
        : [];
}
function afterDecision(d, resolvedCount) {
    if (d.status === "skipped") {
        return [
            `Decision #${d.id} recorded as skipped. Implement your recommended option` +
                (d.aiRecommendation ? `: ${d.aiRecommendation}` : "") +
                ".",
            `Tell the user in one line what you chose and its main tradeoff, so they are not left blind.`,
            ...scenarioNudge(resolvedCount),
        ].join("\n");
    }
    const lines = [`Decision #${d.id} recorded: ${d.chosen}.`];
    const matches = d.aiRecommendation ? sameChoice(d.aiRecommendation, d.chosen) : undefined;
    if (d.aiRecommendation) {
        lines.push(matches
            ? `It matches your recommendation (${d.aiRecommendation}). Confirm briefly and continue.`
            : `It differs from your recommendation (${d.aiRecommendation}). Implement the USER's choice. ` +
                `Only if it causes a serious problem (security hole, data loss, cannot work at all), say so once ` +
                `in plain words and let them decide again. Otherwise just mention the main tradeoff in one line.`);
    }
    if (d.options.length && !d.options.some((o) => sameChoice(o.name, d.chosen))) {
        lines.push(`The user chose an approach outside the listed options. Ask a clarifying question if it is unclear.`);
    }
    if (!d.reason?.trim()) {
        lines.push(`The user gave no reason. Ask once: "In one line, why this one?" and do not push further.`);
    }
    lines.push(`You may now implement it.`, ...scenarioNudge(resolvedCount));
    return lines.join("\n");
}
function summaryLine(d) {
    const state = d.status === "decided" ? `✅ ${d.chosen}` : d.status === "skipped" ? "⏭ skipped (AI decided)" : "⏳ waiting for user";
    return `#${d.id} [${d.category}] ${d.title} → ${state}${d.reason ? ` — "${d.reason}"` : ""}`;
}
function pickWeakest(decisions) {
    const score = (d) => d.status === "skipped" ? 0 : !d.reason?.trim() ? 1 : d.reason.trim().split(/\s+/).length < 6 ? 2 : 3;
    return [...decisions].sort((a, b) => score(a) - score(b) || b.id - a.id)[0];
}
function examinerBrief(d) {
    const rejected = d.options.filter((o) => !sameChoice(o.name, d.chosen));
    return [
        `Act as a strict but fair examiner (viva / technical interview). Ask ONE question at a time and wait for`,
        `the user's answer. Do not give the answer before they try. After each answer: say what was right, what`,
        `was missing, and a short model answer. Ask 3 questions in total, then give a score out of 10 and the`,
        `single thing to study next.`,
        ``,
        `Decision #${d.id}: ${d.title} (${d.category})`,
        `Context: ${d.context}`,
        d.status === "skipped"
            ? `The user SKIPPED this decision; the AI chose. Start with: "Your project uses X here. Explain why it fits."`
            : `They chose: ${d.chosen}\nTheir reason: "${d.reason ?? "(none given)"}"`,
        `Alternatives they did not choose: ${rejected.map((o) => o.name).join(", ") || "none listed"}`,
        `Tradeoffs on record:`,
        ...d.options.map((o) => `- ${o.name}: + ${o.pros.join("; ")} | − ${o.cons.join("; ")}`),
        ``,
        `Question plan:`,
        `1. Why not ${rejected[0]?.name ?? "a different approach"}? (tests the tradeoff)`,
        `2. A realistic scenario that stresses their choice (10x users, a failure, a cost spike). What breaks first and how do they fix it?`,
        `3. A new feature request that this decision affects. What has to change?`,
    ].join("\n");
}
