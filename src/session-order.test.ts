import { describe, it, expect } from "vitest";
import {
  orderLive, nextSavedOrder, applyDrop, sortForRestore, parseLiveOrder, sameOrder, EMPTY_ORDER, type LiveOrder,
} from "./session-order";
import type { SessionMapping } from "./types";

const m = (sessionId: string, terminalName: string, lastSeen = 0): SessionMapping =>
  ({ sessionId, terminalName, projectPath: "/w", lastSeen, status: "active" });
const ids = (xs: readonly SessionMapping[]): string[] => xs.map((x) => x.sessionId);

describe("orderLive", () => {
  const live = [m("a", "A"), m("b", "B"), m("c", "C"), m("s", "gone", 5), m("t", "gone2", 9)];

  it("automatic: follows terminal order, stale at the end (newest first)", () => {
    expect(ids(orderLive(live, ["C", "A", "bash", "B"], EMPTY_ORDER))).toEqual(["c", "a", "b", "t", "s"]);
  });

  it("manual: saved order wins, newcomers after in terminal order", () => {
    const saved: LiveOrder = { manual: true, ids: ["b", "a"] };
    expect(ids(orderLive(live, ["A", "B", "C"], saved))).toEqual(["b", "a", "c", "t", "s"]);
  });

  it("automatic ignores saved ids for terminals that exist", () => {
    expect(ids(orderLive(live.slice(0, 3), ["A", "B", "C"], { manual: false, ids: ["c", "b", "a"] }))).toEqual(["a", "b", "c"]);
  });

  it("stale entries follow saved order when present", () => {
    expect(ids(orderLive([m("s", "x", 1), m("t", "y", 9)], [], { manual: true, ids: ["s", "t"] }))).toEqual(["s", "t"]);
  });
});

describe("nextSavedOrder", () => {
  it("automatic mirrors display and keeps non-live ids after", () => {
    expect(nextSavedOrder([m("b", "B"), m("a", "A")], { manual: false, ids: ["a", "x"] }))
      .toEqual({ manual: false, ids: ["b", "a", "x"] });
  });

  it("manual appends newcomers only", () => {
    expect(nextSavedOrder([m("c", "C"), m("a", "A")], { manual: true, ids: ["a", "x"] }))
      .toEqual({ manual: true, ids: ["a", "x", "c"] });
  });

  it("caps length", () => {
    const many = Array.from({ length: 10 }, (_, i) => `id${i}`);
    expect(nextSavedOrder([], { manual: false, ids: many }, 3).ids).toHaveLength(3);
  });
});

describe("applyDrop", () => {
  const cur = ["a", "b", "c", "d"];
  it("moves before target", () => {
    expect(applyDrop(cur, ["d"], "b", EMPTY_ORDER).ids).toEqual(["a", "d", "b", "c"]);
  });
  it("moves several, keeping their relative order", () => {
    expect(applyDrop(cur, ["d", "a"], "c", EMPTY_ORDER).ids).toEqual(["b", "a", "d", "c"]);
  });
  it("drop on group (no target) → end", () => {
    expect(applyDrop(cur, ["a"], undefined, EMPTY_ORDER).ids).toEqual(["b", "c", "d", "a"]);
  });
  it("drop on itself → no change, but becomes manual", () => {
    expect(applyDrop(cur, ["b"], "b", EMPTY_ORDER)).toEqual({ manual: true, ids: cur });
  });
  it("keeps ids that are not displayed (restorable later)", () => {
    expect(applyDrop(["a", "b"], ["b"], "a", { manual: false, ids: ["x", "a", "b"] }).ids).toEqual(["b", "a", "x"]);
  });
  it("ignores unknown moved ids", () => {
    expect(applyDrop(cur, ["zzz"], "a", EMPTY_ORDER).ids).toEqual(cur);
  });
});

describe("sortForRestore / parse / same", () => {
  it("sorts by saved order, unknown at end in original order", () => {
    const items = [{ sessionId: "u1" }, { sessionId: "b" }, { sessionId: "u2" }, { sessionId: "a" }];
    expect(sortForRestore(items, { manual: true, ids: ["a", "b"] }).map((x) => x.sessionId)).toEqual(["a", "b", "u1", "u2"]);
  });
  it("parseLiveOrder validates and dedupes", () => {
    expect(parseLiveOrder({ manual: true, ids: ["a", 1, "a", "b"] })).toEqual({ manual: true, ids: ["a", "b"] });
    expect(parseLiveOrder("x")).toEqual(EMPTY_ORDER);
  });
  it("sameOrder", () => {
    expect(sameOrder({ manual: false, ids: ["a"] }, { manual: false, ids: ["a"] })).toBe(true);
    expect(sameOrder({ manual: true, ids: ["a"] }, { manual: false, ids: ["a"] })).toBe(false);
  });
});
