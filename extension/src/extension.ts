import * as vscode from "vscode";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";
import { startDashboard } from "../../src/dashboard.js";
import { addedDependencies, isManifest, MANIFEST_EXCLUDE, MANIFEST_GLOB, parseDependencies } from "../../src/deps.js";
import { stats, strength, Strength } from "../../src/insights.js";
import { nextScenario } from "../../src/scenarios.js";
import { Decision, FORKPOINT_DIR, Store } from "../../src/store.js";

const IGNORED_KEY = "forkpoint.ignoredDependencies";

let store: Store | undefined;
let dashboard: { url: string; server: Server } | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const tree = new DecisionTree();
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = "forkpoint.openDashboard";
  context.subscriptions.push(status, vscode.window.registerTreeDataProvider("forkpoint.decisions", tree));

  const baseline = new Map<string, string[]>();
  const seenPending = new Set<number>();
  const timers = new Map<string, NodeJS.Timeout>();

  const refresh = () => {
    store = findStore();
    vscode.commands.executeCommand("setContext", "forkpoint.initialized", !!store);
    tree.refresh();
    if (!store) {
      status.text = "$(git-branch) Forkpoint: set up";
      status.tooltip = "Run Forkpoint: Set Up in This Workspace";
      status.command = "forkpoint.init";
      status.show();
      return;
    }
    const s = stats(store.all(), store.scenarios());
    status.command = "forkpoint.openDashboard";
    status.text = s.pending ? `$(git-branch) Forkpoint: decision waiting` : `$(git-branch) Forkpoint ${s.total ? s.defensibility + "%" : ""}`.trim();
    status.backgroundColor = s.pending ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
    status.tooltip = new vscode.MarkdownString(
      `**Forkpoint** — can you defend this project?\n\n` +
        `- ${s.strong} you can defend\n- ${s.weak} with a weak reason\n- ${s.gap} the AI decided\n- ${s.scenarios.answered} scenarios worked through\n\nClick to open the dashboard.`,
    );
    status.show();
  };

  const announcePending = () => {
    if (!store) return;
    for (const d of store.pending()) {
      if (seenPending.has(d.id)) continue;
      seenPending.add(d.id);
      vscode.window
        .showInformationMessage(`🔀 Forkpoint decision #${d.id} is waiting for you: ${d.title}`, "Show chat")
        .then((pick) => pick && vscode.commands.executeCommand("workbench.action.chat.open").then(undefined, () => {}));
    }
  };

  // Remember the dependencies that exist now, so only newly added ones are flagged.
  const snapshot = async () => {
    const files = await vscode.workspace.findFiles(MANIFEST_GLOB, MANIFEST_EXCLUDE, 200);
    for (const uri of files) baseline.set(uri.fsPath, readDeps(uri.fsPath));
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
    const ignored = new Set(context.workspaceState.get<string[]>(IGNORED_KEY, []));
    const added = addedDependencies(before, current).filter((n) => !ignored.has(n.toLowerCase()) && !store!.covers(n));
    if (!added.length) return;
    const file = vscode.workspace.asRelativePath(uri);
    const list = added.slice(0, 3).map((n) => `"${n}"`).join(", ") + (added.length > 3 ? ` and ${added.length - 3} more` : "");
    const pick = await vscode.window.showWarningMessage(
      `Forkpoint: ${list} was added to ${file} without a design decision. Why this one?`,
      "Record why",
      "Ask AI to open a decision",
      "Ignore",
    );
    if (pick === "Record why") await recordDecision(added[0], added.slice(1));
    else if (pick === "Ask AI to open a decision") await askAi(added);
    else if (pick === "Ignore") {
      await context.workspaceState.update(IGNORED_KEY, [...ignored, ...added.map((n) => n.toLowerCase())]);
    }
  };

  const watcher = vscode.workspace.createFileSystemWatcher(MANIFEST_GLOB);
  watcher.onDidChange(onManifestChanged);
  watcher.onDidCreate(onManifestChanged);
  const journal = vscode.workspace.createFileSystemWatcher(`**/${FORKPOINT_DIR}/{decisions,config}.json`);
  const onJournal = () => {
    refresh();
    announcePending();
  };
  journal.onDidChange(onJournal);
  journal.onDidCreate(onJournal);
  context.subscriptions.push(watcher, journal);

  context.subscriptions.push(
    vscode.commands.registerCommand("forkpoint.openDashboard", (hash?: string) => openDashboard(typeof hash === "string" ? hash : "")),
    vscode.commands.registerCommand("forkpoint.refresh", refresh),
    vscode.commands.registerCommand("forkpoint.recordDecision", () => recordDecision()),
    vscode.commands.registerCommand("forkpoint.nextScenario", nextScenarioCommand),
    vscode.commands.registerCommand("forkpoint.openDecision", openDecision),
    vscode.commands.registerCommand("forkpoint.init", initWorkspace),
  );

  refresh();
  for (const d of store?.pending() ?? []) seenPending.add(d.id);
  await snapshot();
}

export function deactivate(): void {
  dashboard?.server.close();
  dashboard = undefined;
}

function findStore(): Store | undefined {
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const s = new Store(folder.uri.fsPath);
    if (s.isInitialized()) return s;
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
  if (!store) return void vscode.window.showWarningMessage("Forkpoint is not set up in this workspace.");
  const subject = dependency ?? (await ask("What did you decide? (e.g. \"Use Redis for sessions\")", ""));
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
    options: [chosen, ...others].map((name) => ({ name, pros: [], cons: [] })),
    keywords: [chosen, ...related],
    source: "editor",
  });
  store.resolve(decision.id, { chosen, reason, skipped: false });
  vscode.window.showInformationMessage(`Forkpoint: decision #${decision.id} recorded.`, "Open dashboard").then((pick) => {
    if (pick) openDashboard(`decisions/${decision.id}`);
  });
}

function ask(prompt: string, value: string, step?: string): Thenable<string | undefined> {
  return vscode.window.showInputBox({ title: step ? `Forkpoint ${step}` : "Forkpoint", prompt, value, ignoreFocusOut: true });
}

async function askAi(dependencies: string[]): Promise<void> {
  const query =
    `Forkpoint: ${dependencies.join(", ")} ${dependencies.length > 1 ? "were" : "was"} added without a design decision. ` +
    `Call open_decision for it with the real alternatives (put the package names in keywords) so I can record why.`;
  try {
    await vscode.commands.executeCommand("workbench.action.chat.open", { query });
  } catch {
    await vscode.env.clipboard.writeText(query);
    vscode.window.showInformationMessage("Forkpoint: prompt copied. Paste it into your AI chat.");
  }
}

async function openDashboard(hash = ""): Promise<void> {
  if (!store) return void vscode.window.showWarningMessage("Forkpoint is not set up in this workspace.");
  if (!dashboard) {
    const port = vscode.workspace.getConfiguration("forkpoint").get<number>("dashboardPort", 4777);
    dashboard = await startDashboard(store, port);
  }
  const url = vscode.Uri.parse(`${dashboard.url}/${hash ? "#" + hash : ""}`);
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
  if (!store) return void vscode.window.showWarningMessage("Forkpoint is not set up in this workspace.");
  const next = nextScenario(store);
  if (!next) return void vscode.window.showInformationMessage("Forkpoint: make a decision first. Scenarios are built from your decisions.");
  if ("lockedUntil" in next) {
    return void vscode.window.showInformationMessage(`Forkpoint: the next scenario unlocks ${new Date(next.lockedUntil).toLocaleString()}.`);
  }
  await openDashboard(`scenarios/${next.id}`);
}

async function openDecision(id: number): Promise<void> {
  if (!store) return;
  const d = store.get(id);
  if (!d) return;
  const adr = join(store.root, store.config().adrDir, `${String(d.id).padStart(4, "0")}-${d.slug}.md`);
  if (d.status === "decided" && existsSync(adr)) {
    await vscode.commands.executeCommand("markdown.showPreview", vscode.Uri.file(adr));
  } else {
    await openDashboard(`decisions/${d.id}`);
  }
}

async function initWorkspace(): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) return void vscode.window.showWarningMessage("Open a folder first.");
  const terminal = vscode.window.createTerminal({ name: "Forkpoint", cwd: folder.uri.fsPath });
  terminal.show();
  terminal.sendText("forkpoint init");
  vscode.window.showInformationMessage(
    "Forkpoint: running `forkpoint init`. If the command is not found, install the CLI first (see the README).",
  );
}

const ICONS: Record<Strength, [string, string]> = {
  strong: ["pass", "testing.iconPassed"],
  weak: ["warning", "list.warningForeground"],
  gap: ["error", "list.errorForeground"],
  pending: ["clock", "notificationsInfoIcon.foreground"],
};

const LABELS: Record<Strength, string> = {
  strong: "You can defend this",
  weak: "Weak reason: add more detail",
  gap: "Skipped: the AI decided",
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
    item.tooltip = new vscode.MarkdownString(
      `**${d.title}**\n\n${LABELS[s]}${d.reason ? `\n\n> ${d.reason}` : ""}\n\n_${d.category}_`,
    );
    item.iconPath = new vscode.ThemeIcon(ICONS[s][0], new vscode.ThemeColor(ICONS[s][1]));
    item.command = { command: "forkpoint.openDecision", title: "Open decision", arguments: [d.id] };
    return item;
  }
}
