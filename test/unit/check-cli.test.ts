/** scripts/check-cli-compat.mjs run against the fake CLI and a temporary Claude home. */
import { describe, it, expect, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { REPO, FAKE_CLAUDE, fakeEnv } from "../helpers/fake-claude";
import { makeClaudeHome, userEntry, type ClaudeHome } from "../helpers/claude-home";

const SCRIPT = path.join(REPO, "scripts/check-cli-compat.mjs");
const ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const run = (args: string[], env: NodeJS.ProcessEnv) =>
  spawnSync(process.execPath, [SCRIPT, ...args], { env, encoding: "utf-8", timeout: 20_000 });

let h: ClaudeHome | undefined;
afterEach(() => { h?.cleanup(); h = undefined; });

describe.runIf(process.platform !== "win32")("check:cli", () => {
  it("--flags-only passes with a CLI that has the flags", () => {
    const r = run(["--flags-only", FAKE_CLAUDE], fakeEnv());
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("9.9.9");
  });

  it("fails when a required flag disappears", () => {
    const dir = fs.mkdtempSync(path.join(process.env.TSR_TEST_SANDBOX!, "oldcli-"));
    const old = path.join(dir, "claude");
    fs.writeFileSync(old, "#!/bin/sh\n[ \"$1\" = --version ] && echo '0.1 (Claude Code)' || echo '  -r, --resume'\n");
    fs.chmodSync(old, 0o755);
    const r = run(["--flags-only", old], fakeEnv());
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/--session-id missing/);
  });

  it("full check passes on a well-formed temp Claude home", () => {
    h = makeClaudeHome();
    h.addHistory([{ display: "x", project: "/home/u/app", sessionId: ID, timestamp: 1 }]);
    h.addSession("/home/u/app", ID, [
      { type: "permission-mode", permissionMode: "default" },
      userEntry("hello"),
      { type: "custom-title", customTitle: "t" },
    ]);
    const r = run([FAKE_CLAUDE], fakeEnv({ CLAUDE_CONFIG_DIR: h.dir }));
    expect(r.stdout).toContain("All required checks passed");
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain("hello"); // never prints conversation content
  });

  it("full check fails on a broken history format", () => {
    h = makeClaudeHome();
    fs.writeFileSync(path.join(h.dir, "history.jsonl"), JSON.stringify({ text: "x", when: 1 }) + "\n");
    const r = run([FAKE_CLAUDE], fakeEnv({ CLAUDE_CONFIG_DIR: h.dir }));
    expect(r.status).toBe(1);
  });
});

describe.runIf(process.platform !== "win32")("check:cli with several --config-dir", () => {
  it("checks every given config dir (shared projects via symlink)", () => {
    h = makeClaudeHome();
    const alter = path.join(path.dirname(h.dir), ".claude-alter");
    fs.mkdirSync(alter);
    fs.symlinkSync(path.join(h.dir, "projects"), path.join(alter, "projects"));
    h.addHistory([{ display: "x", project: "/home/u/app", sessionId: ID, timestamp: 1 }]);
    fs.copyFileSync(path.join(h.dir, "history.jsonl"), path.join(alter, "history.jsonl"));
    h.addSession("/home/u/app", ID, [userEntry("hello"), { type: "custom-title", customTitle: "t" }]);
    const r = run(["--config-dir", h.dir, "--config-dir", alter, FAKE_CLAUDE], fakeEnv());
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`[${h.dir}] history.jsonl`);
    expect(r.stdout).toContain(`[${alter}] history.jsonl`);
  });

  it("fails if one of the dirs is broken", () => {
    h = makeClaudeHome();
    const broken = path.join(path.dirname(h.dir), ".claude-broken");
    fs.mkdirSync(broken);
    h.addHistory([{ display: "x", project: "/home/u/app", sessionId: ID, timestamp: 1 }]);
    h.addSession("/home/u/app", ID, [userEntry("hello")]);
    const r = run(["--config-dir", h.dir, "--config-dir", broken, FAKE_CLAUDE], fakeEnv());
    expect(r.status).toBe(1);
  });
});
