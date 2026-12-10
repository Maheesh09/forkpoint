import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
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
function fakeVscode(root, answers) {
  const calls = { warnings: [], infos: [], commands: [], watchers: [] };
  const inputs = [...answers.inputs];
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
    EventEmitter: class { constructor() { const e = emitter(); this.event = e.event; this.fire = e.fire; } },
    Uri: { file: (p) => ({ fsPath: p, toString: () => p }), parse: (s) => ({ toString: () => s }) },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: root } }],
      findFiles: async () => [{ fsPath: join(root, "package.json") }],
      getConfiguration: () => ({ get: (_k, d) => d }),
      asRelativePath: (u) => u.fsPath.slice(root.length + 1),
      createFileSystemWatcher: (glob) => {
        const w = { glob, change: [], create: [], onDidChange: (fn) => w.change.push(fn), onDidCreate: (fn) => w.create.push(fn), dispose() {} };
        calls.watchers.push(w);
        return w;
      },
    },
    window: {
      createStatusBarItem: () => ({ show() {}, dispose() {} }),
      registerTreeDataProvider: (_id, tree) => { calls.tree = tree; return { dispose() {} }; },
      showWarningMessage: async (msg, ...items) => { calls.warnings.push(msg); return answers.warningPick; },
      showInformationMessage: async (msg) => { calls.infos.push(msg); return undefined; },
      showInputBox: async () => inputs.shift(),
      createTerminal: () => ({ show() {}, sendText() {} }),
    },
    commands: {
      executeCommand: async (...args) => { calls.commands.push(args); },
      registerCommand: () => ({ dispose() {} }),
    },
    env: { clipboard: { writeText: async () => {} }, openExternal: async () => true },
  };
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

test("extension flags a new dependency and records the user's reason", async () => {
  if (!existsSync("extension/dist/extension.js")) return; // built by `npm run build` in extension/
  const root = mkdtempSync(join(tmpdir(), "forkpoint-ext-"));
  spawnSync("node", [resolve("dist/cli.js"), "init", "--root", root, "--tools", "claude"]);
  const pkg = join(root, "package.json");
  writeFileSync(pkg, JSON.stringify({ dependencies: { express: "^5" } }));

  const { vscode, calls } = fakeVscode(root, {
    warningPick: "Record why",
    inputs: ["session storage", "postgres table, memcached", "Sessions are read on every request, so they need an in-memory store"],
  });
  const ext = loadExtension(vscode);
  await ext.activate({ subscriptions: [], workspaceState: { get: (_k, d) => d, update: async () => {} } });

  // The AI adds ioredis; express was already there and must not be flagged.
  writeFileSync(pkg, JSON.stringify({ dependencies: { express: "^5", ioredis: "^5" } }));
  const manifestWatcher = calls.watchers.find((w) => w.glob.includes("package.json"));
  manifestWatcher.change.forEach((fn) => fn({ fsPath: pkg }));
  await new Promise((r) => setTimeout(r, 1800));

  assert.equal(calls.warnings.length, 1);
  assert.match(calls.warnings[0], /"ioredis"/);
  assert.doesNotMatch(calls.warnings[0], /express/);

  const store = new Store(root);
  const [d] = store.all();
  assert.equal(d.chosen, "ioredis");
  assert.equal(d.source, "editor");
  assert.match(d.reason, /in-memory store/);
  assert.deepEqual(d.options.map((o) => o.name), ["ioredis", "postgres table", "memcached"]);
  assert.ok(store.covers("ioredis"));
  assert.equal(calls.tree.getChildren().length, 1);
  ext.deactivate();
});
