import { describe, it, expect } from "vitest";
import { formatEnvText, isValidEnvName, mergeEnv, parseEnvText, sanitizeEnv } from "./env-vars";

describe("env-vars (XX)", () => {
  it("isValidEnvName: shell names only, CLAUDE_CONFIG_DIR reserved (config dir setting, rule 10b)", () => {
    expect(isValidEnvName("DISABLE_TELEMETRY")).toBe(true);
    expect(isValidEnvName("_x1")).toBe(true);
    expect(isValidEnvName("1X")).toBe(false);
    expect(isValidEnvName("A-B")).toBe(false);
    expect(isValidEnvName("A;rm -rf")).toBe(false);
    expect(isValidEnvName("CLAUDE_CONFIG_DIR")).toBe(false);
  });

  it("parseEnvText: NAME=value lines; = and spaces in values kept; comments/blank/invalid dropped; later wins", () => {
    expect(parseEnvText("A=1\r\n# c\n\nB = x=y z \nbad line\n=v\nCLAUDE_CONFIG_DIR=/x\nA=2")).toEqual({ A: "2", B: " x=y z" });
  });

  it("sanitizeEnv: object (strings/numbers/booleans) or text; anything else → {}", () => {
    expect(sanitizeEnv({ A: "1", N: 2, F: false, O: {}, "B C": "x", CLAUDE_CONFIG_DIR: "/x" })).toEqual({ A: "1", N: "2", F: "false" });
    expect(sanitizeEnv("A=1")).toEqual({ A: "1" });
    expect(sanitizeEnv(["A=1"])).toEqual({});
    expect(sanitizeEnv(null)).toEqual({});
  });

  it("formatEnvText round-trips through parseEnvText", () => {
    const env = { A: "1", B: "has = and space" };
    expect(parseEnvText(formatEnvText(env))).toEqual(env);
    expect(formatEnvText(undefined)).toBe("");
  });

  it("mergeEnv: global first, the preset wins; empty value overrides", () => {
    expect(mergeEnv({ A: "g", B: "g" }, { B: "p", C: "" })).toEqual({ A: "g", B: "p", C: "" });
    expect(mergeEnv(undefined, undefined)).toEqual({});
  });
});
