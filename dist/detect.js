import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isUnsafeProjectDir } from "./home.js";
export const NO_PROJECT = "Forkpoint could not tell which project this is. Call the tool again with project_path set to the absolute path of the project folder.";
export async function detectProject(arg, roots, cwd = process.cwd()) {
    if (arg?.trim()) {
        const p = resolve(arg.trim());
        if (!isDir(p))
            return { error: `project_path "${arg}" is not a folder on this computer.` };
        return { root: p, via: "argument" };
    }
    const fromRoots = (await roots?.list().catch(() => undefined))?.find((r) => isDir(r) && !isUnsafeProjectDir(r));
    if (fromRoots)
        return { root: fromRoots, via: "roots" };
    if (!isUnsafeProjectDir(cwd))
        return { root: resolve(cwd), via: "cwd" };
    return { error: NO_PROJECT };
}
export function rootUriToPath(uri) {
    try {
        return uri.startsWith("file:") ? fileURLToPath(uri) : undefined;
    }
    catch {
        return undefined;
    }
}
function isDir(p) {
    try {
        return existsSync(p) && statSync(p).isDirectory();
    }
    catch {
        return false;
    }
}
