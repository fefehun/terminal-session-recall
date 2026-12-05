import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  parseChildPids,
  isClaudeArgv,
  isIdleShell,
  sessionIdFromArgv,
  parseRealUid,
  userNameFromPasswd,
  inspectClaudeProcess,
  findRunningClaudeSessionIds,
  launchFromArgv,
  listClaudeProcesses,
  parseStatStartTime,
  identifyRunningSessions,
  readProcessEnv,
} from "./process-inspector";

const ID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";

describe("pure procfs parsers", () => {
  it("parseChildPids", () => {
    expect(parseChildPids("12 34 \n")).toEqual([12, 34]);
    expect(parseChildPids("")).toEqual([]);
  });

  it("isClaudeArgv", () => {
    expect(isClaudeArgv(["claude", "--resume", ID])).toBe(true);
    expect(isClaudeArgv(["/home/u/.local/bin/claude"])).toBe(true);
    expect(isClaudeArgv(["node", "/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js"])).toBe(true);
    expect(isClaudeArgv(["node", "server.js"])).toBe(false);
    expect(isClaudeArgv(["bash"])).toBe(false);
    expect(isClaudeArgv([])).toBe(false);
  });

  it("sessionIdFromArgv", () => {
    expect(sessionIdFromArgv(["claude", "--resume", ID])).toBe(ID);
    expect(sessionIdFromArgv(["claude", "--session-id", ID, "--model", "x"])).toBe(ID);
    expect(sessionIdFromArgv(["claude", `--resume=${ID}`])).toBe(ID);
    expect(sessionIdFromArgv(["claude", "--resume", "not-a-uuid"])).toBeUndefined();
    expect(sessionIdFromArgv(["claude"])).toBeUndefined();
  });

  it("parseRealUid", () => {
    expect(parseRealUid("Name:\tclaude\nUid:\t1001\t1001\t1001\t1001\n")).toBe(1001);
    expect(parseRealUid("Name:\tx\n")).toBeUndefined();
  });

  it("userNameFromPasswd", () => {
    const passwd = "root:x:0:0::/root:/bin/sh\nbob:x:1001:1001::/home/bob:/bin/bash\n";
    expect(userNameFromPasswd(passwd, 1001)).toBe("bob");
    expect(userNameFromPasswd(passwd, 42)).toBeUndefined();
  });
});

describe.runIf(process.platform !== "win32")("inspectClaudeProcess with fake procfs", () => {
  let root: string;
  const proc = (pid: number, files: { cmdline?: string; children?: string; cwd?: string; uid?: number; start?: string }): void => {
    const dir = path.join(root, String(pid));
    fs.mkdirSync(path.join(dir, "task", String(pid)), { recursive: true });
    fs.writeFileSync(path.join(dir, "cmdline"), files.cmdline ?? "");
    fs.writeFileSync(path.join(dir, "task", String(pid), "children"), files.children ?? "");
    fs.writeFileSync(path.join(dir, "status"), `Uid:\t${files.uid ?? os.userInfo().uid}\t0\t0\t0\n`);
    const f = Array.from({ length: 50 }, (_, i) => String(i + 3));
    f[22 - 3] = files.start ?? "1000";
    fs.writeFileSync(path.join(dir, "stat"), `${pid} (claude x) ${f.join(" ")}\n`);
    if (files.cwd) fs.symlinkSync(files.cwd, path.join(dir, "cwd"));
  };

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "fakeproc-"));
    proc(100, { cmdline: "bash\0", children: "200" });
    proc(200, { cmdline: "su\0-\0bob\0", children: "300" });
    proc(300, { cmdline: `claude\0--resume\0${ID}\0`, cwd: "/work/app" });
    proc(500, { cmdline: "bash\0" });
    proc(600, { cmdline: "claude\0--continue\0", cwd: "/work/c", start: "7777" });
    proc(700, { cmdline: "claude\0--resume\0my-agent\0", cwd: "/work/n" });
    proc(800, { cmdline: "claude\0", cwd: "/work/p" });
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it("finds claude grandchild with cwd and session id", () => {
    const info = inspectClaudeProcess(100, root);
    expect(info).toEqual({ pid: 300, cwd: "/work/app", userName: undefined, sessionId: ID, launch: { kind: "id", sessionId: ID } });
  });

  it("readProcessEnv: value / not set (null) / unreadable (undefined)", () => {
    fs.writeFileSync(path.join(root, "600", "environ"), "HOME=/h\0CLAUDE_CONFIG_DIR=/c/.claude-alter\0X=1\0");
    fs.writeFileSync(path.join(root, "700", "environ"), "HOME=/h\0CLAUDE_CONFIG_DIRX=no\0");
    expect(readProcessEnv(600, "CLAUDE_CONFIG_DIR", root)).toBe("/c/.claude-alter");
    expect(readProcessEnv(700, "CLAUDE_CONFIG_DIR", root)).toBeNull();
    expect(readProcessEnv(4242, "CLAUDE_CONFIG_DIR", root)).toBeUndefined();
  });

  it("isIdleShell: existing shell without children only", () => {
    expect(isIdleShell(500, root)).toBe(true); // bash, nothing running
    expect(isIdleShell(100, root)).toBe(false); // bash → su → claude
    expect(isIdleShell(4242, root)).toBe(false); // no such process
  });

  it("returns undefined when no claude below shell", () => {
    expect(inspectClaudeProcess(500, root)).toBeUndefined();
  });

  it("listClaudeProcesses: claude processes with cwd and launch kind", () => {
    expect(listClaudeProcesses(root)!.map((p) => [p.pid, p.launch.kind])).toEqual([[300, "id"], [600, "continue"], [700, "name"], [800, "plain"]]);
  });

  it("identifyRunningSessions: registry (procStart checked) first, then argv; rest unidentified", () => {
    const C1 = "c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1";
    const STALE = "d1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1";
    const N1 = "e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1";
    const r = identifyRunningSessions(
      [
        { pid: 600, sessionId: C1, procStart: "7777", status: "waiting", waitingFor: "input needed", statusUpdatedAt: 5 }, // --continue identified via registry
        { pid: 800, sessionId: STALE, procStart: "1", status: "busy" }, // PID reused → ignored (no activity either)
        { pid: 999, sessionId: STALE, status: "idle" }, // process gone → ignored (stale file says "idle")
      ],
      (cwd, name) => (cwd === "/work/n" && name === "my-agent" ? N1 : undefined),
      root,
    );
    expect(Object.fromEntries(r.byPid)).toEqual({ 300: ID, 600: C1, 700: N1 });
    expect(r.unidentified.map((p) => p.pid)).toEqual([800]);
    expect(r.bySession.get(ID)).toEqual([300]);
    // activity only from verified registry records
    expect(Object.fromEntries(r.activityBySession)).toEqual({ [C1]: { status: "waiting", waitingFor: "input needed", since: 5 } });
  });

  it("findRunningClaudeSessionIds lists session ids of claude processes only (argv ids)", () => {
    expect([...findRunningClaudeSessionIds(root)!]).toEqual([ID]);
  });
});

describe("launchFromArgv", () => {
  it.each([
    [["claude", "--resume", ID], { kind: "id", sessionId: ID }],
    [["claude", "--resume", "innonest-auditor", "--dangerously-skip-permissions"], { kind: "name", name: "innonest-auditor" }],
    [["claude", "--dangerously-skip-permissions", "--resume", "hgap-qa"], { kind: "name", name: "hgap-qa" }],
    [["claude", "--resume=x-y"], { kind: "name", name: "x-y" }],
    [["claude", "--dangerously-skip-permissions", "--name", "case-study"], { kind: "name", name: "case-study" }],
    [["claude", "--dangerously-skip-permissions", "--continue"], { kind: "continue" }],
    [["claude", "-c"], { kind: "continue" }],
    [["claude", "--dangerously-skip-permissions"], { kind: "plain" }],
    [["claude", "--resume"], { kind: "plain" }],
  ])("%j", (argv, expected) => {
    expect(launchFromArgv(argv)).toEqual(expected);
  });
});

describe("parseStatStartTime", () => {
  it("reads field 22 even when comm contains spaces and parentheses", () => {
    const f = Array.from({ length: 50 }, (_, i) => String(i + 3));
    f[19] = "55895087";
    expect(parseStatStartTime(`1451011 (my (weird) name) ${f.join(" ")}`)).toBe("55895087");
    expect(parseStatStartTime("garbage")).toBeUndefined();
  });
});
