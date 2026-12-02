/**
 * Pure data model of the "TS Recall: Sessions" sidebar view (no vscode dependency → unit-testable).
 * session-tree.ts turns these models into vscode.TreeItems.
 */
import type { SessionMapping, SessionPreset } from "./types";
import type { DiscoveredSession } from "./claude-dir";
import { formatAge, formatSize } from "./format";

export type GroupId = "live" | "untracked" | "resumable" | "completed" | "presets";

export type ItemKind = "live" | "stale" | "untracked" | "resumable" | "completed" | "preset";

export interface TreeItemModel {
  /** Stable, unique id (TreeItem.id) */
  readonly id: string;
  readonly kind: ItemKind;
  readonly label: string;
  readonly description: string;
  /** Markdown */
  readonly tooltip: string;
  readonly mapping?: SessionMapping;
  readonly discovered?: DiscoveredSession;
  readonly preset?: SessionPreset;
  /** untracked: terminal name */
  readonly terminalName?: string;
  /** untracked: shell PID (identifies the terminal even if names repeat) */
  readonly terminalPid?: number;
  /** live/stale: label of the preset saved for this session (undefined = none → "Save as Preset") */
  readonly presetLabel?: string;
}

export interface GroupModel {
  readonly id: GroupId;
  readonly label: string;
  /** Shown next to the label (e.g. "custom order") */
  readonly description?: string;
  readonly items: readonly TreeItemModel[];
}

export interface UntrackedTerminal {
  readonly name: string;
  readonly pid?: number;
  /** true/false if known (Linux /proc), undefined if unknown */
  readonly claudeRunning: boolean | undefined;
}

export interface TreeInputs {
  /** Mappings of the current project (incl. subdirectories) */
  readonly mappings: readonly SessionMapping[];
  /** Sessions from history.jsonl that are not tracked (with a session file) */
  readonly discovered: readonly DiscoveredSession[];
  readonly presets: readonly SessionPreset[];
  readonly untrackedTerminals: readonly UntrackedTerminal[];
  /** Names of all open terminals */
  readonly openTerminalNames: ReadonlySet<string>;
  /** Terminal name a preset launches under (with [user] prefix) */
  readonly presetTerminalName: (p: SessionPreset) => string;
  /** Display name for a tracked session (custom title > first prompt > id) */
  readonly displayName: (m: SessionMapping) => string;
  readonly fileSize: (m: SessionMapping) => number;
  /** Max items in Resumable / Completed */
  readonly limit: number;
  readonly now: number;
  /** Sort the live sessions (session-order.ts); identity if omitted */
  readonly orderLive?: (live: readonly SessionMapping[]) => readonly SessionMapping[];
  /** The Live order was set by drag & drop */
  readonly liveOrderManual?: boolean;
  /** Tracked session whose directory is outside the workspace folder (still shown in Live) */
  readonly isOutsideWorkspace?: (m: SessionMapping) => boolean;
}

const short = (id: string): string => id.slice(0, 8);
const md = (s: string): string => s.replace(/([\\`*_{}[\]()#+\-.!|<>])/g, "\\$1");

export function originTag(m: SessionMapping): "adopted" | "preset" | "launched" {
  if (m.launch?.adopted) return "adopted";
  if (m.launch?.presetLabel) return "preset";
  return "launched";
}

function sessionTooltip(title: string, rows: readonly [string, string | undefined][]): string {
  return [`**${md(title)}**`, "", ...rows.filter(([, v]) => v).map(([k, v]) => `${k}: \`${(v ?? "").replace(/`/g, "'")}\``)]
    .join("  \n");
}

export function buildSessionTree(input: TreeInputs): GroupModel[] {
  const byRecent = <T extends { lastSeen: number }>(a: T, b: T): number => b.lastSeen - a.lastSeen;

  // --- Live ---
  const activeMappings = input.mappings.filter((m) => m.status === "active");
  const live: TreeItemModel[] = (input.orderLive ? input.orderLive(activeMappings) : activeMappings)
    .map((m) => {
      const hasTerminal = input.openTerminalNames.has(m.terminalName);
      const preset = input.presets.find((p) => p.sessionId === m.sessionId);
      const tag = originTag(m);
      const user = m.launch?.userName ? `[${m.launch.userName}]` : "";
      return {
        id: `live:${m.sessionId}`,
        kind: hasTerminal ? "live" : "stale",
        label: m.terminalName,
        description: [
          tag, user, short(m.sessionId),
          input.isOutsideWorkspace?.(m) ? "outside workspace" : "",
          hasTerminal ? "" : "no terminal",
        ].filter(Boolean).join(" · "),
        tooltip: sessionTooltip(m.terminalName, [
          ["Session", m.sessionId],
          ["Origin", tag],
          ["Directory", m.projectPath],
          ["User", m.launch?.userName],
          ["Args", m.launch?.extraArgs?.join(" ")],
          ["Preset", preset ? preset.label : "none — use Save as Preset"],
          ["Status", hasTerminal ? "running" : "terminal not found (stale — use Reset Stale Sessions)"],
        ]),
        mapping: m,
        ...(preset ? { presetLabel: preset.label } : {}),
      };
    });

  // --- Untracked terminals ---
  const untracked: TreeItemModel[] = input.untrackedTerminals.map((t, i) => ({
    id: `untracked:${t.pid ?? `i${i}`}:${t.name}`,
    kind: "untracked",
    label: t.name,
    description: t.claudeRunning === true ? "claude running · adopt?" : t.claudeRunning === false ? "no claude detected" : "",
    tooltip: sessionTooltip(t.name, [
      ["Terminal", t.name],
      ["Claude", t.claudeRunning === undefined ? "unknown (process detection is Linux-only)" : t.claudeRunning ? "running" : "not detected"],
    ]),
    terminalName: t.name,
    ...(t.pid !== undefined ? { terminalPid: t.pid } : {}),
  }));

  // --- Resumable: inactive tracked (with file) + discovered, newest first ---
  const resumableTracked = input.mappings
    .filter((m) => m.status === "inactive" && input.fileSize(m) > 0)
    .map((m) => ({ lastSeen: m.lastSeen, m }));
  const resumableDiscovered = input.discovered
    .filter((d) => d.fileSize > 0)
    .map((d) => ({ lastSeen: d.lastSeen, d }));
  const resumable: TreeItemModel[] = [...resumableTracked, ...resumableDiscovered]
    .sort(byRecent)
    .slice(0, input.limit)
    .map((e): TreeItemModel => {
      if ("m" in e) {
        const name = input.displayName(e.m);
        return {
          id: `resumable:${e.m.sessionId}`,
          kind: "resumable",
          label: name,
          description: [formatSize(input.fileSize(e.m)), formatAge(e.m.lastSeen, input.now)].filter(Boolean).join(" · "),
          tooltip: sessionTooltip(name, [["Session", e.m.sessionId], ["Directory", e.m.projectPath], ["Origin", originTag(e.m)]]),
          mapping: e.m,
        };
      }
      const name = e.d.customTitle ?? (e.d.firstPrompt.slice(0, 60) || short(e.d.sessionId));
      return {
        id: `resumable:${e.d.sessionId}`,
        kind: "resumable",
        label: name,
        description: ["not tracked", formatSize(e.d.fileSize), formatAge(e.d.lastSeen, input.now)].filter(Boolean).join(" · "),
        tooltip: sessionTooltip(name, [["Session", e.d.sessionId], ["Directory", e.d.projectPath], ["Origin", "started outside the extension"]]),
        discovered: e.d,
      };
    });

  // --- Completed ---
  const completed: TreeItemModel[] = input.mappings
    .filter((m) => m.status === "completed")
    .slice()
    .sort(byRecent)
    .slice(0, input.limit)
    .map((m) => {
      const name = input.displayName(m);
      return {
        id: `completed:${m.sessionId}`,
        kind: "completed",
        label: name,
        description: [formatSize(input.fileSize(m)), formatAge(m.lastSeen, input.now)].filter(Boolean).join(" · "),
        tooltip: sessionTooltip(name, [["Session", m.sessionId], ["Directory", m.projectPath], ["Origin", originTag(m)]]),
        mapping: m,
      };
    });

  // --- Presets ---
  const presets: TreeItemModel[] = input.presets.map((p, i) => {
    const running = input.openTerminalNames.has(input.presetTerminalName(p));
    return {
      id: `preset:${i}:${p.label}`,
      kind: "preset",
      label: p.label,
      description: [
        p.sessionId ? short(p.sessionId) : "new session",
        p.autoLaunch ? "auto-launch" : "",
        running ? "running" : "",
      ].filter(Boolean).join(" · "),
      tooltip: sessionTooltip(p.label, [
        ["Directory", p.cwd],
        ["Session", p.sessionId ?? "(new on each launch)"],
        ["Args", p.args?.join(" ")],
        ["User", p.userName],
        ["Auto-launch", p.autoLaunch ? "yes" : "no"],
      ]),
      preset: p,
    };
  });

  return [
    {
      id: "live",
      label: `Live (${live.filter((i) => i.kind === "live").length})`,
      ...(input.liveOrderManual ? { description: "custom order" } : {}),
      items: live,
    },
    { id: "untracked", label: `Untracked terminals (${untracked.length})`, items: untracked },
    { id: "resumable", label: `Resumable (${resumable.length})`, items: resumable },
    { id: "completed", label: `Completed (${completed.length})`, items: completed },
    { id: "presets", label: `Presets (${presets.length})`, items: presets },
  ];
}
