/**
 * Launches an isolated VS Code (twice, to test restart) with the extension under development.
 * Everything lives in a temp sandbox: HOME, CLAUDE_CONFIG_DIR, user-data-dir, extensions-dir,
 * workspace. `claude` is the fake from test/fake-bin. Intended to run inside the Docker image
 * (npm run test:integration) or in CI under xvfb.
 */
import { runTests } from "@vscode/test-electron";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const REPO = path.resolve(__dirname, "..");
const FAKE_CLAUDE = path.join(REPO, "test/fake-bin/claude");
export const PRESET_ID = "11111111-1111-4111-8111-111111111111";
export const ADOPT_ID = "22222222-2222-4222-8222-222222222222";
/** Named sessions in ONE folder (regression: all got the same id) + a newer unnamed distractor */
export const NAMED: Record<string, string> = {
  "innonest-auditor": "33333333-3333-4333-8333-333333333333",
  "innonest-frontend-developer": "44444444-4444-4444-8444-444444444444",
  "innonest-frontend-leader": "55555555-5555-4555-8555-555555555555",
};
export const DISTRACTOR_ID = "66666666-6666-4666-8666-666666666666";
export const OUTSIDE_ID = "77777777-7777-4777-8777-777777777777";
/** Second subscription: history only in .claude-alter (projects shared by symlink) */
export const ALTER_ID = "88888888-8888-4888-8888-888888888888";
/** Session file in the workspace folder that no history.jsonl mentions */
export const NOHIST_ID = "99999999-9999-4999-8999-999999999999";
/** "All projects": sessions of a project that is NOT the workspace */
export const OTHER_ID = "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1";
export const ELSEWHERE_ID = "a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2";
export const OTHER_NAMED_ID = "a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3";
/** A folder with one session, run with `claude --continue` (only the CLI registry tells which session) */
export const CONT_ID = "c5c5c5c5-c5c5-4c5c-8c5c-c5c5c5c5c5c5";
/** Saved as preset through the UI-style invocation (button click: element + selection, no label) */
export const UI_ID = "c6c6c6c6-c6c6-4c6c-8c6c-c6c6c6c6c6c6";
/** Same title as UI_ID → its preset must get "(2)" */
export const UI2_ID = "c7c7c7c7-c7c7-4c7c-8c7c-c7c7c7c7c7c7";
/** Not startable → must never be shown */
export const NOT_STARTABLE: Record<string, string> = {
  empty: "b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1",
  noConversation: "b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2",
  missingDir: "b3b3b3b3-b3b3-4b3b-8b3b-b3b3b3b3b3b3",
  wrongFolder: "b4b4b4b4-b4b4-4b4b-8b4b-b4b4b4b4b4b4",
};

const slug = (p: string): string => p.replace(/[^a-zA-Z0-9]/g, "-");

function seedSession(claudeDir: string, cwd: string, id: string, name?: string, mtimeMs?: number,
  history: { dir?: string; display?: string } | false = {}): void {
  const d = path.join(claudeDir, "projects", slug(cwd));
  fs.mkdirSync(d, { recursive: true });
  const file = path.join(d, `${id}.jsonl`);
  const lines = [{ type: "user", message: { role: "user", content: `seed ${id.slice(0, 8)}` }, sessionId: id, cwd }];
  if (name) lines.push({ type: "custom-title", customTitle: name, sessionId: id } as never, { type: "agent-name", agentName: name, sessionId: id } as never);
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  if (mtimeMs) fs.utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
  if (history === false) return;
  fs.appendFileSync(path.join(history.dir ?? claudeDir, "history.jsonl"),
    JSON.stringify({ display: history.display ?? `seed ${id.slice(0, 8)}`, pastedContents: {}, timestamp: Date.now(), project: cwd, sessionId: id }) + "\n");
}

async function main(): Promise<void> {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "tsr-it-"));
  const home = path.join(sandbox, "home");
  const claudeDir = path.join(home, ".claude");
  const workspace = path.join(sandbox, "workspace");
  const apiDir = path.join(workspace, "api");
  const userData = path.join(sandbox, "user-data");
  const extDir = path.join(sandbox, "extensions");
  const stateFile = path.join(sandbox, "state.json");
  for (const d of [home, claudeDir, apiDir, userData, extDir, path.join(workspace, ".vscode")]) {
    fs.mkdirSync(d, { recursive: true });
  }
  seedSession(claudeDir, apiDir, PRESET_ID);
  seedSession(claudeDir, workspace, ADOPT_ID);
  const reactDir = path.join(workspace, "react");
  const outsideDir = path.join(sandbox, "outside-project");
  fs.mkdirSync(reactDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  let t = Date.now() - 3_600_000;
  for (const [name, id] of Object.entries(NAMED)) seedSession(claudeDir, reactDir, id, name, (t += 60_000));
  seedSession(claudeDir, reactDir, DISTRACTOR_ID, undefined, Date.now()); // newest file of the folder
  seedSession(claudeDir, outsideDir, OUTSIDE_ID, "outside-agent");
  // Two subscriptions like on the user's machine: .claude-alter shares `projects` via symlink, own history
  const alterDir = path.join(home, ".claude-alter");
  fs.mkdirSync(alterDir, { recursive: true });
  fs.symlinkSync(path.join(claudeDir, "projects"), path.join(alterDir, "projects"));
  seedSession(claudeDir, workspace, ALTER_ID, undefined, undefined, { dir: alterDir, display: "alter history prompt" });
  seedSession(claudeDir, workspace, NOHIST_ID, "orphan-session", undefined, false);
  // Another project (not the workspace) with startable and NOT startable session files
  const otherDir = path.join(sandbox, "other-project");
  fs.mkdirSync(otherDir, { recursive: true });
  seedSession(claudeDir, otherDir, OTHER_ID, "other-agent", undefined, false);
  seedSession(claudeDir, otherDir, ELSEWHERE_ID, "elsewhere-agent", undefined, false);
  seedSession(claudeDir, otherDir, OTHER_NAMED_ID, "other-named", undefined, false);
  const otherProj = path.join(claudeDir, "projects", slug(otherDir));
  fs.writeFileSync(path.join(otherProj, `${NOT_STARTABLE.empty}.jsonl`), "");
  fs.writeFileSync(path.join(otherProj, "agent-deadbeef.jsonl"),
    JSON.stringify({ type: "user", message: { role: "user", content: "subagent" }, cwd: otherDir }) + "\n");
  fs.writeFileSync(path.join(otherProj, `${NOT_STARTABLE.noConversation}.jsonl`),
    [{ type: "custom-title", customTitle: "never-used" }, { type: "mode", mode: "normal", cwd: otherDir }].map((l) => JSON.stringify(l)).join("\n") + "\n");
  const goneDir = path.join(sandbox, "deleted-project");
  seedSession(claudeDir, goneDir, NOT_STARTABLE.missingDir, "ghost", undefined, false); // goneDir never created
  fs.writeFileSync(path.join(otherProj, `${NOT_STARTABLE.wrongFolder}.jsonl`),
    JSON.stringify({ type: "user", message: { role: "user", content: "moved" }, cwd: workspace }) + "\n");

  const contDir = path.join(sandbox, "continue-project");
  fs.mkdirSync(contDir, { recursive: true });
  seedSession(claudeDir, contDir, CONT_ID, "continued-agent", undefined, false);
  seedSession(claudeDir, otherDir, UI_ID, "ui-preset-agent", undefined, false);
  seedSession(claudeDir, otherDir, UI2_ID, "ui-preset-agent", undefined, false);

  // Central (user) settings: read both config dirs
  fs.mkdirSync(path.join(userData, "User"), { recursive: true });
  fs.writeFileSync(path.join(userData, "User", "settings.json"),
    JSON.stringify({
      "claudeResurrect.claudeConfigDirs": [claudeDir, alterDir],
      // no config dir picker in tests (it would block); the last used / preset dir is used (XVII)
      "claudeResurrect.askConfigDirOnLaunch": false,
    }, null, 2));

  const writeSettings = (log: string): void => {
    const termEnv = {
      HOME: home,
      CLAUDE_CONFIG_DIR: claudeDir,
      FAKE_CLAUDE_LOG: log,
      FAKE_CLAUDE_STAY_MS: "600000",
      FAKE_CLAUDE_WRITE_SESSIONS: "1",
      PATH: `${path.dirname(FAKE_CLAUDE)}:${process.env.PATH}`,
    };
    // Keep presets written by the extension (adopt) between phases
    const file = path.join(workspace, ".vscode/settings.json");
    const prev = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>) : {};
    fs.writeFileSync(file, JSON.stringify({
      "claudeResurrect.sessionPresets": [
        { label: "API preset", cwd: apiDir, sessionId: PRESET_ID, args: ["--model", "sonnet"], autoLaunch: true },
        { label: "Quick exit", cwd: workspace, args: ["--fake-exit"] },
        { label: "Alter preset", cwd: workspace, configDir: alterDir },
        { label: "Env preset", cwd: workspace, env: { TSR_ENV_SHARED: "preset", TSR_ENV_PRESET: "p" } },
      ],
      ...prev,
      "claudeResurrect.claudePath": FAKE_CLAUDE,
      // XX: global env for every launch (a preset's env overrides the same name)
      "claudeResurrect.env": { TSR_ENV_GLOBAL: "g", TSR_ENV_SHARED: "global" },
      "terminal.integrated.env.linux": termEnv,
      "terminal.integrated.defaultProfile.linux": "bash",
      "terminal.integrated.profiles.linux": { bash: { path: "/bin/bash" } },
      "terminal.integrated.shellIntegration.enabled": true,
    }, null, 2));
  };

  // The VS Code process tree inherits this env (terminals included)
  process.env.HOME = home;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;

  let failed = false;
  // TSR_SUITE / TSR_PHASES allow running experiments (e.g. experiments/terminal-order.js, phase "1")
  const phases = (process.env.TSR_PHASES ?? "1,2").split(",");
  const suite = path.join(__dirname, process.env.TSR_SUITE ?? "suite/index.js");
  for (const phase of phases) {
    const log = path.join(sandbox, `claude-phase${phase}.jsonl`);
    writeSettings(log);
    console.log(`\n=== Integration phase ${phase} ===`);
    try {
      await runTests({
        extensionDevelopmentPath: REPO,
        extensionTestsPath: suite,
        cachePath: process.env.TSR_VSCODE_CACHE,
        version: process.env.TSR_VSCODE_VERSION ?? "stable",
        launchArgs: [
          workspace,
          "--user-data-dir", userData,
          "--extensions-dir", extDir,
          "--disable-workspace-trust",
          "--disable-extensions",
          "--skip-welcome",
          "--skip-release-notes",
          "--disable-gpu",
          "--no-sandbox",
        ],
        extensionTestsEnv: {
          TSR_PHASE: phase,
          TSR_TEST_STATE_FILE: path.join(sandbox, "globalState.json"),
          TSR_LOG: log,
          TSR_STATE: stateFile,
          TSR_WORKSPACE: workspace,
          TSR_API_DIR: apiDir,
          TSR_FAKE_CLAUDE: FAKE_CLAUDE,
          TSR_PRESET_ID: PRESET_ID,
          TSR_ADOPT_ID: ADOPT_ID,
          TSR_REACT_DIR: reactDir,
          TSR_OUTSIDE_DIR: outsideDir,
          TSR_NAMED: JSON.stringify(NAMED),
          TSR_DISTRACTOR_ID: DISTRACTOR_ID,
          TSR_OUTSIDE_ID: OUTSIDE_ID,
          TSR_ALTER_ID: ALTER_ID,
          TSR_NOHIST_ID: NOHIST_ID,
          TSR_OTHER_DIR: otherDir,
          TSR_OTHER_ID: OTHER_ID,
          TSR_ELSEWHERE_ID: ELSEWHERE_ID,
          TSR_OTHER_NAMED_ID: OTHER_NAMED_ID,
          TSR_CONT_DIR: contDir,
          TSR_CONT_ID: CONT_ID,
          TSR_UI_ID: UI_ID,
          TSR_UI2_ID: UI2_ID,
          TSR_NOT_STARTABLE: JSON.stringify(Object.values(NOT_STARTABLE)),
        },
      });
      const gs = path.join(userData, "User/globalStorage");
      if (fs.existsSync(gs)) {
        for (const f of fs.readdirSync(gs)) {
          const full = path.join(gs, f);
          const st = fs.statSync(full);
          const hit = st.isFile() && fs.readFileSync(full).includes("claudeResurrectMappings");
          console.log(`    [diag] globalStorage/${f} size=${st.size}${hit ? " (contains claudeResurrectMappings)" : ""}`);
        }
      } else {
        console.log("    [diag] no globalStorage dir");
      }
    } catch (e) {
      console.error(`Phase ${phase} failed: ${e instanceof Error ? e.message : String(e)}`);
      failed = true;
      break;
    }
  }
  if (process.env.TSR_KEEP_SANDBOX !== "1") fs.rmSync(sandbox, { recursive: true, force: true });
  else console.log(`sandbox kept: ${sandbox}`);
  process.exit(failed ? 1 : 0);
}

void main();
