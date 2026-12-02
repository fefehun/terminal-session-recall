import { describe, it, expect } from "vitest";
import { chooseAdoptSession, type AdoptCandidate, type AdoptInputs } from "./adopt-plan";

const c = (sessionId: string, mtimeMs = 0): AdoptCandidate =>
  ({ sessionId, projectPath: "/w/react", label: sessionId, mtimeMs, size: 1 });
const choose = (o: Partial<AdoptInputs>) =>
  chooseAdoptSession({ launch: undefined, byName: [], candidates: [], takenBy: new Map(), ...o });

describe("chooseAdoptSession", () => {
  it("REGRESSION (react-innonest-ws): three claudes started by name in one folder get three different ids", () => {
    const candidates = [c("3fab", 3), c("c050", 2), c("7c4a", 1)];
    const byName: Record<string, string[]> = {
      "innonest-auditor": ["7c4a"], "innonest-frontend-developer": ["c050"], "innonest-frontend-leader": ["3fab"],
    };
    const taken = new Map<string, string>();
    const results: string[] = [];
    for (const name of Object.keys(byName)) {
      const r = choose({ launch: { kind: "name", name }, byName: byName[name], candidates, takenBy: taken });
      expect(r.kind).toBe("auto");
      if (r.kind === "auto") {
        results.push(r.sessionId);
        taken.set(r.sessionId, name);
      }
    }
    expect(results).toEqual(["7c4a", "c050", "3fab"]);
  });

  it("id in argv → auto; if attached to another terminal → taken", () => {
    expect(choose({ launch: { kind: "id", sessionId: "a" } })).toMatchObject({ kind: "auto", sessionId: "a" });
    expect(choose({ launch: { kind: "id", sessionId: "a" }, takenBy: new Map([["a", "T1"]]) }))
      .toEqual({ kind: "taken", sessionId: "a", takenBy: "T1" });
  });

  it("name matching several sessions → ask among those", () => {
    const r = choose({ launch: { kind: "name", name: "dup" }, byName: ["b", "a"], candidates: [c("b"), c("a"), c("x")] });
    expect(r.kind).toBe("ask");
    if (r.kind === "ask") expect(r.candidates.map((x) => x.sessionId)).toEqual(["b", "a"]);
  });

  it("name whose session is already attached elsewhere → taken (never overwrite)", () => {
    expect(choose({ launch: { kind: "name", name: "n" }, byName: ["a"], candidates: [c("a"), c("b")], takenBy: new Map([["a", "T"]]) }))
      .toEqual({ kind: "taken", sessionId: "a", takenBy: "T" });
  });

  it("--continue / plain with several free sessions → ask (no blind 'most recent')", () => {
    const r = choose({ launch: { kind: "continue" }, candidates: [c("a", 2), c("b", 1)] });
    expect(r.kind).toBe("ask");
  });

  it("only one free session (others attached) → auto", () => {
    expect(choose({ launch: { kind: "plain" }, candidates: [c("a"), c("b")], takenBy: new Map([["a", "T"]]) }))
      .toMatchObject({ kind: "auto", sessionId: "b" });
  });

  it("single session in folder → auto; empty folder → none", () => {
    expect(choose({ launch: { kind: "plain" }, candidates: [c("a")] })).toMatchObject({ kind: "auto", sessionId: "a" });
    expect(choose({ launch: { kind: "plain" } })).toEqual({ kind: "none" });
  });

  it("all sessions attached elsewhere → ask with every one flagged", () => {
    const r = choose({ launch: undefined, candidates: [c("a"), c("b")], takenBy: new Map([["a", "T1"], ["b", "T2"]]) });
    expect(r.kind).toBe("ask");
    if (r.kind === "ask") expect(r.candidates.map((x) => x.takenBy)).toEqual(["T1", "T2"]);
  });

  it("unknown name → falls back to asking among the folder's sessions", () => {
    const r = choose({ launch: { kind: "name", name: "ghost" }, byName: [], candidates: [c("a"), c("b")] });
    expect(r).toMatchObject({ kind: "ask", reason: 'no session named "ghost" found' });
  });
});
