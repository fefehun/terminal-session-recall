/**
 * Contract tests: pin the Claude CLI formats this extension depends on.
 * Fixtures mirror the real on-disk shapes of the CLI version in the folder name
 * (sanitized). When the CLI changes, add a new fixture folder and keep both passing,
 * or update docs/cli-compatibility.md with the break.
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  parseSessionDisplayInfo,
  parseLaunchHints,
  isValidSessionId,
  readSessionDisplayInfoByFile,
  parseSessionRegistryRecord,
  resolveDisplayName,
} from "./claude-dir";
import { parseStatStartTime } from "./process-inspector";
import { buildClaudeCommand } from "./command-builder";
import type { HistoryEntry } from "./types";

const FIXTURES = path.join(__dirname, "__fixtures__");
const versions = fs.readdirSync(FIXTURES).filter((d) => d.startsWith("cli-"));

describe.each(versions)("Claude CLI format contract (%s)", (version) => {
  const dir = path.join(FIXTURES, version);
  const read = (f: string): string => fs.readFileSync(path.join(dir, f), "utf-8");

  it("history.jsonl entries have the fields we read", () => {
    const entries = read("history.jsonl").trim().split("\n").map((l) => JSON.parse(l) as HistoryEntry);
    for (const e of entries) {
      expect(typeof e.display).toBe("string");
      expect(typeof e.timestamp).toBe("number");
      expect(typeof e.project).toBe("string");
      expect(isValidSessionId(e.sessionId)).toBe(true);
    }
  });

  it("session JSONL yields custom title and first prompt", () => {
    const info = parseSessionDisplayInfo(read("session.jsonl"));
    expect(info.customTitle).toBe("login bugfix");
    expect(info.firstPrompt).toBe("Fix the login bug please");
    expect(info.agentName).toBe("login bugfix"); // --name
    expect(info.aiTitle).toBe("Fix login bug");
  });

  it("session JSONL exposes permissionMode for adopt", () => {
    expect(parseLaunchHints(read("session.jsonl"))).toEqual(["--dangerously-skip-permissions"]);
  });

  // cli-compatibility #6b: names repeat in the file; the LAST one is current (read from the tail)
  it("renamed session: the chunked tail reader returns the latest names", () => {
    const info = readSessionDisplayInfoByFile(path.join(dir, "session-renamed.jsonl"));
    expect(info.customTitle).toBe("auth refactor");
    expect(info.agentName).toBe("auth refactor");
    expect(info.aiTitle).toBe("Refactor auth");
    expect(info.firstPrompt).toBe("Refactor the auth module");
    expect(resolveDisplayName(info, "fallback")).toBe("auth refactor");
  });

  // cli-compatibility #6c: <config>/sessions/<pid>.json process registry
  it("process registry record yields pid, sessionId, cwd, name, procStart", () => {
    const sessionsDir = path.join(dir, "sessions");
    const files = fs.readdirSync(sessionsDir).filter((f) => /^\d+\.json$/.test(f));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const rec = parseSessionRegistryRecord(fs.readFileSync(path.join(sessionsDir, f), "utf-8"));
      expect(rec).toBeDefined();
      expect(`${rec?.pid}.json`).toBe(f); // file name = pid
      expect(isValidSessionId(rec?.sessionId ?? "")).toBe(true);
      expect(typeof rec?.cwd).toBe("string");
      expect(typeof rec?.name).toBe("string");
      expect(rec?.procStart).toMatch(/^\d+$/);
    }
  });

  it("registry procStart equals field 22 (starttime) of /proc/<pid>/stat", () => {
    const rec = parseSessionRegistryRecord(read("sessions/4242.json"));
    expect(parseStatStartTime(read("proc-stat.txt"))).toBe(rec?.procStart);
  });
});

// cli-compatibility #6d: registry status (CLI 2.1.336) — what the session is doing
describe("process registry status contract (CLI 2.1.336)", () => {
  const dir = path.join(FIXTURES, "registry-cli-2.1.336");
  const rec = (pid: number) => parseSessionRegistryRecord(fs.readFileSync(path.join(dir, `${pid}.json`), "utf-8"));

  it("status is one of busy / waiting / idle / shell; waitingFor and statusUpdatedAt are read", () => {
    expect(rec(1001)).toMatchObject({ status: "busy", statusUpdatedAt: 1796397519683 });
    expect(rec(1001)?.waitingFor).toBeUndefined();
    expect(rec(1002)).toMatchObject({ status: "waiting", waitingFor: "input needed" });
    expect(rec(1003)?.status).toBe("idle");
    expect(rec(1004)?.status).toBe("shell");
  });

  it("an unknown status value is dropped (the record itself stays usable)", () => {
    const text = fs.readFileSync(path.join(dir, "1001.json"), "utf-8").replace('"busy"', '"thinking"');
    const r = parseSessionRegistryRecord(text);
    expect(r?.sessionId).toBe("33333333-3333-4333-8333-333333333333");
    expect(r?.status).toBeUndefined();
  });
});

describe("project directory slug", () => {
  // CLI: path.replace(/[^a-zA-Z0-9]/g, "-") — verified on 2.1.334
  it("matches the CLI naming scheme", () => {
    const slug = "/home/code/workspaces/terminal-session-recall".replace(/[^a-zA-Z0-9]/g, "-");
    expect(slug).toBe("-home-code-workspaces-terminal-session-recall");
  });
});

describe("CLI flags we emit", () => {
  // Verified present in `claude --help` on 2.1.334
  const id = "11111111-1111-4111-8111-111111111111";
  it.each([
    [{ kind: "new", sessionId: id } as const, `claude --session-id ${id}`],
    [{ kind: "resume", sessionId: id } as const, `claude --resume ${id}`],
    [{ kind: "continue" } as const, "claude --continue"],
  ])("%o", (mode, expected) => {
    expect(buildClaudeCommand({ claudePath: "claude", mode })).toBe(expected);
  });
});
