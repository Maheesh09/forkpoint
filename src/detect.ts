import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isUnsafeProjectDir } from "./home.js";

/**
 * Where the server finds the user's project, with no `--root` flag:
 *   1. a `project_path` argument on the tool call,
 *   2. MCP roots from the client (only if the client declares the capability),
 *   3. the server's working directory, unless it is the home folder or a system folder.
 * Otherwise the tool asks the AI to pass `project_path`.
 */

export interface RootsSource {
  /** Undefined when the client does not support roots. */
  list(): Promise<string[] | undefined>;
}

export type Detected = { root: string; via: "argument" | "roots" | "cwd" } | { error: string };

export const NO_PROJECT =
  "Forkpoint could not tell which project this is. Call the tool again with project_path set to the absolute path of the project folder.";

export async function detectProject(arg: string | undefined, roots: RootsSource | undefined, cwd = process.cwd()): Promise<Detected> {
  if (arg?.trim()) {
    const p = resolve(arg.trim());
    if (!isDir(p)) return { error: `project_path "${arg}" is not a folder on this computer.` };
    return { root: p, via: "argument" };
  }
  const fromRoots = (await roots?.list().catch(() => undefined))?.find((r) => isDir(r) && !isUnsafeProjectDir(r));
  if (fromRoots) return { root: fromRoots, via: "roots" };
  if (!isUnsafeProjectDir(cwd)) return { root: resolve(cwd), via: "cwd" };
  return { error: NO_PROJECT };
}

export function rootUriToPath(uri: string): string | undefined {
  try {
    return uri.startsWith("file:") ? fileURLToPath(uri) : undefined;
  } catch {
    return undefined;
  }
}

function isDir(p: string): boolean {
  try {
    return existsSync(p) && statSync(p).isDirectory();
  } catch {
    return false;
  }
}
