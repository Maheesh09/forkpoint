import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { FORKPOINT_DIR, Store } from "./store.js";
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
/** Package-manager commands that add dependencies; group 1 captures the arguments. */
const INSTALLERS = [
    { pattern: /^(?:npm|cnpm)\s+(?:i|install|add)\s+(.+)$/ },
    { pattern: /^(?:pnpm|yarn|bun)\s+add\s+(.+)$/ },
    { pattern: /^(?:pip3?|uv\s+pip)\s+install\s+(.+)$/ },
    { pattern: /^(?:poetry|uv)\s+add\s+(.+)$/ },
    { pattern: /^dotnet\s+add(?:\s+\S+\.csproj)?\s+package\s+(.+)$/ },
    { pattern: /^go\s+get\s+(.+)$/ },
    { pattern: /^cargo\s+add\s+(.+)$/ },
    { pattern: /^composer\s+require\s+(.+)$/ },
    { pattern: /^gem\s+install\s+(.+)$/ },
];
export function findRoot(start) {
    let dir = resolve(start);
    for (;;) {
        if (existsSync(join(dir, FORKPOINT_DIR, "config.json")))
            return dir;
        const parent = dirname(dir);
        if (parent === dir)
            return undefined;
        dir = parent;
    }
}
/** Extract dependency names from a shell command, e.g. "npm i -D zod@3 express" → ["zod", "express"]. */
export function installedPackages(command) {
    const names = [];
    for (const segment of command.split(/&&|\|\||;|\n/)) {
        const trimmed = segment.trim().replace(/^(?:sudo\s+)?/, "");
        for (const { pattern } of INSTALLERS) {
            const match = trimmed.match(pattern);
            if (!match)
                continue;
            const tokens = match[1].split(/\s+/);
            for (let i = 0; i < tokens.length; i++) {
                const t = tokens[i];
                if (!t)
                    continue;
                if (t.startsWith("-")) {
                    // Flags that take a value: skip the value too.
                    if (/^(?:-r|--requirement|-e|--editable|--version|-v|--source|-s|--index-url|-i|--framework|-f)$/.test(t))
                        i++;
                    continue;
                }
                if (/[\/\\]/.test(t) && !t.startsWith("@") && !/^(github\.com|golang\.org|gopkg\.in)/.test(t))
                    continue; // local paths
                if (/\.(txt|toml|lock|json)$/.test(t))
                    continue;
                names.push(cleanName(t));
            }
        }
    }
    return [...new Set(names.filter(Boolean))];
}
function cleanName(token) {
    let t = token.replace(/^['"]|['"]$/g, "");
    if (t.startsWith("@")) {
        const at = t.indexOf("@", 1);
        return at === -1 ? t : t.slice(0, at);
    }
    t = t.split(/[@=<>!~\[]/)[0];
    // Go modules: keep the last path segment, e.g. github.com/redis/go-redis/v9 → go-redis
    if (t.includes("/")) {
        const parts = t.split("/").filter((p) => !/^v\d+$/.test(p));
        t = parts[parts.length - 1];
    }
    return t;
}
export function evaluate(input, store) {
    const tool = input.tool_name ?? "";
    const pending = store.pending();
    if (pending.length && (WRITE_TOOLS.has(tool) || (tool === "Bash" && installedPackages(String(input.tool_input?.command ?? "")).length))) {
        const d = pending[0];
        return {
            block: true,
            message: `Forkpoint: decision #${d.id} ("${d.title}") is waiting for the user's choice. ` +
                `Show it to the user and wait for their reply, then call record_decision before changing code.`,
        };
    }
    if (tool === "Bash") {
        const packages = installedPackages(String(input.tool_input?.command ?? ""));
        const uncovered = packages.filter((p) => !store.covers(p));
        if (uncovered.length) {
            return {
                block: true,
                message: `Forkpoint: adding ${uncovered.map((p) => `"${p}"`).join(", ")} is a design decision that has not been made yet. ` +
                    `Call open_decision with real alternatives (put the package names in keywords), wait for the user, ` +
                    `record their choice, then run the install again.`,
            };
        }
    }
    return { block: false };
}
export async function runHook() {
    const raw = await readStdin();
    let input = {};
    try {
        input = JSON.parse(raw || "{}");
    }
    catch {
        return; // never break the user's session because of bad input
    }
    const root = findRoot(input.cwd ?? process.cwd());
    if (!root)
        return;
    const result = evaluate(input, new Store(root));
    if (result.block) {
        process.stderr.write(result.message + "\n");
        process.exit(2); // exit code 2 tells Claude Code to block the tool call and show stderr to the model
    }
}
function readStdin() {
    return new Promise((resolveText) => {
        if (process.stdin.isTTY)
            return resolveText("");
        let data = "";
        process.stdin.setEncoding("utf8");
        process.stdin.on("data", (chunk) => (data += chunk));
        process.stdin.on("end", () => resolveText(data));
    });
}
