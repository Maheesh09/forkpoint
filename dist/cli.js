#!/usr/bin/env node
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { startDashboard } from "./dashboard.js";
import { nextScenario } from "./scenarios.js";
import { runHook, findRoot } from "./hook.js";
import { ALL_TOOLS, init } from "./init.js";
import { serve } from "./server.js";
import { Store } from "./store.js";
import { VERSION } from "./version.js";
const HELP = `forkpoint ${VERSION} — you make the design decisions, the AI writes the code.

Usage:
  forkpoint init [--level guided|challenge] [--tools claude,cursor,copilot] [--no-hooks] [--root DIR]
      Set up Forkpoint in a project: MCP config + rules for each AI tool, and a Claude Code hook.
  forkpoint dashboard [--port 4777] [--no-open] [--root DIR]
      Open the local dashboard: journal, defensibility score, scenarios and practice questions.
  forkpoint scenario [--decision ID] [--root DIR]
      Show the next consequence scenario for one of your decisions.
  forkpoint log [--root DIR]
      Print the project's decision journal.
  forkpoint level guided|challenge [--root DIR]
      guided: options with tradeoffs are shown. challenge: you answer before seeing options.
  forkpoint serve --root DIR
      Run the MCP server over stdio (editors start this for you).
  forkpoint hook
      Claude Code PreToolUse hook (configured by init).
`;
function flag(args, name) {
    const i = args.indexOf(name);
    return i !== -1 ? args[i + 1] : undefined;
}
function rootFrom(args) {
    const explicit = flag(args, "--root");
    if (explicit)
        return resolve(explicit);
    return findRoot(process.cwd()) ?? process.cwd();
}
function parseLevel(value, fallback) {
    if (value === undefined)
        return fallback;
    if (value === "guided" || value === "challenge")
        return value;
    fail(`Unknown level "${value}". Use guided or challenge.`);
}
function requireStore(args) {
    const store = new Store(rootFrom(args));
    if (!store.isInitialized())
        fail("not initialized here. Run `forkpoint init` first.");
    return store;
}
function openInBrowser(url) {
    const [cmd, cmdArgs] = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
    try {
        const child = spawn(cmd, cmdArgs, { stdio: "ignore", detached: true });
        child.on("error", () => { });
        child.unref();
    }
    catch {
        // No browser available (e.g. a remote shell): the URL is already printed.
    }
}
function fail(message) {
    console.error(`forkpoint: ${message}`);
    process.exit(1);
}
async function main() {
    const [command, ...args] = process.argv.slice(2);
    switch (command) {
        case "init": {
            const root = resolve(flag(args, "--root") ?? process.cwd());
            const tools = (flag(args, "--tools")?.split(",").map((t) => t.trim()) ?? ALL_TOOLS);
            const bad = tools.filter((t) => !ALL_TOOLS.includes(t));
            if (bad.length)
                fail(`Unknown tool(s): ${bad.join(", ")}. Use ${ALL_TOOLS.join(", ")}.`);
            const existing = new Store(root);
            const level = parseLevel(flag(args, "--level"), existing.isInitialized() ? existing.config().level : "guided");
            const changed = init({ root, level, tools, hooks: !args.includes("--no-hooks") });
            console.log(`Forkpoint set up in ${root} (level: ${level})\n`);
            for (const file of changed)
                console.log(`  ✓ ${file}`);
            console.log(`\nNext: restart your AI tool so it loads the "forkpoint" MCP server, then build as usual.` +
                `\nCommit .forkpoint/ and docs/decisions/ so your decision journal lives with the code.`);
            return;
        }
        case "dashboard": {
            const store = requireStore(args);
            const port = Number(flag(args, "--port") ?? 4777);
            if (!Number.isInteger(port) || port < 1 || port > 65535)
                fail(`Invalid port "${flag(args, "--port")}".`);
            const { url } = await startDashboard(store, port);
            console.log(`Forkpoint dashboard for ${store.config().project}: ${url}\nPress Ctrl+C to stop.`);
            if (!args.includes("--no-open"))
                openInBrowser(url);
            return;
        }
        case "scenario": {
            const store = requireStore(args);
            const id = flag(args, "--decision");
            const next = nextScenario(store, id === undefined ? undefined : Number(id));
            if (!next)
                return console.log("No decisions yet. Scenarios are built from your decisions.");
            if ("lockedUntil" in next)
                return console.log(`The next scenario unlocks at ${new Date(next.lockedUntil).toLocaleString()}.`);
            console.log(`⚡ Scenario #${next.id}: ${next.title}\n\n${next.story.replace(/\*\*/g, "")}\n\n${next.question}\n`);
            console.log(`Answer it in the dashboard (forkpoint dashboard), or ask your AI: "Play Forkpoint scenario #${next.id} with me".`);
            return;
        }
        case "serve":
            return serve(new Store(rootFrom(args)));
        case "hook":
            return runHook();
        case "log": {
            const store = requireStore(args);
            const all = store.all();
            if (!all.length)
                return console.log("No decisions recorded yet.");
            for (const d of all) {
                const state = d.status === "decided" ? `✅ ${d.chosen}` : d.status === "skipped" ? "⏭  skipped" : "⏳ pending";
                console.log(`#${d.id} [${d.category}] ${d.title}\n    ${state}${d.reason ? `\n    why: ${d.reason}` : ""}`);
            }
            const skipped = all.filter((d) => d.status === "skipped").length;
            const decided = all.filter((d) => d.status === "decided").length;
            console.log(`\n${decided} decided by you, ${skipped} skipped${skipped ? " (review these before a viva)" : ""}.`);
            return;
        }
        case "level": {
            const store = requireStore(args);
            const level = parseLevel(args[0], store.config().level);
            store.writeConfig({ ...store.config(), level });
            console.log(`Level set to ${level}.`);
            return;
        }
        case "--version":
        case "-v":
            return console.log(VERSION);
        case undefined:
        case "help":
        case "--help":
        case "-h":
            return console.log(HELP);
        default:
            fail(`unknown command "${command}".\n\n${HELP}`);
    }
}
main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
