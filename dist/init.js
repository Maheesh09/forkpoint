import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { CURSOR_RULE, upsertBlock } from "./rules.js";
import { Store } from "./store.js";
import { PACKAGE_SPEC } from "./version.js";
export const ALL_TOOLS = ["claude", "cursor", "copilot"];
/**
 * How editors should start this CLI. A run from npx's temporary cache is re-fetched with npx;
 * a global or local install is started with node + its absolute path, which also works on Windows
 * where editors cannot spawn `.cmd` shims directly.
 */
export function launchCommand() {
    const script = realpath(resolve(process.argv[1] ?? ""));
    const viaNpx = /[\\/]_npx[\\/]/.test(script);
    return viaNpx ? { command: "npx", args: ["-y", PACKAGE_SPEC] } : { command: "node", args: [script] };
}
function realpath(p) {
    try {
        return realpathSync(p);
    }
    catch {
        return p;
    }
}
export function init(opts) {
    const root = resolve(opts.root);
    const store = new Store(root);
    const changed = [];
    const rel = (p) => relative(root, p) || p;
    if (!store.isInitialized()) {
        store.writeConfig({ version: 1, project: basename(root), level: opts.level, adrDir: "docs/decisions" });
    }
    else {
        store.writeConfig({ ...store.config(), level: opts.level });
    }
    changed.push(rel(join(store.dir, "config.json")));
    const launch = launchCommand();
    const serveArgs = [...launch.args, "serve", "--root", root];
    if (opts.tools.includes("claude")) {
        changed.push(rel(mergeJson(join(root, ".mcp.json"), (j) => setPath(j, ["mcpServers", "forkpoint"], { command: launch.command, args: serveArgs }))));
        changed.push(rel(upsertMarkdown(join(root, "CLAUDE.md"))));
        if (opts.hooks) {
            const hookCommand = [launch.command, ...launch.args, "hook"].map(shellQuote).join(" ");
            changed.push(rel(mergeJson(join(root, ".claude", "settings.json"), (j) => addClaudeHook(j, hookCommand))));
        }
    }
    if (opts.tools.includes("cursor")) {
        changed.push(rel(mergeJson(join(root, ".cursor", "mcp.json"), (j) => setPath(j, ["mcpServers", "forkpoint"], { command: launch.command, args: serveArgs }))));
        const rule = join(root, ".cursor", "rules", "forkpoint.mdc");
        mkdirSync(dirname(rule), { recursive: true });
        writeFileSync(rule, CURSOR_RULE);
        changed.push(rel(rule));
    }
    if (opts.tools.includes("copilot")) {
        changed.push(rel(mergeJson(join(root, ".vscode", "mcp.json"), (j) => setPath(j, ["servers", "forkpoint"], { type: "stdio", command: launch.command, args: serveArgs }))));
        changed.push(rel(upsertMarkdown(join(root, ".github", "copilot-instructions.md"))));
    }
    return changed;
}
function upsertMarkdown(file) {
    mkdirSync(dirname(file), { recursive: true });
    const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
    writeFileSync(file, upsertBlock(existing));
    return file;
}
function mergeJson(file, edit) {
    mkdirSync(dirname(file), { recursive: true });
    let json = {};
    if (existsSync(file)) {
        const raw = readFileSync(file, "utf8").trim();
        if (raw) {
            try {
                json = JSON.parse(raw);
            }
            catch {
                throw new Error(`${file} is not valid JSON (comments are not supported). Fix or remove it, then run init again.`);
            }
        }
    }
    edit(json);
    writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
    return file;
}
function setPath(json, path, value) {
    let node = json;
    for (const key of path.slice(0, -1))
        node = node[key] ??= {};
    node[path[path.length - 1]] = value;
}
const HOOK_MATCHER = "Write|Edit|MultiEdit|NotebookEdit|Bash";
function addClaudeHook(json, command) {
    json.hooks ??= {};
    const list = (json.hooks.PreToolUse ??= []);
    // Drop any earlier Forkpoint hook so re-running init does not duplicate it.
    json.hooks.PreToolUse = list.filter((entry) => !(entry.hooks ?? []).some((h) => typeof h.command === "string" && / hook$/.test(h.command) && h.command.includes("forkpoint")));
    json.hooks.PreToolUse.push({ matcher: HOOK_MATCHER, hooks: [{ type: "command", command }] });
}
function shellQuote(s) {
    return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}
