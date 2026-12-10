#!/usr/bin/env node
import { resolve } from "node:path";
import { runHook, findRoot } from "./hook.js";
import { ALL_TOOLS, init } from "./init.js";
import { serve } from "./server.js";
import { Store } from "./store.js";
import { VERSION } from "./version.js";
const HELP = `forkpoint ${VERSION} — you make the design decisions, the AI writes the code.

Usage:
  forkpoint init [--level guided|challenge] [--tools claude,cursor,copilot] [--no-hooks] [--root DIR]
      Set up Forkpoint in a project: MCP config + rules for each AI tool, and a Claude Code hook.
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
        case "serve":
            return serve(new Store(rootFrom(args)));
        case "hook":
            return runHook();
        case "log": {
            const store = new Store(rootFrom(args));
            if (!store.isInitialized())
                fail("not initialized here. Run `forkpoint init` first.");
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
            const store = new Store(rootFrom(args));
            if (!store.isInitialized())
                fail("not initialized here. Run `forkpoint init` first.");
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
