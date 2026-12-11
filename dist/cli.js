#!/usr/bin/env node
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { startDashboard } from "./dashboard.js";
import { doctor } from "./doctor.js";
import { ASK_AI, explain, explainText } from "./explain.js";
import { aiMapSchema, checkMap, headCommit } from "./explain-map.js";
import { renderDecisions, renderViva } from "./export.js";
import { forkpointHome, isUnsafeProjectDir, listProjects, MODES, readConfig, writeConfig } from "./home.js";
import { runHook } from "./hook.js";
import { nextScenario } from "./scenarios.js";
import { serve } from "./server.js";
import { claudePlugins, cleanLegacy, cliCommand, remove, setup, TARGETS } from "./setup.js";
import { archiveLegacyFolder, Store } from "./store.js";
import { VERSION } from "./version.js";
const HELP = `forkpoint ${VERSION}: you make the design decisions, the AI writes the code.

Setup (once per computer):
  forkpoint setup [--strict] [--only claude,cursor,copilot,vscode] [--vscode-profile]
      Register the MCP server at user level in each AI tool found. Nothing is written into your projects.
      --strict also adds a Claude Code hook that blocks edits while a decision waits for you.
  forkpoint doctor [--fix]
      Check Node, each tool's registration, the server, and project detection. --fix removes v0.2 files.
  forkpoint remove
      Unregister Forkpoint from every tool. Your journals in ${forkpointHome()} are kept.

Every day:
  forkpoint mode [quick|learn|adaptive]
      quick: major decisions only. learn: every decision, with checks. adaptive (default): asks about what you don't know yet.
  forkpoint dashboard [--port 4777] [--no-open]
      Local dashboard: score, journal, skill profile, recaps, scenarios and practice.
  forkpoint explain [--root DIR] [--port 4777] [--no-open] [--text | --json] [--map FILE]
      Forgot how you built it? Draws the project as a map of decisions and plays real requests
      through your files. For the full map, ask your AI assistant: "Map this project with Forkpoint".
      --map FILE loads a map in the forkpoint_explain format (from any AI chat).
  forkpoint export [--viva] [--out FILE] [--root DIR]
      Write DECISIONS.md (or a viva pack) into the project.
  forkpoint log [--root DIR]        Print the project's decisions.
  forkpoint scenario [--decision ID] [--root DIR]
      Show the next consequence scenario.

Used by your tools:
  forkpoint serve [--root DIR]      Run the MCP server over stdio.
  forkpoint hook                    Claude Code PreToolUse hook (setup --strict).
`;
/** The value of `--name value` or `--name=value`. */
function flag(args, name) {
    const inline = args.find((a) => a.startsWith(`${name}=`));
    if (inline)
        return inline.slice(name.length + 1);
    const i = args.indexOf(name);
    return i !== -1 ? args[i + 1] : undefined;
}
function storeFrom(args) {
    const explicit = flag(args, "--root");
    const dir = resolve(explicit ?? process.cwd());
    if (!explicit && isUnsafeProjectDir(dir))
        fail("run this inside a project folder, or pass --root DIR.");
    return new Store(dir);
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
function printSteps(results) {
    for (const r of results)
        console.log(`  ${r.ok ? "✓" : "✗"} ${r.target}: ${r.message}`);
    return results.every((r) => r.ok);
}
async function main() {
    const [command, ...args] = process.argv.slice(2);
    switch (command) {
        case "setup": {
            const only = flag(args, "--only")?.split(",").map((t) => t.trim());
            const bad = only?.filter((t) => !TARGETS.includes(t)) ?? [];
            if (bad.length)
                fail(`unknown tool(s): ${bad.join(", ")}. Use ${TARGETS.join(", ")}.`);
            console.log(`Setting up Forkpoint ${VERSION}\n`);
            const ok = printSteps(setup({ only, strict: args.includes("--strict"), vscodeProfile: args.includes("--vscode-profile") }));
            console.log(`\nRestart your AI tools (or start a new chat) so they load the "forkpoint" server. Then build as usual.` +
                `\nRun \`${cliCommand()} doctor\` inside a project to check everything.`);
            if (!ok)
                process.exitCode = 1;
            return;
        }
        case "remove": {
            const results = remove();
            if (!results.length)
                console.log("Forkpoint was not registered anywhere.");
            else
                printSteps(results);
            if (claudePlugins().main)
                console.log("\nThe Forkpoint plugin is still installed in Claude Code. Remove it there with /plugin uninstall forkpoint@forkpoint.");
            console.log(`\nYour journals are still in ${forkpointHome()}. Delete that folder to remove them too.`);
            return;
        }
        case "doctor": {
            const cwd = resolve(flag(args, "--root") ?? process.cwd());
            if (args.includes("--fix") && !isUnsafeProjectDir(cwd)) {
                const store = new Store(cwd); // imports the old journal first, so nothing is lost
                const changed = cleanLegacy(cwd);
                if (changed.length)
                    console.log(`Removed Forkpoint 0.2 entries from:\n${changed.map((f) => `  ${f}`).join("\n")}\n`);
                const backup = archiveLegacyFolder(store);
                if (backup)
                    console.log(`Moved the old .forkpoint/ folder out of the project. Your journal is in ${store.dir}; a backup of the old folder is in ${backup}.\n`);
            }
            const findings = await doctor(cwd);
            for (const f of findings) {
                console.log(`${f.ok === true ? "✓" : f.ok === "warn" ? "!" : "✗"} ${f.title}${f.detail ? `\n    ${f.detail}` : ""}`);
            }
            if (findings.some((f) => f.ok === false))
                process.exitCode = 1;
            return;
        }
        case "mode": {
            const value = args[0];
            if (!value)
                return console.log(`Mode: ${readConfig().mode}`);
            if (!MODES.includes(value))
                fail(`unknown mode "${value}". Use ${MODES.join(", ")}.`);
            writeConfig({ mode: value });
            console.log(`Mode set to ${value}.`);
            return;
        }
        case "dashboard": {
            const port = Number(flag(args, "--port") ?? 4777);
            if (!Number.isInteger(port) || port < 1 || port > 65535)
                fail(`invalid port "${flag(args, "--port")}".`);
            const here = isUnsafeProjectDir(process.cwd()) ? undefined : new Store(flag(args, "--root") ?? process.cwd());
            const initial = here?.exists() ? here.project.id : listProjects()[0]?.id;
            const { url } = await startDashboard({ port, project: initial });
            console.log(`Forkpoint dashboard: ${url}\nPress Ctrl+C to stop.`);
            if (!args.includes("--no-open"))
                openInBrowser(url);
            return;
        }
        case "explain": {
            const store = storeFrom(args);
            const mapFile = flag(args, "--map");
            if (mapFile) {
                let parsed;
                try {
                    parsed = aiMapSchema.safeParse(JSON.parse(readFileSync(resolve(mapFile), "utf8")));
                }
                catch (err) {
                    fail(`could not read ${mapFile}: ${err instanceof Error ? err.message : err}`);
                }
                if (!parsed.success)
                    fail(`${mapFile} is not a valid map:\n${parsed.error.issues.slice(0, 12).map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n")}`);
                const checked = checkMap(store.focusDir, parsed.data);
                for (const p of checked.errors.concat(checked.warnings))
                    console.log(`  ! ${p}`);
                store.saveExplainMap({ version: 1, map: checked.map, at: new Date().toISOString(), commit: headCommit(store.root), by: "file", warnings: checked.warnings });
                console.log(`Saved the map: ${checked.map.nodes.length} parts, ${checked.map.flows.length} flow(s).`);
            }
            if (args.includes("--json") || args.includes("--text")) {
                const model = explain(store.focusDir, store);
                return console.log(args.includes("--json") ? JSON.stringify(model, null, 2) : explainText(model));
            }
            const port = Number(flag(args, "--port") ?? 4777);
            if (!Number.isInteger(port) || port < 1 || port > 65535)
                fail(`invalid port "${flag(args, "--port")}".`);
            const { url } = await startDashboard({ port, project: store.exists() ? store.project.id : undefined, explainRoot: store.focusDir });
            const page = `${url}/explain`;
            console.log(`How ${store.displayName} works: ${page}\nPress Ctrl+C to stop.`);
            if (!store.explainMap())
                console.log(`\nNot mapped yet. Ask the AI assistant in your editor: "${ASK_AI}". The page updates by itself.`);
            if (!args.includes("--no-open"))
                openInBrowser(page);
            return;
        }
        case "export": {
            const store = storeFrom(args);
            if (!store.exists())
                fail("no decisions recorded for this project yet.");
            const viva = args.includes("--viva");
            const out = resolve(store.root, flag(args, "--out") ?? (viva ? "VIVA-PACK.md" : "DECISIONS.md"));
            writeFileSync(out, viva ? renderViva(store) : renderDecisions(store));
            console.log(`Wrote ${out}`);
            return;
        }
        case "scenario": {
            const store = storeFrom(args);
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
        case "log": {
            const store = storeFrom(args);
            const all = store.all();
            if (!all.length)
                return console.log("No decisions recorded yet.");
            for (const d of all) {
                const state = d.status === "pending" ? "⏳ pending" : d.status === "skipped" ? "⏭  skipped" : d.by === "auto" ? `🤖 ${d.chosen} (auto)` : `✅ ${d.chosen}`;
                console.log(`#${d.id} [${d.category}] ${d.title}\n    ${state}${d.reason ? `\n    why: ${d.reason}` : ""}`);
            }
            const skipped = all.filter((d) => d.status === "skipped").length;
            const decided = all.filter((d) => d.status === "decided" && d.by !== "auto").length;
            console.log(`\n${decided} decided by you, ${skipped} skipped${skipped ? " (review these before a viva)" : ""}.`);
            return;
        }
        case "serve": {
            const root = flag(args, "--root");
            return serve(root ? { root: resolve(root) } : {});
        }
        case "hook":
            return runHook();
        case "init":
        case "level":
            fail(`\`${command}\` was removed in 0.3. Run \`${cliCommand()} setup\` once per computer instead: nothing is written into projects any more` +
                (command === "level" ? ", and `forkpoint mode` replaces levels." : "."));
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
