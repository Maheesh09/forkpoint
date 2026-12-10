// Runs every test/*.test.mjs with node's test runner. A script instead of a shell glob,
// so `npm test` behaves the same on Windows, macOS and Linux.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";

const files = readdirSync("test")
  .filter((f) => f.endsWith(".test.mjs"))
  .sort()
  .map((f) => `test/${f}`);
const res = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
process.exit(res.status ?? 1);
