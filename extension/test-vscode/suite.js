// Runs inside the VS Code extension host. Throwing fails the run.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const vscode = require("vscode");

/** Start the bundled server the way VS Code will (editor runtime + ELECTRON_RUN_AS_NODE) and list its tools. */
function handshake(command, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: { ...process.env, ...env }, cwd: process.env.FORKPOINT_TEST_WORKSPACE });
    let out = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`no answer from the server. Output so far: ${out}`));
    }, 20000);
    const send = (msg) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
    child.stdout.on("data", (chunk) => {
      out += chunk;
      for (const line of out.split("\n").slice(0, -1)) {
        const msg = JSON.parse(line);
        if (msg.id === 1) {
          send({ method: "notifications/initialized" });
          send({ id: 2, method: "tools/list", params: {} });
        } else if (msg.id === 2) {
          clearTimeout(timer);
          child.kill();
          resolve(msg.result.tools.map((t) => t.name));
        }
      }
      out = out.slice(out.lastIndexOf("\n") + 1);
    });
    child.on("error", reject);
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "vscode-test", version: "0" } } });
  });
}

exports.run = async function run() {
  const ext = vscode.extensions.getExtension("maheesh09.forkpoint");
  assert.ok(ext, "the extension is installed");
  await ext.activate();
  assert.ok(ext.isActive, "the extension activates");
  console.log(`VS Code ${vscode.version}`);

  const commands = await vscode.commands.getCommands(true);
  for (const c of ["forkpoint.openDashboard", "forkpoint.setMode", "forkpoint.checkConnection", "forkpoint.sampleDecision", "forkpoint.exportDecisions"]) {
    assert.ok(commands.includes(c), `${c} is registered`);
  }

  assert.equal(typeof vscode.lm.registerMcpServerDefinitionProvider, "function", "this VS Code supports MCP server providers");
  const tools = await handshake(process.execPath, [ext.extensionUri.fsPath + "/dist/forkpoint.js", "serve"], { ELECTRON_RUN_AS_NODE: "1" });
  assert.deepEqual(tools.sort(), ["forkpoint_check", "forkpoint_decide", "forkpoint_explain", "forkpoint_plan"]);
  console.log("Bundled server runs on the editor's runtime and offers:", tools.join(", "));
};
