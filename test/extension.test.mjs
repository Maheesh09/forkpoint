import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Module, { createRequire } from "node:module";
import { addedDependencies, parseDependencies } from "../dist/deps.js";
import { Store } from "../dist/store.js";

test("parseDependencies understands common manifests", () => {
  assert.deepEqual(parseDependencies("package.json", JSON.stringify({ dependencies: { express: "^5" }, devDependencies: { vitest: "1" } })), ["express", "vitest"]);
  assert.deepEqual(parseDependencies("package.json", "{ half written"), []);
  assert.deepEqual(parseDependencies("requirements.txt", "fastapi[all]>=0.110\n# comment\n-r base.txt\nredis==5.0 ; python_version>'3.8'\n"), ["fastapi", "redis"]);
  assert.deepEqual(parseDependencies("pyproject.toml", '[project]\ndependencies = [\n  "httpx>=0.27",\n  "pydantic",\n]\n[tool.poetry.dependencies]\npython = "^3.12"\nsqlalchemy = "2"\n'), ["httpx", "pydantic", "sqlalchemy"]);
  assert.deepEqual(parseDependencies("Api.csproj", '<ItemGroup><PackageReference Include="StackExchange.Redis" Version="2.7.0" /></ItemGroup>'), ["StackExchange.Redis"]);
  assert.deepEqual(parseDependencies("go.mod", "module x\n\nrequire (\n\tgithub.com/redis/go-redis/v9 v9.5.1\n\tgolang.org/x/sync v0.7.0 // indirect\n)\nrequire github.com/gin-gonic/gin v1.10.0\n"), ["go-redis", "sync", "gin"]);
  assert.deepEqual(parseDependencies("Cargo.toml", '[package]\nname = "x"\n[dependencies]\ntokio = { version = "1" }\nserde = "1"\n[dev-dependencies]\ninsta = "1"\n'), ["tokio", "serde", "insta"]);
  assert.deepEqual(parseDependencies("docker-compose.yml", "services:\n  api:\n    build: .\n  cache:\n    image: redis:7-alpine\n  queue:\n    image: docker.io/library/rabbitmq:3\nvolumes:\n  data:\n"), ["api", "cache", "redis", "queue", "rabbitmq"]);
  assert.deepEqual(addedDependencies(["express"], ["Express", "ioredis"]), ["ioredis"]);
});

/** A tiny fake of the VS Code API: enough to activate the extension and drive its flows. */
function fakeVscode(root, answers, editor = {}) {
  const calls = { warnings: [], infos: [], commands: [], watchers: [], mcp: [], cursor: [] };
  const inputs = [...(answers.inputs ?? [])];
  const emitter = () => {
    const listeners = [];
    return { event: (fn) => listeners.push(fn), fire: (v) => listeners.forEach((l) => l(v)) };
  };
  const vscode = {
    StatusBarAlignment: { Left: 1 },
    ThemeColor: class { constructor(id) { this.id = id; } },
    ThemeIcon: class { constructor(id, color) { this.id = id; this.color = color; } },
    MarkdownString: class { constructor(v) { this.value = v; } },
    TreeItem: class { constructor(label) { this.label = label; } },
    EventEmitter: class { constructor() { const e = emitter(); this.event = e.event; this.fire = e.fire; } dispose() {} },
    RelativePattern: class { constructor(base, pattern) { this.base = base; this.pattern = pattern; } },
    McpStdioServerDefinition: class { constructor(label, command, args, env, version) { Object.assign(this, { label, command, args, env, version }); } },
    Uri: { file: (p) => ({ fsPath: p, toString: () => p }), parse: (s) => ({ toString: () => s }) },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: root } }],
      findFiles: async () => [{ fsPath: join(root, "package.json") }],
      getConfiguration: () => ({ get: (_k, d) => d }),
      asRelativePath: (u) => u.fsPath.slice(root.length + 1),
      onDidChangeConfiguration: () => ({ dispose() {} }),
      onDidChangeWorkspaceFolders: () => ({ dispose() {} }),
      createFileSystemWatcher: (glob) => {
        const w = { glob, change: [], create: [], onDidChange: (fn) => w.change.push(fn), onDidCreate: (fn) => w.create.push(fn), dispose() {} };
        calls.watchers.push(w);
        return w;
      },
    },
    window: {
      createStatusBarItem: () => ({ show() {}, dispose() {} }),
      registerTreeDataProvider: (_id, tree) => { calls.tree = tree; return { dispose() {} }; },
      showWarningMessage: async (msg) => { calls.warnings.push(msg); return answers.warningPick; },
      showInformationMessage: async (msg) => { calls.infos.push(msg); return undefined; },
      showInputBox: async () => inputs.shift(),
    },
    commands: {
      executeCommand: async (...args) => { calls.commands.push(args); },
      registerCommand: () => ({ dispose() {} }),
    },
    env: { appName: editor.appName ?? "Visual Studio Code", clipboard: { writeText: async () => {} }, openExternal: async () => true },
  };
  if (editor.lm !== false) {
    vscode.lm = { registerMcpServerDefinitionProvider: (id, provider) => { calls.mcp.push({ id, provider }); return { dispose() {} }; } };
  }
  if (editor.cursor) {
    vscode.cursor = { mcp: { registerServer: (config) => calls.cursor.push(config), unregisterServer: (name) => calls.cursor.push({ removed: name }) } };
  }
  return { vscode, calls };
}

function loadExtension(vscode) {
  const original = Module._load;
  Module._load = function (request, ...rest) {
    return request === "vscode" ? vscode : original.call(this, request, ...rest);
  };
  try {
    const require = createRequire(import.meta.url);
    const path = resolve("extension/dist/extension.js");
    delete require.cache[path];
    return require(path);
  } finally {
    Module._load = original;
  }
}

function sandbox() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "forkpoint-ext-home-")));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.FORKPOINT_HOME = join(home, ".forkpoint");
  delete process.env.COPILOT_HOME;
  return home;
}

const context = () => {
  const state = new Map();
  const memento = { get: (k, d) => (state.has(k) ? state.get(k) : d), update: async (k, v) => void state.set(k, v) };
  return { subscriptions: [], workspaceState: memento, globalState: memento, asAbsolutePath: (p) => resolve("extension", p) };
};

const built = existsSync("extension/dist/extension.js"); // built by `npm run build` in extension/

test("extension flags a new dependency and records the user's reason in the home journal", { skip: !built }, async () => {
  sandbox();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "forkpoint-ext-")));
  const pkg = join(root, "package.json");
  writeFileSync(pkg, JSON.stringify({ dependencies: { express: "^5" } }));

  const { vscode, calls } = fakeVscode(root, {
    warningPick: "Record why",
    inputs: ["session storage", "postgres table, memcached", "Sessions are read on every request, so they need an in-memory store"],
  });
  const ext = loadExtension(vscode);
  await ext.activate(context());
  const store = new Store(root);
  assert.ok(calls.watchers.some((w) => w.glob.base?.fsPath === store.dir), "the journal in ~/.forkpoint is watched");
  assert.ok(calls.commands.some((c) => c[0] === "workbench.action.openWalkthrough"), "the walkthrough opens on first run");

  // The AI adds ioredis; express was already there and must not be flagged.
  writeFileSync(pkg, JSON.stringify({ dependencies: { express: "^5", ioredis: "^5" } }));
  const manifestWatcher = calls.watchers.find((w) => typeof w.glob === "string" && w.glob.includes("package.json"));
  manifestWatcher.change.forEach((fn) => fn({ fsPath: pkg }));
  await new Promise((r) => setTimeout(r, 1800));

  assert.equal(calls.warnings.length, 1);
  assert.match(calls.warnings[0], /"ioredis"/);
  assert.doesNotMatch(calls.warnings[0], /express/);

  const [d] = store.all();
  assert.equal(d.chosen, "ioredis");
  assert.equal(d.source, "editor");
  assert.match(d.reason, /in-memory store/);
  assert.deepEqual(d.options.map((o) => o.name), ["ioredis", "postgres table", "memcached"]);
  assert.ok(store.covers("ioredis"));
  assert.ok(!existsSync(join(root, ".forkpoint")), "nothing is written into the project");
  assert.equal(calls.tree.getChildren().length, 1);
  ext.deactivate();
});

test("extension registers the MCP server in VS Code with the editor's runtime, unless setup already did", { skip: !built }, async () => {
  const home = sandbox();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "forkpoint-ext-")));
  let { vscode, calls } = fakeVscode(root, {});
  await loadExtension(vscode).activate(context());
  assert.equal(calls.mcp.length, 1);
  assert.equal(calls.mcp[0].id, "forkpoint.mcp");
  const [def] = await calls.mcp[0].provider.provideMcpServerDefinitions();
  assert.equal(def.command, process.execPath);
  assert.deepEqual(def.args, [resolve("extension/dist/forkpoint.js"), "serve"]);
  assert.equal(def.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(def.cwd.fsPath, root);
  const editors = JSON.parse(readFileSync(join(home, ".forkpoint", "editors.json"), "utf8"));
  assert.equal(editors["Visual Studio Code"].via, "vscode", "doctor can see the extension's registration");
  const pkg = JSON.parse(readFileSync("extension/package.json", "utf8"));
  assert.deepEqual(pkg.contributes.mcpServerDefinitionProviders.map((p) => p.id), ["forkpoint.mcp"]);
  assert.equal(pkg.engines.vscode, "^1.101.0");
  assert.equal(pkg.contributes.walkthroughs[0].steps.length, 3);

  // Registered globally by `forkpoint setup`: the provider offers nothing, so the server is not listed twice.
  mkdirSync(join(home, ".copilot"));
  writeFileSync(join(home, ".copilot", "mcp-config.json"), JSON.stringify({ mcpServers: { forkpoint: { command: "node" } } }));
  assert.deepEqual(await calls.mcp[0].provider.provideMcpServerDefinitions(), []);

  // Cursor: its own API, and a global ~/.cursor/mcp.json entry wins.
  ({ vscode, calls } = fakeVscode(root, {}, { lm: false, cursor: true, appName: "Grok Build" }));
  const ctx = context();
  await loadExtension(vscode).activate(ctx);
  assert.equal(calls.cursor[0].name, "forkpoint");
  assert.deepEqual(calls.cursor[0].server.args, [resolve("extension/dist/forkpoint.js"), "serve"]);
  assert.equal(calls.cursor[0].server.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(JSON.parse(readFileSync(join(home, ".forkpoint", "editors.json"), "utf8"))["Grok Build"].via, "cursor");
  ctx.subscriptions.forEach((s) => s.dispose?.());
  assert.deepEqual(calls.cursor.at(-1), { removed: "forkpoint" });

  mkdirSync(join(home, ".cursor"));
  writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { forkpoint: { command: "node" } } }));
  ({ vscode, calls } = fakeVscode(root, {}, { lm: false, cursor: true }));
  await loadExtension(vscode).activate(context());
  assert.equal(calls.cursor.length, 0);
});
