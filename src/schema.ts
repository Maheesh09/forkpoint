import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { forkpointHome, writeJsonAtomic } from "./home.js";

/**
 * Format versions for the files Forkpoint keeps in ~/.forkpoint.
 *
 * Every saved file carries `version`. A file without one (or a bare list, like recaps.json before 0.7)
 * is version 1. Older files are upgraded in memory when read, step by step (1 → 2 → 3 …), and written
 * in the new format the next time Forkpoint saves them. Just before that first save, the old file is
 * copied to ~/.forkpoint/backups/format-upgrades/, so an upgrade can always be undone by hand.
 *
 * A file saved by a newer Forkpoint is still read as well as possible, but never written: saving it
 * would drop whatever the newer version added. The user is told to update instead.
 */
export interface Schema<T> {
  /** What the file is, for messages: "journal", "skill profile", … */
  name: string;
  /** The version this Forkpoint writes. */
  current: number;
  /** migrations[n] turns a version n file into version n + 1. */
  migrations: Record<number, (data: any) => any>;
  /** Fill missing fields of a current-version file (never fails). */
  normalize: (data: any) => T;
}

export class NewerFormatError extends Error {
  constructor(file: string, found: number, schema: Schema<unknown>) {
    super(
      `${file} was saved by a newer Forkpoint (${schema.name} format ${found}; this one understands up to ${schema.current}). ` +
        `Nothing was changed. Update Forkpoint (npm i -g forkpoint-mcp@latest, or update the editor extension) and try again.`,
    );
    this.name = "NewerFormatError";
  }
}

/** The format version of parsed file contents: its `version` field, or 1 when there is none. */
export function versionOf(raw: unknown): number {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const v = (raw as { version?: unknown }).version;
    if (typeof v === "number" && Number.isInteger(v) && v >= 1) return v;
  }
  return 1;
}

/** Bring parsed contents up to the current version. Throws NewerFormatError for a file from a newer Forkpoint. */
export function upgrade<T>(raw: unknown, schema: Schema<T>, file = schema.name): T {
  let version = versionOf(raw);
  if (version > schema.current) throw new NewerFormatError(file, version, schema as Schema<unknown>);
  let data: any = raw;
  while (version < schema.current) {
    const step = schema.migrations[version];
    if (!step) throw new Error(`Forkpoint has no upgrade for ${schema.name} format ${version}`);
    data = step(data);
    version++;
  }
  return schema.normalize({ ...data, version: schema.current });
}

type Parsed = { state: "missing" } | { state: "unreadable" } | { state: "ok"; raw: unknown };

function parse(file: string): Parsed {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return { state: "missing" };
  }
  try {
    return { state: "ok", raw: JSON.parse(text) };
  } catch {
    return { state: "unreadable" };
  }
}

/**
 * Read a file and upgrade it to the current format. Undefined when it is missing or not valid JSON.
 * A file from a newer Forkpoint is returned as found (best effort), so pages still show it.
 */
export function readVersioned<T>(file: string, schema: Schema<T>): T | undefined {
  const p = parse(file);
  if (p.state !== "ok") return undefined;
  try {
    return upgrade(p.raw, schema, file);
  } catch (err) {
    if (err instanceof NewerFormatError) return schema.normalize(p.raw);
    throw err;
  }
}

/**
 * Save `value` in the current format. Call it while holding the file's lock.
 * Before replacing an older or unreadable file, a copy is kept in ~/.forkpoint/backups/format-upgrades/.
 * Refuses to replace a file written by a newer Forkpoint.
 */
export function writeVersioned<T extends object>(file: string, schema: Schema<T>, value: T): void {
  const p = parse(file);
  if (p.state === "ok") {
    const found = versionOf(p.raw);
    if (found > schema.current) throw new NewerFormatError(file, found, schema as Schema<unknown>);
    if (found < schema.current) backup(file, `v${found}`);
  } else if (p.state === "unreadable") {
    backup(file, `unreadable-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  }
  writeJsonAtomic(file, { ...value, version: schema.current });
}

/** Where the copies of upgraded files go. */
export function upgradeBackupDir(): string {
  return join(forkpointHome(), "backups", "format-upgrades");
}

/** Copy `file` to backups/format-upgrades/<same path>.<tag>.json. The first copy of each version is kept. */
function backup(file: string, tag: string): string | undefined {
  const rel = relative(forkpointHome(), file);
  const inside = rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : basename(file);
  const dest = join(upgradeBackupDir(), `${inside.replace(/\.json$/, "")}.${tag}.json`);
  if (existsSync(dest)) return dest;
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(file, dest);
  return dest;
}

// ---------------------------------------------------------------------------
// Small helpers for migrations

export const asArray = <T>(x: unknown): T[] => (Array.isArray(x) ? (x as T[]) : []);
export const asRecord = <T>(x: unknown): Record<string, T> =>
  x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, T>) : {};
