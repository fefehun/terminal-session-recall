import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  shellEscape,
  buildClaudeCommand,
  wrapCommand,
  prefixedName,
  splitArgs,
  withCwd,
  withEnv,
  DEFAULT_SHELL_WRAPPER,
} from "./command-builder";

const ID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";

/** Ask a real POSIX shell how it tokenizes a string (skipped on Windows). */
function shellWords(cmd: string): string[] {
  const out = execFileSync("sh", ["-c", `for a in ${cmd}; do printf '%s\\0' "$a"; done`], {
    encoding: "utf-8",
  });
  return out.split("\0").slice(0, -1);
}
const posix = process.platform !== "win32";

describe("shellEscape", () => {
  it("leaves safe words unquoted", () => {
    expect(shellEscape("--model")).toBe("--model");
    expect(shellEscape("/usr/bin/claude")).toBe("/usr/bin/claude");
  });

  it("quotes spaces and metacharacters", () => {
    expect(shellEscape("a b")).toBe("'a b'");
    expect(shellEscape("$(rm -rf /)")).toBe("'$(rm -rf /)'");
    expect(shellEscape("x;y")).toBe("'x;y'");
  });

  it("escapes embedded single quotes", () => {
    expect(shellEscape("it's")).toBe("'it'\\''s'");
  });

  it("represents empty string as ''", () => {
    expect(shellEscape("")).toBe("''");
  });

  it.runIf(posix)("round-trips through a real shell", () => {
    const nasty = ["a b", "it's", "$(id)", "`id`", "x;y", "\"q\"", "*"];
    for (const s of nasty) {
      expect(execFileSync("sh", ["-c", `printf %s ${shellEscape(s)}`], { encoding: "utf-8" })).toBe(s);
    }
  });
});

describe("buildClaudeCommand", () => {
  it("builds new-session command", () => {
    expect(buildClaudeCommand({ claudePath: "claude", mode: { kind: "new", sessionId: ID } }))
      .toBe(`claude --session-id ${ID}`);
  });

  it("builds resume command with escaped extra args", () => {
    expect(
      buildClaudeCommand({
        claudePath: "claude",
        mode: { kind: "resume", sessionId: ID },
        extraArgs: ["--model", "opus", "--append-system-prompt", "be brief; ok"],
      }),
    ).toBe(`claude --resume ${ID} --model opus --append-system-prompt 'be brief; ok'`);
  });

  it("builds continue command", () => {
    expect(buildClaudeCommand({ claudePath: "claude", mode: { kind: "continue" } }))
      .toBe("claude --continue");
  });
});

describe("wrapCommand", () => {
  const cmd = `claude --resume ${ID} --append-system-prompt 'a b'`;

  it("returns cmd unchanged without userName", () => {
    expect(wrapCommand({ cmd, cwd: "/x" })).toBe(cmd);
  });

  it("returns cmd unchanged with empty template", () => {
    expect(wrapCommand({ cmd, cwd: "/x", userName: "bob", shellWrapper: "  " })).toBe(cmd);
  });

  it("uses default su wrapper with {script} as one shell word", () => {
    const wrapped = wrapCommand({ cmd, cwd: "/home/my dir", userName: "bob" });
    expect(wrapped.startsWith("su - bob -c '")).toBe(true);
    expect(DEFAULT_SHELL_WRAPPER).toContain("{script}");
  });

  it.runIf(posix)("default wrapper yields exactly 4 shell words, script intact", () => {
    const wrapped = wrapCommand({ cmd, cwd: "/home/my dir", userName: "bob" });
    const words = shellWords(wrapped);
    expect(words.slice(0, 3)).toEqual(["su", "-", "bob"]);
    expect(words).toHaveLength(5);
    expect(words[3]).toBe("-c");
    expect(words[4]).toBe(`cd '/home/my dir' && ${cmd}`);
  });

  it("escapes user and cwd placeholders (injection-safe)", () => {
    const wrapped = wrapCommand({
      cmd: "claude",
      cwd: "/tmp/$(id)",
      userName: "bob;rm -rf /",
      shellWrapper: "sudo -u {user} sh -c 'cd {cwd}'",
    });
    expect(wrapped).toContain("'bob;rm -rf /'");
    expect(wrapped).toContain("'/tmp/$(id)'");
  });

  it("does not re-substitute placeholders appearing inside values", () => {
    const wrapped = wrapCommand({
      cmd: "claude",
      cwd: "/tmp/{user}",
      userName: "bob",
      shellWrapper: "X {cwd} {user}",
    });
    expect(wrapped).toBe("X '/tmp/{user}' bob");
  });

  it("is not affected by $& replacement patterns in values", () => {
    const wrapped = wrapCommand({ cmd: "echo $&", cwd: "/x", userName: "bob", shellWrapper: "{cmd}" });
    expect(wrapped).toBe("echo $&");
  });
});

describe.runIf(process.platform !== "win32")("withCwd (reused terminal)", () => {
  it("changes to the directory (even with spaces/quotes) before running the command — real shell", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsr cwd 'x'-"));
    try {
      const out = execFileSync("sh", ["-c", withCwd("pwd -P", dir)], { encoding: "utf-8" }).trim();
      expect(out).toBe(fs.realpathSync(dir));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not run the command if the directory is missing", () => {
    expect(() => execFileSync("sh", ["-c", withCwd("echo ran", "/nonexistent/tsr")], { encoding: "utf-8", stdio: "pipe" }))
      .toThrow();
  });
});

describe("withEnv (config dir per launch, XVII)", () => {
  it("prefixes escaped variables; undefined values are skipped; bad names rejected", () => {
    expect(withEnv("claude", { CLAUDE_CONFIG_DIR: "/home/u/.claude-alter" })).toBe("CLAUDE_CONFIG_DIR=/home/u/.claude-alter claude");
    expect(withEnv("claude", { CLAUDE_CONFIG_DIR: undefined })).toBe("claude");
    expect(() => withEnv("claude", { "A;rm": "x" })).toThrow();
  });

  it.runIf(process.platform !== "win32")("the variable reaches the command, also inside the su-style {script} wrapper — real shell", () => {
    const dir = "/tmp/tsr dir 'q' $(echo no)";
    // the child process reads its environment (like claude does)
    const cmd = withEnv(`sh -c ${shellEscape('printf %s "$CLAUDE_CONFIG_DIR"')}`, { CLAUDE_CONFIG_DIR: dir });
    expect(execFileSync("sh", ["-c", cmd], { encoding: "utf-8" })).toBe(dir);
    // like `su - u -c {script}`: here `sh -c {script}` — the env prefix is part of the single escaped word
    const wrapped = wrapCommand({ cmd, cwd: "/", userName: "x", shellWrapper: "sh -c {script}" });
    expect(execFileSync("sh", ["-c", wrapped], { encoding: "utf-8" })).toBe(dir);
  });
});

describe.runIf(process.platform !== "win32")("withEnv: several variables (global + preset env, XX) — real shell", () => {
  it("every variable reaches the child, values with spaces/quotes/$() intact, also inside the {script} wrapper", () => {
    const env = { TSR_A: "plain", TSR_B: "two words 'q' $(echo no)", TSR_C: "" };
    const child = `sh -c ${shellEscape('printf "%s|%s|%s" "$TSR_A" "$TSR_B" "$TSR_C"')}`;
    const expected = "plain|two words 'q' $(echo no)|";
    expect(execFileSync("sh", ["-c", withEnv(child, env)], { encoding: "utf-8" })).toBe(expected);
    const wrapped = wrapCommand({ cmd: withEnv(child, env), cwd: "/", userName: "x", shellWrapper: "sh -c {script}" });
    expect(execFileSync("sh", ["-c", wrapped], { encoding: "utf-8" })).toBe(expected);
  });
});

describe("prefixedName / splitArgs", () => {
  it("prefixes only when user set", () => {
    expect(prefixedName("T", "bob")).toBe("[bob] T");
    expect(prefixedName("T")).toBe("T");
  });

  it("splits args on whitespace", () => {
    expect(splitArgs("  --model   opus ")).toEqual(["--model", "opus"]);
    expect(splitArgs("   ")).toEqual([]);
  });
});
