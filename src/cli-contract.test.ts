/**
 * Contract tests: pin the Claude CLI formats this extension depends on.
 * Fixtures mirror the real on-disk shapes of the CLI version in the folder name
 * (sanitized). When the CLI changes, add a new fixture folder and keep both passing,
 * or update docs/cli-compatibility.md with the break.
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseSessionDisplayInfo, parseLaunchHints, isValidSessionId } from "./claude-dir";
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
