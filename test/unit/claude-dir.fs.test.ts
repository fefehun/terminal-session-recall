/** claude-dir.ts against a REAL (temporary) filesystem — no fs mocks. */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  discoverSessions,
  findProjectDir,
  findMostRecentSessionId,
  lookupSessionFileSize,
  lookupSessionMtime,
  readHistoryEntries,
  readSessionDisplayInfo,
  readSessionLaunchHints,
} from "../../src/claude-dir";
import { makeClaudeHome, userEntry, type ClaudeHome } from "../helpers/claude-home";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const APP = "/home/u/app";

let h: ClaudeHome;
beforeEach(() => { h = makeClaudeHome(); });
afterEach(() => h.cleanup());

describe("history + sessions on disk", () => {
  it("discovers sessions, groups by id, newest first, real file size", () => {
    h.addHistory([
      { display: "first", project: APP, sessionId: A, timestamp: 1000 },
      { display: "again", project: APP, sessionId: A, timestamp: 3000 },
      { display: "b", project: APP, sessionId: B, timestamp: 2000 },
      { display: "other", project: "/home/u/app-x", sessionId: C, timestamp: 4000 },
    ]);
    const f = h.addSession(APP, A, [userEntry("hello")]);
    const sessions = discoverSessions(APP);
    expect(sessions.map((s) => s.sessionId)).toEqual([A, B]);
    expect(sessions[0]).toMatchObject({ firstPrompt: "first", lastSeen: 3000, fileSize: fs.statSync(f).size });
    expect(sessions[1].fileSize).toBe(0); // no session file → 0
  });

  it("includeSubdirs finds sessions in subdirectories but not prefix siblings", () => {
    h.addHistory([
      { display: "root", project: APP, sessionId: A, timestamp: 1 },
      { display: "api", project: `${APP}/api`, sessionId: B, timestamp: 2 },
      { display: "sib", project: `${APP}-x`, sessionId: C, timestamp: 3 },
    ]);
    h.addSession(`${APP}/api`, B, [userEntry("api")]);
    const ids = discoverSessions(APP, { includeSubdirs: true }).map((s) => s.sessionId);
    expect(ids.sort()).toEqual([A, B].sort());
    const api = discoverSessions(APP, { includeSubdirs: true }).find((s) => s.sessionId === B)!;
    expect(api.projectPath).toBe(`${APP}/api`);
    expect(api.fileSize).toBeGreaterThan(0);
  });

  it("skips malformed history lines and invalid session ids", () => {
    fs.writeFileSync(path.join(h.dir, "history.jsonl"),
      `{"display":"ok","project":"${APP}","sessionId":"${A}","timestamp":1}\n{broken\n` +
      `{"display":"bad","project":"${APP}","sessionId":"../../etc/passwd","timestamp":2}\n`);
    expect(readHistoryEntries()).toHaveLength(2);
    expect(discoverSessions(APP).map((s) => s.sessionId)).toEqual([A]);
  });

  it("returns nothing when history.jsonl is missing", () => {
    expect(discoverSessions(APP)).toEqual([]);
  });
});

describe("project dir resolution", () => {
  it("falls back to case-insensitive dir match", () => {
    const upper = path.join(h.dir, "projects", "-HOME-U-APP");
    fs.mkdirSync(upper, { recursive: true });
    const found = findProjectDir(APP);
    // On case-insensitive filesystems (Windows, default macOS) the exact-slug path already resolves
    // to the same directory, so compare case-insensitively there.
    const caseInsensitiveFs = fs.existsSync(path.join(h.dir, "projects", "-home-u-app"));
    if (caseInsensitiveFs) expect(found?.toLowerCase()).toBe(upper.toLowerCase());
    else expect(found).toBe(upper);
  });

  it("ignores a symlinked project dir and symlinked session files", () => {
    const outside = fs.mkdtempSync(path.join(path.dirname(h.dir), "outside-"));
    fs.writeFileSync(path.join(outside, `${A}.jsonl`), JSON.stringify(userEntry("secret")) + "\n");
    fs.symlinkSync(outside, h.projectDir(APP));
    expect(findProjectDir(APP)).toBeUndefined();

    fs.rmSync(h.projectDir(APP));
    fs.mkdirSync(h.projectDir(APP));
    fs.symlinkSync(path.join(outside, `${A}.jsonl`), path.join(h.projectDir(APP), `${A}.jsonl`));
    expect(lookupSessionFileSize(APP, A)).toBe(0);
    expect(readSessionDisplayInfo(APP, A)).toEqual({ customTitle: undefined, firstPrompt: undefined });
  });
});

describe("session file readers", () => {
  it("reads custom title (last wins) and first prompt", () => {
    h.addSession(APP, A, [
      { type: "custom-title", customTitle: "one" },
      userEntry("the first prompt"),
      userEntry("second"),
      { type: "custom-title", customTitle: "two" },
    ]);
    expect(readSessionDisplayInfo(APP, A)).toEqual({ customTitle: "two", firstPrompt: "the first prompt" });
  });

  it("mtime + most recent session", () => {
    h.addSession(APP, A, [userEntry("a")], { mtimeMs: 1_000_000 });
    h.addSession(APP, B, [userEntry("b")], { mtimeMs: 3_000_000 });
    h.addSession(APP, C, [userEntry("c")], { mtimeMs: 2_000_000 });
    fs.writeFileSync(path.join(h.projectDir(APP), "not-a-session.jsonl"), "{}");
    expect(lookupSessionMtime(APP, B)).toBe(3_000_000);
    expect(findMostRecentSessionId(APP)).toBe(B);
  });

  it("launch hints read only the head of a large file", () => {
    const big = Array.from({ length: 2000 }, (_, i) => userEntry(`line ${i}`));
    h.addSession(APP, A, [...big, { type: "permission-mode", permissionMode: "bypassPermissions" }]);
    expect(readSessionLaunchHints(APP, A)).toEqual([]); // beyond first 8 KB → not seen
    h.addSession(APP, B, [{ type: "permission-mode", permissionMode: "bypassPermissions" }, ...big]);
    expect(readSessionLaunchHints(APP, B)).toEqual(["--dangerously-skip-permissions"]);
  });

  it("rejects path traversal session ids everywhere", () => {
    for (const bad of ["../x", "..%2F", A.toUpperCase()]) {
      expect(lookupSessionMtime(APP, bad)).toBe(0);
      expect(readSessionLaunchHints(APP, bad)).toEqual([]);
      expect(readSessionDisplayInfo(APP, bad).firstPrompt).toBeUndefined();
    }
  });
});

describe("historyStamp", () => {
  it("changes when history.jsonl changes, empty when missing", async () => {
    const { historyStamp } = await import("../../src/claude-dir");
    expect(historyStamp()).toBe("");
    h.addHistory([{ display: "a", project: APP, sessionId: A, timestamp: 1 }]);
    const s1 = historyStamp();
    h.addHistory([{ display: "b", project: APP, sessionId: B, timestamp: 2 }]);
    expect(s1).not.toBe("");
    expect(historyStamp()).not.toBe(s1);
  });
});

describe("large session files are read in chunks (head + tail)", () => {
  const filler = (n: number): object[] =>
    Array.from({ length: n }, (_, i) => ({ type: "assistant", message: { content: [{ type: "text", text: `x${i} `.repeat(40) }] } }));

  it("first prompt from the start, latest title from the end of a >2 MB file", async () => {
    const { readSessionDisplayInfo, resolveDisplayName } = await import("../../src/claude-dir");
    const f = h.addSession(APP, A, [
      userEntry("the very first prompt"),
      { type: "custom-title", customTitle: "old name" },
      ...filler(20000),
      { type: "ai-title", aiTitle: "Generated title" },
      { type: "custom-title", customTitle: "current name" },
      { type: "agent-name", agentName: "current name" },
      ...filler(50),
    ]);
    expect(fs.statSync(f).size).toBeGreaterThan(2 * 1024 * 1024);
    const info = readSessionDisplayInfo(APP, A);
    expect(info).toMatchObject({ firstPrompt: "the very first prompt", customTitle: "current name", agentName: "current name", aiTitle: "Generated title" });
    expect(resolveDisplayName(info, A)).toBe("current name");
  });

  it("survives a single multi-megabyte line between the titles and the end", async () => {
    const { readSessionDisplayInfo } = await import("../../src/claude-dir");
    const huge = { type: "user", message: { content: [{ type: "tool_result", content: "y".repeat(5 * 1024 * 1024) }] } };
    h.addSession(APP, B, [userEntry("p"), { type: "custom-title", customTitle: "before huge" }, huge]);
    expect(readSessionDisplayInfo(APP, B).customTitle).toBe("before huge");
  });

  it("aiTitle is used when there is no custom title", async () => {
    const { readSessionDisplayInfo, resolveDisplayName } = await import("../../src/claude-dir");
    h.addSession(APP, C, [userEntry("prompt text"), ...filler(15000), { type: "ai-title", aiTitle: "Auto" }]);
    expect(resolveDisplayName(readSessionDisplayInfo(APP, C), C)).toBe("Auto");
  });
});

describe("findSessionsByName / listProjectSessions (claude --resume <name>)", () => {
  it("maps a session name to its id, using the latest name (renames)", async () => {
    const { findSessionsByName } = await import("../../src/claude-dir");
    h.addSession(APP, A, [userEntry("a"), { type: "custom-title", customTitle: "auditor" }, { type: "agent-name", agentName: "auditor" }]);
    h.addSession(APP, B, [userEntry("b"), { type: "custom-title", customTitle: "developer" }]);
    h.addSession(APP, C, [userEntry("c"), { type: "custom-title", customTitle: "auditor" }, { type: "custom-title", customTitle: "leader" }]);
    expect(findSessionsByName(APP, "auditor")).toEqual([A]);
    expect(findSessionsByName(APP, "developer")).toEqual([B]);
    expect(findSessionsByName(APP, "leader")).toEqual([C]);
    expect(findSessionsByName(APP, "nobody")).toEqual([]);
  });

  it("matches --name (agent-name) and reports ambiguity, newest first", async () => {
    const { findSessionsByName } = await import("../../src/claude-dir");
    h.addSession(APP, A, [{ type: "agent-name", agentName: "dup" }], { mtimeMs: 1_000_000 });
    h.addSession(APP, B, [{ type: "agent-name", agentName: "dup" }], { mtimeMs: 2_000_000 });
    expect(findSessionsByName(APP, "dup")).toEqual([B, A]);
  });

  it("finds the name at the end of a large file", async () => {
    const { findSessionsByName } = await import("../../src/claude-dir");
    const filler = Array.from({ length: 20000 }, (_, i) => ({ type: "assistant", text: `z${i} `.repeat(40) }));
    h.addSession(APP, A, [userEntry("p"), ...filler, { type: "custom-title", customTitle: "big one" }]);
    expect(findSessionsByName(APP, "big one")).toEqual([A]);
  });

  it("listProjectSessions lists valid session files newest first", async () => {
    const { listProjectSessions } = await import("../../src/claude-dir");
    h.addSession(APP, A, [userEntry("a")], { mtimeMs: 1_000_000 });
    h.addSession(APP, B, [userEntry("b")], { mtimeMs: 3_000_000 });
    fs.writeFileSync(path.join(h.projectDir(APP), "innonest-auditor.jsonl"), "{}");
    expect(listProjectSessions(APP).map((f) => f.sessionId)).toEqual([B, A]);
  });
});

describe("several config dirs (claudeResurrect.claudeConfigDirs) — two subscriptions", () => {
  let alter: string;
  beforeEach(() => {
    alter = path.join(path.dirname(h.dir), ".claude-alter");
    fs.mkdirSync(alter, { recursive: true });
  });
  afterEach(async () => {
    const { setClaudeConfigDirs } = await import("../../src/claude-dir");
    setClaudeConfigDirs([]);
  });
  const alterHistory = (lines: object[]): void =>
    fs.writeFileSync(path.join(alter, "history.jsonl"), lines.map((l) => JSON.stringify({ pastedContents: {}, ...l })).join("\n") + "\n");

  it("user's setup: shared projects via symlink, separate history → sessions of BOTH subscriptions are discovered", async () => {
    const { setClaudeConfigDirs, discoverSessions, lookupSessionFileSize, findProjectDirs } = await import("../../src/claude-dir");
    fs.symlinkSync(path.join(h.dir, "projects"), path.join(alter, "projects"));
    h.addHistory([{ display: "sub1", project: APP, sessionId: A, timestamp: 1000 }]);
    alterHistory([{ display: "sub2", project: APP, sessionId: B, timestamp: 2000 }]);
    h.addSession(APP, A, [userEntry("a")]);
    h.addSession(APP, B, [userEntry("b")]);

    // default (only ~/.claude): the second subscription's session has no history entry there, but its
    // session file is in the shared folder → still visible (no-history fallback, prompt from the file)
    const before = discoverSessions(APP);
    expect(before.map((s) => s.sessionId).sort()).toEqual([A, B].sort());
    expect(before.find((s) => s.sessionId === B)?.firstPrompt).toBe("b");

    // configured: both history files are read → the real history entry ("sub2") is used
    setClaudeConfigDirs([h.dir, alter]);
    const sessions = discoverSessions(APP);
    expect(sessions.map((s) => s.sessionId)).toEqual([B, A]);
    expect(sessions[0].firstPrompt).toBe("sub2");
    expect(findProjectDirs(APP)).toHaveLength(1); // shared projects counted once
    expect(lookupSessionFileSize(APP, B)).toBeGreaterThan(0);
  });

  it("history entries of the same session in both files are merged (latest activity wins)", async () => {
    const { setClaudeConfigDirs, discoverSessions } = await import("../../src/claude-dir");
    fs.symlinkSync(path.join(h.dir, "projects"), path.join(alter, "projects"));
    h.addHistory([{ display: "started on sub1", project: APP, sessionId: A, timestamp: 1000 }]);
    alterHistory([{ display: "continued on sub2", project: APP, sessionId: A, timestamp: 5000 }]);
    h.addSession(APP, A, [userEntry("a")]);
    setClaudeConfigDirs([h.dir, alter]);
    const [s] = discoverSessions(APP);
    expect(s).toMatchObject({ sessionId: A, firstPrompt: "started on sub1", lastSeen: 5000 });
  });

  it("separate (non-shared) projects dirs: session files found in either", async () => {
    const { setClaudeConfigDirs, lookupSessionFileSize, readSessionDisplayInfo, findSessionsByName, listProjectSessions } =
      await import("../../src/claude-dir");
    const alterProject = path.join(alter, "projects", "-home-u-app");
    fs.mkdirSync(alterProject, { recursive: true });
    fs.writeFileSync(path.join(alterProject, `${C}.jsonl`),
      [userEntry("from sub2"), { type: "custom-title", customTitle: "sub2 agent" }].map((x) => JSON.stringify(x)).join("\n") + "\n");
    h.addSession(APP, A, [userEntry("from sub1")]);
    setClaudeConfigDirs([h.dir, alter]);
    expect(lookupSessionFileSize(APP, C)).toBeGreaterThan(0);
    expect(readSessionDisplayInfo(APP, C).customTitle).toBe("sub2 agent");
    expect(findSessionsByName(APP, "sub2 agent")).toEqual([C]);
    expect(listProjectSessions(APP).map((f) => f.sessionId).sort()).toEqual([A, C].sort());
  });

  it("a symlinked projects dir is still rejected when dirs are NOT configured explicitly", async () => {
    const { findProjectDir } = await import("../../src/claude-dir");
    const realProjects = fs.mkdtempSync(path.join(path.dirname(h.dir), "elsewhere-"));
    fs.mkdirSync(path.join(realProjects, "-home-u-app"));
    fs.rmSync(path.join(h.dir, "projects"), { recursive: true });
    fs.symlinkSync(realProjects, path.join(h.dir, "projects"));
    expect(findProjectDir(APP)).toBeUndefined();
  });

  it("a symlinked projects dir pointing OUTSIDE the configured dirs is rejected", async () => {
    const { setClaudeConfigDirs, findProjectDirs } = await import("../../src/claude-dir");
    const outside = fs.mkdtempSync(path.join(path.dirname(h.dir), "outside-"));
    fs.mkdirSync(path.join(outside, "-home-u-app"));
    fs.symlinkSync(outside, path.join(alter, "projects"));
    h.addSession(APP, A, [userEntry("a")]);
    setClaudeConfigDirs([h.dir, alter]);
    expect(findProjectDirs(APP)).toEqual([h.projectDir(APP)]);
  });

  it("session file without any history entry is discovered (e.g. history in an unconfigured dir)", async () => {
    const { discoverSessions } = await import("../../src/claude-dir");
    h.addSession(APP, C, [userEntry("orphan prompt"), { type: "custom-title", customTitle: "orphan" }]);
    const [s] = discoverSessions(APP);
    expect(s).toMatchObject({ sessionId: C, firstPrompt: "orphan prompt", customTitle: "orphan" });
    expect(s.fileSize).toBeGreaterThan(0);
  });

  it("historyStamp covers every configured history.jsonl", async () => {
    const { setClaudeConfigDirs, historyStamp } = await import("../../src/claude-dir");
    setClaudeConfigDirs([h.dir, alter]);
    h.addHistory([{ display: "x", project: APP, sessionId: A, timestamp: 1 }]);
    const s1 = historyStamp();
    alterHistory([{ display: "y", project: APP, sessionId: B, timestamp: 2 }]);
    expect(historyStamp()).not.toBe(s1);
  });

  it("~ is expanded and duplicates removed", async () => {
    const { setClaudeConfigDirs, getClaudeDirs } = await import("../../src/claude-dir");
    setClaudeConfigDirs(["~/.claude", "~/.claude", " ", h.dir]);
    expect(getClaudeDirs()).toEqual([path.join(os.homedir(), ".claude"), h.dir]);
  });
});

describe("all projects: only STARTABLE sessions (claude-context-sync parity)", () => {
  const D = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const E = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const F = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  const G = "abababab-abab-4bab-8bab-abababababab";
  let realApp: string;
  let realOther: string;
  beforeEach(() => {
    // real, existing project directories (startable sessions need an existing cwd)
    realApp = fs.mkdtempSync(path.join(path.dirname(h.dir), "proj-app-"));
    realOther = fs.mkdtempSync(path.join(path.dirname(h.dir), "proj-other-"));
  });
  const conv = (cwd: string, prompt = "hello"): object[] => [
    { type: "permission-mode", permissionMode: "default" },
    { type: "user", message: { role: "user", content: prompt }, cwd },
    { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "hi" }] }, cwd },
  ];

  it("lists startable sessions of every project, with their cwd", async () => {
    const { listAllSessionFiles, toStartable } = await import("../../src/claude-dir");
    h.addSession(realApp, A, conv(realApp, "app prompt"));
    h.addSession(realOther, B, conv(realOther, "other prompt"));
    const startable = listAllSessionFiles().map(toStartable).filter((x) => x !== undefined);
    expect(startable.map((s) => [s!.sessionId, s!.cwd, s!.firstPrompt]).sort()).toEqual(
      [[A, realApp, "app prompt"], [B, realOther, "other prompt"]].sort());
  });

  it("hides everything that cannot be resumed", async () => {
    const { listAllSessionFiles, toStartable } = await import("../../src/claude-dir");
    h.addSession(realApp, A, conv(realApp)); // the only startable one
    const dir = h.projectDir(realApp);
    fs.writeFileSync(path.join(dir, `${B}.jsonl`), ""); // empty
    fs.writeFileSync(path.join(dir, "agent-1234.jsonl"), JSON.stringify(conv(realApp)[1]) + "\n"); // not a UUID
    h.addSession(realApp, C, [{ type: "custom-title", customTitle: "named, never used" }, { type: "mode", mode: "normal", cwd: realApp }]); // no conversation
    h.addSession(realApp, D, [{ type: "user", message: { role: "user", content: "no cwd" } }]); // no cwd
    h.addSession(path.join(realApp, "gone"), E, conv(path.join(realApp, "gone"))); // cwd does not exist
    fs.writeFileSync(path.join(dir, `${F}.jsonl`), conv(realOther).map((x) => JSON.stringify(x)).join("\n") + "\n"); // wrong folder
    fs.symlinkSync(path.join(dir, `${A}.jsonl`), path.join(dir, `${G}.jsonl`)); // symlink
    const ids = listAllSessionFiles().map(toStartable).filter(Boolean).map((s) => s!.sessionId);
    expect(ids).toEqual([A]);
  });

  it("isStartableSession for tracked sessions; head cache follows appends", async () => {
    const { isStartableSession } = await import("../../src/claude-dir");
    h.addSession(realApp, A, [{ type: "custom-title", customTitle: "x", cwd: realApp }]);
    expect(isStartableSession(realApp, A)).toBe(false);
    fs.appendFileSync(path.join(h.projectDir(realApp), `${A}.jsonl`), JSON.stringify(conv(realApp)[1]) + "\n");
    expect(isStartableSession(realApp, A)).toBe(true);
    expect(isStartableSession(path.join(realApp, "missing"), A)).toBe(false);
  });

  it("with two config dirs sharing projects, each session once", async () => {
    const { setClaudeConfigDirs, listAllSessionFiles } = await import("../../src/claude-dir");
    const alter = path.join(path.dirname(h.dir), ".claude-alter");
    fs.mkdirSync(alter);
    fs.symlinkSync(path.join(h.dir, "projects"), path.join(alter, "projects"));
    h.addSession(realApp, A, conv(realApp));
    setClaudeConfigDirs([h.dir, alter]);
    try {
      expect(listAllSessionFiles().map((f) => f.sessionId)).toEqual([A]);
    } finally {
      setClaudeConfigDirs([]);
    }
  });

  it("parseSessionHead", async () => {
    const { parseSessionHead } = await import("../../src/claude-dir");
    expect(parseSessionHead(conv("/x", "p").map((x) => JSON.stringify(x)).join("\n")))
      .toEqual({ cwd: "/x", firstPrompt: "p", hasConversation: true });
    expect(parseSessionHead('{"type":"mode"}\n{bro')).toEqual({ cwd: undefined, firstPrompt: undefined, hasConversation: false });
  });
});

describe("session registry (<config>/sessions/<pid>.json)", () => {
  it("reads valid records, ignores junk, reads a shared sessions dir once", async () => {
    const { readSessionRegistry, setClaudeConfigDirs, parseSessionRegistryRecord } = await import("../../src/claude-dir");
    const sessions = path.join(h.dir, "sessions");
    fs.mkdirSync(sessions);
    fs.writeFileSync(path.join(sessions, "123.json"), JSON.stringify({ pid: 123, sessionId: A, cwd: "/w", name: "n", procStart: "555", status: "busy" }));
    fs.writeFileSync(path.join(sessions, "124.json"), JSON.stringify({ pid: 999, sessionId: B })); // pid ≠ file name
    fs.writeFileSync(path.join(sessions, "125.json"), "{broken");
    fs.writeFileSync(path.join(sessions, "126.json"), JSON.stringify({ pid: 126, sessionId: "not-a-uuid" }));
    fs.writeFileSync(path.join(sessions, "127.abc.key"), "secret"); // key files are never read
    const alter = path.join(path.dirname(h.dir), ".claude-alter");
    fs.mkdirSync(alter);
    fs.symlinkSync(sessions, path.join(alter, "sessions"));
    setClaudeConfigDirs([h.dir, alter]);
    try {
      expect(readSessionRegistry()).toEqual([{ pid: 123, sessionId: A, cwd: "/w", name: "n", procStart: "555", status: "busy" }]);
    } finally {
      setClaudeConfigDirs([]);
    }
    expect(parseSessionRegistryRecord(JSON.stringify({ pid: 5, sessionId: A, procStart: 77 }))?.procStart).toBe("77");
    // waitingFor only with status "waiting"; bad statusUpdatedAt dropped
    expect(parseSessionRegistryRecord(JSON.stringify({ pid: 5, sessionId: A, status: "idle", waitingFor: "x", statusUpdatedAt: "1" })))
      .toEqual({ pid: 5, sessionId: A, status: "idle" });
  });

  it("watchSessionRegistry fires when a registry file is written; dispose stops it", async () => {
    const { watchSessionRegistry, setClaudeConfigDirs } = await import("../../src/claude-dir");
    const sessions = path.join(h.dir, "sessions");
    fs.mkdirSync(sessions);
    setClaudeConfigDirs([h.dir]);
    let calls = 0;
    const stop = watchSessionRegistry(() => calls++);
    try {
      fs.writeFileSync(path.join(sessions, "321.json"), JSON.stringify({ pid: 321, sessionId: A, status: "busy" }));
      await vi.waitFor(() => expect(calls).toBeGreaterThan(0), { timeout: 2000 });
    } finally {
      stop();
      setClaudeConfigDirs([]);
    }
    const before = calls;
    fs.writeFileSync(path.join(sessions, "322.json"), "{}");
    await new Promise((r) => setTimeout(r, 200));
    expect(calls).toBe(before);
  });
});
