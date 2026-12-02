/**
 * End-to-end: the command lines the extension builds are executed by a real POSIX shell
 * and land in the FAKE claude with exactly the intended argv/cwd. No real CLI involved.
 */
import { describe, it, expect, beforeAll } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { buildClaudeCommand, wrapCommand } from "../../src/command-builder";
import { assertFakeClaude, fakeEnv, readLog, runShell, tempLog, FAKE_CLAUDE } from "../helpers/fake-claude";

const ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const posix = process.platform !== "win32";

describe.runIf(posix)("launch command → real shell → fake claude", () => {
  let workdir: string;
  beforeAll(() => {
    workdir = fs.mkdtempSync(path.join(process.env.TSR_TEST_SANDBOX!, "work dir '$(x)'-"));
    assertFakeClaude(fakeEnv());
  });

  it.each([
    ["new", { kind: "new", sessionId: ID } as const, ["--session-id", ID]],
    ["resume", { kind: "resume", sessionId: ID } as const, ["--resume", ID]],
    ["continue", { kind: "continue" } as const, ["--continue"]],
  ])("%s mode", (_n, mode, expected) => {
    const log = tempLog();
    const cmd = buildClaudeCommand({ claudePath: "claude", mode });
    const r = runShell(cmd, fakeEnv({ FAKE_CLAUDE_LOG: log }), workdir);
    expect(r.status).toBe(0);
    expect(readLog(log)).toEqual([expect.objectContaining({ argv: expected, cwd: fs.realpathSync(workdir) })]);
  });

  it("hostile extra args arrive verbatim, nothing gets executed", () => {
    const log = tempLog();
    const marker = path.join(path.dirname(log), "pwned");
    const nasty = ["--append-system-prompt", `x; touch ${marker}`, "$(touch " + marker + ")", "`id`", "it's", "a  b", "*"];
    const cmd = buildClaudeCommand({ claudePath: "claude", mode: { kind: "resume", sessionId: ID }, extraArgs: nasty });
    runShell(cmd, fakeEnv({ FAKE_CLAUDE_LOG: log }), workdir);
    expect(readLog(log)[0].argv).toEqual(["--resume", ID, ...nasty]);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("absolute claudePath works", () => {
    const log = tempLog();
    runShell(buildClaudeCommand({ claudePath: FAKE_CLAUDE, mode: { kind: "continue" } }), fakeEnv({ FAKE_CLAUDE_LOG: log }));
    expect(readLog(log)).toHaveLength(1);
  });

  it("default su wrapper: cd into cwd (with spaces/quotes), run as user, args intact", () => {
    const log = tempLog();
    const suLog = path.join(path.dirname(log), "su.log");
    const cmd = buildClaudeCommand({ claudePath: FAKE_CLAUDE, mode: { kind: "resume", sessionId: ID }, extraArgs: ["--model", "a b"] });
    const wrapped = wrapCommand({ cmd, cwd: workdir, userName: "bob" });
    const r = runShell(wrapped, fakeEnv({ FAKE_CLAUDE_LOG: log, FAKE_SU_LOG: suLog }, { withFakeSu: true }), "/");
    expect(r.stderr).toBe("");
    expect(fs.readFileSync(suLog, "utf-8").trim()).toBe("bob");
    expect(readLog(log)[0]).toMatchObject({ argv: ["--resume", ID, "--model", "a b"], cwd: fs.realpathSync(workdir) });
  });

  it("custom wrapper with {user}/{cwd}/{cmd} placeholders", () => {
    const log = tempLog();
    const suLog = path.join(path.dirname(log), "su.log");
    const wrapped = wrapCommand({
      cmd: buildClaudeCommand({ claudePath: FAKE_CLAUDE, mode: { kind: "continue" } }),
      cwd: workdir,
      userName: "alice",
      shellWrapper: "cd {cwd} && su - {user} -c \"{cmd}\"",
    });
    runShell(wrapped, fakeEnv({ FAKE_CLAUDE_LOG: log, FAKE_SU_LOG: suLog }, { withFakeSu: true }), "/");
    expect(fs.readFileSync(suLog, "utf-8").trim()).toBe("alice");
    expect(readLog(log)[0].argv).toEqual(["--continue"]);
  });

  it("fake claude answers the resume dialog over stdin", () => {
    const log = tempLog();
    const r = runShell(`printf '1\\n' | claude --resume ${ID}`, fakeEnv({ FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_DIALOG: "1" }));
    expect(r.stdout).toMatch(/Resume from summary/);
    expect(readLog(log)[0].answer).toBe("1");
  });
});
