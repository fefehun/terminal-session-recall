/**
 * Runs inside the isolated VS Code extension host. Phase 1 → VS Code quits → phase 2 (restart).
 * Uses only the fake claude (its JSON log is the observable side effect).
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { spawn } from "node:child_process";
import * as vscode from "vscode";
import type { SessionMapping } from "../../../src/types";
import type { GroupModel, TreeItemModel } from "../../../src/session-tree-model";

interface Api {
  getMappings(): readonly SessionMapping[];
  getSessionTree(): Promise<readonly GroupModel[]>;
  reorderLive(moved: readonly string[], target: string | undefined): Promise<void>;
  getLiveOrder(): { manual: boolean; ids: readonly string[] };
  getLastConfigDir(key: string): string | undefined;
}
interface FakeRecord { argv: string[]; cwd: string; pid: number; configDir?: string | null; tsrEnv?: Record<string, string> }
interface State {
  newSessionId?: string; closedSessionId?: string; exitedSessionId?: string; manualCreatedAt?: number; alterPresetId?: string;
  envPresetId?: string;
}

const env = (k: string): string => {
  const v = process.env[k];
  if (!v) throw new Error(`missing env ${k}`);
  return v;
};
const PHASE = env("TSR_PHASE");
const LOG = env("TSR_LOG");
const STATE = env("TSR_STATE");
const WORKSPACE = env("TSR_WORKSPACE");
const API_DIR = env("TSR_API_DIR");
const FAKE = env("TSR_FAKE_CLAUDE");
const PRESET_ID = env("TSR_PRESET_ID");
const ADOPT_ID = env("TSR_ADOPT_ID");
const REACT_DIR = env("TSR_REACT_DIR");
const OUTSIDE_DIR = env("TSR_OUTSIDE_DIR");
const NAMED = JSON.parse(env("TSR_NAMED")) as Record<string, string>;
const DISTRACTOR_ID = env("TSR_DISTRACTOR_ID");
const OUTSIDE_ID = env("TSR_OUTSIDE_ID");
const ALTER_ID = env("TSR_ALTER_ID");
const NOHIST_ID = env("TSR_NOHIST_ID");
const OTHER_DIR = env("TSR_OTHER_DIR");
const OTHER_ID = env("TSR_OTHER_ID");
const ELSEWHERE_ID = env("TSR_ELSEWHERE_ID");
const OTHER_NAMED_ID = env("TSR_OTHER_NAMED_ID");
const NOT_STARTABLE = JSON.parse(env("TSR_NOT_STARTABLE")) as string[];
const CONT_DIR = env("TSR_CONT_DIR");
const CONT_ID = env("TSR_CONT_ID");
const UI_ID = env("TSR_UI_ID");
const UI2_ID = env("TSR_UI2_ID");

const readLog = (): FakeRecord[] =>
  fs.existsSync(LOG)
    ? fs.readFileSync(LOG, "utf-8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as FakeRecord)
    : [];
const resumes = (id: string): FakeRecord[] => readLog().filter((r) => r.argv[0] === "--resume" && r.argv[1] === id);
const loadState = (): State => (fs.existsSync(STATE) ? (JSON.parse(fs.readFileSync(STATE, "utf-8")) as State) : {});
const saveState = (s: State): void => fs.writeFileSync(STATE, JSON.stringify({ ...loadState(), ...s }));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(what: string, fn: () => T | undefined | false, timeoutMs = 20_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error(`timeout waiting for: ${what}`);
    await sleep(200);
  }
}

let api: Api;
const mapping = (id: string): SessionMapping | undefined => api.getMappings().find((m) => m.sessionId === id);
let lastTree: readonly GroupModel[] = [];
const liveLabels = async (): Promise<string[]> => {
  await refreshTree();
  return (lastTree.find((g) => g.id === "live")?.items ?? []).filter((i) => i.kind === "live").map((i) => i.label);
};
/** window.terminals names, filtered to `labels`, in window.terminals order */
const terminalOrderOf = (labels: readonly string[]): string[] =>
  vscode.window.terminals.map((t) => t.name).filter((n) => labels.includes(n));
/** Custom order set by "dragging" in phase 1 — deliberately different from the opening order */
const ORDER_SET = ["Renamed session", "manual claude", "API preset"];
const refreshTree = async (): Promise<void> => { lastTree = await api.getSessionTree(); };
const treeItem = (group: string, pred: (i: TreeItemModel) => boolean): TreeItemModel | undefined =>
  lastTree.find((g) => g.id === group)?.items.find(pred);
/** Items under "All projects" (all project folders), once the background scan has finished */
async function allProjectItems(): Promise<TreeItemModel[]> {
  const end = Date.now() + 20_000;
  for (;;) {
    await refreshTree();
    const all = lastTree.find((g) => g.id === "all");
    if (all && !all.description) return (all.projects ?? []).flatMap((p) => [...p.items]);
    if (Date.now() > end) throw new Error("timeout waiting for the All projects scan");
    await sleep(300);
  }
}
/** Every session id shown anywhere in the tree */
const allShownIds = (): string[] => lastTree.flatMap((g) => [
  ...g.items.flatMap((i) => [i.mapping?.sessionId, i.discovered?.sessionId, i.session?.sessionId]),
  ...(g.projects ?? []).flatMap((p) => p.items.map((i) => i.session?.sessionId)),
]).filter((x): x is string => !!x);

async function waitForTreeItem(what: string, group: string, pred: (i: TreeItemModel) => boolean): Promise<TreeItemModel> {
  const end = Date.now() + 20_000;
  for (;;) {
    await refreshTree();
    const it = treeItem(group, pred);
    if (it) return it;
    if (Date.now() > end) throw new Error(`timeout waiting for tree item: ${what} (groups: ${JSON.stringify(lastTree.map((g) => [g.id, g.items.map((i) => i.label)]))})`);
    await sleep(300);
  }
}

type Test = { name: string; fn: () => Promise<void> };
const tests: Test[] = [];
const test = (name: string, fn: () => Promise<void>): void => { tests.push({ name, fn }); };

test("extension activates and exposes its API", async () => {
  const ext = vscode.extensions.getExtension<Api>("fefehun.terminal-session-recall");
  assert.ok(ext, "extension not found");
  api = await ext.activate();
  assert.equal(typeof api.getMappings, "function");
  console.log(`    [diag] mappings at activation: ${JSON.stringify(api.getMappings().map((m) =>
    ({ t: m.terminalName, s: m.status, pid: m.pid ?? null })))}`);
});

if (PHASE === "1") {
  test("(setup) a manually started claude terminal, adopted only much later", async () => {
    saveState({ manualCreatedAt: Date.now() });
    const term = vscode.window.createTerminal({ name: "manual claude", cwd: WORKSPACE });
    term.sendText(`${FAKE} --resume ${ADOPT_ID}`);
    await waitFor("manual claude running", () => resumes(ADOPT_ID)[0]);
  });

  test("autoLaunch preset starts at startup with its args and cwd", async () => {
    const rec = await waitFor("preset resume", () => resumes(PRESET_ID)[0]);
    assert.deepEqual(rec.argv, ["--resume", PRESET_ID, "--model", "sonnet"]);
    assert.equal(rec.cwd, API_DIR);
    const m = await waitFor("preset mapping", () => mapping(PRESET_ID));
    assert.equal(m.status, "active");
    assert.equal(m.terminalName, "API preset");
    assert.equal(m.launch?.presetLabel, "API preset");
    assert.ok(vscode.window.terminals.some((t) => t.name === "API preset"));
  });

  test("launchPreset by label focuses the running preset instead of duplicating", async () => {
    await vscode.commands.executeCommand("claudeResurrect.launchPreset", "API preset");
    await sleep(1500);
    assert.equal(resumes(PRESET_ID).length, 1);
  });

  test("New Session: tracked mapping, fake claude started with --session-id, pid recorded", async () => {
    const before = new Set(api.getMappings().map((m) => m.sessionId));
    await vscode.commands.executeCommand("claudeResurrect.newSession");
    const m = await waitFor("new mapping with pid", () =>
      api.getMappings().find((x) => !before.has(x.sessionId) && x.pid !== undefined));
    const rec = await waitFor("fake claude --session-id", () =>
      readLog().find((r) => r.argv[0] === "--session-id" && r.argv[1] === m.sessionId));
    assert.equal(rec.cwd, WORKSPACE);
    assert.equal(m.status, "active");
    saveState({ newSessionId: m.sessionId });
  });

  test("renaming the terminal is synced to the store", async () => {
    const id = loadState().newSessionId!;
    const term = vscode.window.terminals.find((t) => t.name === mapping(id)!.terminalName)!;
    term.show();
    await sleep(300);
    await vscode.commands.executeCommand("workbench.action.terminal.renameWithArg", { name: "Renamed session" });
    await waitFor("rename synced", () => mapping(id)?.terminalName === "Renamed session", 10_000);
  });

  test("closing a terminal marks its session inactive", async () => {
    const before = new Set(api.getMappings().map((m) => m.sessionId));
    await vscode.commands.executeCommand("claudeResurrect.newSession");
    const m = await waitFor("second mapping", () =>
      api.getMappings().find((x) => !before.has(x.sessionId) && x.pid !== undefined));
    await waitFor("claude started", () => readLog().some((r) => r.argv[1] === m.sessionId));
    vscode.window.terminals.find((t) => t.name === m.terminalName)!.dispose();
    await waitFor("inactive", () => mapping(m.sessionId)?.status === "inactive");
    saveState({ closedSessionId: m.sessionId });
  });

  test("claude exiting inside an open terminal marks the session completed (shell integration)", async () => {
    const before = new Set(api.getMappings().map((m) => m.sessionId));
    await vscode.commands.executeCommand("claudeResurrect.launchPreset", "Quick exit");
    const m = await waitFor("quick-exit mapping", () => api.getMappings().find((x) => !before.has(x.sessionId)));
    await waitFor("fake claude ran", () => readLog().some((r) => r.argv[1] === m.sessionId && r.argv.includes("--fake-exit")));
    await waitFor("completed", () => mapping(m.sessionId)?.status === "completed", 20_000);
    assert.ok(vscode.window.terminals.some((t) => t.name === "Quick exit"), "terminal stays open");
    saveState({ exitedSessionId: m.sessionId });
  });

  test("sidebar: view opens; Live shows the preset session, Presets marks it running", async () => {
    await vscode.commands.executeCommand("workbench.view.extension.tsRecall");
    const live = await waitForTreeItem("preset in Live", "live", (i) => i.label === "API preset");
    // 2.6.0: activity from the CLI registry (the fake claude writes status "busy") comes first
    assert.match(live.description, /^working · preset · /, "activity (working) + origin");
    assert.strictEqual(live.activity?.status, "busy");
    const preset = await waitForTreeItem("preset in Presets", "presets", (i) => i.label === "API preset");
    assert.match(preset.description, /running/);
    assert.ok(treeItem("presets", (i) => i.label === "Quick exit"));
  });

  test("Adopt via the sidebar: untracked terminal shows 'claude running', Adopt makes it Live (adopted)", async () => {
    const term = vscode.window.terminals.find((t) => t.name === "manual claude")!;
    term.show();
    await sleep(Math.max(0, 7000 - (Date.now() - loadState().manualCreatedAt!))); // > 5 s liveness tolerance
    const adoptAt = Date.now();
    assert.ok(adoptAt - loadState().manualCreatedAt! > 6000, "adopt must happen > 6 s after the shell started");
    const untracked = await waitForTreeItem("untracked with claude", "untracked",
      (i) => i.label === "manual claude" && i.description.includes("claude running"));
    await vscode.commands.executeCommand("claudeResurrect.view.adopt", { type: "item", item: untracked });
    const m = await waitFor("adopted mapping", () => mapping(ADOPT_ID));
    assert.equal(m.status, "active");
    assert.equal(m.terminalName, "manual claude");
    assert.equal(m.projectPath, WORKSPACE);
    const presets = vscode.workspace.getConfiguration("claudeResurrect").get<{ sessionId?: string }[]>("sessionPresets", []);
    await waitFor("adopt preset saved", () =>
      vscode.workspace.getConfiguration("claudeResurrect")
        .get<{ sessionId?: string }[]>("sessionPresets", []).some((p) => p.sessionId === ADOPT_ID));
    assert.ok(presets.length >= 1);
    const live = await waitForTreeItem("adopted in Live", "live", (i) => i.label === "manual claude");
    assert.match(live.description, /^working · adopted · /);
    // regression 2.1.0: pidCreatedAt must be the shell's REAL start time, not the adopt moment
    const adopted = mapping(ADOPT_ID)!;
    assert.ok(adopted.pid, "pid recorded");
    assert.ok(Math.abs(adopted.pidCreatedAt! - loadState().manualCreatedAt!) < 3000,
      `pidCreatedAt ${adopted.pidCreatedAt} should be ~ shell start ${loadState().manualCreatedAt}, not adopt time ${adoptAt}`);
    await refreshTree();
    assert.equal(treeItem("untracked", (i) => i.label === "manual claude"), undefined);
  });

  test("Live order follows the terminal opening order by default", async () => {
    const labels = await liveLabels();
    assert.deepEqual(labels, terminalOrderOf(labels));
    assert.deepEqual([...labels].sort(), [...ORDER_SET].sort());
    assert.notDeepEqual(labels, ORDER_SET, "custom order below must differ from the opening order");
    assert.equal(api.getLiveOrder().manual, false);
  });

  test("dragging in Live sets a custom order (manual)", async () => {
    const idOf = (name: string): string => api.getMappings().find((m) => m.status === "active" && m.terminalName === name)!.sessionId;
    const first = (await liveLabels())[0];
    await api.reorderLive([idOf("Renamed session")], idOf(first)); // to the top
    await api.reorderLive([idOf("API preset")], undefined); // to the end (dropped on the Live header)
    assert.deepEqual(await liveLabels(), ORDER_SET);
    assert.equal(api.getLiveOrder().manual, true);
    assert.equal(lastTree.find((g) => g.id === "live")?.description, "custom order");
  });

  test("two config dirs (claudeConfigDirs): the 2nd subscription's history and orphan session files appear in Resumable", async () => {
    const alter = await waitForTreeItem("alter session in Resumable", "resumable", (i) => i.discovered?.sessionId === ALTER_ID);
    assert.equal(alter.label, "alter history prompt", "label comes from .claude-alter/history.jsonl");
    const orphan = await waitForTreeItem("orphan in Resumable", "resumable", (i) => i.discovered?.sessionId === NOHIST_ID);
    assert.equal(orphan.label, "orphan-session", "no history anywhere → name from the session file");
    const cfgDirs = vscode.workspace.getConfiguration("claudeResurrect").inspect<string[]>("claudeConfigDirs");
    assert.equal(cfgDirs?.globalValue?.length, 2, "set in the central (user) settings");
  });

  test("All projects: startable sessions of other projects appear; NOT startable ones appear nowhere", async () => {
    const items = await allProjectItems();
    const other = items.find((i) => i.session?.sessionId === OTHER_ID);
    assert.ok(other, "session of another project listed");
    assert.equal(other!.kind, "available");
    assert.equal(other!.session!.cwd, OTHER_DIR);
    assert.equal(other!.label, "other-agent");
    const shown = allShownIds();
    for (const id of NOT_STARTABLE) assert.ok(!shown.includes(id), `not startable ${id.slice(0, 8)} must not be shown`);
    assert.ok(!items.some((i) => i.label === "subagent"), "agent-*.jsonl must not be shown");
  });

  test("All projects: a session running ELSEWHERE is hidden; one in an untracked terminal is Adopt", async () => {
    const bg = spawn(FAKE, ["--resume", ELSEWHERE_ID], {
      cwd: OTHER_DIR, env: { ...process.env, FAKE_CLAUDE_STAY_MS: "60000" }, detached: true, stdio: "ignore",
    });
    try {
      const term = vscode.window.createTerminal({ name: "other named", cwd: OTHER_DIR });
      term.sendText(`${FAKE} --resume other-named`);
      await waitFor("other named running", () => readLog().some((r) => r.argv[1] === "other-named"));
      const end = Date.now() + 20_000;
      let items: TreeItemModel[] = [];
      for (;;) {
        items = await allProjectItems();
        const adoptable = items.find((i) => i.session?.sessionId === OTHER_NAMED_ID && i.kind === "adoptable");
        if (adoptable && !items.some((i) => i.session?.sessionId === ELSEWHERE_ID)) break;
        if (Date.now() > end) throw new Error(`state not reached: ${JSON.stringify(items.map((i) => [i.label, i.kind]))}`);
        await sleep(500);
      }
      const adoptable = items.find((i) => i.session?.sessionId === OTHER_NAMED_ID)!;
      assert.equal(adoptable.terminalName, "other named");
      await vscode.commands.executeCommand("claudeResurrect.view.adopt", { type: "item", item: adoptable });
      await waitFor("adopted from All projects", () => mapping(OTHER_NAMED_ID)?.terminalName === "other named");
    } finally {
      if (bg.pid) try { process.kill(-bg.pid, "SIGKILL"); } catch { /* gone */ }
    }
  });

  test("All projects: Resume starts the session in its own directory", async () => {
    const item = (await allProjectItems()).find((i) => i.session?.sessionId === OTHER_ID)!;
    await vscode.commands.executeCommand("claudeResurrect.view.resume", { type: "item", item });
    const rec = await waitFor("resumed from All projects", () => resumes(OTHER_ID)[0]);
    assert.equal(rec.cwd, OTHER_DIR);
    const end = Date.now() + 20_000;
    while ((await allProjectItems()).some((i) => i.session?.sessionId === OTHER_ID)) {
      if (Date.now() > end) throw new Error("live session is still offered in All projects");
      await sleep(500);
    }
  });

  test("REGRESSION (2.5.2): terminals started by the extension are persistent (no isTransient) → survive Reload Window", async () => {
    const names = [mapping(loadState().newSessionId!)?.terminalName, mapping(OTHER_ID)?.terminalName];
    for (const name of names) {
      const t = vscode.window.terminals.find((x) => x.name === name);
      assert.ok(t, `terminal ${name} open`);
      assert.notEqual((t.creationOptions as vscode.TerminalOptions).isTransient, true, `${name} must not be transient`);
    }
  });

  test("REGRESSION (2.5.2): resuming a session that is already running is refused on EVERY path (here: tracked Live item)", async () => {
    const m = await waitFor("resumed All-projects session tracked", () => mapping(OTHER_ID));
    assert.equal(resumes(OTHER_ID).length, 1);
    await vscode.commands.executeCommand("claudeResurrect.view.resume", { type: "item", item: { mapping: m } });
    await sleep(3000);
    assert.equal(resumes(OTHER_ID).length, 1, "not started a second time");
  });

  test("a claude started with --continue is identified via the CLI registry → Adopt with the exact session", async () => {
    const term = vscode.window.createTerminal({ name: "continue claude", cwd: CONT_DIR });
    term.sendText(`${FAKE} --continue`);
    await waitFor("continue claude running", () => readLog().some((r) => r.argv[0] === "--continue" && r.cwd === CONT_DIR));
    const end = Date.now() + 20_000;
    let item: TreeItemModel | undefined;
    while (!(item = (await allProjectItems()).find((i) => i.session?.sessionId === CONT_ID && i.kind === "adoptable"))) {
      if (Date.now() > end) throw new Error("--continue session not offered as adoptable");
      await sleep(500);
    }
    assert.equal(item.terminalName, "continue claude");
    await vscode.commands.executeCommand("claudeResurrect.view.adopt", { type: "item", item });
    await waitFor("adopted with exact id", () => mapping(CONT_ID)?.terminalName === "continue claude");
  });

  test("Save as Preset on a NOT running session (All projects) without starting it", async () => {
    const item = (await allProjectItems()).find((i) => i.session?.sessionId === ELSEWHERE_ID && i.kind === "available");
    assert.ok(item, "stopped session offered");
    assert.equal(item!.presetLabel, undefined);
    const before = readLog().length;
    await vscode.commands.executeCommand("claudeResurrect.view.saveAsPreset", { type: "item", item }, "elsewhere preset");
    const presetsOf = (): { sessionId?: string; label: string; cwd: string }[] =>
      vscode.workspace.getConfiguration("claudeResurrect").get<{ sessionId?: string; label: string; cwd: string }[]>("sessionPresets", []);
    await waitFor("preset saved", () => presetsOf().some((p) => p.sessionId === ELSEWHERE_ID && p.label === "elsewhere preset"));
    assert.equal(presetsOf().find((p) => p.sessionId === ELSEWHERE_ID)?.cwd, OTHER_DIR);
    assert.equal(readLog().length, before, "nothing was started");
    const after = (await allProjectItems()).find((i) => i.session?.sessionId === ELSEWHERE_ID);
    assert.equal(after?.presetLabel, "elsewhere preset");
  });

  test("Save as Preset like the UI button (element + selection, no label): saved IMMEDIATELY, no input box", async () => {
    const presetsOf = (): { sessionId?: string; label: string }[] =>
      vscode.workspace.getConfiguration("claudeResurrect").get<{ sessionId?: string; label: string }[]>("sessionPresets", []);
    const items = await allProjectItems();
    for (const sid of [UI_ID, UI2_ID]) {
      const item = items.find((i) => i.session?.sessionId === sid);
      assert.ok(item, `session ${sid.slice(0, 8)} offered`);
      const node = { type: "item", item };
      // must complete on its own — nothing to confirm in the top search field anymore
      await Promise.race([
        vscode.commands.executeCommand("claudeResurrect.view.saveAsPreset", node, [node]),
        sleep(5000).then(() => { throw new Error("saveAsPreset waited for input"); }),
      ]);
    }
    assert.equal(presetsOf().find((p) => p.sessionId === UI_ID)?.label, "ui-preset-agent");
    assert.equal(presetsOf().find((p) => p.sessionId === UI2_ID)?.label, "ui-preset-agent (2)", "name collision numbered");
  });

  test("Rename Preset (the notification's Rename button / Presets context menu)", async () => {
    await vscode.commands.executeCommand("claudeResurrect.renamePreset", UI2_ID, "second ui agent");
    const presets = vscode.workspace.getConfiguration("claudeResurrect").get<{ sessionId?: string; label: string }[]>("sessionPresets", []);
    assert.equal(presets.find((p) => p.sessionId === UI2_ID)?.label, "second ui agent");
    await waitForTreeItem("renamed preset in sidebar", "presets", (i) => i.label === "second ui agent");
  });

  test("Save as Preset: a launched Live session gets a preset; saving again does not duplicate", async () => {
    const item = await waitForTreeItem("Renamed session in Live", "live", (i) => i.label === "Renamed session");
    assert.equal(item.presetLabel, undefined, "launched session has no preset yet");
    const sid = item.mapping!.sessionId;
    await vscode.commands.executeCommand("claudeResurrect.view.saveAsPreset", { type: "item", item }, "renamed preset");
    const presetsOf = (): { sessionId?: string; label: string; cwd: string }[] =>
      vscode.workspace.getConfiguration("claudeResurrect").get<{ sessionId?: string; label: string; cwd: string }[]>("sessionPresets", []);
    await waitFor("preset saved", () => presetsOf().some((p) => p.sessionId === sid && p.label === "renamed preset"));
    assert.equal(presetsOf().find((p) => p.sessionId === sid)?.cwd, WORKSPACE);
    const after = await waitForTreeItem("Live item linked to preset", "live",
      (i) => i.mapping?.sessionId === sid && i.presetLabel === "renamed preset");
    assert.match(after.description, /^working · preset · /, "origin is now preset");
    const count = presetsOf().length;
    await vscode.commands.executeCommand("claudeResurrect.view.saveAsPreset", { type: "item", item: after }, "duplicate");
    await sleep(800);
    assert.equal(presetsOf().length, count, "no duplicate preset");
  });

  const adoptFromSidebar = async (terminalName: string): Promise<void> => {
    const item = await waitForTreeItem(`untracked "${terminalName}"`, "untracked",
      (i) => i.label === terminalName && i.description.includes("claude running"));
    await vscode.commands.executeCommand("claudeResurrect.view.adopt", { type: "item", item });
  };
  const startNamed = async (terminalName: string, cwd: string, launchName: string): Promise<void> => {
    const t = vscode.window.createTerminal({ name: terminalName, cwd });
    t.sendText(`${FAKE} --resume ${launchName}`);
    await waitFor(`${terminalName} running`, () =>
      readLog().some((r) => r.argv[0] === "--resume" && r.argv[1] === launchName && r.cwd === cwd));
  };

  test("REGRESSION: three claudes started by NAME in one folder are adopted with their own ids", async () => {
    for (const name of Object.keys(NAMED)) await startNamed(name, REACT_DIR, name);
    for (const name of Object.keys(NAMED)) {
      await adoptFromSidebar(name);
      const m = await waitFor(`mapping for ${name}`, () => mapping(NAMED[name]));
      assert.equal(m.terminalName, name, `${name} must keep its own entry`);
      assert.equal(m.projectPath, REACT_DIR);
    }
    assert.equal(mapping(DISTRACTOR_ID), undefined, "the newest unnamed file must not be picked");
    const live = await liveLabels();
    for (const name of Object.keys(NAMED)) assert.ok(live.includes(name), `${name} in Live`);
    const presets = vscode.workspace.getConfiguration("claudeResurrect").get<{ sessionId?: string; label: string }[]>("sessionPresets", []);
    for (const [name, id] of Object.entries(NAMED)) {
      assert.ok(presets.some((p) => p.sessionId === id && p.label === name), `preset for ${name}`);
    }
  });

  test("adopting a terminal whose session already belongs to another terminal is refused (no overwrite)", async () => {
    await startNamed("auditor duplicate", REACT_DIR, "innonest-auditor");
    await adoptFromSidebar("auditor duplicate");
    await sleep(1500);
    assert.equal(mapping(NAMED["innonest-auditor"])?.terminalName, "innonest-auditor", "original entry untouched");
    assert.ok(!api.getMappings().some((m) => m.terminalName === "auditor duplicate"));
    await refreshTree();
    assert.ok(treeItem("untracked", (i) => i.label === "auditor duplicate"), "stays untracked");
    vscode.window.terminals.find((t) => t.name === "auditor duplicate")?.dispose();
  });

  test("an adopted session outside the workspace folder is shown in Live (outside workspace)", async () => {
    await startNamed("outside agent", OUTSIDE_DIR, "outside-agent");
    await adoptFromSidebar("outside agent");
    const m = await waitFor("outside mapping", () => mapping(OUTSIDE_ID));
    assert.equal(m.projectPath, OUTSIDE_DIR);
    const live = await waitForTreeItem("outside in Live", "live", (i) => i.label === "outside agent");
    assert.match(live.description, /outside workspace/);
    await refreshTree();
    assert.equal(treeItem("untracked", (i) => i.label === "outside agent"), undefined);
  });

  test("REGRESSION (2.6.1): claude re-run by hand in the terminal of a completed session → Live again (no Adopt)", async () => {
    // the first "Quick exit" terminal (completed session, stays completed on close) would only be focused
    const old = vscode.window.terminals.filter((t) => t.name === "Quick exit");
    old.forEach((t) => t.dispose());
    await waitFor("old quick-exit closed", () => !vscode.window.terminals.some((t) => t.name === "Quick exit"));
    assert.equal(mapping(loadState().exitedSessionId!)?.status, "completed", "closing keeps completed");
    const before = new Set(api.getMappings().map((m) => m.sessionId));
    await vscode.commands.executeCommand("claudeResurrect.launchPreset", "Quick exit");
    const m = await waitFor("second quick-exit mapping", () => api.getMappings().find((x) => !before.has(x.sessionId)));
    await waitFor("completed", () => mapping(m.sessionId)?.status === "completed", 20_000);
    const term = vscode.window.terminals.filter((t) => t.name === m.terminalName).at(-1)!;
    term.sendText(`${FAKE} --resume ${m.sessionId}`); // by hand, not via the extension
    await waitFor("active again", () => mapping(m.sessionId)?.status === "active", 30_000);
    const live = await waitForTreeItem("re-run session in Live", "live", (i) => i.mapping?.sessionId === m.sessionId);
    assert.match(live.description, /^working · /);
    await refreshTree();
    assert.equal(treeItem("untracked", (i) => i.label === m.terminalName), undefined, "not offered for Adopt");
    term.dispose(); // closed by the user → inactive, phase 2 does not restore it
    await waitFor("inactive after close", () => mapping(m.sessionId)?.status === "inactive");
  });

  const alterDir = (): string =>
    vscode.workspace.getConfiguration("claudeResurrect").inspect<string[]>("claudeConfigDirs")!.globalValue![1];

  test("config dir (2.7.0): a preset with a fixed config dir launches with CLAUDE_CONFIG_DIR and is remembered", async () => {
    const before = new Set(api.getMappings().map((m) => m.sessionId));
    await vscode.commands.executeCommand("claudeResurrect.launchPreset", "Alter preset");
    const m = await waitFor("alter preset mapping", () => api.getMappings().find((x) => !before.has(x.sessionId)));
    const rec = await waitFor("fake claude ran", () => readLog().find((r) => r.argv[0] === "--session-id" && r.argv[1] === m.sessionId));
    assert.equal(rec.configDir, alterDir(), "launched with CLAUDE_CONFIG_DIR=<alter>");
    assert.equal(api.getLastConfigDir(m.sessionId), alterDir());
    assert.equal(api.getLastConfigDir("preset:Alter preset"), alterDir());
    const live = await waitForTreeItem("alter preset in Live", "live", (i) => i.mapping?.sessionId === m.sessionId);
    assert.match(live.description, /\.claude-alter/);
    assert.match(live.tooltip, /Config dir/);
    saveState({ alterPresetId: m.sessionId });
  });

  test("env (2.8.0): global env reaches every launch; a preset's env is merged over it (preset wins)", async () => {
    const auto = await waitFor("auto-launched preset", () => resumes(PRESET_ID)[0]);
    assert.deepEqual(auto.tsrEnv, { TSR_ENV_GLOBAL: "g", TSR_ENV_SHARED: "global" }, "global env on a preset without env");
    const before = new Set(api.getMappings().map((m) => m.sessionId));
    await vscode.commands.executeCommand("claudeResurrect.launchPreset", "Env preset");
    const m = await waitFor("env preset mapping", () => api.getMappings().find((x) => !before.has(x.sessionId)));
    const rec = await waitFor("env preset ran", () => readLog().find((r) => r.argv[0] === "--session-id" && r.argv[1] === m.sessionId));
    assert.deepEqual(rec.tsrEnv, { TSR_ENV_GLOBAL: "g", TSR_ENV_SHARED: "preset", TSR_ENV_PRESET: "p" });
    saveState({ envPresetId: m.sessionId });
  });

  test("config dir (2.7.0): a claude started by hand with CLAUDE_CONFIG_DIR is learned from its environment", async () => {
    const id = "abcdabcd-1111-4222-8333-444455556666";
    const term = vscode.window.createTerminal({ name: "manual alter", cwd: WORKSPACE });
    term.sendText(`CLAUDE_CONFIG_DIR=${alterDir()} ${FAKE} --session-id ${id}`);
    await waitFor("manual alter claude running", () => readLog().find((r) => r.argv[1] === id));
    const end = Date.now() + 20_000;
    while (api.getLastConfigDir(id) !== alterDir()) {
      if (Date.now() > end) throw new Error("timeout waiting for: config dir learned");
      await refreshTree(); // builds the tree → identifies running claudes → reads their environment
      await sleep(500);
    }
    term.dispose();
  });
}

if (PHASE === "2") {
  test("after restart: the running session is auto-restored with --resume", async () => {
    const id = loadState().newSessionId!;
    const rec = await waitFor("auto-restore of new session", () => resumes(id)[0], 30_000);
    assert.equal(rec.cwd, WORKSPACE);
    assert.equal(mapping(id)?.status, "active");
    // it was renamed in phase 1 → the user's name is kept
    await waitFor("renamed terminal restored", () => vscode.window.terminals.some((t) => t.name === "Renamed session"));
  });

  test("after restart: the preset session is restored once (no autoLaunch duplicate), name kept", async () => {
    await waitFor("preset restored", () => resumes(PRESET_ID)[0], 30_000);
    await sleep(3000);
    assert.equal(resumes(PRESET_ID).length, 1);
    assert.deepEqual(resumes(PRESET_ID)[0].argv, ["--resume", PRESET_ID, "--model", "sonnet"]);
    assert.ok(vscode.window.terminals.some((t) => t.name === "API preset"));
  });

  test("after restart: the adopted session is restored under its terminal name", async () => {
    await waitFor("adopted restored", () => resumes(ADOPT_ID)[0], 30_000);
    await waitFor("terminal name kept", () => vscode.window.terminals.some((t) => t.name === "manual claude"));
  });

  test("after restart (2.7.0): the fixed-config-dir preset session is restored with that config dir", async () => {
    const id = loadState().alterPresetId!;
    const rec = await waitFor("alter preset restored", () => resumes(id)[0], 30_000);
    assert.equal(rec.configDir, api.getLastConfigDir(id));
    assert.match(rec.configDir ?? "", /\.claude-alter$/);
  });

  test("after restart (2.8.0): the env preset session is restored with the merged env", async () => {
    const rec = await waitFor("env preset restored", () => resumes(loadState().envPresetId!)[0], 30_000);
    assert.deepEqual(rec.tsrEnv, { TSR_ENV_GLOBAL: "g", TSR_ENV_SHARED: "preset", TSR_ENV_PRESET: "p" });
  });

  test("after restart: the session closed by the user is NOT restored", async () => {
    await sleep(2000);
    assert.equal(resumes(loadState().closedSessionId!).length, 0);
  });

  test("after restart: the session whose claude exited (terminal left open) is NOT restored", async () => {
    assert.equal(resumes(loadState().exitedSessionId!).length, 0);
    assert.equal(mapping(loadState().exitedSessionId!)?.status, "completed");
  });

  test("after restart: terminals are recreated in the custom Live order", async () => {
    await waitFor("all three restored", () => ORDER_SET.every((n) => vscode.window.terminals.some((t) => t.name === n)), 30_000);
    assert.deepEqual(terminalOrderOf(ORDER_SET), ORDER_SET);
    const labels = await liveLabels();
    assert.deepEqual(labels.filter((l) => ORDER_SET.includes(l)), ORDER_SET);
    assert.equal(api.getLiveOrder().manual, true);
  });

  test("after restart: each name-started session is restored with its OWN id", async () => {
    for (const [name, id] of Object.entries(NAMED)) {
      await waitFor(`restore ${name}`, () => resumes(id)[0], 30_000);
      assert.ok(vscode.window.terminals.some((t) => t.name === name), `terminal ${name}`);
    }
    assert.equal(resumes(DISTRACTOR_ID).length, 0);
  });

  test("after restart (2.5.2): no duplicate terminals — a revived terminal is reused, not doubled", async () => {
    await waitFor("restored", () => ORDER_SET.every((n) => vscode.window.terminals.some((t) => t.name === n)), 30_000);
    await sleep(2000);
    for (const n of [...ORDER_SET, ...Object.keys(NAMED)]) {
      assert.equal(vscode.window.terminals.filter((t) => t.name === n).length, 1, `exactly one "${n}"`);
    }
  });

  test("Reset Live Order returns to following the terminal order", async () => {
    await vscode.commands.executeCommand("claudeResurrect.view.resetOrder");
    await waitFor("manual off", () => api.getLiveOrder().manual === false);
    const labels = await liveLabels();
    assert.deepEqual(labels, terminalOrderOf(labels));
  });

  test("sidebar after restart: exited session under Completed, closed session under Resumable", async () => {
    const exited = loadState().exitedSessionId!;
    const closed = loadState().closedSessionId!;
    await waitForTreeItem("exited in Completed", "completed", (i) => i.mapping?.sessionId === exited);
    await waitForTreeItem("closed in Resumable", "resumable", (i) => i.mapping?.sessionId === closed);
  });

  test("sidebar Resume button resumes the closed session", async () => {
    const closed = loadState().closedSessionId!;
    const item = await waitForTreeItem("closed in Resumable", "resumable", (i) => i.mapping?.sessionId === closed);
    await vscode.commands.executeCommand("claudeResurrect.view.resume", { type: "item", item });
    await waitFor("resumed via sidebar", () => resumes(closed)[0]);
    await waitForTreeItem("now Live", "live", (i) => i.mapping?.sessionId === closed);
  });
}

export async function run(): Promise<void> {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`  ✓ [phase ${PHASE}] ${t.name}`);
    } catch (e) {
      failed++;
      console.log(`  ✗ [phase ${PHASE}] ${t.name}\n      ${e instanceof Error ? e.message : String(e)}`);
      if (t.name.startsWith("extension activates")) break;
    }
  }
  console.log(`  phase ${PHASE}: ${tests.length - failed}/${tests.length} passed`);
  console.log(`    [diag] mappings at end: ${JSON.stringify(api?.getMappings().map((m) =>
    ({ t: m.terminalName, s: m.status, pid: m.pid ?? null })))}`);
  // Give VS Code time to flush globalState to disk before the harness exits (phase 2 reads it)
  await sleep(5000);
  if (failed > 0) throw new Error(`${failed} integration test(s) failed in phase ${PHASE}`);
}
