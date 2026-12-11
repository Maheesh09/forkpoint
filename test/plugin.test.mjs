// The Claude Code plugin: marketplace files in the repo, and how setup/doctor treat a plugin install.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudePlugins, detect, HOOK_MATCHER, setup } from "../dist/setup.js";
import { doctor } from "../dist/doctor.js";

const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const VERSION = json("package.json").version;

/** Every file of a plugin folder, as relative paths. */
function files(dir, prefix = "") {
  return readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(dir, join(prefix, e.name)) : [join(prefix, e.name)],
  );
}

test("marketplace lists both plugins, and each points at a real plugin folder", () => {
  const market = json(".claude-plugin/marketplace.json");
  assert.equal(market.name, "forkpoint");
  assert.deepEqual(market.plugins.map((p) => p.name), ["forkpoint", "forkpoint-strict"]);
  for (const entry of market.plugins) {
    const manifest = json(join(entry.source, ".claude-plugin", "plugin.json"));
    assert.equal(manifest.name, entry.name);
    assert.equal(manifest.version, VERSION, `${entry.name} plugin.json version follows package.json`);
  }
});

test("the plugin runs the npm package at this exact version everywhere", () => {
  // A bump in package.json without the plugin would start an older server than the one released.
  for (const dir of ["plugins/forkpoint", "plugins/forkpoint-strict"]) {
    for (const rel of files(dir)) {
      const text = readFileSync(join(dir, rel), "utf8");
      for (const m of text.matchAll(/forkpoint-mcp@([^\s"]+)/g)) assert.equal(m[1], VERSION, `${dir}/${rel}`);
    }
  }
  assert.deepEqual(json("plugins/forkpoint/.mcp.json").mcpServers.forkpoint, { command: "npx", args: ["-y", `forkpoint-mcp@${VERSION}`, "serve"] });
  const hook = json("plugins/forkpoint-strict/hooks/hooks.json").hooks.PreToolUse;
  assert.equal(hook.length, 1);
  assert.equal(hook[0].matcher, HOOK_MATCHER, "same tools as setup --strict");
  assert.equal(hook[0].hooks[0].command, `npx -y forkpoint-mcp@${VERSION} hook`);
  for (const skill of ["explain", "dashboard", "doctor", "mode"]) {
    assert.match(readFileSync(`plugins/forkpoint/skills/${skill}/SKILL.md`, "utf8"), new RegExp(`^---\\r?\\nname: ${skill}\\r?\\n`));
  }
});

test("setup and doctor treat an enabled plugin as registered, and warn about a second copy", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "forkpoint-")));
  Object.assign(process.env, { HOME: home, USERPROFILE: home, FORKPOINT_HOME: join(home, ".forkpoint"), APPDATA: join(home, "AppData", "Roaming"), XDG_CONFIG_HOME: join(home, ".config") });
  delete process.env.COPILOT_HOME;
  const project = realpathSync(mkdtempSync(join(tmpdir(), "forkpoint-")));
  mkdirSync(join(project, ".git"));
  writeFileSync(join(project, ".git", "config"), "[core]\n\tbare = false\n");
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "forkpoint@forkpoint": true, "forkpoint-strict@forkpoint": false } }));
  const calls = [];
  const fakeClaude = (args) => (calls.push(args.join(" ")), { status: 0, stdout: "", stderr: "" });

  assert.deepEqual(claudePlugins(), { main: true, strict: false });
  assert.equal(detect(fakeClaude).find((d) => d.target === "claude").viaPlugin, true);
  const results = setup({ launch: { command: "node", args: ["cli.js"] }, run: fakeClaude, only: ["claude"] });
  assert.match(results[0].message, /plugin is installed/);
  assert.ok(!calls.some((c) => c.startsWith("mcp add")), "no second registration");

  let findings = await doctor(project, { run: fakeClaude, skipServer: true });
  assert.ok(findings.some((f) => f.ok === true && /installed as the Forkpoint plugin/.test(f.title)));
  assert.ok(!findings.some((f) => /not registered/.test(f.title)), JSON.stringify(findings));

  writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { forkpoint: { command: "npx" } } }));
  findings = await doctor(project, { run: fakeClaude, skipServer: true });
  assert.ok(findings.some((f) => f.ok === "warn" && /twice/.test(f.title)));

  // With the strict plugin on, setup --strict does not add a second hook.
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "forkpoint@forkpoint": true, "forkpoint-strict@forkpoint": true } }));
  const strict = setup({ launch: { command: "node", args: ["cli.js"] }, run: fakeClaude, only: ["claude"], strict: true });
  assert.match(strict.find((r) => r.target === "hook").message, /forkpoint-strict plugin/);
  assert.equal(json(join(home, ".claude", "settings.json")).hooks, undefined);
  assert.ok(existsSync(join(home, ".claude", "settings.json")));
});
