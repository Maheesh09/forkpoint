import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { RootsListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { startDashboard } from "./dashboard.js";
import { answerDrift, driftNote, findDrift } from "./drift.js";
import { detectProject, rootUriToPath } from "./detect.js";
import { scanFacts } from "./explain.js";
import { aiMapSchema, checkMap, headCommit, mapBrief } from "./explain-map.js";
import { MODES, readConfig, writeConfig } from "./home.js";
import { checkTopics, decisionPolicy, readProfile, record } from "./profile.js";
import { nextScenario, scenarioBrief } from "./scenarios.js";
import { letterIndex, resolveAnswer, sameChoice, Store, TOPICS, tradeoffLine } from "./store.js";
import { VERSION } from "./version.js";
/**
 * The rules, delivered as MCP server instructions instead of files in the user's project.
 * Kept to about 150 words: clients send them with every request.
 */
export const INSTRUCTIONS = `Forkpoint: the user makes the design decisions; you write the code.
1. When a task involves real design choices (library, database, data model, API style, auth, caching, concurrency, architecture, infrastructure), first give a 5-line system map: the parts, how they connect, which decisions shape them. Then call forkpoint_plan once with the 2-4 big decisions. Show the block it returns exactly, each option on its own line, and wait for the reply.
2. Record the reply with forkpoint_decide. A letter alone is a full answer; rate any reason none, vague or tradeoff. Then build without stopping. Raise a new decision mid-build only for a genuinely new fork.
3. After each step, add a two-line why-note linking the code to the user's decision (#id).
4. After a feature, if Forkpoint listed its topic for checks, ask one short recall question and log it (forkpoint_check quiz).
5. At the end, give a 3-line recap and save it (forkpoint_check recap).
6. If a reply reports drift, ask the user if the change was on purpose; record it (forkpoint_decide drift).
Never bundle two choices into one question. Naming, formatting and small fixes are not decisions.`;
const LIMITS = { title: 80, name: 40, tradeoff: 90, reason: 600 };
const optionSchema = z.object({
    name: z.string().min(1).max(LIMITS.name),
    tradeoff: z.string().min(1).max(LIMITS.tradeoff).describe("One line: the main upside and downside"),
});
const decisionSchema = z.object({
    title: z.string().min(3).max(LIMITS.title).describe("One question, e.g. 'Live updates for the todo list?'"),
    topic: z.enum(TOPICS),
    options: z.array(optionSchema).min(2).max(3),
    recommend: z.string().max(LIMITS.name).describe("Your pick (letter or name). Never shown to the user"),
    major: z.boolean().default(true).describe("false for small, easily reversed choices"),
    keywords: z.array(z.string().max(40)).max(5).optional().describe("Package or tool names, e.g. ['ioredis']"),
});
const projectPath = z.string().max(1000).optional().describe("Absolute project folder. Only needed if Forkpoint asks for it");
const text = (t) => ({ content: [{ type: "text", text: t }] });
export function createServer(opts = {}) {
    const server = new McpServer({ name: "forkpoint", version: VERSION }, { instructions: INSTRUCTIONS });
    // MCP roots, cached until the client says they changed. Roots are deprecated in the spec,
    // so only ask when the client declares the capability.
    let cachedRoots;
    const roots = {
        async list() {
            if (!server.server.getClientCapabilities()?.roots)
                return undefined;
            if (cachedRoots)
                return cachedRoots;
            const res = await server.server.listRoots(undefined, { timeout: 3000 });
            cachedRoots = res.roots.map((r) => rootUriToPath(r.uri)).filter((p) => !!p);
            return cachedRoots;
        },
    };
    server.server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
        cachedRoots = undefined;
    });
    /** The project a tool call is about; the call is noted so `doctor` and the dashboard can show the AI is using Forkpoint. */
    const storeFor = async (path, tool) => {
        let store;
        if (opts.root && !path)
            store = new Store(opts.root);
        else {
            const found = await detectProject(path, roots);
            if ("error" in found)
                return found.error;
            store = new Store(found.root);
        }
        store.recordCall(tool, server.server.getClientVersion()?.name);
        return store;
    };
    server.registerTool("forkpoint_plan", {
        title: "Plan the decisions for a task",
        description: "Call at the start of a task, after your 5-line system map, with the 2-4 big design decisions (one question each, " +
            "at most 3 options, one line of tradeoff per option). Forkpoint drops decisions already made and those on topics " +
            "the user knows well, and returns the block to show. Show it exactly, then wait for the user's reply.",
        inputSchema: {
            decisions: z.array(decisionSchema).min(1).max(4),
            task: z.string().max(120).optional().describe("A few words naming the task"),
            project_path: projectPath,
        },
    }, async ({ decisions, task, project_path }) => {
        const store = await storeFor(project_path, "forkpoint_plan");
        if (typeof store === "string")
            return text(store);
        return text(withDrift(store, plan(store, decisions, task)));
    });
    server.registerTool("forkpoint_decide", {
        title: "Record answers or raise a new decision",
        description: "Record the user's answers: id plus the reply as given (a letter like 'B' is enough, 'skip' lets you decide). " +
            "Copy any reason in their own words and rate it: none, vague, or tradeoff (it names a real tradeoff or constraint). " +
            "To raise one genuinely new decision mid-build, pass `raise`, show the returned block and wait. " +
            "Pass `link` to note which files implement a decision. " +
            "When Forkpoint reports drift, pass `drift` with the user's answer: intentional true (with now and reason) " +
            "records a new decision that replaces the old one; false keeps the decision.",
        inputSchema: {
            answers: z
                .array(z.object({
                id: z.number().int(),
                answer: z.string().min(1).max(LIMITS.reason),
                reason: z.string().max(LIMITS.reason).optional(),
                quality: z.enum(["none", "vague", "tradeoff"]).optional(),
            }))
                .max(6)
                .optional(),
            raise: decisionSchema.optional(),
            link: z.object({ id: z.number().int(), files: z.array(z.string().max(300)).min(1).max(20) }).optional(),
            drift: z
                .object({
                id: z.number().int().describe("The decision the code drifted from"),
                intentional: z.boolean().describe("true: the user changed their mind. false: keep the decision, undo the change"),
                now: z.string().max(LIMITS.name).optional().describe("What the project uses now, e.g. 'MongoDB'. Needed when intentional"),
                reason: z.string().max(LIMITS.reason).optional().describe("Why they changed, in their own words"),
                quality: z.enum(["none", "vague", "tradeoff"]).optional(),
            })
                .optional(),
            project_path: projectPath,
        },
    }, async ({ answers, raise, link, drift, project_path }) => {
        const store = await storeFor(project_path, "forkpoint_decide");
        if (typeof store === "string")
            return text(store);
        const out = [];
        if (answers?.length)
            out.push(recordAnswers(store, answers));
        if (raise)
            out.push(plan(store, [raise]));
        if (link) {
            if (!store.get(link.id))
                out.push(`No decision #${link.id}.`);
            else {
                store.linkFiles(link.id, link.files);
                out.push(`OK linked ${link.files.length} file(s) to #${link.id}.`);
            }
        }
        if (drift)
            out.push(recordDrift(store, drift));
        if (!out.length)
            return text("Nothing to record. Pass answers, raise, link or drift.");
        return text(withDrift(store, out.join("\n")));
    });
    server.registerTool("forkpoint_check", {
        title: "Learning loop: checks, scenarios, defence, recap, mode",
        description: "quiz: log a quick recall check (question, result). scenario: get a consequence scenario, or record the answer " +
            "(scenario_id, answer, verdict, lesson). defend: viva-style questioning on a decision. recap: save the end-of-session " +
            "recap (summary, built, review). mode: switch quick | learn | adaptive when the user asks.",
        inputSchema: {
            action: z.enum(["quiz", "scenario", "defend", "recap", "mode"]),
            decision_id: z.number().int().optional(),
            topic: z.enum(TOPICS).optional(),
            question: z.string().max(200).optional(),
            result: z.enum(["correct", "partial", "wrong", "skipped"]).optional(),
            scenario_id: z.number().int().optional(),
            answer: z.string().max(2000).optional(),
            verdict: z.enum(["solid", "partial", "missed"]).optional(),
            lesson: z.string().max(200).optional(),
            summary: z.string().max(400).optional(),
            built: z.array(z.string().max(120)).max(8).optional(),
            review: z.string().max(200).optional().describe("One thing the user should review"),
            mode: z.enum(MODES).optional(),
            project_path: projectPath,
        },
    }, async (args) => {
        if (args.action === "mode") {
            if (!args.mode)
                return text(`Mode is ${readConfig().mode}. Pass mode to change it.`);
            writeConfig({ mode: args.mode });
            return text(`OK mode: ${args.mode}. ${MODE_NOTE[args.mode]}`);
        }
        const store = await storeFor(args.project_path, "forkpoint_check");
        if (typeof store === "string")
            return text(store);
        return text(check(store, args));
    });
    // The walkthrough page, started on first use and kept for the life of the server.
    let explainUrl;
    const walkthroughLink = async (store) => {
        try {
            explainUrl ??= startDashboard({ port: 4777 }).then(({ url, server: http }) => {
                http.unref();
                return url;
            });
            const focus = store.focus ? `&focus=${encodeURIComponent(store.focus)}` : "";
            return `${await explainUrl}/explain?project=${encodeURIComponent(store.project.id)}${focus}`;
        }
        catch {
            explainUrl = undefined; // try again on the next call instead of failing for the life of the server
            return "";
        }
    };
    server.registerTool("forkpoint_explain", {
        title: "Map and explain an existing project",
        description: "When the user wants to understand or present a project they already built (\"how does this work?\", " +
            "\"map this project\", interview prep). Call without `map` first: Forkpoint returns what to read and the facts " +
            "it found. Read the code, then call again with `map` (parts, decisions with reasons, groups, edges, 1-3 request " +
            "flows with real file:line). Forkpoint checks it, saves it and returns the link to the visual walkthrough. " +
            "Then ask the user whether each inferred reason was theirs.",
        inputSchema: { map: aiMapSchema.optional(), project_path: projectPath },
    }, async ({ map, project_path }) => {
        const store = await storeFor(project_path, "forkpoint_explain");
        if (typeof store === "string")
            return text(store);
        if (!map)
            return text(mapBrief(store.displayName, scanFacts(store.focusDir), store.explainMap()));
        const checked = checkMap(store.focusDir, map);
        const usable = checked.map.nodes.length > 0 && (checked.map.flows.length > 0 || map.flows.length === 0);
        if (!usable)
            return text(`Not saved. Fix these and send the whole map again:\n- ${checked.errors.concat(checked.warnings).join("\n- ")}`);
        store.saveExplainMap({ version: 1, map: checked.map, at: new Date().toISOString(), commit: headCommit(store.root), by: server.server.getClientVersion()?.name, warnings: checked.warnings });
        const link = await walkthroughLink(store);
        const problems = checked.errors.concat(checked.warnings);
        return text(`OK saved: ${checked.map.nodes.length} parts, ${checked.map.flows.length} flow(s), ${checked.map.flows.reduce((n, f) => n + f.steps.length, 0)} steps.` +
            (problems.length ? `\nSkipped (fix and resend the map if they matter):\n- ${problems.join("\n- ")}` : "") +
            `\nTell the user to open the walkthrough: ${link || "run `forkpoint explain` in the project"}` +
            "\nIt shows the map and plays each flow. Offer to go through the inferred reasons with them.");
    });
    return server;
}
/** Add any unanswered drift to a tool reply, so the AI asks the user about it. */
function withDrift(store, reply) {
    let note = "";
    try {
        note = driftNote(findDrift(store));
    }
    catch {
        // a hint, never a reason to fail the call
    }
    return note ? `${reply}\n\n${note}` : reply;
}
function recordDrift(store, a) {
    const d = store.get(a.id);
    if (!d)
        return `No decision #${a.id}.`;
    if (d.supersededBy)
        return `#${a.id} was already replaced by #${d.supersededBy}.`;
    if (!a.intentional) {
        answerDrift(store, a.id, { intentional: false });
        return `OK keeping #${a.id} (${d.chosen ?? d.aiRecommendation}). Undo the change so the code matches it again.`;
    }
    if (!a.now?.trim())
        return `Ask the user what the project uses now instead of ${d.chosen ?? "the old choice"}, then pass it as now.`;
    const r = answerDrift(store, a.id, { intentional: true, now: a.now, reason: a.reason, reasonQuality: a.quality ?? (a.reason ? undefined : "none"), source: "ai" });
    if (!("next" in r))
        return `OK keeping #${a.id}.`;
    record(r.next.category, { kind: "decided", quality: r.next.reasonQuality ?? "none" }, store.project.id);
    return `OK #${r.next.id} → ${r.next.chosen} replaces #${a.id} (${r.old.chosen ?? r.old.aiRecommendation}).`;
}
const MODE_NOTE = {
    quick: "Only major decisions are asked; no checks.",
    learn: "Every important decision is asked, with a check after each feature.",
    adaptive: "Only topics the user is still learning are asked and checked.",
};
// ---------------------------------------------------------------------------
/** Filter the planned decisions, record the ones not asked, and build the block the user sees. */
export function plan(store, items, task) {
    const { mode } = readConfig();
    const profile = readProfile();
    const ask = [];
    const auto = [];
    const known = [];
    for (const item of items) {
        const optionNames = item.options.map((o) => o.name);
        const same = store.findSimilar(item.title, item.topic, optionNames);
        if (same?.status === "pending") {
            if (!ask.some((d) => d.id === same.id))
                ask.push(same);
            continue;
        }
        if (same) {
            known.push(same);
            continue;
        }
        const recommendation = pickOption(item);
        const d = store.open({
            title: item.title,
            category: item.topic,
            context: task,
            options: item.options.map((o) => ({ name: o.name, tradeoff: o.tradeoff })),
            aiRecommendation: recommendation,
            keywords: item.keywords ?? [],
            major: item.major,
            source: "ai",
        });
        const policy = decisionPolicy(mode, item.topic, item.major, profile);
        if (policy.ask)
            ask.push(d);
        else
            auto.push(store.resolve(d.id, { chosen: recommendation, skipped: false, by: "auto", reasonQuality: "none" }));
    }
    const lines = [];
    if (ask.length) {
        lines.push("Show the user exactly this Markdown, one option per line, then wait:", "");
        for (const d of ask) {
            // A Markdown list keeps each option on its own line in every chat UI (plain lines get joined).
            lines.push(`🔀 **#${d.id} ${d.title}**`, "");
            d.options.forEach((o, i) => lines.push(`- **${String.fromCharCode(65 + i)}.** ${o.name}: ${tradeoffLine(o)}`));
            lines.push("");
        }
        lines.push(ask.length === 1
            ? `Reply with a letter (add "because…" if you like)`
            : `Reply with a letter for each, e.g. "${ask.map((d, i) => `${d.id}${"ABC"[i % 2]}`).join(" ")}" (add "because…" if you like)`);
    }
    if (auto.length) {
        const why = mode === "quick" ? "minor, quick mode" : "you know this topic well";
        lines.push(`${ask.length ? "" : "Show the user: "}Decided for you (${why}): ${auto.map((d) => `#${d.id} ${d.chosen}`).join(", ")}. Say "ask me" to decide yourself.`);
    }
    if (known.length) {
        lines.push(`Already decided, reuse: ${known.map((d) => `#${d.id} ${d.title} → ${d.chosen ?? "AI's pick"}`).join("; ")}.`);
    }
    if (ask.length)
        lines.push(`Then call forkpoint_decide with each id and the reply.`);
    else
        lines.push("Nothing to ask. Build it.");
    const topics = checkTopics(mode, [...ask, ...auto].map((d) => d.category), profile);
    if (topics.length)
        lines.push(`Checks after the feature: ${topics.join(", ")}.`);
    return lines.join("\n");
}
function pickOption(item) {
    const i = letterIndex(item.recommend);
    if (i !== undefined && item.options[i])
        return item.options[i].name;
    return item.options.find((o) => sameChoice(o.name, item.recommend))?.name ?? item.recommend ?? item.options[0].name;
}
const SKIP = /^\s*(skip|pass|you (choose|decide|pick)|up to you|whatever|any|dunno|idk)\b/i;
function recordAnswers(store, answers) {
    const ok = [];
    const notes = [];
    for (const a of answers) {
        const before = store.get(a.id);
        if (!before) {
            notes.push(`No decision #${a.id}.`);
            continue;
        }
        // Pending decisions, and ones auto-decided for the user ("ask me"), can be answered.
        if (before.status !== "pending" && before.by !== "auto") {
            notes.push(`#${a.id} was already ${before.status === "skipped" ? "skipped" : `decided: ${before.chosen}`}.`);
            continue;
        }
        if (SKIP.test(a.answer)) {
            store.resolve(a.id, { skipped: true });
            record(before.category, { kind: "skipped" }, store.project.id);
            ok.push(`#${a.id} skipped`);
            notes.push(`#${a.id}: use your pick (${before.aiRecommendation ?? "best option"}) and give its main tradeoff in one line.`);
            continue;
        }
        const { chosen, custom } = resolveAnswer(before, a.answer);
        // A reply like "B because it's simpler" carries its own reason.
        const inline = a.answer.match(/\bbecause\b\s*(.+)$/i)?.[1];
        const reason = a.reason?.trim() || inline?.trim();
        const d = store.resolve(a.id, { chosen, reason, reasonQuality: a.quality ?? (reason ? undefined : "none"), skipped: false, by: "user" });
        record(d.category, { kind: "decided", quality: d.reasonQuality ?? "none" }, store.project.id);
        ok.push(`#${a.id} → ${chosen}`);
        if (custom)
            notes.push(`#${a.id} is the user's own approach; ask if anything is unclear.`);
        else if (d.aiRecommendation && !sameChoice(d.aiRecommendation, chosen)) {
            notes.push(`#${a.id} differs from your pick: build theirs; flag only a serious risk, once.`);
        }
    }
    const resolvedByUser = store.all().filter((d) => d.status !== "pending" && d.by !== "auto").length;
    if (ok.length && resolvedByUser % 3 === 0 && readConfig().mode !== "quick") {
        notes.push("At the next pause, offer a quick 'what could go wrong' scenario (forkpoint_check scenario).");
    }
    return [ok.length ? `OK ${ok.join(", ")}.` : "", ...notes].filter(Boolean).join("\n");
}
export function check(store, a) {
    switch (a.action) {
        case "quiz": {
            if (!a.question || !a.result)
                return "Pass question and result (correct | partial | wrong | skipped).";
            const d = a.decision_id !== undefined ? store.get(a.decision_id) : undefined;
            const topic = d?.category ?? a.topic ?? "other";
            const c = store.addCheck({ decisionId: d?.id, topic, question: a.question, result: a.result });
            record(topic, { kind: "check", result: a.result }, store.project.id);
            return `OK check #${c.id} (${a.result}).`;
        }
        case "scenario": {
            if (a.scenario_id !== undefined && a.answer && a.verdict) {
                const s = store.scenarios().find((x) => x.id === a.scenario_id);
                if (!s)
                    return `No scenario #${a.scenario_id}.`;
                store.answerScenario(s.id, { answer: a.answer, verdict: a.verdict, lesson: a.lesson });
                const d = store.get(s.decisionId);
                if (d)
                    record(d.category, { kind: "scenario", verdict: a.verdict }, store.project.id);
                return `OK scenario #${s.id}: ${a.verdict}.`;
            }
            const next = nextScenario(store, a.decision_id);
            if (!next)
                return "No decisions yet, so there is nothing to stress-test.";
            if ("lockedUntil" in next)
                return `The next scenario unlocks at ${next.lockedUntil}.`;
            return scenarioBrief(next, store.get(next.decisionId));
        }
        case "defend": {
            const resolved = store.all().filter((d) => d.status !== "pending");
            if (!resolved.length)
                return "No decisions yet, so there is nothing to defend.";
            const target = a.decision_id !== undefined ? resolved.find((d) => d.id === a.decision_id) : pickWeakest(resolved);
            if (!target)
                return `No resolved decision #${a.decision_id}.`;
            return examinerBrief(target);
        }
        case "recap": {
            if (!a.summary)
                return "Pass summary (and built, review).";
            const since = store.recaps().at(-1)?.at ?? "";
            const decisionIds = store
                .all()
                .filter((d) => d.status !== "pending" && (d.decidedAt ?? "") > since)
                .map((d) => d.id);
            const r = store.addRecap({ summary: a.summary, built: a.built ?? [], decisionIds, review: a.review ?? "" });
            return `OK recap #${r.id} saved.`;
        }
        default:
            return "Unknown action.";
    }
}
function pickWeakest(decisions) {
    const score = (d) => d.status === "skipped" ? 0 : d.by === "auto" ? 1 : d.reasonQuality === "none" ? 2 : d.reasonQuality === "vague" ? 3 : 4;
    return [...decisions].sort((a, b) => score(a) - score(b) || b.id - a.id)[0];
}
function examinerBrief(d) {
    const rejected = d.options.filter((o) => !sameChoice(o.name, d.chosen ?? d.aiRecommendation));
    const who = d.status === "skipped" || d.by === "auto"
        ? `The AI chose ${d.chosen ?? d.aiRecommendation}; start with "Your project uses this. Why does it fit?"`
        : `They chose ${d.chosen}. Their reason: "${d.reason ?? "none"}"`;
    return [
        `Examine the user like a fair viva examiner: one question at a time, wait for each answer, then say what was right, what was missing, and a short model answer. 3 questions, then a score out of 10 and one thing to study.`,
        `#${d.id} ${d.title} (${d.category}). ${who}`,
        `Options: ${d.options.map((o) => `${o.name} (${tradeoffLine(o)})`).join("; ")}`,
        `Ask: 1) Why not ${rejected[0]?.name ?? "another approach"}? 2) A scenario that stresses it (10x users, a failure, a cost spike). 3) A new feature that this decision affects.`,
    ].join("\n");
}
export async function serve(opts = {}) {
    const server = createServer(opts);
    await server.connect(new StdioServerTransport());
}
