// Runs the extension inside a real VS Code (downloaded by @vscode/test-electron).
// On Linux without a display, run it under xvfb-run. CI does this on every push.
const { mkdtempSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { runTests } = require("@vscode/test-electron");

async function main() {
  const workspace = mkdtempSync(join(tmpdir(), "forkpoint-vscode-"));
  const home = mkdtempSync(join(tmpdir(), "forkpoint-vscode-home-"));
  await runTests({
    version: process.env.VSCODE_VERSION || "stable",
    extensionDevelopmentPath: resolve(__dirname, ".."),
    extensionTestsPath: resolve(__dirname, "suite.js"),
    launchArgs: [workspace, "--disable-extensions", "--skip-welcome", "--skip-release-notes"],
    extensionTestsEnv: { FORKPOINT_HOME: join(home, ".forkpoint"), FORKPOINT_TEST_WORKSPACE: workspace },
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
