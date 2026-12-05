import { describe, it, expect } from "vitest";
import {
  configDirEnv, configDirFromEnv, configDirLabel, effectiveConfigDir, matchConfigured, orderChoices, sameDir,
} from "./config-dir-choice";

// /home/u/.claude-link → /home/u/.claude
const real = (p: string): string => (p === "/home/u/.claude-link" ? "/home/u/.claude" : p);
const A = "/home/u/.claude";
const B = "/home/u/.claude-alter";
const C = "/home/u/.claude-third";

describe("config-dir-choice", () => {
  it("sameDir: symlinks and trailing slashes", () => {
    expect(sameDir("/home/u/.claude-link", A, real)).toBe(true);
    expect(sameDir(`${B}/`, B, real)).toBe(true);
    expect(sameDir(A, B, real)).toBe(false);
    expect(sameDir("/x", "/x", () => { throw new Error("missing"); })).toBe(true);
  });

  it("matchConfigured returns the configured spelling", () => {
    expect(matchConfigured("/home/u/.claude-link", [A, B], real)).toBe(A);
    expect(matchConfigured("/elsewhere", [A, B], real)).toBeUndefined();
  });

  it("effectiveConfigDir: fixed > last used (in order) > default; unknown dirs ignored", () => {
    const base = { configured: [A, B, C], defaultDir: A };
    expect(effectiveConfigDir({ ...base, lastUsed: [] }, real)).toBe(A);
    expect(effectiveConfigDir({ ...base, lastUsed: [undefined, B] }, real)).toBe(B);
    expect(effectiveConfigDir({ ...base, lastUsed: [C, B] }, real)).toBe(C);
    expect(effectiveConfigDir({ ...base, fixed: B, lastUsed: [C] }, real)).toBe(B);
    expect(effectiveConfigDir({ ...base, fixed: "/gone", lastUsed: ["/gone2", C] }, real)).toBe(C);
    // default dir not in the list → first configured
    expect(effectiveConfigDir({ configured: [B, C], defaultDir: A, lastUsed: [] }, real)).toBe(B);
  });

  it("orderChoices: preselected first, rest in configured order", () => {
    expect(orderChoices([A, B, C], C, real)).toEqual([C, A, B]);
    expect(orderChoices([A, B], A, real)).toEqual([A, B]);
  });

  it("configDirEnv: no variable for the default dir (it would switch ~/.claude.json)", () => {
    expect(configDirEnv(A, A, real)).toBeUndefined();
    expect(configDirEnv("/home/u/.claude-link", A, real)).toBeUndefined();
    expect(configDirEnv(B, A, real)).toBe(B);
    expect(configDirEnv(undefined, A, real)).toBeUndefined();
  });

  it("configDirFromEnv: unset → default, unreadable → unknown", () => {
    expect(configDirFromEnv(null, A)).toBe(A);
    expect(configDirFromEnv("", A)).toBe(A);
    expect(configDirFromEnv(` ${B} `, A)).toBe(B);
    expect(configDirFromEnv(undefined, A)).toBeUndefined();
  });

  it("configDirLabel", () => {
    expect(configDirLabel(`${B}/`)).toBe(".claude-alter");
  });
});
