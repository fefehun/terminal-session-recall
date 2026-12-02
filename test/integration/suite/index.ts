/**
 * Runs inside the isolated VS Code extension host. Phase 1 → VS Code quits → phase 2 (restart).
 * Uses only the fake claude (its JSON log is the observable side effect).
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as vscode from "vscode";
import type { SessionMapping } from "../../../src/types";

interface Api { getMappings(): readonly SessionMapping[] }
interface FakeRecord { argv: string[]; cwd: string; pid: number }
interface State { newSessionId?: string; closedSessionId?: string; exitedSessionId?: string }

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

  test("Adopt: a manually started claude is detected via /proc and saved as a preset", async () => {
    const term = vscode.window.createTerminal({ name: "manual claude", cwd: WORKSPACE });
    term.sendText(`${FAKE} --resume ${ADOPT_ID}`);
    term.show();
    await waitFor("manual claude running", () => resumes(ADOPT_ID)[0]);
    await sleep(500);
    await vscode.commands.executeCommand("claudeResurrect.adoptSession");
    const m = await waitFor("adopted mapping", () => mapping(ADOPT_ID));
    assert.equal(m.status, "active");
    assert.equal(m.terminalName, "manual claude");
    assert.equal(m.projectPath, WORKSPACE);
    const presets = vscode.workspace.getConfiguration("claudeResurrect").get<{ sessionId?: string }[]>("sessionPresets", []);
    await waitFor("adopt preset saved", () =>
      vscode.workspace.getConfiguration("claudeResurrect")
        .get<{ sessionId?: string }[]>("sessionPresets", []).some((p) => p.sessionId === ADOPT_ID));
    assert.ok(presets.length >= 1);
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

  test("after restart: the session closed by the user is NOT restored", async () => {
    await sleep(2000);
    assert.equal(resumes(loadState().closedSessionId!).length, 0);
  });

  test("after restart: the session whose claude exited (terminal left open) is NOT restored", async () => {
    assert.equal(resumes(loadState().exitedSessionId!).length, 0);
    assert.equal(mapping(loadState().exitedSessionId!)?.status, "completed");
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
