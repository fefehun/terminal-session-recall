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
