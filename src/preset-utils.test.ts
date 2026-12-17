import { describe, it, expect } from "vitest";
import { sanitizePresets, stripUserPrefix, applyRenameToPresets } from "./preset-utils";

const ID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";

describe("sanitizePresets", () => {
  it("rejects non-arrays and invalid entries", () => {
    expect(sanitizePresets("x")).toEqual([]);
    expect(sanitizePresets([null, 1, { label: "a" }, { cwd: "/x" }])).toEqual([]);
  });

  it("keeps valid fields, drops empty/unknown ones", () => {
    const out = sanitizePresets([
      {
        label: " API ",
        cwd: "/w/api",
        sessionId: "",
        args: ["--model", 3, "", "opus"],
        terminalName: "  ",
        autoLaunch: "yes",
        evil: "<script>",
        _sessionExists: true,
      },
    ]);
    expect(out).toEqual([{ label: "API", cwd: "/w/api", args: ["--model", "opus"] }]);
  });

  it("keeps configDir (fixed subscription) when a non-empty string", () => {
    expect(sanitizePresets([{ label: "a", cwd: "/", configDir: " /c/.claude-alter " }])[0].configDir).toBe("/c/.claude-alter");
    expect(sanitizePresets([{ label: "a", cwd: "/", configDir: "" }])[0]).toEqual({ label: "a", cwd: "/" });
    expect(sanitizePresets([{ label: "a", cwd: "/", configDir: 5 }])[0]).toEqual({ label: "a", cwd: "/" });
  });

  it("keeps env (object or NAME=value text from the webview), drops invalid / reserved names", () => {
    expect(sanitizePresets([{ label: "a", cwd: "/", env: { A: "1", "bad name": "x", CLAUDE_CONFIG_DIR: "/c" } }])[0].env).toEqual({ A: "1" });
    expect(sanitizePresets([{ label: "a", cwd: "/", env: "A=1\nB=two words" }])[0].env).toEqual({ A: "1", B: "two words" });
    expect(sanitizePresets([{ label: "a", cwd: "/", env: {} }])[0]).toEqual({ label: "a", cwd: "/" });
  });

  it("keeps autoLaunch only when strictly true", () => {
    expect(sanitizePresets([{ label: "a", cwd: "/", autoLaunch: true }])[0].autoLaunch).toBe(true);
  });
});

describe("stripUserPrefix", () => {
  it("strips matching prefix only", () => {
    expect(stripUserPrefix("[bob] API", "bob")).toBe("API");
    expect(stripUserPrefix("[bob] API", "alice")).toBe("[bob] API");
    expect(stripUserPrefix("API")).toBe("API");
  });
});

describe("applyRenameToPresets", () => {
  it("renames by sessionId and syncs label", () => {
    const out = applyRenameToPresets([{ label: "Old", cwd: "/", sessionId: ID }], {
      sessionId: ID, oldName: "Old", newName: "New",
    });
    expect(out).toEqual([{ label: "New", cwd: "/", sessionId: ID, terminalName: "New" }]);
  });

  it("falls back to name match and keeps distinct label", () => {
    const out = applyRenameToPresets([{ label: "My preset", terminalName: "T1", cwd: "/" }], {
      oldName: "T1", newName: "T2",
    });
    expect(out).toEqual([{ label: "My preset", terminalName: "T2", cwd: "/" }]);
  });

  it("strips user prefix from terminal names", () => {
    const out = applyRenameToPresets([{ label: "A", cwd: "/", userName: "bob" }], {
      oldName: "[bob] A", newName: "[bob] B",
    });
    expect(out?.[0]).toMatchObject({ label: "B", terminalName: "B" });
  });

  it("returns undefined when no preset matches", () => {
    expect(applyRenameToPresets([{ label: "A", cwd: "/" }], { oldName: "X", newName: "Y" })).toBeUndefined();
  });
});

describe("presetFromMapping (Save as Preset)", () => {
  const m = {
    sessionId: ID, projectPath: "/w/api", terminalName: "[bob] API work",
    launch: { extraArgs: ["--model", "opus"], userName: "bob" },
  };

  it("builds a preset from the running session", async () => {
    const { presetFromMapping } = await import("./preset-utils");
    expect(presetFromMapping(m, "API", [])).toEqual({
      kind: "new",
      preset: { label: "API", cwd: "/w/api", sessionId: ID, args: ["--model", "opus"], terminalName: "API work", userName: "bob" },
    });
  });

  it("label = terminal name → no separate terminalName; empty label falls back to it", async () => {
    const { presetFromMapping } = await import("./preset-utils");
    const r = presetFromMapping({ sessionId: ID, projectPath: "/w", terminalName: "TS Recall #2" }, "  ", []);
    expect(r).toEqual({ kind: "new", preset: { label: "TS Recall #2", cwd: "/w", sessionId: ID } });
  });

  it("returns the existing preset instead of duplicating", async () => {
    const { presetFromMapping } = await import("./preset-utils");
    const existing = [{ label: "Old name", cwd: "/w/api", sessionId: ID }];
    expect(presetFromMapping(m, "API", existing)).toEqual({ kind: "exists", preset: existing[0] });
  });

  it("suggestPresetLabel strips the [user] prefix (session or global user)", async () => {
    const { suggestPresetLabel } = await import("./preset-utils");
    expect(suggestPresetLabel(m)).toBe("API work");
    expect(suggestPresetLabel({ sessionId: ID, projectPath: "/w", terminalName: "[ann] X" }, "ann")).toBe("X");
  });
});

describe("uniquePresetLabel", () => {
  it("keeps a free name, numbers a taken one", async () => {
    const { uniquePresetLabel } = await import("./preset-utils");
    expect(uniquePresetLabel("api", ["web"])).toBe("api");
    expect(uniquePresetLabel("api", ["api"])).toBe("api (2)");
    expect(uniquePresetLabel("api", ["api", "api (2)", "api (3)"])).toBe("api (4)");
    expect(uniquePresetLabel("  ", [])).toBe("preset");
  });
});
