import * as vscode from "vscode";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";
import { startDashboard } from "../../src/dashboard.js";
import { answerDrift, Drift, findDrift } from "../../src/drift.js";
import { addedDependencies, isManifest, MANIFEST_EXCLUDE, MANIFEST_GLOB, parseDependencies } from "../../src/deps.js";
import { renderDecisions } from "../../src/export.js";
import { isUnsafeProjectDir, Mode, MODES, readConfig, recordEditorRegistration, writeConfig } from "../../src/home.js";
import { stats, strength, Strength } from "../../src/insights.js";
import { nextScenario } from "../../src/scenarios.js";
import { registeredGlobally, SERVER_NAME } from "../../src/setup.js";
import { Decision, Store } from "../../src/store.js";
import { VERSION } from "../../src/version.js";

const IGNORED_KEY = "forkpoint.ignoredDependencies";
const WALKTHROUGH_KEY = "forkpoint.walkthroughShown";
export const PROVIDER_ID = "forkpoint.mcp";
const WALKTHROUGH_ID = "maheesh09.forkpoint#forkpoint.welcome";

let store: Store | undefined;
let dashboard: { url: string; server: Server } | undefined;
/** How the MCP server reaches the editor's AI: registered by this extension, already registered globally, or not possible. */
let registration: "vscode" | "cursor" | "global" | "unsupported" = "unsupported";

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  registration = registerMcpServer(context);
  if (registration === "vscode" || registration === "cursor") {
    // Lets `forkpoint doctor` see this registration, which lives in the editor, not in a config file.
    try {
      recordEditorRegistration({ app: vscode.env.appName || registration, via: registration, version: VERSION });
    } catch {
      // A read-only home folder must not stop the extension.
    }
  }

  const tree = new DecisionTree();
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = "forkpoint.openDashboard";
  context.subscriptions.push(status, vscode.window.registerTreeDataProvider("forkpoint.decisions", tree));

  const baseline = new Map<string, string[]>();
  const seenPending = new Set<number>();
  /** Drift already shown in this window, so one change is asked about once. */
  const shownDrift = new Set<string>();
  const timers = new Map<string, NodeJS.Timeout>();
  let journalWatcher: vscode.FileSystemWatcher | undefined;

  const refresh = () => {
    const next = findStore();
    if (next?.dir !== store?.dir) watchJournal(next);
    store = next;
    vscode.commands.executeCommand("setContext", "forkpoint.hasDecisions", !!store?.exists());
    tree.refresh();
    if (!store?.exists()) {
      status.text = "$(git-branch) Forkpoint";
      status.tooltip = "No decisions yet. Ask your AI to build something: it will let you make the design decisions.";
      status.backgroundColor = undefined;
      status.show();
      return;
    }
    const s = stats(store.all(), store.scenarios(), store.checks());
    status.text = s.pending ? `$(git-branch) Forkpoint: decision waiting` : `$(git-branch) Forkpoint ${s.defensibility}%`;
    status.backgroundColor = s.pending ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
    status.tooltip = new vscode.MarkdownString(
      `**Forkpoint**: ${s.readinessLabel} (${readConfig().mode} mode)\n\n` +
        `- ${s.strong} explained with a real tradeoff\n- ${s.weak} with a weak reason\n- ${s.gap} the AI decided\n` +
        `- ${s.due} due for review\n\nClick to open the dashboard.`,
    );
    status.show();
  };

  const announcePending = () => {
    for (const d of store?.pending() ?? []) {
      if (seenPending.has(d.id)) continue;
      seenPending.add(d.id);
      vscode.window
        .showInformationMessage(`🔀 Forkpoint decision #${d.id} is waiting for you: ${d.title}`, "Show chat")
        .then((pick) => pick && vscode.commands.executeCommand("workbench.action.chat.open").then(undefined, () => {}));
    }
  };

  // The journal lives in ~/.forkpoint, outside the workspace, so it is watched by absolute path.
  const watchJournal = (next: Store | undefined) => {
    journalWatcher?.dispose();
    journalWatcher = undefined;
    if (!next) return;
    mkdirSync(next.dir, { recursive: true });
    journalWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(next.dir), "*.json"));
    const onJournal = () => {
      refresh();
      announcePending();
    };
    journalWatcher.onDidChange(onJournal);
    journalWatcher.onDidCreate(onJournal);
  };
  context.subscriptions.push({ dispose: () => journalWatcher?.dispose() });

  // Remember the dependencies that exist now, so only newly added ones are flagged.
  const snapshot = async () => {
    const files = await vscode.workspace.findFiles(MANIFEST_GLOB, MANIFEST_EXCLUDE, 200);
    for (const uri of files) baseline.set(uri.fsPath, readDeps(uri.fsPath));
    // Remember which packages implement each decision now, so a later removal is noticed.
    try {
      if (store) findDrift(store);
    } catch {
      // a hint only
    }
  };

  const onManifestChanged = (uri: vscode.Uri) => {
    if (!isManifest(uri.fsPath)) return;
    clearTimeout(timers.get(uri.fsPath));
    // AI tools and package managers write in bursts; wait until the file settles.
    timers.set(uri.fsPath, setTimeout(() => checkManifest(uri), 1500));
  };

  const checkManifest = async (uri: vscode.Uri) => {
    const current = readDeps(uri.fsPath);
    const before = baseline.get(uri.fsPath) ?? [];
    baseline.set(uri.fsPath, current);
    if (!store || !vscode.workspace.getConfiguration("forkpoint").get<boolean>("watchDependencies", true)) return;
    let drifts: Drift[] = [];
    try {
      drifts = findDrift(store);
    } catch {
      // a hint only
    }
    const fresh = drifts.filter((x) => !shownDrift.has(JSON.stringify([x.decisionId, x.added, x.removed])));
    for (const x of fresh.slice(0, 2)) {
      shownDrift.add(JSON.stringify([x.decisionId, x.added, x.removed]));
      void askAboutDrift(x);
    }
    const drifting = new Set(drifts.flatMap((x) => x.added.map((a) => a.name)));
    const ignored = new Set(context.workspaceState.get<string[]>(IGNORED_KEY, []));
    const added = addedDependencies(before, current).filter(
      (n) => !ignored.has(n.toLowerCase()) && !drifting.has(n.toLowerCase()) && !store!.covers(n),
    );
    if (!added.length) return;
    const file = vscode.workspace.asRelativePath(uri);
    const list = added.slice(0, 3).map((n) => `"${n}"`).join(", ") + (added.length > 3 ? ` and ${added.length - 3} more` : "");
    const pick = await vscode.window.showWarningMessage(
      `Forkpoint: ${list} was added to ${file} without a design decision. Why this one?`,
      "Record why",
      "Ask AI to raise a decision",
      "Ignore",
    );
    if (pick === "Record why") await recordDecision(added[0], added.slice(1));
    else if (pick === "Ask AI to raise a decision") await askAi(added);
    else if (pick === "Ignore") {
      await context.workspaceState.update(IGNORED_KEY, [...ignored, ...added.map((n) => n.toLowerCase())]);
    }
  };

  const watcher = vscode.workspace.createFileSystemWatcher(MANIFEST_GLOB);
  watcher.onDidChange(onManifestChanged);
  watcher.onDidCreate(onManifestChanged);
  context.subscriptions.push(watcher);

  context.subscriptions.push(
    vscode.commands.registerCommand("forkpoint.openDashboard", (hash?: string) => openDashboard(typeof hash === "string" ? hash : "")),
    vscode.commands.registerCommand("forkpoint.refresh", refresh),
    vscode.commands.registerCommand("forkpoint.recordDecision", () => recordDecision()),
    vscode.commands.registerCommand("forkpoint.nextScenario", nextScenarioCommand),
    vscode.commands.registerCommand("forkpoint.openDecision", (id: number) => openDashboard(`decisions/${id}`)),
    vscode.commands.registerCommand("forkpoint.setMode", setMode),
    vscode.commands.registerCommand("forkpoint.exportDecisions", exportDecisions),
    vscode.commands.registerCommand("forkpoint.checkConnection", checkConnection),
    vscode.commands.registerCommand("forkpoint.sampleDecision", sampleDecision),
    vscode.commands.registerCommand("forkpoint.showWalkthrough", () =>
      vscode.commands.executeCommand("workbench.action.openWalkthrough", WALKTHROUGH_ID, false),
    ),
    vscode.workspace.onDidChangeWorkspaceFolders(refresh),
  );

  refresh();
  for (const d of store?.pending() ?? []) seenPending.add(d.id);
  await snapshot();

  if (!context.globalState.get<boolean>(WALKTHROUGH_KEY)) {
    await context.globalState.update(WALKTHROUGH_KEY, true);
    vscode.commands.executeCommand("workbench.action.openWalkthrough", WALKTHROUGH_ID, false).then(undefined, () => {});
  }
}

export function deactivate(): void {
  dashboard?.server.close();
  dashboard = undefined;
}

/**
 * Make the MCP server available to the editor's AI with no CLI and no Node install: the bundled
 * server runs on the editor's own runtime (process.execPath with ELECTRON_RUN_AS_NODE=1).
 * - Cursor: vscode.cursor.mcp.registerServer (Cursor's extension API).
 * - VS Code 1.101+: vscode.lm.registerMcpServerDefinitionProvider.
 * Skipped when `forkpoint setup` already registered the server globally, so it is never listed twice.
 */
export function registerMcpServer(context: vscode.ExtensionContext): typeof registration {
  const enabled = () => vscode.workspace.getConfiguration("forkpoint").get<boolean>("registerMcpServer", true);
  const server = context.asAbsolutePath(join("dist", "forkpoint.js"));
  const env = { ELECTRON_RUN_AS_NODE: "1" };
  const cursorMcp = (vscode as any).cursor?.mcp;

  if (typeof cursorMcp?.registerServer === "function") {
    if (!enabled() || registeredGlobally("cursor")) return "global";
    try {
      cursorMcp.registerServer({ name: SERVER_NAME, server: { command: process.execPath, args: [server, "serve"], env } });
      context.subscriptions.push({ dispose: () => cursorMcp.unregisterServer?.(SERVER_NAME) });
      return "cursor";
    } catch (err) {
      console.error("Forkpoint: Cursor MCP registration failed", err);
      return "unsupported";
    }
  }

  if (typeof vscode.lm?.registerMcpServerDefinitionProvider === "function") {
    const changed = new vscode.EventEmitter<void>();
    context.subscriptions.push(
      changed,
      vscode.lm.registerMcpServerDefinitionProvider(PROVIDER_ID, {
        onDidChangeMcpServerDefinitions: changed.event,
        provideMcpServerDefinitions: () => {
          if (!enabled() || registeredGlobally("vscode")) return [];
          const def = new vscode.McpStdioServerDefinition("Forkpoint", process.execPath, [server, "serve"], env, VERSION);
          // Started in the project folder, the server finds the project with no extra round trip.
          const folder = vscode.workspace.workspaceFolders?.[0];
          if (folder) def.cwd = folder.uri;
          return [def];
        },
      }),
      vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration("forkpoint.registerMcpServer") && changed.fire()),
      vscode.workspace.onDidChangeWorkspaceFolders(() => changed.fire()),
    );
    return registeredGlobally("vscode") ? "global" : "vscode";
  }
  return "unsupported";
}

function findStore(): Store | undefined {
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    if (!isUnsafeProjectDir(folder.uri.fsPath)) return new Store(folder.uri.fsPath);
  }
  return undefined;
}

function readDeps(file: string): string[] {
  try {
    return parseDependencies(file, readFileSync(file, "utf8"));
  } catch {
    return [];
  }
}

/** Record a decision from the editor: three short questions, answered in the user's own words. */
async function recordDecision(dependency?: string, related: string[] = []): Promise<void> {
  if (!store) return void vscode.window.showWarningMessage("Open a project folder first.");
  const subject = dependency ?? (await ask('What did you decide? (e.g. "Use Redis for sessions")', ""));
  if (!subject) return;
  const purpose = await ask(
    dependency ? `What is ${dependency} for in this project?` : "What problem does this solve? (one line of context)",
    "",
    "1/3",
  );
  if (purpose === undefined) return;
  const alternatives = await ask("What else could you have used? (comma separated, optional)", "", "2/3");
  if (alternatives === undefined) return;
  const reason = await ask(`Why ${dependency ?? "this"} over the alternatives? Your own words.`, "", "3/3");
  if (!reason) return;

  const others = alternatives
    .split(",")
    .map((a) => a.trim())
    .filter(Boolean);
  const chosen = dependency ?? subject;
  const decision = store.open({
    title: dependency ? `Use ${dependency}${purpose ? ` for ${purpose}` : ""}` : subject,
    category: dependency ? "library" : "other",
    context: purpose || subject,
    options: [chosen, ...others].map((name) => ({ name })),
    keywords: [chosen, ...related],
    source: "editor",
  });
  store.resolve(decision.id, { chosen, reason, skipped: false });
  vscode.window.showInformationMessage(`Forkpoint: decision #${decision.id} recorded.`, "Open dashboard").then((pick) => {
    if (pick) openDashboard(`decisions/${decision.id}`);
  });
}

/** The code moved away from a decision: ask once whether it was on purpose, and record the answer. */
async function askAboutDrift(x: Drift): Promise<void> {
  const what = [
    x.added.length ? `${x.added.map((a) => `"${a.name}"`).join(", ")} added` : "",
    x.removed.length ? `${x.removed.map((n) => `"${n}"`).join(", ")} removed` : "",
  ].filter(Boolean).join(", ");
  const pick = await vscode.window.showWarningMessage(
    `Forkpoint: decision #${x.decisionId} says ${x.chosen}, but ${what}. Was this on purpose?`,
    "Yes, I changed my mind",
    `No, keep ${x.chosen}`,
  );
  if (!pick || !store) return;
  if (pick.startsWith("No")) {
    answerDrift(store, x.decisionId, { intentional: false });
    vscode.window.showInformationMessage(`Forkpoint: kept #${x.decisionId}. Undo the change so the code matches ${x.chosen} again.`);
    return;
  }
  const now = await ask(`What does the project use now instead of ${x.chosen}?`, x.now ?? "", "1/2");
  if (!now) return;
  const reason = await ask(`Why ${now} over ${x.chosen}? Your own words.`, "", "2/2");
  if (reason === undefined) return;
  const r = answerDrift(store, x.decisionId, { intentional: true, now, reason, source: "editor" });
  if ("next" in r) {
    vscode.window.showInformationMessage(`Forkpoint: #${r.next.id} (${now}) replaces #${x.decisionId}.`, "Open dashboard").then((p) => {
      if (p) openDashboard(`decisions/${r.next.id}`);
    });
  }
}

function ask(prompt: string, value: string, step?: string): Thenable<string | undefined> {
  return vscode.window.showInputBox({ title: step ? `Forkpoint ${step}` : "Forkpoint", prompt, value, ignoreFocusOut: true });
}

async function askAi(dependencies: string[]): Promise<void> {
  const query =
    `Forkpoint: ${dependencies.join(", ")} ${dependencies.length > 1 ? "were" : "was"} added without a design decision. ` +
    `Raise it with forkpoint_decide (raise, with the real alternatives and the package names in keywords) so I can choose.`;
  try {
    await vscode.commands.executeCommand("workbench.action.chat.open", { query });
  } catch {
    await vscode.env.clipboard.writeText(query);
    vscode.window.showInformationMessage("Forkpoint: prompt copied. Paste it into your AI chat.");
  }
}

async function openDashboard(hash = ""): Promise<void> {
  if (!dashboard) {
    const port = vscode.workspace.getConfiguration("forkpoint").get<number>("dashboardPort", 4777);
    dashboard = await startDashboard({ port, project: store?.exists() ? store.project.id : undefined });
  }
  const project = store?.exists() ? `?project=${encodeURIComponent(store.project.id)}` : "";
  const url = vscode.Uri.parse(`${dashboard.url}/${project}${hash ? "#" + hash : ""}`);
  const inEditor = vscode.workspace.getConfiguration("forkpoint").get<boolean>("dashboardInEditor", true);
  if (inEditor) {
    try {
      await vscode.commands.executeCommand("simpleBrowser.show", url.toString());
      return;
    } catch {
      // Simple Browser is not available in every editor; fall back to the system browser.
    }
  }
  await vscode.env.openExternal(url);
}

async function nextScenarioCommand(): Promise<void> {
  if (!store) return void vscode.window.showWarningMessage("Open a project folder first.");
  const next = nextScenario(store);
  if (!next) return void vscode.window.showInformationMessage("Forkpoint: make a decision first. Scenarios are built from your decisions.");
  if ("lockedUntil" in next) {
    return void vscode.window.showInformationMessage(`Forkpoint: the next scenario unlocks ${new Date(next.lockedUntil).toLocaleString()}.`);
  }
  await openDashboard(`scenarios/${next.id}`);
}

const MODE_INFO: Record<Mode, string> = {
  adaptive: "Asks only about topics you are still learning (default)",
  learn: "Asks every important decision, with a check after each feature",
  quick: "Asks only major decisions, no checks",
};

async function setMode(): Promise<void> {
  const current = readConfig().mode;
  const pick = await vscode.window.showQuickPick(
    MODES.map((m) => ({ label: m, description: m === current ? "current" : undefined, detail: MODE_INFO[m] })),
    { title: "Forkpoint mode", placeHolder: "You can also say it in chat, e.g. \"forkpoint quick mode\"" },
  );
  if (!pick) return;
  writeConfig({ mode: pick.label as Mode });
  vscode.window.showInformationMessage(`Forkpoint: ${pick.label} mode.`);
}

async function exportDecisions(): Promise<void> {
  if (!store?.exists()) return void vscode.window.showInformationMessage("Forkpoint: no decisions to export yet.");
  const file = join(store.root, "DECISIONS.md");
  writeFileSync(file, renderDecisions(store));
  await vscode.window.showTextDocument(vscode.Uri.file(file));
}

async function checkConnection(): Promise<void> {
  const message = {
    vscode: "Forkpoint is connected: this extension registered the MCP server for VS Code's AI chat. No CLI or Node.js install needed.",
    cursor: "Forkpoint is connected: this extension registered the MCP server in Cursor. No CLI or Node.js install needed.",
    global: "Forkpoint is connected through `forkpoint setup` (registered globally), so the extension does not register it again.",
    unsupported:
      "This editor cannot register MCP servers from an extension (VS Code 1.101 or newer is needed). Run `npx forkpoint-mcp setup` in a terminal instead.",
  }[registration];
  const pick = await vscode.window.showInformationMessage(message, ...(registration === "vscode" ? ["Show MCP servers"] : []));
  if (pick) vscode.commands.executeCommand("workbench.mcp.listServer").then(undefined, () => {});
}

/** The walkthrough's last step: what a decision feels like, without saving anything. */
async function sampleDecision(): Promise<void> {
  const options = [
    { label: "A. Polling", detail: "simplest, wasteful at scale" },
    { label: "B. WebSockets", detail: "real-time, more to manage" },
    { label: "C. SSE", detail: "real-time one-way, simple" },
  ];
  const pick = await vscode.window.showQuickPick(options, { title: "🔀 Live updates for the todo list?", placeHolder: "In chat you just reply with a letter" });
  if (!pick) return;
  const why = await ask(`Why ${pick.label.slice(3)}? Optional, one line. A reason that names a tradeoff counts most.`, "");
  const next = await vscode.window.showInformationMessage(
    `That's a Forkpoint decision: ${pick.label.slice(3)}${why ? ` because ${why}` : ""}. Your AI builds it and links the code to your choice. This sample was not saved.`,
    "Try it in chat",
  );
  if (next) {
    const query = "Plan a small todo app with live updates. Use Forkpoint so I make the design decisions.";
    await vscode.commands.executeCommand("workbench.action.chat.open", { query }).then(undefined, () => vscode.env.clipboard.writeText(query));
  }
}

const ICONS: Record<Strength, [string, string]> = {
  strong: ["pass", "testing.iconPassed"],
  weak: ["warning", "list.warningForeground"],
  gap: ["error", "list.errorForeground"],
  auto: ["sparkle", "notificationsInfoIcon.foreground"],
  pending: ["clock", "notificationsInfoIcon.foreground"],
};

const LABELS: Record<Strength, string> = {
  strong: "You explained a real tradeoff",
  weak: "Weak reason: add more detail in the dashboard",
  gap: "Skipped: the AI decided",
  auto: "Decided by the AI: you know this topic well",
  pending: "Waiting for your answer in the AI chat",
};

class DecisionTree implements vscode.TreeDataProvider<Decision> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;

  refresh(): void {
    this.changed.fire();
  }

  getChildren(): Decision[] {
    return store ? [...store.all()].reverse() : [];
  }

  getTreeItem(d: Decision): vscode.TreeItem {
    const s = strength(d);
    const item = new vscode.TreeItem(`#${d.id} ${d.title}`);
    item.description = d.status === "decided" ? d.chosen : d.status === "skipped" ? "skipped" : "waiting";
    item.tooltip = new vscode.MarkdownString(`**${d.title}**\n\n${LABELS[s]}${d.reason ? `\n\n> ${d.reason}` : ""}\n\n_${d.category}_`);
    item.iconPath = new vscode.ThemeIcon(ICONS[s][0], new vscode.ThemeColor(ICONS[s][1]));
    item.command = { command: "forkpoint.openDecision", title: "Open decision", arguments: [d.id] };
    return item;
  }
}
