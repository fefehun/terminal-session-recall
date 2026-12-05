/**
 * Pure data model of the "TS Recall: Sessions" sidebar view (no vscode dependency → unit-testable).
 * session-tree.ts turns these models into vscode.TreeItems.
 */
import type { SessionMapping, SessionPreset } from "./types";
import type { DiscoveredSession } from "./claude-dir";
import { formatAge, formatSize } from "./format";
import { activityDetail, activityLabel, needsUser, type SessionActivity } from "./session-activity";

export type GroupId = "live" | "untracked" | "resumable" | "completed" | "presets" | "all";

export type ItemKind = "live" | "stale" | "untracked" | "resumable" | "completed" | "preset" | "available" | "adoptable";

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
  /** live / untracked: what the running claude is doing (CLI registry); undefined = unknown */
  readonly activity?: SessionActivity;
  /** available / adoptable ("All projects"): the session and its working directory */
  readonly session?: { readonly sessionId: string; readonly cwd: string; readonly label: string };
}

/** A project folder under "All projects" */
export interface ProjectModel {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly tooltip: string;
  readonly items: readonly TreeItemModel[];
}

export interface GroupModel {
  readonly id: GroupId;
  readonly label: string;
  /** Shown next to the label (e.g. "custom order") */
  readonly description?: string;
  readonly items: readonly TreeItemModel[];
  /** "all" group: project folders (items is empty) */
  readonly projects?: readonly ProjectModel[];
}

/** A startable session for "All projects" (computed by the extension) */
export interface AllSessionInput {
  readonly sessionId: string;
  readonly cwd: string;
  readonly label: string;
  readonly mtimeMs: number;
  readonly size: number;
  /** Runs in an UNTRACKED terminal of this window → Adopt instead of Resume */
  readonly adoptIn?: { readonly terminalName: string; readonly pid?: number };
  /** Tracked but not live (inactive/completed) */
  readonly origin?: string;
}

export interface UntrackedTerminal {
  readonly name: string;
  readonly pid?: number;
  /** true/false if known (Linux /proc), undefined if unknown */
  readonly claudeRunning: boolean | undefined;
  /** what the claude in this terminal is doing (CLI registry) */
  readonly activity?: SessionActivity;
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
  /** Only startable sessions are shown in Resumable / Completed (undefined = no filter) */
  readonly isStartable?: (projectPath: string, sessionId: string) => boolean;
  /** "All projects": startable sessions of every project (undefined = group not shown) */
  readonly allSessions?: readonly AllSessionInput[];
  /** Still scanning (label hint) */
  readonly allScanning?: boolean;
  readonly homeDir?: string;
  /** What a running session is doing (CLI registry, verified process); undefined = unknown */
  readonly activityOf?: (sessionId: string) => SessionActivity | undefined;
  /** Config dir the session last ran with (only with ≥ 2 claudeConfigDirs); undefined = unknown / feature off */
  readonly configDirOf?: (sessionId: string) => { readonly dir: string; readonly isDefault: boolean } | undefined;
}

const short = (id: string): string => id.slice(0, 8);
const configDirShort = (dir: string): string => dir.replace(/\/+$/, "").split("/").pop() || dir;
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
  const presetOf = (sessionId: string): { presetLabel: string } | Record<string, never> => {
    const p = input.presets.find((x) => x.sessionId === sessionId);
    return p ? { presetLabel: p.label } : {};
  };
  const byRecent = <T extends { lastSeen: number }>(a: T, b: T): number => b.lastSeen - a.lastSeen;

  // --- Live ---
  const activeMappings = input.mappings.filter((m) => m.status === "active");
  const live: TreeItemModel[] = (input.orderLive ? input.orderLive(activeMappings) : activeMappings)
    .map((m) => {
      const hasTerminal = input.openTerminalNames.has(m.terminalName);
      const preset = input.presets.find((p) => p.sessionId === m.sessionId);
      const tag = originTag(m);
      const user = m.launch?.userName ? `[${m.launch.userName}]` : "";
      const activity = hasTerminal ? input.activityOf?.(m.sessionId) : undefined;
      const configDir = input.configDirOf?.(m.sessionId);
      return {
        id: `live:${m.sessionId}`,
        kind: hasTerminal ? "live" : "stale",
        label: m.terminalName,
        description: [
          activity ? activityLabel(activity) : "",
          tag, user,
          configDir && !configDir.isDefault ? configDirShort(configDir.dir) : "",
          short(m.sessionId),
          input.isOutsideWorkspace?.(m) ? "outside workspace" : "",
          hasTerminal ? "" : "no terminal",
        ].filter(Boolean).join(" · "),
        tooltip: sessionTooltip(m.terminalName, [
          ["Session", m.sessionId],
          ["Origin", tag],
          ["Directory", m.projectPath],
          ["User", m.launch?.userName],
          ["Args", m.launch?.extraArgs?.join(" ")],
          ["Config dir", configDir ? `${configDir.dir}${configDir.isDefault ? " (default)" : ""}` : undefined],
          ["Preset", preset ? preset.label : "none — use Save as Preset"],
          ["Status", hasTerminal ? "running" : "terminal not found (stale — use Reset Stale Sessions)"],
          ["Activity", activity ? activityDetail(activity, input.now) : undefined],
        ]),
        mapping: m,
        ...(activity ? { activity } : {}),
        ...(preset ? { presetLabel: preset.label } : {}),
      };
    });

  // --- Untracked terminals ---
  const untracked: TreeItemModel[] = input.untrackedTerminals.map((t, i) => ({
    id: `untracked:${t.pid ?? `i${i}`}:${t.name}`,
    kind: "untracked",
    label: t.name,
    description: t.claudeRunning === true
      ? [t.activity ? activityLabel(t.activity) : "", "claude running · adopt?"].filter(Boolean).join(" · ")
      : t.claudeRunning === false ? "no claude detected" : "",
    tooltip: sessionTooltip(t.name, [
      ["Terminal", t.name],
      ["Claude", t.claudeRunning === undefined ? "unknown (process detection is Linux-only)" : t.claudeRunning ? "running" : "not detected"],
      ["Activity", t.activity ? activityDetail(t.activity, input.now) : undefined],
    ]),
    ...(t.activity ? { activity: t.activity } : {}),
    terminalName: t.name,
    ...(t.pid !== undefined ? { terminalPid: t.pid } : {}),
  }));

  // --- Resumable: inactive tracked (with file) + discovered, newest first ---
  const startable = (projectPath: string, id: string): boolean => !input.isStartable || input.isStartable(projectPath, id);
  const resumableTracked = input.mappings
    .filter((m) => m.status === "inactive" && input.fileSize(m) > 0 && startable(m.projectPath, m.sessionId))
    .map((m) => ({ lastSeen: m.lastSeen, m }));
  const resumableDiscovered = input.discovered
    .filter((d) => d.fileSize > 0 && startable(d.projectPath, d.sessionId))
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
          ...presetOf(e.m.sessionId),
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
        ...presetOf(e.d.sessionId),
      };
    });

  // --- Completed ---
  const completed: TreeItemModel[] = input.mappings
    .filter((m) => m.status === "completed" && startable(m.projectPath, m.sessionId))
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
        ...presetOf(m.sessionId),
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
    ...(input.allSessions ? [buildAllProjects(input)] : []),
  ];
}

/** Live / untracked items whose claude waits for the user (answer, permission, next prompt) */
export function itemsNeedingUser(tree: readonly GroupModel[]): TreeItemModel[] {
  return tree
    .filter((g) => g.id === "live" || g.id === "untracked")
    .flatMap((g) => g.items)
    .filter((i) => needsUser(i.activity));
}

/** "All projects": startable sessions grouped by working directory, newest project first */
function buildAllProjects(input: TreeInputs): GroupModel {
  const sessions = input.allSessions ?? [];
  const byCwd = new Map<string, AllSessionInput[]>();
  for (const s of sessions) {
    const list = byCwd.get(s.cwd) ?? [];
    list.push(s);
    byCwd.set(s.cwd, list);
  }
  const home = input.homeDir;
  const pretty = (cwd: string): string => (home && (cwd === home || cwd.startsWith(home + "/")) ? "~" + cwd.slice(home.length) : cwd);
  const projects: ProjectModel[] = [...byCwd.entries()]
    .map(([cwd, list]) => ({ cwd, list: [...list].sort((a, b) => b.mtimeMs - a.mtimeMs) }))
    .sort((a, b) => b.list[0].mtimeMs - a.list[0].mtimeMs)
    .map(({ cwd, list }) => {
      const adoptable = list.filter((x) => x.adoptIn).length;
      return {
        id: `project:${cwd}`,
        label: pretty(cwd),
        description: [`${list.length}`, adoptable ? `${adoptable} adoptable` : "", formatAge(list[0].mtimeMs, input.now)]
          .filter(Boolean).join(" · "),
        tooltip: sessionTooltip(pretty(cwd), [["Directory", cwd], ["Startable sessions", String(list.length)]]),
        items: list.map((x): TreeItemModel => ({
          id: `all:${x.sessionId}`,
          kind: x.adoptIn ? "adoptable" : "available",
          label: x.label,
          description: [
            x.adoptIn ? `running in "${x.adoptIn.terminalName}" · adopt` : "",
            x.origin ?? "",
            short(x.sessionId),
            formatSize(x.size),
            formatAge(x.mtimeMs, input.now),
          ].filter(Boolean).join(" · "),
          tooltip: sessionTooltip(x.label, [
            ["Session", x.sessionId],
            ["Directory", x.cwd],
            ["Action", x.adoptIn ? `Adopt — already running in terminal "${x.adoptIn.terminalName}"` : "Resume in a new terminal"],
          ]),
          session: { sessionId: x.sessionId, cwd: x.cwd, label: x.label },
          ...(input.presets.some((p) => p.sessionId === x.sessionId)
            ? { presetLabel: input.presets.find((p) => p.sessionId === x.sessionId)!.label }
            : {}),
          ...(x.adoptIn ? { terminalName: x.adoptIn.terminalName, ...(x.adoptIn.pid !== undefined ? { terminalPid: x.adoptIn.pid } : {}) } : {}),
        })),
      };
    });
  return {
    id: "all",
    label: `All projects (${sessions.length})`,
    ...(input.allScanning ? { description: "scanning…" } : {}),
    items: [],
    projects,
  };
}
