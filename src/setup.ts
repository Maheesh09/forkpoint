import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, unlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PACKAGE_SPEC } from "./version.js";

/**
 * One-time, user-level registration of the MCP server in each AI tool, so nothing is written into
 * the user's projects. `forkpoint remove` undoes all of it.
 */

export type Target = "claude" | "cursor" | "copilot" | "vscode";
export const TARGETS: Target[] = ["claude", "cursor", "copilot", "vscode"];
export const SERVER_NAME = "forkpoint";

export interface Launch {
  command: string;
  args: string[];
}

/**
 * How tools should start this CLI. A run from npx's cache is re-fetched with npx; a global or local
 * install is started with node and the script's absolute path, which also works on Windows where
 * tools cannot spawn `.cmd` shims directly. User-level configs may hold absolute paths: they never
 * get committed.
 */
export function launchCommand(script = process.argv[1] ?? ""): Launch {
  const real = realpath(resolve(script));
  const viaNpx = /[\\/]_npx[\\/]/.test(real);
  return viaNpx ? { command: "npx", args: ["-y", PACKAGE_SPEC] } : { command: process.execPath, args: [real] };
}

/** How the user typed this CLI, for hints: `npx forkpoint-mcp` when run through npx, else `forkpoint`. */
export function cliCommand(script = process.argv[1] ?? ""): string {
  return launchCommand(script).command === "npx" ? `npx ${PACKAGE_SPEC}` : "forkpoint";
}

function realpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

// ---------------------------------------------------------------------------
// Where each tool keeps its user-level config

export function cursorConfigPath(): string {
  return join(homedir(), ".cursor", "mcp.json");
}

/** VS Code Copilot's preferred user config: $COPILOT_HOME/mcp-config.json, else ~/.copilot/mcp-config.json. */
export function copilotConfigPath(): string {
  return join(process.env.COPILOT_HOME ? resolve(process.env.COPILOT_HOME) : join(homedir(), ".copilot"), "mcp-config.json");
}

/** VS Code's user-profile folder (the older `servers` format), for stable and Insiders. */
export function vscodeUserDirs(): string[] {
  const names = ["Code", "Code - Insiders"];
  const base =
    process.platform === "win32"
      ? process.env.APPDATA ?? join(homedir(), "AppData", "Roaming")
      : process.platform === "darwin"
        ? join(homedir(), "Library", "Application Support")
        : process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  return names.map((n) => join(base, n, "User"));
}

export function claudeSettingsPath(): string {
  return join(homedir(), ".claude", "settings.json");
}

function claudeStatePath(): string {
  return join(homedir(), ".claude.json");
}

// ---------------------------------------------------------------------------
// JSON helpers (VS Code files may contain comments and trailing commas)

type Json = Record<string, any>;

/** Remove // and /* comments and trailing commas outside strings. */
export function stripJsonc(src: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inString) {
      out += c;
      if (c === "\\") out += src[++i] ?? "";
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
    } else if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i++;
    } else out += c;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

export function readJsonFile(file: string): Json | undefined {
  if (!existsSync(file)) return undefined;
  const raw = readFileSync(file, "utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    try {
      return JSON.parse(stripJsonc(raw));
    } catch {
      throw new Error(`${file} is not valid JSON. Fix it, then run this again.`);
    }
  }
}

function editJson(file: string, edit: (j: Json) => void): void {
  const json = readJsonFile(file) ?? {};
  edit(json);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
}

// ---------------------------------------------------------------------------
// The Claude Code CLI

export interface Runner {
  (args: string[]): { status: number | null; stdout: string; stderr: string; error?: Error };
}

/** Runs `claude …`. FORKPOINT_CLAUDE_BIN overrides the binary (tests, unusual installs). */
export const claudeCli: Runner = (args) => {
  const bin = process.env.FORKPOINT_CLAUDE_BIN ?? "claude";
  const opts = { encoding: "utf8" as const, timeout: 30_000 };
  // On Windows `claude` is a .cmd shim, which needs a shell. Node 24 warns (DEP0190) when args are passed
  // alongside shell: true, so build one command line with every argument quoted instead.
  const res =
    process.platform === "win32"
      ? spawnSync([bin, ...args].map(winQuote).join(" "), { ...opts, shell: true })
      : spawnSync(bin, args, opts);
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "", error: res.error };
};

/** Quote one argument for cmd.exe. */
export function winQuote(s: string): string {
  if (s && !/[\s"&|<>^%!()]/.test(s)) return s;
  return `"${s.replace(/"/g, '""')}"`;
}

function hasClaudeCli(run: Runner): boolean {
  const res = run(["--version"]);
  return !res.error && res.status === 0;
}

// ---------------------------------------------------------------------------

export interface Detected {
  target: Target;
  found: boolean;
  registered: boolean;
  where: string;
  note?: string;
  /** Claude Code only: the Forkpoint plugin is enabled, so Claude Code starts the server itself. */
  viaPlugin?: boolean;
}

/** Which tools are on this computer, and whether Forkpoint is registered in each. */
export function detect(run: Runner = claudeCli): Detected[] {
  const cli = hasClaudeCli(run);
  const claudeState = safeRead(claudeStatePath());
  const vscodeDirs = vscodeUserDirs().filter(existsSync);
  const copilotFile = copilotConfigPath();
  return [
    {
      target: "claude",
      found: cli || existsSync(join(homedir(), ".claude")),
      registered: !!claudeState?.mcpServers?.[SERVER_NAME],
      where: "user scope (~/.claude.json)",
      note: cli ? undefined : "the `claude` command was not found on PATH",
      viaPlugin: claudePlugins().main,
    },
    {
      target: "cursor",
      found: existsSync(join(homedir(), ".cursor")),
      registered: !!safeRead(cursorConfigPath())?.mcpServers?.[SERVER_NAME],
      where: cursorConfigPath(),
    },
    {
      target: "copilot",
      found: existsSync(dirname(copilotFile)) || vscodeDirs.length > 0,
      registered: !!safeRead(copilotFile)?.mcpServers?.[SERVER_NAME],
      where: copilotFile,
    },
    {
      target: "vscode",
      found: vscodeDirs.length > 0,
      registered: vscodeDirs.some((d) => !!safeRead(join(d, "mcp.json"))?.servers?.[SERVER_NAME]),
      where: vscodeDirs.map((d) => join(d, "mcp.json")).join(", ") || "VS Code user folder",
      note: "older format; only with --vscode-profile, so the server is not listed twice",
    },
  ];
}

/**
 * Which Forkpoint plugins are enabled in Claude Code's user settings (`enabledPlugins`, keys like
 * "forkpoint@forkpoint"). The plugin runs the server and the strict hook itself, so setup and doctor
 * must not treat Claude Code as unregistered, or register it a second time.
 */
export function claudePlugins(): { main: boolean; strict: boolean } {
  const enabled = safeRead(claudeSettingsPath())?.enabledPlugins;
  const on = (name: string) =>
    !!enabled && typeof enabled === "object" && Object.entries(enabled).some(([id, v]) => v === true && id.split("@")[0] === name);
  return { main: on("forkpoint"), strict: on("forkpoint-strict") };
}

function safeRead(file: string): Json | undefined {
  try {
    return readJsonFile(file);
  } catch {
    return undefined;
  }
}

/** True when the server is already registered for VS Code or Cursor globally (the extension then stays out). */
export function registeredGlobally(editor: "vscode" | "cursor"): boolean {
  if (editor === "cursor") return !!safeRead(cursorConfigPath())?.mcpServers?.[SERVER_NAME];
  return (
    !!safeRead(copilotConfigPath())?.mcpServers?.[SERVER_NAME] ||
    vscodeUserDirs().some((d) => !!safeRead(join(d, "mcp.json"))?.servers?.[SERVER_NAME])
  );
}

export interface SetupOptions {
  only?: Target[];
  strict?: boolean;
  vscodeProfile?: boolean;
  launch?: Launch;
  run?: Runner;
}

export interface StepResult {
  target: Target | "hook";
  ok: boolean;
  message: string;
}

export function setup(opts: SetupOptions = {}): StepResult[] {
  const run = opts.run ?? claudeCli;
  const launch = opts.launch ?? launchCommand();
  const serveArgs = [...launch.args, "serve"];
  const wanted = (t: Target) => (opts.only ? opts.only.includes(t) : t !== "vscode" || !!opts.vscodeProfile);
  const results: StepResult[] = [];

  for (const d of detect(run)) {
    if (!wanted(d.target)) continue;
    const explicit = !!opts.only?.includes(d.target) || (d.target === "vscode" && opts.vscodeProfile);
    if (!d.found && !explicit) {
      results.push({ target: d.target, ok: true, message: "not found on this computer, skipped" });
      continue;
    }
    try {
      switch (d.target) {
        case "claude": {
          if (d.viaPlugin) {
            results.push({ target: "claude", ok: true, message: "the Forkpoint plugin is installed, so Claude Code already starts the server. Skipped" });
            break;
          }
          if (!hasClaudeCli(run)) {
            results.push({ target: "claude", ok: false, message: "the `claude` command was not found. Install Claude Code, then run setup again." });
            break;
          }
          run(["mcp", "remove", "-s", "user", SERVER_NAME]); // re-running setup replaces the old entry
          const res = run(["mcp", "add", "-s", "user", SERVER_NAME, "--", launch.command, ...serveArgs]);
          results.push(
            res.status === 0
              ? { target: "claude", ok: true, message: "registered at user level" }
              : { target: "claude", ok: false, message: `\`claude mcp add\` failed: ${(res.stderr || res.stdout).trim() || res.error?.message}` },
          );
          break;
        }
        case "cursor":
          editJson(cursorConfigPath(), (j) => {
            (j.mcpServers ??= {})[SERVER_NAME] = { command: launch.command, args: serveArgs };
          });
          results.push({ target: "cursor", ok: true, message: `registered in ${cursorConfigPath()}` });
          break;
        case "copilot":
          editJson(copilotConfigPath(), (j) => {
            (j.mcpServers ??= {})[SERVER_NAME] = { type: "stdio", command: launch.command, args: serveArgs };
          });
          results.push({ target: "copilot", ok: true, message: `registered in ${copilotConfigPath()}` });
          break;
        case "vscode": {
          const dirs = vscodeUserDirs().filter(existsSync);
          if (!dirs.length) dirs.push(vscodeUserDirs()[0]);
          for (const dir of dirs) {
            editJson(join(dir, "mcp.json"), (j) => {
              (j.servers ??= {})[SERVER_NAME] = { type: "stdio", command: launch.command, args: serveArgs };
            });
          }
          results.push({ target: "vscode", ok: true, message: `registered in ${dirs.map((d) => join(d, "mcp.json")).join(", ")}` });
          break;
        }
      }
    } catch (err) {
      results.push({ target: d.target, ok: false, message: err instanceof Error ? err.message : String(err) });
    }
  }

  if (opts.strict && claudePlugins().strict) {
    results.push({ target: "hook", ok: true, message: "the forkpoint-strict plugin is installed and already adds the hook. Skipped" });
  } else if (opts.strict) {
    const hookCommand = [launch.command, ...launch.args, "hook"].map(shellQuote).join(" ");
    try {
      editJson(claudeSettingsPath(), (j) => addClaudeHook(j, hookCommand));
      results.push({ target: "hook", ok: true, message: `Claude Code hook added to ${claudeSettingsPath()}` });
    } catch (err) {
      results.push({ target: "hook", ok: false, message: err instanceof Error ? err.message : String(err) });
    }
  }
  return results;
}

export function remove(run: Runner = claudeCli): StepResult[] {
  const results: StepResult[] = [];
  if (hasClaudeCli(run)) {
    const res = run(["mcp", "remove", "-s", "user", SERVER_NAME]);
    results.push({ target: "claude", ok: true, message: res.status === 0 ? "removed" : "was not registered" });
  }
  const dropKey = (file: string, key: "mcpServers" | "servers", target: Target) => {
    const json = safeRead(file);
    if (!json?.[key]?.[SERVER_NAME]) return;
    delete json[key][SERVER_NAME];
    writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
    results.push({ target, ok: true, message: `removed from ${file}` });
  };
  dropKey(cursorConfigPath(), "mcpServers", "cursor");
  dropKey(copilotConfigPath(), "mcpServers", "copilot");
  for (const dir of vscodeUserDirs()) dropKey(join(dir, "mcp.json"), "servers", "vscode");

  const settings = safeRead(claudeSettingsPath());
  if (settings?.hooks?.PreToolUse?.some(isForkpointHook)) {
    editJson(claudeSettingsPath(), (j) => {
      j.hooks.PreToolUse = j.hooks.PreToolUse.filter((e: Json) => !isForkpointHook(e));
      if (!j.hooks.PreToolUse.length) delete j.hooks.PreToolUse;
      if (!Object.keys(j.hooks).length) delete j.hooks;
    });
    results.push({ target: "hook", ok: true, message: `Claude Code hook removed from ${claudeSettingsPath()}` });
  }
  return results;
}

export const HOOK_MATCHER = "Write|Edit|MultiEdit|NotebookEdit|Bash";

function isForkpointHook(entry: Json): boolean {
  return (entry.hooks ?? []).some((h: Json) => typeof h.command === "string" && / hook$/.test(h.command) && /forkpoint/i.test(h.command));
}

function addClaudeHook(json: Json, command: string): void {
  json.hooks ??= {};
  // Drop any earlier Forkpoint hook so re-running setup does not duplicate it.
  json.hooks.PreToolUse = (json.hooks.PreToolUse ?? []).filter((e: Json) => !isForkpointHook(e));
  json.hooks.PreToolUse.push({ matcher: HOOK_MATCHER, hooks: [{ type: "command", command }] });
}

function shellQuote(s: string): string {
  if (/^[\w@%+=:,./\\-]+$/.test(s)) return s;
  return process.platform === "win32" ? `"${s.replace(/"/g, '\\"')}"` : `'${s.replace(/'/g, `'\\''`)}'`;
}

// ---------------------------------------------------------------------------
// v0.2 leftovers inside a project

export interface LegacyFile {
  file: string;
  kind: "json-key" | "block" | "file";
}

const START = "<!-- forkpoint:start -->";
const END = "<!-- forkpoint:end -->";

/** Files that v0.2's `forkpoint init` wrote into a project. They would register the server twice. */
export function legacyFiles(root: string): LegacyFile[] {
  const out: LegacyFile[] = [];
  const jsonKey = (rel: string, key: string) => {
    const file = join(root, rel);
    if (safeRead(file)?.[key]?.[SERVER_NAME]) out.push({ file, kind: "json-key" });
  };
  jsonKey(".mcp.json", "mcpServers");
  jsonKey(join(".cursor", "mcp.json"), "mcpServers");
  jsonKey(join(".vscode", "mcp.json"), "servers");
  for (const rel of ["CLAUDE.md", join(".github", "copilot-instructions.md")]) {
    const file = join(root, rel);
    if (existsSync(file) && readFileSync(file, "utf8").includes(START)) out.push({ file, kind: "block" });
  }
  const rule = join(root, ".cursor", "rules", "forkpoint.mdc");
  if (existsSync(rule)) out.push({ file: rule, kind: "file" });
  const settings = join(root, ".claude", "settings.json");
  if (safeRead(settings)?.hooks?.PreToolUse?.some(isForkpointHook)) out.push({ file: settings, kind: "json-key" });
  return out;
}

/** Remove only Forkpoint's parts of the v0.2 files. A file is deleted only if nothing else is left in it. */
export function cleanLegacy(root: string): string[] {
  const changed: string[] = [];
  for (const { file, kind } of legacyFiles(root)) {
    if (kind === "file") {
      unlinkSync(file);
    } else if (kind === "block") {
      const src = readFileSync(file, "utf8");
      const start = src.indexOf(START);
      const end = src.indexOf(END);
      const rest = (src.slice(0, start) + src.slice(end + END.length)).replace(/\n{3,}/g, "\n\n").trim();
      if (rest) writeFileSync(file, rest + "\n");
      else unlinkSync(file);
    } else {
      const json = safeRead(file)!;
      for (const key of ["mcpServers", "servers"]) {
        if (json[key]?.[SERVER_NAME]) delete json[key][SERVER_NAME];
        if (json[key] && !Object.keys(json[key]).length) delete json[key];
      }
      if (json.hooks?.PreToolUse) {
        json.hooks.PreToolUse = json.hooks.PreToolUse.filter((e: Json) => !isForkpointHook(e));
        if (!json.hooks.PreToolUse.length) delete json.hooks.PreToolUse;
        if (!Object.keys(json.hooks).length) delete json.hooks;
      }
      if (Object.keys(json).length) writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
      else unlinkSync(file);
    }
    changed.push(file);
  }
  return changed;
}
