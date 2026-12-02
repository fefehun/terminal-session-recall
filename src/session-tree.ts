import * as vscode from "vscode";
import { buildSessionTree, type GroupModel, type TreeInputs, type TreeItemModel, type GroupId } from "./session-tree-model";

/** Node of the "Sessions" view: a group header or a session/terminal/preset item */
export type SessionNode =
  | { readonly type: "group"; readonly group: GroupModel }
  | { readonly type: "item"; readonly item: TreeItemModel };

const EXPANDED: ReadonlySet<GroupId> = new Set(["live", "untracked", "presets"]);

const ICONS: Record<TreeItemModel["kind"], vscode.ThemeIcon> = {
  live: new vscode.ThemeIcon("circle-filled", new vscode.ThemeColor("testing.iconPassed")),
  stale: new vscode.ThemeIcon("warning", new vscode.ThemeColor("problemsWarningIcon.foreground")),
  untracked: new vscode.ThemeIcon("terminal"),
  resumable: new vscode.ThemeIcon("history"),
  completed: new vscode.ThemeIcon("pass"),
  preset: new vscode.ThemeIcon("bookmark"),
};

/**
 * TreeDataProvider for the sidebar. Builds the whole model once per refresh
 * (inputs are gathered asynchronously by the extension) and serves groups from it.
 */
export class SessionTreeProvider implements vscode.TreeDataProvider<SessionNode> {
  private readonly emitter = new vscode.EventEmitter<SessionNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private tree: GroupModel[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly modelListeners = new Set<(tree: readonly GroupModel[]) => void>();

  constructor(private readonly buildInputs: () => Promise<TreeInputs>) {}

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
      return fresh.items.map((item) => ({ type: "item", item }));
    }
    return [];
  }

  getTreeItem(node: SessionNode): vscode.TreeItem {
    if (node.type === "group") {
      const g = node.group;
      const ti = new vscode.TreeItem(
        g.label,
        g.items.length === 0
          ? vscode.TreeItemCollapsibleState.None
          : EXPANDED.has(g.id)
            ? vscode.TreeItemCollapsibleState.Expanded
            : vscode.TreeItemCollapsibleState.Collapsed,
      );
      ti.id = `group:${g.id}`;
      ti.contextValue = `group-${g.id}`;
      return ti;
    }

    const it = node.item;
    const ti = new vscode.TreeItem(it.label, vscode.TreeItemCollapsibleState.None);
    ti.id = it.id;
    ti.description = it.description;
    ti.tooltip = new vscode.MarkdownString(it.tooltip);
    ti.iconPath = ICONS[it.kind];
    ti.contextValue = it.kind;
    // Single click only does harmless things (focus); launching is an explicit inline action
    if (it.kind === "live" || it.kind === "untracked") {
      ti.command = { command: "claudeResurrect.view.focus", title: "Focus Terminal", arguments: [node] };
    }
    return ti;
  }
}
