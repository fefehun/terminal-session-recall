import { describe, it, expect } from "vitest";
import { buildSessionTree, originTag, type TreeInputs } from "./session-tree-model";
import type { SessionMapping, SessionPreset } from "./types";
import type { DiscoveredSession } from "./claude-dir";

const NOW = 1_000 * 3_600_000;
const id = (n: number): string => `${String(n).repeat(8)}-0000-4000-8000-000000000000`.slice(0, 36);

function m(o: Partial<SessionMapping>): SessionMapping {
  return { terminalName: "T", sessionId: id(1), projectPath: "/w", lastSeen: NOW, status: "active", ...o };
}
function d(o: Partial<DiscoveredSession>): DiscoveredSession {
  return { sessionId: id(9), projectPath: "/w", firstPrompt: "hello there", customTitle: undefined, lastSeen: NOW, fileSize: 100, ...o };
}

function inputs(o: Partial<TreeInputs> = {}): TreeInputs {
  return {
    mappings: [],
    discovered: [],
    presets: [],
    untrackedTerminals: [],
    openTerminalNames: new Set(),
    presetTerminalName: (p: SessionPreset) => p.terminalName ?? p.label,
    displayName: (x) => `name-${x.sessionId.slice(0, 1)}`,
    fileSize: () => 2048,
    limit: 20,
    now: NOW,
    ...o,
  };
}

const group = (t: ReturnType<typeof buildSessionTree>, g: string) => t.find((x) => x.id === g)!;

describe("buildSessionTree", () => {
  it("always returns the five groups in order", () => {
    expect(buildSessionTree(inputs()).map((g) => g.id)).toEqual(["live", "untracked", "resumable", "completed", "presets"]);
  });

  it("live: origin tags, user, stale marker, count excludes stale", () => {
    const t = buildSessionTree(inputs({
      mappings: [
        m({ sessionId: id(1), terminalName: "A" }),
        m({ sessionId: id(2), terminalName: "B", launch: { presetLabel: "B" } }),
        m({ sessionId: id(3), terminalName: "C", launch: { presetLabel: "C", adopted: true, userName: "bob" } }),
        m({ sessionId: id(4), terminalName: "gone" }),
      ],
      openTerminalNames: new Set(["A", "B", "C"]),
    }));
    const live = group(t, "live");
    expect(live.label).toBe("Live (3)");
    expect(live.items.map((i) => [i.label, i.kind])).toEqual([["A", "live"], ["B", "live"], ["C", "live"], ["gone", "stale"]]);
    expect(live.items[0].description).toBe("launched · 11111111");
    expect(live.items[1].description).toContain("preset");
    expect(live.items[2].description).toBe("adopted · [bob] · 33333333");
    expect(live.items[3].description).toContain("no terminal");
  });

  it("untracked: claude detection states", () => {
    const t = buildSessionTree(inputs({
      untrackedTerminals: [
        { name: "bash", claudeRunning: true },
        { name: "zsh", claudeRunning: false },
        { name: "pwsh", claudeRunning: undefined },
      ],
    }));
    expect(group(t, "untracked").items.map((i) => i.description)).toEqual(["claude running · adopt?", "no claude detected", ""]);
    expect(group(t, "untracked").items[0].terminalName).toBe("bash");
  });

  it("resumable: merges tracked inactive (with file) and discovered, newest first, limited", () => {
    const t = buildSessionTree(inputs({
      mappings: [
        m({ sessionId: id(1), status: "inactive", lastSeen: NOW - 3 }),
        m({ sessionId: id(2), status: "inactive", lastSeen: NOW - 1 }),
        m({ sessionId: id(5), status: "inactive", lastSeen: NOW }),
      ],
      discovered: [d({ sessionId: id(7), lastSeen: NOW - 2, customTitle: "titled" }), d({ sessionId: id(8), fileSize: 0 })],
      fileSize: (x) => (x.sessionId === id(5) ? 0 : 1024),
      limit: 2,
    }));
    const r = group(t, "resumable");
    expect(r.items.map((i) => i.id)).toEqual([`resumable:${id(2)}`, `resumable:${id(7)}`]);
    expect(r.items[1].label).toBe("titled");
    expect(r.items[1].description).toContain("not tracked");
  });

  it("completed: newest first with size and age", () => {
    const t = buildSessionTree(inputs({
      mappings: [
        m({ sessionId: id(1), status: "completed", lastSeen: NOW - 5 * 3_600_000 }),
        m({ sessionId: id(2), status: "completed", lastSeen: NOW }),
      ],
    }));
    const c = group(t, "completed");
    expect(c.items.map((i) => i.label)).toEqual(["name-2", "name-1"]);
    expect(c.items[1].description).toBe("2KB · 5h ago");
  });

  it("presets: running / auto-launch / new session markers", () => {
    const t = buildSessionTree(inputs({
      presets: [
        { label: "API", cwd: "/w/api", sessionId: id(3), autoLaunch: true },
        { label: "Scratch", cwd: "/w" },
      ],
      openTerminalNames: new Set(["API"]),
    }));
    expect(group(t, "presets").items.map((i) => i.description)).toEqual(["33333333 · auto-launch · running", "new session"]);
  });

  it("ids are unique across groups", () => {
    const t = buildSessionTree(inputs({
      mappings: [m({ sessionId: id(1) }), m({ sessionId: id(2), status: "completed" })],
      presets: [{ label: "X", cwd: "/" }, { label: "X", cwd: "/" }],
      untrackedTerminals: [{ name: "bash", claudeRunning: undefined }],
    }));
    const ids = t.flatMap((g) => g.items.map((i) => i.id));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("tooltips escape markdown in titles", () => {
    const t = buildSessionTree(inputs({ mappings: [m({ terminalName: "*bold* [x](y)" })], openTerminalNames: new Set(["*bold* [x](y)"]) }));
    expect(group(t, "live").items[0].tooltip.startsWith("**\\*bold\\* \\[x\\]\\(y\\)**")).toBe(true);
  });
});

describe("originTag", () => {
  it("adopted > preset > launched", () => {
    expect(originTag(m({ launch: { adopted: true, presetLabel: "x" } }))).toBe("adopted");
    expect(originTag(m({ launch: { presetLabel: "x" } }))).toBe("preset");
    expect(originTag(m({}))).toBe("launched");
  });
});

describe("Live ordering hook", () => {
  it("uses orderLive and marks custom order", () => {
    const t = buildSessionTree(inputs({
      mappings: [m({ sessionId: id(1), terminalName: "A" }), m({ sessionId: id(2), terminalName: "B" })],
      openTerminalNames: new Set(["A", "B"]),
      orderLive: (live) => [...live].reverse(),
      liveOrderManual: true,
    }));
    const live = group(t, "live");
    expect(live.items.map((i) => i.label)).toEqual(["B", "A"]);
    expect(live.description).toBe("custom order");
  });
});

describe("Live: outside workspace and untracked identity", () => {
  it("marks tracked sessions outside the workspace", () => {
    const t = buildSessionTree(inputs({
      mappings: [m({ sessionId: id(1), terminalName: "A", projectPath: "/elsewhere" })],
      openTerminalNames: new Set(["A"]),
      isOutsideWorkspace: (x) => x.projectPath === "/elsewhere",
    }));
    expect(group(t, "live").items[0].description).toContain("outside workspace");
  });

  it("untracked terminals with the same name stay distinct (by pid)", () => {
    const t = buildSessionTree(inputs({
      untrackedTerminals: [{ name: "bash", pid: 11, claudeRunning: true }, { name: "bash", pid: 22, claudeRunning: true }],
    }));
    const items = group(t, "untracked").items;
    expect(items.map((i) => i.terminalPid)).toEqual([11, 22]);
    expect(new Set(items.map((i) => i.id)).size).toBe(2);
  });
});

describe("Live: preset link", () => {
  it("links a live session to its preset (tooltip + presetLabel)", () => {
    const t = buildSessionTree(inputs({
      mappings: [m({ sessionId: id(1), terminalName: "A" }), m({ sessionId: id(2), terminalName: "B" })],
      openTerminalNames: new Set(["A", "B"]),
      presets: [{ label: "My A", cwd: "/w", sessionId: id(1) }],
    }));
    const [a, b] = group(t, "live").items;
    expect(a.presetLabel).toBe("My A");
    expect(a.tooltip).toContain("Preset: `My A`");
    expect(b.presetLabel).toBeUndefined();
    expect(b.tooltip).toContain("none — use Save as Preset");
  });
});
