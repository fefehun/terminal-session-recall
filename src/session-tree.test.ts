import { describe, it, expect, vi } from "vitest";

vi.mock("vscode", () => ({
  EventEmitter: class { event = vi.fn(); fire = vi.fn(); },
  Disposable: class { constructor(private readonly fn: () => void) {} dispose(): void { this.fn(); } },
  ThemeIcon: class { constructor(public id: string, public color?: unknown) {} },
  ThemeColor: class { constructor(public id: string) {} },
  TreeItem: class { constructor(public label: string, public collapsibleState?: number) {} },
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  MarkdownString: class { constructor(public value = "") {} },
  DataTransferItem: class { constructor(public value: unknown) {} },
}));

import { SessionTreeProvider, type SessionNode } from "./session-tree";
import type { TreeItemModel, GroupModel } from "./session-tree-model";
import type { SessionMapping } from "./types";

const MIME = "application/vnd.code.tree.claudeResurrect.sessions";
class FakeDataTransfer {
  private readonly items = new Map<string, { value: unknown }>();
  set(mime: string, item: { value: unknown }): void { this.items.set(mime, item); }
  get(mime: string): { value: unknown } | undefined { return this.items.get(mime); }
}
const mapping = (sessionId: string): SessionMapping =>
  ({ sessionId, terminalName: sessionId, projectPath: "/w", lastSeen: 0, status: "active" });
const item = (kind: TreeItemModel["kind"], sessionId: string): SessionNode =>
  ({ type: "item", item: { id: `${kind}:${sessionId}`, kind, label: sessionId, description: "", tooltip: "", mapping: mapping(sessionId) } });
const group = (id: GroupModel["id"]): SessionNode => ({ type: "group", group: { id, label: id, items: [] } });

function setup() {
  const onDrop = vi.fn((_moved: readonly string[], _target: string | undefined) => Promise.resolve());
  const p = new SessionTreeProvider(() => Promise.reject(new Error("not used")), onDrop);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const dt = new FakeDataTransfer() as any;
  return { p, onDrop, dt };
}

describe("SessionTreeProvider drag & drop", () => {
  it("drags only live/stale items", () => {
    const { p, dt } = setup();
    p.handleDrag([item("live", "a"), item("resumable", "r"), item("stale", "s"), group("live")], dt);
    expect(dt.get(MIME).value).toEqual(["a", "s"]);
  });

  it("does not start a drag for non-live items", () => {
    const { p, dt } = setup();
    p.handleDrag([item("preset", "p")], dt);
    expect(dt.get(MIME)).toBeUndefined();
  });

  it("drop on a live item → before it", async () => {
    const { p, onDrop, dt } = setup();
    dt.set(MIME, { value: ["a"] });
    await p.handleDrop(item("live", "b"), dt);
    expect(onDrop).toHaveBeenCalledWith(["a"], "b");
  });

  it("drop on the Live header → end", async () => {
    const { p, onDrop, dt } = setup();
    dt.set(MIME, { value: ["a"] });
    await p.handleDrop(group("live"), dt);
    expect(onDrop).toHaveBeenCalledWith(["a"], undefined);
  });

  it("drop on other groups, other items or empty space is ignored", async () => {
    const { p, onDrop, dt } = setup();
    dt.set(MIME, { value: ["a"] });
    await p.handleDrop(group("presets"), dt);
    await p.handleDrop(item("completed", "c"), dt);
    await p.handleDrop(undefined, dt);
    expect(onDrop).not.toHaveBeenCalled();
  });

  it("ignores foreign payloads", async () => {
    const { p, onDrop, dt } = setup();
    dt.set(MIME, { value: "not-an-array" });
    await p.handleDrop(item("live", "b"), dt);
    expect(onDrop).not.toHaveBeenCalled();
  });
});
