import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, join, parse, resolve, sep } from "node:path";
import { asRecord, readVersioned, Schema, writeVersioned } from "./schema.js";

/**
 * Everything Forkpoint keeps lives in the user's home folder, never in the project:
 *
 *   ~/.forkpoint/
 *     config.json                 global settings (mode, …)
 *     profile.json                skill profile across all projects
 *     projects/<name>-<hash>/     one journal per project
 *
 * FORKPOINT_HOME overrides the location (tests, portable installs).
 */
export function forkpointHome(): string {
  return process.env.FORKPOINT_HOME ? resolve(process.env.FORKPOINT_HOME) : join(homedir(), ".forkpoint");
}

export type Mode = "quick" | "learn" | "adaptive";
export const MODES: Mode[] = ["quick", "learn", "adaptive"];

export interface GlobalConfig {
  version: 2;
  mode: Mode;
  /** Hours after a decision before its consequence scenarios unlock. */
  scenarioDelayHours?: number;
}

const DEFAULT_CONFIG: GlobalConfig = { version: 2, mode: "adaptive" };

/**
 * config.json formats. 1: no version field (never written by a released home folder, handled anyway).
 * 2: { version, mode, scenarioDelayHours? }.
 */
export const CONFIG_SCHEMA: Schema<GlobalConfig> = {
  name: "settings",
  current: 2,
  migrations: { 1: (d) => ({ ...asRecord(d) }) },
  normalize: (d) => {
    const raw = asRecord<unknown>(d) as Partial<GlobalConfig>;
    const mode = raw.mode && MODES.includes(raw.mode) ? raw.mode : DEFAULT_CONFIG.mode;
    return { ...DEFAULT_CONFIG, ...raw, version: 2, mode };
  },
};

function configFile(): string {
  return join(forkpointHome(), "config.json");
}

export function readConfig(): GlobalConfig {
  return readVersioned(configFile(), CONFIG_SCHEMA) ?? { ...DEFAULT_CONFIG };
}

export function writeConfig(update: Partial<GlobalConfig>): GlobalConfig {
  const file = configFile();
  return withFileLock(file, () => {
    const next = { ...readConfig(), ...update, version: 2 as const };
    writeVersioned(file, CONFIG_SCHEMA, next);
    return next;
  });
}

// ---------------------------------------------------------------------------
// Projects

export interface ProjectInfo {
  id: string;
  name: string;
  root: string;
  remote?: string;
}

/** The nearest folder at or above `start` that holds a `.git` entry, or undefined. */
export function findGitRoot(start: string): string | undefined {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** The repository's `origin` remote (or the first remote), read straight from .git/config. */
export function gitRemote(root: string): string | undefined {
  const gitDir = resolveGitDir(root);
  if (!gitDir) return undefined;
  // Worktrees keep config in the common dir.
  const common = existsSync(join(gitDir, "commondir")) ? resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim()) : gitDir;
  let config: string;
  try {
    config = readFileSync(join(common, "config"), "utf8");
  } catch {
    return undefined;
  }
  const remotes = new Map<string, string>();
  let current: string | undefined;
  for (const line of config.split(/\r?\n/)) {
    const section = line.match(/^\s*\[remote\s+"([^"]+)"\]\s*$/);
    if (section) {
      current = section[1];
      continue;
    }
    if (/^\s*\[/.test(line)) current = undefined;
    const url = current && line.match(/^\s*url\s*=\s*(.+?)\s*$/);
    if (url && current && !remotes.has(current)) remotes.set(current, url[1]);
  }
  return remotes.get("origin") ?? remotes.values().next().value;
}

function resolveGitDir(root: string): string | undefined {
  const dotGit = join(root, ".git");
  try {
    if (statSync(dotGit).isDirectory()) return dotGit;
    const m = readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+)$/m);
    return m ? resolve(root, m[1].trim()) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * "git@github.com:Me/App.git", "https://github.com/me/app" and "ssh://git@github.com/me/app.git"
 * all become "github.com/me/app", so the same repo cloned twice (or over another protocol) maps to one journal.
 */
export function normalizeRemote(url: string): string {
  let u = url.trim();
  u = u.replace(/^[a-z+]+:\/\//i, ""); // scheme
  u = u.replace(/^[^@/]+@/, ""); // user@
  u = u.replace(/^([^/:]+):(?!\d+\/)/, "$1/"); // scp-like host:path
  u = u.replace(/^([^/:]+):\d+\//, "$1/"); // explicit port
  u = u.replace(/\.git\/?$/i, "").replace(/\/+$/, "");
  return u.toLowerCase();
}

function normalizePath(p: string): string {
  const abs = resolve(p);
  return process.platform === "win32" || process.platform === "darwin" ? abs.toLowerCase() : abs;
}

/** Identify the project that `dir` belongs to: its git root and remote if any, else the folder itself. */
export function identifyProject(dir: string): ProjectInfo {
  const root = findGitRoot(dir) ?? resolve(dir);
  const remote = gitRemote(root);
  const key = remote ? `git:${normalizeRemote(remote)}` : `path:${normalizePath(root)}`;
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 10);
  const rawName = remote ? normalizeRemote(remote).split("/").pop()! : basename(root);
  const name = slug(rawName) || "project";
  return { id: `${name}-${hash}`, name, root, remote };
}

export function projectsDir(): string {
  return join(forkpointHome(), "projects");
}

export interface ProjectSummary extends ProjectInfo {
  dir: string;
  updatedAt?: string;
}

/** All projects that have a journal, most recently active first. */
export function listProjects(): ProjectSummary[] {
  const base = projectsDir();
  if (!existsSync(base)) return [];
  const out: ProjectSummary[] = [];
  for (const id of readdirSync(base)) {
    const dir = join(base, id);
    const info = readJson<Omit<ProjectInfo, "id">>(join(dir, "project.json"));
    if (!info) continue;
    let updatedAt: string | undefined;
    try {
      updatedAt = statSync(join(dir, "decisions.json")).mtime.toISOString();
    } catch {
      updatedAt = undefined;
    }
    out.push({ ...info, id, dir, updatedAt });
  }
  return out.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
}

/**
 * Folders that are never a project: the home folder itself, filesystem roots and system folders.
 * A server started there (e.g. by an editor with no folder open) must ask for `project_path` instead.
 */
export function isUnsafeProjectDir(dir: string): boolean {
  const p = normalizePath(dir);
  const exact = [homedir(), forkpointHome(), parse(p).root, "/var", "/tmp", "/private", "/opt", "/home", "/Users", "/root"].map(normalizePath);
  if (exact.includes(p)) return true;
  // Folders whose whole subtree belongs to the system or to installed programs.
  const trees = [
    "/bin", "/sbin", "/usr", "/etc", "/proc", "/dev", "/sys", "/boot", "/System", "/Library", "/Applications",
    process.env.SystemRoot, process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.ProgramData,
    process.env.APPDATA, process.env.LOCALAPPDATA,
  ]
    .filter((s): s is string => !!s)
    .map(normalizePath);
  return trees.some((t) => p === t || p.startsWith(t.endsWith(sep) ? t : t + sep));
}

// ---------------------------------------------------------------------------
// Small file helpers

export function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export function writeJsonAtomic(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  // Windows refuses the rename for a moment while another process (or a virus scanner) reads the file.
  for (let attempt = 0; ; attempt++) {
    try {
      return renameSync(tmp, file);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= 20 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw err;
      sleepSync(10);
    }
  }
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms: number): void {
  Atomics.wait(sleeper, 0, 0, ms);
}

/** A lock older than this was left by a process that crashed. Real updates take milliseconds. */
const STALE_LOCK_MS = 10_000;

/**
 * Run a read-modify-write of `file` while holding `<file>.lock`. Every AI tool runs its own Forkpoint
 * server, and the editor extension and the dashboard write too, so without the lock two of them can
 * read the same journal and the later save silently drops the other's change.
 */
export function withFileLock<T>(file: string, update: () => T, timeoutMs = 5000): T {
  mkdirSync(dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  const deadline = Date.now() + timeoutMs;
  for (let wait = 2; ; wait = Math.min(wait * 2, 50)) {
    try {
      closeSync(openSync(lock, "wx"));
      break;
    } catch (err) {
      // Windows answers EPERM (not EEXIST) while another process is still deleting the lock file.
      if (!["EEXIST", "EPERM", "EACCES", "EBUSY"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
      let age = 0;
      try {
        age = Date.now() - statSync(lock).mtimeMs;
      } catch {
        // released between the open and the stat: try again after the short wait
      }
      if (age > STALE_LOCK_MS) {
        rmSync(lock, { force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error(`Forkpoint could not save: ${lock} is held by another process. If no Forkpoint is running, delete that file.`);
      sleepSync(wait);
    }
  }
  try {
    return update();
  } finally {
    rmSync(lock, { force: true });
  }
}

export function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 50);
}

// ---------------------------------------------------------------------------
// Registrations made by the editor extension (it has no config file of its own to read back)

export interface EditorRegistration {
  /** The editor's name, e.g. "Visual Studio Code" or "Cursor". */
  app: string;
  via: "vscode" | "cursor";
  version: string;
  at: string;
}

function editorsFile(): string {
  return join(forkpointHome(), "editors.json");
}

export function recordEditorRegistration(reg: Omit<EditorRegistration, "at">): void {
  withFileLock(editorsFile(), () => {
    const all = readJson<Record<string, EditorRegistration>>(editorsFile()) ?? {};
    all[reg.app] = { ...reg, at: new Date().toISOString() };
    writeJsonAtomic(editorsFile(), all);
  });
}

/** Editors where the extension registered the server recently (it re-records on every start). */
export function editorRegistrations(maxAgeDays = 30, now = Date.now()): EditorRegistration[] {
  const all = readJson<Record<string, EditorRegistration>>(editorsFile()) ?? {};
  return Object.values(all).filter((r) => now - Date.parse(r.at) <= maxAgeDays * 86_400_000);
}
