import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  parseChildPids,
  isClaudeArgv,
  sessionIdFromArgv,
  parseRealUid,
  userNameFromPasswd,
  inspectClaudeProcess,
  findRunningClaudeSessionIds,
  launchFromArgv,
  listClaudeProcesses,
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
  const proc = (pid: number, files: { cmdline?: string; children?: string; cwd?: string; uid?: number }): void => {
    const dir = path.join(root, String(pid));
    fs.mkdirSync(path.join(dir, "task", String(pid)), { recursive: true });
    fs.writeFileSync(path.join(dir, "cmdline"), files.cmdline ?? "");
    fs.writeFileSync(path.join(dir, "task", String(pid), "children"), files.children ?? "");
    fs.writeFileSync(path.join(dir, "status"), `Uid:\t${files.uid ?? os.userInfo().uid}\t0\t0\t0\n`);
    if (files.cwd) fs.symlinkSync(files.cwd, path.join(dir, "cwd"));
  };

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "fakeproc-"));
    proc(100, { cmdline: "bash\0", children: "200" });
    proc(200, { cmdline: "su\0-\0bob\0", children: "300" });
    proc(300, { cmdline: `claude\0--resume\0${ID}\0`, cwd: "/work/app" });
    proc(500, { cmdline: "bash\0" });
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it("finds claude grandchild with cwd and session id", () => {
    const info = inspectClaudeProcess(100, root);
    expect(info).toEqual({ pid: 300, cwd: "/work/app", userName: undefined, sessionId: ID, launch: { kind: "id", sessionId: ID } });
  });

  it("returns undefined when no claude below shell", () => {
    expect(inspectClaudeProcess(500, root)).toBeUndefined();
  });

  it("listClaudeProcesses: claude processes with cwd and launch kind", () => {
    expect(listClaudeProcesses(root)).toEqual([{ pid: 300, cwd: "/work/app", launch: { kind: "id", sessionId: ID } }]);
  });

  it("findRunningClaudeSessionIds lists session ids of claude processes only", () => {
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
