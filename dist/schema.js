import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { forkpointHome, writeJsonAtomic } from "./home.js";
export class NewerFormatError extends Error {
    constructor(file, found, schema) {
        super(`${file} was saved by a newer Forkpoint (${schema.name} format ${found}; this one understands up to ${schema.current}). ` +
            `Nothing was changed. Update Forkpoint (npm i -g forkpoint-mcp@latest, or update the editor extension) and try again.`);
        this.name = "NewerFormatError";
    }
}
/** The format version of parsed file contents: its `version` field, or 1 when there is none. */
export function versionOf(raw) {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        const v = raw.version;
        if (typeof v === "number" && Number.isInteger(v) && v >= 1)
            return v;
    }
    return 1;
}
/** Bring parsed contents up to the current version. Throws NewerFormatError for a file from a newer Forkpoint. */
export function upgrade(raw, schema, file = schema.name) {
    let version = versionOf(raw);
    if (version > schema.current)
        throw new NewerFormatError(file, version, schema);
    let data = raw;
    while (version < schema.current) {
        const step = schema.migrations[version];
        if (!step)
            throw new Error(`Forkpoint has no upgrade for ${schema.name} format ${version}`);
        data = step(data);
        version++;
    }
    return schema.normalize({ ...data, version: schema.current });
}
function parse(file) {
    let text;
    try {
        text = readFileSync(file, "utf8");
    }
    catch {
        return { state: "missing" };
    }
    try {
        return { state: "ok", raw: JSON.parse(text) };
    }
    catch {
        return { state: "unreadable" };
    }
}
/**
 * Read a file and upgrade it to the current format. Undefined when it is missing or not valid JSON.
 * A file from a newer Forkpoint is returned as found (best effort), so pages still show it.
 */
export function readVersioned(file, schema) {
    const p = parse(file);
    if (p.state !== "ok")
        return undefined;
    try {
        return upgrade(p.raw, schema, file);
    }
    catch (err) {
        if (err instanceof NewerFormatError)
            return schema.normalize(p.raw);
        throw err;
    }
}
/**
 * Save `value` in the current format. Call it while holding the file's lock.
 * Before replacing an older or unreadable file, a copy is kept in ~/.forkpoint/backups/format-upgrades/.
 * Refuses to replace a file written by a newer Forkpoint.
 */
export function writeVersioned(file, schema, value) {
    const p = parse(file);
    if (p.state === "ok") {
        const found = versionOf(p.raw);
        if (found > schema.current)
            throw new NewerFormatError(file, found, schema);
        if (found < schema.current)
            backup(file, `v${found}`);
    }
    else if (p.state === "unreadable") {
        backup(file, `unreadable-${new Date().toISOString().replace(/[:.]/g, "-")}`);
    }
    writeJsonAtomic(file, { ...value, version: schema.current });
}
/** Where the copies of upgraded files go. */
export function upgradeBackupDir() {
    return join(forkpointHome(), "backups", "format-upgrades");
}
/** Copy `file` to backups/format-upgrades/<same path>.<tag>.json. The first copy of each version is kept. */
function backup(file, tag) {
    const rel = relative(forkpointHome(), file);
    const inside = rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : basename(file);
    const dest = join(upgradeBackupDir(), `${inside.replace(/\.json$/, "")}.${tag}.json`);
    if (existsSync(dest))
        return dest;
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(file, dest);
    return dest;
}
// ---------------------------------------------------------------------------
// Small helpers for migrations
export const asArray = (x) => (Array.isArray(x) ? x : []);
export const asRecord = (x) => x && typeof x === "object" && !Array.isArray(x) ? x : {};
