import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { existsSync } from "node:fs";
import { findDrift } from "./drift.js";
import { editorRegistrations, forkpointHome, isUnsafeProjectDir, readConfig } from "./home.js";
import { cliCommand, detect, launchCommand, legacyFiles, claudeCli } from "./setup.js";
import { legacyFolder, Store, timeAgo } from "./store.js";
import { VERSION } from "./version.js";
const MIN_NODE = 20;
/** Check everything a user would otherwise debug by hand, and explain problems in plain words. */
export async function doctor(cwd = process.cwd(), opts = {}) {
    const cli = cliCommand();
    const out = [];
    const major = Number(process.versions.node.split(".")[0]);
    out.push(major >= MIN_NODE
        ? { ok: true, title: `Node.js ${process.versions.node}` }
        : { ok: false, title: `Node.js ${process.versions.node} is too old`, detail: `Forkpoint needs Node.js ${MIN_NODE} or newer. Install it from https://nodejs.org.` });
    out.push({ ok: true, title: `Forkpoint ${VERSION}, mode: ${readConfig().mode}`, detail: `Data folder: ${forkpointHome()}` });
    const tools = detect(opts.run ?? claudeCli);
    const registered = tools.filter((t) => t.registered);
    // The VS Code / Cursor extension registers the server itself and notes it in ~/.forkpoint/editors.json.
    const viaExtension = editorRegistrations();
    for (const e of viaExtension) {
        out.push({ ok: true, title: `${e.app}: registered by the Forkpoint extension`, detail: `Extension ${e.version}, last started ${e.at.slice(0, 10)}.` });
    }
    const coveredByExtension = (t) => (t === "cursor" && viaExtension.some((e) => e.via === "cursor")) || ((t === "copilot" || t === "vscode") && viaExtension.some((e) => e.via === "vscode"));
    const claude = tools.find((t) => t.target === "claude");
    if (claude?.viaPlugin) {
        out.push({ ok: true, title: "Claude Code: installed as the Forkpoint plugin", detail: "Claude Code starts the server itself." });
        if (claude.registered) {
            out.push({
                ok: "warn",
                title: "Claude Code has Forkpoint twice (plugin and setup)",
                detail: "Every tool would show up twice. Keep the plugin and run `" + cli + " remove`, or uninstall the plugin with /plugin.",
            });
        }
    }
    for (const t of tools) {
        if (t.target === "vscode" && !t.registered)
            continue;
        if (t.target === "claude" && t.viaPlugin)
            continue;
        if (t.registered)
            out.push({ ok: true, title: `${label(t.target)}: registered`, detail: t.where });
        else if (coveredByExtension(t.target))
            continue;
        else if (t.found) {
            out.push({
                ok: "warn",
                title: `${label(t.target)}: found, but Forkpoint is not registered`,
                detail: t.note && t.target === "claude" ? `Run \`${cli} setup\` (${t.note}).` : `Run \`${cli} setup\`.`,
            });
        }
    }
    const copilot = tools.find((t) => t.target === "copilot");
    const vscode = tools.find((t) => t.target === "vscode");
    if (copilot?.registered && vscode?.registered) {
        out.push({ ok: "warn", title: "VS Code has Forkpoint registered twice", detail: "Both the Copilot config and the VS Code profile list it. Run `" + cli + " remove`, then `" + cli + " setup` without --vscode-profile." });
    }
    if (!registered.length && !viaExtension.length && !claude?.viaPlugin) {
        out.push({ ok: false, title: "Forkpoint is not registered in any AI tool", detail: `Run \`${cli} setup\`. VS Code and Cursor users can install the extension instead.` });
    }
    if (!opts.skipServer)
        out.push(await serverStarts(opts.launch ?? launchCommand()));
    // The project in this folder
    if (isUnsafeProjectDir(cwd)) {
        out.push({ ok: "warn", title: "No project here", detail: "Run doctor inside a project folder to check project detection." });
    }
    else {
        const store = new Store(cwd);
        const n = store.all().length;
        out.push({
            ok: true,
            title: `Project detected: ${store.project.name}`,
            detail: `${store.project.remote ? `git remote ${store.project.remote}` : `folder ${store.project.root}`}. ` +
                `Journal: ${store.dir} (${n} decision${n === 1 ? "" : "s"})${store.migrated ? ". Imported the old .forkpoint/ folder" : ""}.`,
        });
        // Registered is not the same as used: some AI tools load Forkpoint but never call it.
        const last = store.lastCall();
        out.push(last
            ? { ok: true, title: `Your AI last used Forkpoint here ${timeAgo(last.at)}`, detail: `${last.client} called ${last.tool}.` }
            : {
                ok: "warn",
                title: "Your AI hasn't called Forkpoint in this project yet",
                detail: "Ask it to build something with a real design choice. If it never stops to ask you, restart the AI tool so it loads Forkpoint, and check that its tool list shows forkpoint_plan.",
            });
        // Decisions the code no longer matches.
        for (const d of findDrift(store).slice(0, 5)) {
            out.push({
                ok: "warn",
                title: `The code no longer matches decision #${d.decisionId} (${d.title})`,
                detail: `${d.summary} Was that on purpose? Answer in the dashboard (\`${cli} dashboard\`) or ask your AI to check Forkpoint drift.`,
            });
        }
        const legacy = legacyFolder(store.root);
        const leftovers = legacyFiles(store.root);
        if (legacy || leftovers.length) {
            out.push({
                ok: "warn",
                title: "Files from Forkpoint 0.2 are still in this project",
                detail: [legacy, ...leftovers.map((l) => l.file)].filter(Boolean).join(", ") +
                    `. The journal is already imported into your home folder. Run \`${cli} doctor --fix\` to remove Forkpoint's ` +
                    "entries from these files (your own content stays) and move .forkpoint/ out of the project (a backup is kept).",
            });
        }
    }
    return out;
}
async function serverStarts(launch) {
    if (launch.command !== "npx" && !existsSync(launch.command)) {
        return { ok: false, title: "The server command does not exist", detail: `${launch.command} was not found. Run \`${cliCommand()} setup\` again.` };
    }
    const client = new Client({ name: "forkpoint-doctor", version: VERSION });
    const timer = new Promise((_, reject) => setTimeout(() => reject(new Error("timed out after 20 s")), 20_000).unref());
    try {
        await Promise.race([client.connect(new StdioClientTransport({ command: launch.command, args: [...launch.args, "serve"], stderr: "ignore" })), timer]);
        const tools = (await Promise.race([client.listTools(), timer])).tools.map((t) => t.name);
        const instructions = client.getInstructions();
        return {
            ok: tools.length === 4 && !!instructions,
            title: `The server starts and offers ${tools.length} tools`,
            detail: tools.length === 4 ? undefined : `Expected forkpoint_plan, forkpoint_decide, forkpoint_check and forkpoint_explain, got: ${tools.join(", ")}`,
        };
    }
    catch (err) {
        return { ok: false, title: "The server did not start", detail: `${err instanceof Error ? err.message : err}. Try reinstalling Forkpoint.` };
    }
    finally {
        await client.close().catch(() => { });
    }
}
function label(t) {
    return { claude: "Claude Code", cursor: "Cursor", copilot: "VS Code Copilot", vscode: "VS Code (profile mcp.json)" }[t] ?? t;
}
