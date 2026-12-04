import * as vscode from "vscode";
import {
  buildSessionTree, type GroupModel, type TreeInputs, type TreeItemModel, type GroupId, type ProjectModel,
} from "./session-tree-model";
import type { ActivityStatus } from "./session-activity";

/** Node of the "Sessions" view: a group header or a session/terminal/preset item */
export type SessionNode =
  | { readonly type: "group"; readonly group: GroupModel }
  | { readonly type: "project"; readonly project: ProjectModel }
  | { readonly type: "item"; readonly item: TreeItemModel };

const EXPANDED: ReadonlySet<GroupId> = new Set(["live", "untracked", "presets"]);

const ICONS: Record<TreeItemModel["kind"], vscode.ThemeIcon> = {
  live: new vscode.ThemeIcon("circle-filled", new vscode.ThemeColor("testing.iconPassed")),
  stale: new vscode.ThemeIcon("warning", new vscode.ThemeColor("problemsWarningIcon.foreground")),
  untracked: new vscode.ThemeIcon("terminal"),
  resumable: new vscode.ThemeIcon("history"),
  completed: new vscode.ThemeIcon("pass"),
  preset: new vscode.ThemeIcon("bookmark"),
  available: new vscode.ThemeIcon("debug-start"),
  adoptable: new vscode.ThemeIcon("link", new vscode.ThemeColor("charts.blue")),
};

/** Live / untracked items with a known activity: working (spinner) vs. waits for you (bell) */
const ACTIVITY_ICONS: Record<ActivityStatus, vscode.ThemeIcon> = {
  busy: new vscode.ThemeIcon("loading~spin", new vscode.ThemeColor("testing.iconPassed")),
  waiting: new vscode.ThemeIcon("bell-dot", new vscode.ThemeColor("charts.orange")),
  idle: new vscode.ThemeIcon("bell", new vscode.ThemeColor("charts.blue")),
  shell: new vscode.ThemeIcon("bell", new vscode.ThemeColor("charts.blue")),
};

const DND_MIME = "application/vnd.code.tree.claudeResurrect.sessions";

/** Called when live items are dropped: moved sessionIds, target sessionId (undefined = end) */
export type LiveDropHandler = (moved: readonly string[], target: string | undefined) => Promise<void>;

/**
 * TreeDataProvider for the sidebar. Builds the whole model once per refresh
 * (inputs are gathered asynchronously by the extension) and serves groups from it.
 */
export class SessionTreeProvider
implements vscode.TreeDataProvider<SessionNode>, vscode.TreeDragAndDropController<SessionNode> {
  readonly dragMimeTypes = [DND_MIME];
  readonly dropMimeTypes = [DND_MIME];
  private readonly emitter = new vscode.EventEmitter<SessionNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private tree: GroupModel[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly modelListeners = new Set<(tree: readonly GroupModel[]) => void>();

  constructor(
    private readonly buildInputs: () => Promise<TreeInputs>,
    private readonly onLiveDrop?: LiveDropHandler,
  ) {}

  // --- Drag & drop: only Live items, only within the Live group ---

  handleDrag(source: readonly SessionNode[], data: vscode.DataTransfer): void {
    const ids = source.flatMap((n) =>
      n.type === "item" && (n.item.kind === "live" || n.item.kind === "stale") && n.item.mapping
        ? [n.item.mapping.sessionId]
        : []);
    if (ids.length > 0) data.set(DND_MIME, new vscode.DataTransferItem(ids));
  }

  async handleDrop(target: SessionNode | undefined, data: vscode.DataTransfer): Promise<void> {
    const raw = data.get(DND_MIME)?.value as unknown;
    const moved = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
    if (moved.length === 0 || !this.onLiveDrop) return;
    if (target?.type === "group") {
      if (target.group.id === "live") await this.onLiveDrop(moved, undefined); // header → end
      return;
    }
    if (target?.type === "item" && (target.item.kind === "live" || target.item.kind === "stale") && target.item.mapping) {
      await this.onLiveDrop(moved, target.item.mapping.sessionId);
    }
    // dropped elsewhere (other groups / empty space) → ignored
  }

  /** Debounced refresh (many events arrive in bursts) */
  refresh(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.emitter.fire(undefined);
    }, 150);
  }

  /** Current model (after the last getChildren(root)); also used by tests via the API */
  async snapshot(): Promise<readonly GroupModel[]> {
    this.tree = buildSessionTree(await this.buildInputs());
    return this.tree;
  }

  onDidBuild(listener: (tree: readonly GroupModel[]) => void): vscode.Disposable {
    this.modelListeners.add(listener);
    return new vscode.Disposable(() => this.modelListeners.delete(listener));
  }

  async getChildren(node?: SessionNode): Promise<SessionNode[]> {
    if (!node) {
      const tree = await this.snapshot();
      for (const l of this.modelListeners) l(tree);
      return tree.map((group) => ({ type: "group", group }));
    }
    if (node.type === "group") {
      const fresh = this.tree.find((g) => g.id === node.group.id) ?? node.group;
      if (fresh.projects) return fresh.projects.map((project) => ({ type: "project", project }));
      return fresh.items.map((item) => ({ type: "item", item }));
    }
    if (node.type === "project") {
      const all = this.tree.find((g) => g.id === "all");
      const fresh = all?.projects?.find((p) => p.id === node.project.id) ?? node.project;
      return fresh.items.map((item) => ({ type: "item", item }));
    }
    return [];
  }

  getTreeItem(node: SessionNode): vscode.TreeItem {
    if (node.type === "project") {
      const p = node.project;
      const ti = new vscode.TreeItem(p.label, vscode.TreeItemCollapsibleState.Collapsed);
      ti.id = p.id;
      ti.description = p.description;
      ti.tooltip = new vscode.MarkdownString(p.tooltip);
      ti.iconPath = new vscode.ThemeIcon("folder");
      ti.contextValue = "project";
      return ti;
    }
    if (node.type === "group") {
      const g = node.group;
      const childCount = g.projects ? g.projects.length : g.items.length;
      const ti = new vscode.TreeItem(
        g.label,
        childCount === 0
          ? vscode.TreeItemCollapsibleState.None
          : EXPANDED.has(g.id)
            ? vscode.TreeItemCollapsibleState.Expanded
            : vscode.TreeItemCollapsibleState.Collapsed,
      );
      ti.id = `group:${g.id}`;
      ti.contextValue = `group-${g.id}`;
      if (g.description) ti.description = g.description;
      return ti;
    }

    const it = node.item;
    const ti = new vscode.TreeItem(it.label, vscode.TreeItemCollapsibleState.None);
    ti.id = it.id;
    ti.description = it.description;
    ti.tooltip = new vscode.MarkdownString(it.tooltip);
    ti.iconPath = it.activity ? ACTIVITY_ICONS[it.activity.status] : ICONS[it.kind];
    // "live" / "stale", plus "+preset" when a preset exists (hides the Save as Preset button)
    // "+preset" when a preset exists for the session (hides the Save as Preset button)
    const presetable = ["live", "stale", "resumable", "completed", "available"].includes(it.kind);
    ti.contextValue = presetable && it.presetLabel ? `${it.kind}+preset` : it.kind;
    // Single click only does harmless things (focus); launching is an explicit inline action
    if (it.kind === "live" || it.kind === "untracked") {
      ti.command = { command: "claudeResurrect.view.focus", title: "Focus Terminal", arguments: [node] };
    }
    return ti;
  }
}
