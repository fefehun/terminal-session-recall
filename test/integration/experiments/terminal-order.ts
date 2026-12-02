/**
 * EXPERIMENT (not part of the regular suite): does vscode.window.terminals change order when
 * terminals are moved in the UI (editor area ↔ panel, split/unsplit, join, any "move" commands)?
 * Prints window.terminals + open/close events after each step. Runs only in the isolated VS Code.
 */
import * as vscode from "vscode";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const editorTerminals = (): number =>
  vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.input instanceof vscode.TabInputTerminal).length;
const names = (): string =>
  `[${vscode.window.terminals.map((t) => t.name).join(", ")}] editor-area terminals=${editorTerminals()} windows-focused=${vscode.window.state.focused}`;
const events: string[] = [];

async function step(label: string, action: () => Thenable<unknown> | Promise<unknown> | void): Promise<void> {
  events.length = 0;
  let error = "";
  try {
    // Commands that open a picker never resolve → cap each step and dismiss any quick pick
    const timeout = new Promise<string>((r) => setTimeout(() => r("timeout"), 6000));
    const res = await Promise.race([Promise.resolve(action()).then(() => "ok"), timeout]);
    if (res === "timeout") error = " (timed out — probably waited for input)";
  } catch (e) {
    error = ` ERROR: ${e instanceof Error ? e.message : String(e)}`;
  }
  await vscode.commands.executeCommand("workbench.action.closeQuickOpen");
  await sleep(1500);
  console.log(`  [order] ${label.padEnd(58)} → ${names()}${events.length ? `  events: ${events.join(", ")}` : ""}${error}`);
}

async function focus(name: string): Promise<void> {
  const t = vscode.window.terminals.find((x) => x.name === name);
  t?.show(false);
  await sleep(400);
}

export async function run(): Promise<void> {
  const subs = [
    vscode.window.onDidOpenTerminal((t) => events.push(`open:${t.name}`)),
    vscode.window.onDidCloseTerminal((t) => events.push(`close:${t.name}`)),
  ];

  const all = await vscode.commands.getCommands(true);
  const candidates = all.filter((c) => c.startsWith("workbench.action.terminal.") &&
    /move|join|split|unsplit|swap|tab|group|editor|panel/i.test(c)).sort();
  console.log(`  [order] terminal move-ish commands available (${candidates.length}):\n    ${candidates.join("\n    ")}`);

  await step("create A, B, C", async () => {
    for (const n of ["A", "B", "C"]) {
      vscode.window.createTerminal({ name: n });
      await sleep(300);
    }
  });

  await step("focus A → moveToEditor", async () => { await focus("A"); await vscode.commands.executeCommand("workbench.action.terminal.moveToEditor"); });
  await step("focus A → moveToTerminalPanel", async () => {
    await focus("A");
    await vscode.commands.executeCommand("workbench.action.terminal.moveToTerminalPanel");
  });
  await step("focus B → split (creates new terminal)", async () => { await focus("B"); await vscode.commands.executeCommand("workbench.action.terminal.split"); });
  await step("focus B → unsplit", async () => { await focus("B"); await vscode.commands.executeCommand("workbench.action.terminal.unsplit"); });
  await step("focus C → splitActiveTab", async () => { await focus("C"); await vscode.commands.executeCommand("workbench.action.terminal.splitActiveTab"); });
  await step("focus C → joinActiveTab", async () => { await focus("C"); await vscode.commands.executeCommand("workbench.action.terminal.joinActiveTab"); });
  await step("focus C → unsplit", async () => { await focus("C"); await vscode.commands.executeCommand("workbench.action.terminal.unsplit"); });
  await step("focus B → moveToEditor, then C → moveToEditor", async () => {
    await focus("B"); await vscode.commands.executeCommand("workbench.action.terminal.moveToEditor");
    await focus("C"); await vscode.commands.executeCommand("workbench.action.terminal.moveToEditor");
  });
  await step("focus B → moveToTerminalPanel (back, after C)", async () => {
    await focus("B"); await vscode.commands.executeCommand("workbench.action.terminal.moveToTerminalPanel");
  });

  // Try every other parameterless move/swap/tab-order command we found (skip ones that open dialogs/windows)
  const skip = /moveIntoNewWindow|moveToEditor$|moveToTerminalPanel$|split$|unsplit$|join|selectDefault|newWithProfile|rename|kill|focusTabs|showTabs|tabsFocus|clear/i;
  for (const cmd of candidates.filter((c) => !skip.test(c) && /move|swap/i.test(c))) {
    await step(`focus C → ${cmd.replace("workbench.action.terminal.", "")}`, async () => {
      await focus("C");
      await vscode.commands.executeCommand(cmd);
    });
  }

  await step("focus A → moveIntoNewWindow (other window)", async () => {
    await focus("A"); await vscode.commands.executeCommand("workbench.action.terminal.moveIntoNewWindow");
  });

  await step("close A, reopen as A2 (control: close+open)", async () => {
    vscode.window.terminals.find((t) => t.name === "A")?.dispose();
    await sleep(500);
    vscode.window.createTerminal({ name: "A2" });
  });

  for (const s of subs) s.dispose();
}
