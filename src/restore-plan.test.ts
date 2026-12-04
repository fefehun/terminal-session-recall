import { describe, it, expect } from "vitest";
import { planReattach, planRestore, type RestoreInputs } from "./restore-plan";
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

describe("planReattach (2.6.1: claude re-run by hand in a tracked terminal)", () => {
  const done = (sessionId: string, terminalName: string, pid?: number): SessionMapping =>
    ({ ...m(sessionId, terminalName, pid), status: "completed" });
  const t = (name: string, pid: number | undefined, claudeSessionId?: string) => ({ name, pid, claudeSessionId });

  it("completed session running again in its own shell (same PID) → reattach", () => {
    const r = planReattach([done("A", "presenter", 133)], [t("other", 1, "X"), t("presenter", 133, "A")]);
    expect(r.map((x) => [x.mapping.sessionId, x.terminalIndex])).toEqual([["A", 1]]);
  });

  it("revived terminal (new shell PID) with the same name running the session → reattach by name", () => {
    expect(planReattach([done("A", "presenter", 133)], [t("presenter", 999, "A")]).map((x) => x.terminalIndex)).toEqual([0]);
  });

  it("no claude / another session in the terminal → nothing (Adopt stays the manual way)", () => {
    expect(planReattach([done("A", "presenter", 133)], [t("presenter", 133, undefined)])).toEqual([]);
    expect(planReattach([done("A", "presenter", 133)], [t("presenter", 133, "B")])).toEqual([]);
  });

  it("session running in an unrelated terminal (other name, other PID) → nothing", () => {
    expect(planReattach([done("A", "presenter", 133)], [t("elsewhere", 5, "A")])).toEqual([]);
  });

  it("active mappings are ignored; PID match beats a name match; each terminal used once", () => {
    const active = m("C", "c", 7);
    const r = planReattach(
      [active, done("A", "same", 10), done("B", "same", 20)],
      [t("same", 20, "B"), t("same", 10, "A"), t("c", 7, "C")],
    );
    expect(r.map((x) => [x.mapping.sessionId, x.terminalIndex])).toEqual([["A", 1], ["B", 0]]);
  });

  it("inactive sessions qualify too", () => {
    const inactive: SessionMapping = { ...m("A", "x", 3), status: "inactive" };
    expect(planReattach([inactive], [t("x", 3, "A")])).toHaveLength(1);
  });
});
