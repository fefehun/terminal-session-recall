import { describe, it, expect } from "vitest";
import { planRestore, type RestoreInputs } from "./restore-plan";
import type { SessionMapping } from "./types";

const m = (sessionId: string, terminalName: string, pid?: number): SessionMapping =>
  ({ sessionId, terminalName, projectPath: "/w", lastSeen: 0, status: "active", ...(pid ? { pid } : {}) });

const plan = (o: Partial<RestoreInputs>) =>
  planRestore({ active: [], aliveIds: new Set(), terminals: [], runningClaudeIds: undefined, ...o })
    .map((d) => [d.mapping.sessionId, d.kind, d.kind === "bind" ? d.terminalName : d.kind === "skip" ? d.reason : ""]);

describe("planRestore", () => {
  it("regression (portfolio-manager): reconnected terminal with the same shell pid → bind, not restore", () => {
    expect(plan({
      active: [m("pm", "portfolio-manager", 4242)],
      terminals: [{ name: "portfolio-manager", pid: 4242 }],
    })).toEqual([["pm", "bind", "portfolio-manager"]]);
  });

  it("binds by pid even if the terminal was renamed meanwhile", () => {
    expect(plan({ active: [m("a", "old name", 7)], terminals: [{ name: "new name", pid: 7 }] }))
      .toEqual([["a", "bind", "new name"]]);
  });

  it("alive process but no terminal here (other window) → skip", () => {
    expect(plan({ active: [m("a", "A", 7)], aliveIds: new Set(["a"]) })[0][1]).toBe("skip");
  });

  it("same-named terminal with a different, known shell pid (revived after a full restart) → restore", () => {
    expect(plan({ active: [m("a", "A", 7)], terminals: [{ name: "A", pid: 99 }] })[0][1]).toBe("restore");
  });

  it("same-named terminal whose pid is not known yet → skip (no second copy)", () => {
    expect(plan({ active: [m("a", "A", 7)], terminals: [{ name: "A", pid: undefined }] })[0][1]).toBe("skip");
  });

  it("regression (reload, 2.5.2): persistent terminal reconnected with the same pid → bind, even among revived ones", () => {
    expect(plan({
      active: [m("a", "A", 7), m("b", "B", 8)],
      terminals: [{ name: "A", pid: 7 }, { name: "B", pid: 80 }],
    }).map((d) => d[1])).toEqual(["bind", "restore"]);
  });

  it("revived terminal, but claude for the session runs elsewhere → skip", () => {
    expect(plan({
      active: [m("a", "A", 7)],
      terminals: [{ name: "A", pid: 99 }],
      runningClaudeIds: new Set(["a"]),
    })[0][1]).toBe("skip");
  });

  it("claude for this session already running (Linux /proc) → skip", () => {
    expect(plan({ active: [m("a", "A")], runningClaudeIds: new Set(["a"]) })[0][1]).toBe("skip");
  });

  it("nothing running anywhere → restore (the normal case after a full restart)", () => {
    expect(plan({
      active: [m("a", "A", 7), m("b", "B")],
      terminals: [{ name: "bash", pid: 1 }, { name: "x", pid: undefined }],
      runningClaudeIds: new Set(["other"]),
    }).map((d) => d[1])).toEqual(["restore", "restore"]);
  });

  it("keeps input order", () => {
    expect(plan({ active: [m("c", "C"), m("a", "A"), m("b", "B")] }).map((d) => d[0])).toEqual(["c", "a", "b"]);
  });
});
