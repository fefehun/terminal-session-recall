import * as vscode from "vscode";
import * as crypto from "node:crypto";
import * as path from "node:path";
import * as os from "node:os";
import * as fs from "node:fs";
import { execFileSync } from "node:child_process";
import { SessionStore } from "./session-store";
import {
  discoverSessions,
  findSessionsByName,
  historyStamp,
  isStartableSession,
  listAllSessionFiles,
  listProjectSessions,
  readSessionDisplayInfoByFile,
  readSessionRegistry,
  watchSessionRegistry,
  getClaudeDir,
  getClaudeDirs,
  realConfigDirPath,
  setClaudeConfigDirs,
  toStartable,
  type StartableSession,
  isValidSessionId,
  lookupSessionFileSize,
  lookupSessionMtime,
  readSessionDisplayInfo,
  readSessionLaunchHints,
  resolveDisplayName,
} from "./claude-dir";
import { identifyRunningSessions, inspectClaudeProcess, isIdleShell, readProcessEnv } from "./process-inspector";
import { chooseAdoptSession, type AdoptCandidate } from "./adopt-plan";
import { getProcessStartTime } from "./process-check";
import { planReattach, planRestore } from "./restore-plan";
import { isSameOrSubPath, normalizePath } from "./normalize-path";
import { openPresetsPanel } from "./preset-webview";
import {
  applyRenameToPresets, presetFromMapping, sanitizePresets, suggestPresetLabel, uniquePresetLabel, type PresetSource,
} from "./preset-utils";
import { formatAge, formatSize } from "./format";
import { SessionTreeProvider, type SessionNode } from "./session-tree";
import { itemsNeedingUser, type AllSessionInput, type GroupModel, type TreeInputs, type TreeItemModel } from "./session-tree-model";
import { activityLabel, type SessionActivity } from "./session-activity";
import { applyDrop, nextSavedOrder, orderLive, sortForRestore, type LiveOrder } from "./session-order";
import type { LaunchParams, SessionMapping, SessionPreset } from "./types";
import type { DiscoveredSession } from "./claude-dir";
import { mergeEnv, sanitizeEnv } from "./env-vars";
import { buildClaudeCommand, wrapCommand, prefixedName, withCwd, withEnv, DEFAULT_SHELL_WRAPPER } from "./command-builder";
import {
  configDirEnv, configDirFromEnv, configDirLabel, effectiveConfigDir, matchConfigured, orderChoices, sameDir,
} from "./config-dir-choice";
import type { ClaudeCommandOptions } from "./command-builder";

let log: vscode.LogOutputChannel;

/** Read-only API returned from activate() — used by integration tests and other extensions */
export interface TerminalSessionRecallApi {
  getMappings(): readonly SessionMapping[];
  /** Current model of the Sessions sidebar view */
  getSessionTree(): Promise<readonly GroupModel[]>;
  /** Same as a drag & drop in the Live group (moved before target; undefined = end) */
  reorderLive(moved: readonly string[], target: string | undefined): Promise<void>;
  getLiveOrder(): LiveOrder;
  /** Config dir a session (or "preset:<label>" / "new") last ran with (XVII) */
  getLastConfigDir(key: string): string | undefined;
}

export function activate(context: vscode.ExtensionContext): TerminalSessionRecallApi {
  log = vscode.window.createOutputChannel("TS Recall", { log: true });
  context.subscriptions.push(log);
  const applyConfigDirs = (): void => {
    const v = cfg().get<unknown>("claudeConfigDirs", []);
    const dirs = Array.isArray(v) ? v.filter((d): d is string => typeof d === "string") : [];
    setClaudeConfigDirs(dirs);
    log.info(`claude config dirs: ${dirs.length > 0 ? dirs.join(", ") : "(default) " + (process.env.CLAUDE_CONFIG_DIR ?? "~/.claude")}`);
  };
  applyConfigDirs();
  const store = SessionStore.fromState(testStateOverride() ?? context.globalState);
  const terminalSessionMap = new Map<vscode.Terminal, TrackedTerminal>();
  let projectPath = getProjectPath();
  log.info(`activate: projectPath=${projectPath ?? "none"}`);

  /**
   * Mappings shown for this window: the workspace's sessions + tracked sessions attached to a terminal
   * of this window even if their directory is outside the workspace (e.g. adopted) — otherwise they
   * vanished from Untracked without appearing in Live.
   */
  const windowMappings = (): SessionMapping[] => {
    if (!projectPath) return [];
    const inProject = store.getByProject(projectPath);
    const ids = new Set(inProject.map((m) => m.sessionId));
    const openNames = new Set(vscode.window.terminals.map((t) => t.name));
    const attached = new Set([...terminalSessionMap.values()].map((t) => t.sessionId));
    const outside = store.getAll().filter((m) =>
      m.status === "active" && !ids.has(m.sessionId) && (attached.has(m.sessionId) || openNames.has(m.terminalName)));
    return [...inProject, ...outside];
  };

  // --- Live order (opening order by default, drag & drop → manual) ---
  const orderedLive = (): SessionMapping[] => {
    const live = windowMappings().filter((m) => m.status === "active");
    return orderLive(live, vscode.window.terminals.map((t) => t.name), store.getLiveOrder());
  };
  /** Keep the saved order in step with the terminals (automatic) or add newcomers (manual) */
  const syncLiveOrder = (): void => {
    void store.setLiveOrder(nextSavedOrder(orderedLive(), store.getLiveOrder()));
  };
  const reorderLive = async (moved: readonly string[], target: string | undefined): Promise<void> => {
    const current = orderedLive().map((m) => m.sessionId);
    await store.setLiveOrder(applyDrop(current, moved, target, store.getLiveOrder()));
    log.info(`liveOrder: manual → [${store.getLiveOrder().ids.slice(0, current.length).map((id) => id.slice(0, 8)).join(", ")}]`);
  };

  // --- "All projects": every STARTABLE session of every project (claude-context-sync parity) ---
  // Scanned in the background in chunks (file heads are cached by size+mtime), at most every 5 s.
  let allStartable: StartableSession[] | undefined;
  let allScanning = false;
  let lastAllScan = 0;
  const scanAllProjects = async (): Promise<void> => {
    if (allScanning) return;
    allScanning = true;
    try {
      const files = listAllSessionFiles();
      const out: StartableSession[] = [];
      for (let i = 0; i < files.length; i++) {
        const st = toStartable(files[i]);
        if (st) out.push(st);
        if (i % 100 === 99) await new Promise((r) => setImmediate(r)); // keep the extension host responsive
      }
      allStartable = out;
      log.info(`allProjects: ${files.length} session file(s), ${out.length} startable`);
    } catch (e) {
      log.warn(`allProjects: scan failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      allScanning = false;
      lastAllScan = Date.now();
      tree.refresh();
    }
  };

  /** Running claude processes → which sessions run (CLI registry first, then argv) */
  interface RunningInfo {
    readonly runningIds: Set<string>;
    /** claude pid → session id */
    readonly byPid: Map<number, string>;
    /** dirs where a claude runs whose session could not be identified at all */
    readonly unknownCwds: Set<string>;
    /** session id → what it is doing (CLI registry, verified process) */
    readonly activity: Map<string, SessionActivity>;
  }
  const warnedDuplicates = new Set<string>();
  const runningInfo = (): RunningInfo => {
    const r = identifyRunning();
    learnConfigDirs(store, r.byPid);
    for (const [id, pids] of r.bySession) {
      if (pids.length > 1 && !warnedDuplicates.has(id)) {
        warnedDuplicates.add(id);
        log.warn(`session ${id.slice(0, 8)} is running in ${pids.length} processes at once (pids ${pids.join(", ")})`);
      }
    }
    return {
      runningIds: new Set(r.bySession.keys()),
      byPid: r.byPid,
      unknownCwds: new Set(r.unidentified.map((p) => normalizePath(p.cwd))),
      activity: r.activityBySession,
    };
  };
  /** live / untracked items whose claude waits for the user (from the last tree build) */
  let waitingItems: TreeItemModel[] = [];
  let lastRunning: RunningInfo = { runningIds: new Set(), byPid: new Map(), unknownCwds: new Set(), activity: new Map() };

  // --- Sidebar: Sessions view ---
  const displayCache = new Map<string, string>();
  let discoveredCache: { key: string; value: readonly DiscoveredSession[] } | undefined;
  const buildTreeInputs = async (): Promise<TreeInputs> => {
    const mappings = windowMappings();
    let discovered: readonly DiscoveredSession[] = [];
    if (projectPath) {
      const key = `${projectPath}|${historyStamp()}`;
      if (discoveredCache?.key !== key) discoveredCache = { key, value: discoverSessions(projectPath) };
      const trackedIds = new Set(mappings.map((m) => m.sessionId));
      discovered = discoveredCache.value.filter((d) => !trackedIds.has(d.sessionId));
    }
    lastRunning = runningInfo();
    const adoptIn = new Map<string, { terminalName: string; pid?: number }>();
    const untrackedTerminals = await Promise.all(
      getUntrackedTerminals(store, terminalSessionMap).map(async (t) => {
        const pid = await withTimeout(t.processId, 1000);
        const info = process.platform === "linux" && pid ? inspectClaudeProcess(pid) : undefined;
        if (info) {
          const id = lastRunning.byPid.get(info.pid);
          if (id) adoptIn.set(id, { terminalName: t.name, ...(pid ? { pid } : {}) });
        }
        const claudeRunning = process.platform === "linux" && pid ? info !== undefined : undefined;
        const runningId = info ? lastRunning.byPid.get(info.pid) : undefined;
        const activity = runningId ? lastRunning.activity.get(runningId) : undefined;
        return { name: t.name, claudeRunning, ...(pid ? { pid } : {}), ...(activity ? { activity } : {}) };
      }),
    );

    // All projects: startable, not live in this window, not running elsewhere (adoptable ones stay)
    if (!allScanning && Date.now() - lastAllScan > 5000) void scanAllProjects();
    const openNames = new Set(vscode.window.terminals.map((t) => t.name));
    const liveHere = new Set(windowMappings().filter((m) => m.status === "active" && openNames.has(m.terminalName)).map((m) => m.sessionId));
    const statusById = new Map(store.getAll().map((m) => [m.sessionId, m.status]));
    const allSessions: AllSessionInput[] | undefined = allStartable
      ?.filter((x) => !liveHere.has(x.sessionId) && (adoptIn.has(x.sessionId) || !lastRunning.runningIds.has(x.sessionId)))
      .map((x) => {
        const info = readSessionDisplayInfoByFile(x.file);
        const status = statusById.get(x.sessionId);
        return {
          sessionId: x.sessionId,
          cwd: x.cwd,
          label: resolveDisplayName({ ...info, firstPrompt: info.firstPrompt ?? x.firstPrompt }, x.sessionId),
          mtimeMs: x.mtimeMs,
          size: x.size,
          ...(adoptIn.has(x.sessionId) ? { adoptIn: adoptIn.get(x.sessionId)! } : {}),
          ...(status === "inactive" || status === "completed" ? { origin: status } : {}),
        };
      });
    const sizeOf = (m: SessionMapping): number => lookupSessionFileSize(m.projectPath, m.sessionId);
    return {
      mappings,
      discovered,
      presets: getSessionPresets(),
      untrackedTerminals,
      openTerminalNames: new Set(vscode.window.terminals.map((t) => t.name)),
      presetTerminalName,
      displayName: (m) => {
        const key = `${m.sessionId}:${sizeOf(m)}`;
        let name = displayCache.get(key);
        if (name === undefined) {
          name = resolveDisplayName(readSessionDisplayInfo(m.projectPath, m.sessionId), m.sessionId);
          displayCache.set(key, name);
        }
        return name;
      },
      fileSize: sizeOf,
      limit: Math.max(1, cfg().get<number>("maxQuickPickSessions", 20)),
      now: Date.now(),
      orderLive: (live) => orderLive(live, vscode.window.terminals.map((t) => t.name), store.getLiveOrder()),
      liveOrderManual: store.getLiveOrder().manual,
      isOutsideWorkspace: (m) => !!projectPath && !isSameOrSubPath(m.projectPath, projectPath),
      isStartable: isStartableSession,
      allSessions: allSessions ?? [],
      allScanning: allStartable === undefined || allScanning,
      homeDir: os.homedir(),
      activityOf: (id) => lastRunning.activity.get(id),
      configDirOf: launchConfigDirs()
        ? (id) => {
          const dir = store.getLastConfigDir(id);
          return dir ? { dir, isDefault: sameDir(dir, getClaudeDir(), realConfigDirPath) } : undefined;
        }
        : undefined,
    };
  };
  const tree = new SessionTreeProvider(buildTreeInputs, reorderLive);
  const treeView = vscode.window.createTreeView("claudeResurrect.sessions", {
    treeDataProvider: tree,
    dragAndDropController: tree,
    canSelectMany: true,
    showCollapseAll: true,
  });
  const setOrderContext = (): void => {
    void vscode.commands.executeCommand("setContext", "claudeResurrect.liveOrderManual", store.getLiveOrder().manual);
  };
  setOrderContext();
  const unsubscribeStore = store.onDidChange(() => {
    setOrderContext();
    tree.refresh();
  });
  context.subscriptions.push(
    treeView,
    { dispose: unsubscribeStore },
    tree.onDidBuild((groups) => {
      // badge = how many sessions wait for you (answer, permission, next prompt); else the live count
      const live = groups.find((g) => g.id === "live")?.items.filter((i) => i.kind === "live").length ?? 0;
      waitingItems = itemsNeedingUser(groups);
      const waiting = waitingItems.length;
      treeView.badge = waiting > 0
        ? { value: waiting, tooltip: `${waiting} Claude session(s) waiting for you` }
        : live > 0 ? { value: live, tooltip: `${live} live Claude session(s)` } : undefined;
      renderStatusBar();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("claudeResurrect.claudeConfigDirs")) applyConfigDirs();
      if (e.affectsConfiguration("claudeResurrect")) tree.refresh();
    }),
    vscode.window.onDidStartTerminalShellExecution(() => tree.refresh()),
    vscode.window.onDidEndTerminalShellExecution(() => tree.refresh()),
  );

  // --- Activity (working / waits for you): CLI registry writes → refresh; periodic fallback ---
  let stopRegistryWatch = watchSessionRegistry(() => tree.refresh());
  const activityPoll = setInterval(() => tree.refresh(), 5000);
  context.subscriptions.push(
    { dispose: () => { stopRegistryWatch(); clearInterval(activityPoll); } },
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration("claudeResurrect.claudeConfigDirs")) return;
      stopRegistryWatch();
      stopRegistryWatch = watchSessionRegistry(() => tree.refresh());
    }),
  );

  // --- Status Bar ---
  const statusBar = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100,
  );
  statusBar.command = "claudeResurrect.showMenu";
  context.subscriptions.push(statusBar);

  const updateStatusBar = (): void => {
    syncLiveOrder();
    tree.refresh();
    renderStatusBar();
  };

  function renderStatusBar(): void {
    if (!projectPath) {
      statusBar.hide();
      return;
    }
    const tracked = windowMappings();
    const live = tracked.filter((m) => m.status === "active").length;
    const waiting = waitingItems.length;

    statusBar.text = `$(terminal) TS Recall: ${live} live${waiting > 0 ? ` · $(bell) ${waiting} waiting` : ""}`;
    const tooltip = new vscode.MarkdownString("", true);
    tooltip.appendMarkdown(`**Terminal Session Recall — ${live} live${waiting > 0 ? `, ${waiting} waiting for you` : ""}**\n\n`);
    const esc = (x: string): string => x.replace(/`/g, "'");
    for (const i of waitingItems) {
      tooltip.appendMarkdown(`$(bell) \`${esc(i.label)}\` — ${i.activity ? esc(activityLabel(i.activity)) : ""}\n\n`);
    }
    for (const m of tracked.filter((t) => t.status === "active")) {
      const a = lastRunning.activity.get(m.sessionId);
      tooltip.appendMarkdown(`$(terminal) \`${esc(m.terminalName)}\` — ${m.sessionId.slice(0, 8)}${a ? ` · ${esc(activityLabel(a))}` : ""}\n\n`);
    }
    const resumable = tracked.filter((m) => m.status === "inactive").length;
    if (resumable > 0) tooltip.appendMarkdown(`_${resumable} resumable_\n\n`);
    tooltip.appendMarkdown("_Only sessions launched or adopted by this extension are tracked._");
    statusBar.tooltip = tooltip;
    statusBar.show();
  };

  updateStatusBar();

  // --- Commands ---
  context.subscriptions.push(
    vscode.commands.registerCommand("claudeResurrect.showMenu", async () => {
      if (!projectPath) {
        vscode.window.showWarningMessage(
          "Terminal Session Recall: No workspace folder open.",
        );
        return;
      }
      await showQuickPick(store, projectPath, updateStatusBar, terminalSessionMap);
    }),

    vscode.commands.registerCommand("claudeResurrect.dumpState", () => {
      const channel = vscode.window.createOutputChannel("TS Recall Debug");
      const all = store.getAll();
      channel.appendLine(`=== TS Recall State Dump (${new Date().toISOString()}) ===`);
      channel.appendLine(`Total mappings: ${all.length}`);
      channel.appendLine("");
      for (const m of all) {
        channel.appendLine(`  ${m.status.padEnd(10)} ${m.terminalName}`);
        channel.appendLine(`             session: ${m.sessionId.slice(0, 8)}…`);
        channel.appendLine(`             project: ${m.projectPath}`);
        channel.appendLine(`             pid: ${m.pid ?? "N/A"}  pidCreatedAt: ${m.pidCreatedAt ? new Date(m.pidCreatedAt).toLocaleString() : "N/A"}`);
        channel.appendLine(`             lastSeen: ${new Date(m.lastSeen).toLocaleString()}`);
        channel.appendLine("");
      }
      channel.show();
    }),

    vscode.commands.registerCommand("claudeResurrect.newSession", async () => {
      if (!projectPath) {
        vscode.window.showWarningMessage(
          "Terminal Session Recall: No workspace folder open.",
        );
        return;
      }
      await startNewSession(store, { projectPath }, updateStatusBar, terminalSessionMap);
    }),

    vscode.commands.registerCommand("claudeResurrect.adoptSession", async () => {
      if (!projectPath) {
        vscode.window.showWarningMessage("Terminal Session Recall: No workspace folder open.");
        return;
      }
      await adoptSession(store, projectPath, updateStatusBar, terminalSessionMap);
    }),

    // Optional argument: preset label (for keybindings: "args": "My preset")
    vscode.commands.registerCommand("claudeResurrect.launchPreset", async (label?: unknown) => {
      if (typeof label === "string") {
        const preset = getSessionPresets().find((p) => p.label === label);
        if (!preset) {
          vscode.window.showWarningMessage(`Terminal Session Recall: No preset named "${label}".`);
          return;
        }
        await launchPreset(store, preset, updateStatusBar, terminalSessionMap);
        return;
      }
      await pickAndLaunchPreset(store, updateStatusBar, terminalSessionMap);
    }),

    vscode.commands.registerCommand("claudeResurrect.managePresets", () => {
      openPresetsPanel(context.extensionUri, async (preset) => {
        await launchPreset(store, preset, updateStatusBar, terminalSessionMap);
      });
    }),
  );

  // --- Terminal rename sync (VS Code has no rename event → poll) ---
  const knownNames = new Map<vscode.Terminal, string>(vscode.window.terminals.map((t) => [t, t.name]));
  const renamePoll = setInterval(() => {
    for (const t of vscode.window.terminals) {
      const old = knownNames.get(t);
      knownNames.set(t, t.name);
      if (old === undefined || old === t.name) continue;
      void onTerminalRenamed(store, t, old, terminalSessionMap).then(updateStatusBar);
    }
  }, 2000);
  context.subscriptions.push(
    { dispose: () => clearInterval(renamePoll) },
    vscode.window.onDidOpenTerminal((t) => {
      knownNames.set(t, t.name);
      tree.refresh();
    }),
  );

  // --- claude (re)started by hand in a terminal → a dormant tracked session may run again (2.6.1) ---
  context.subscriptions.push(
    vscode.window.onDidStartTerminalShellExecution(({ execution }) => {
      if (!projectPath || !/\bclaude\b/.test(execution.commandLine.value)) return;
      const path = projectPath;
      // the CLI writes its registry shortly after start → check twice
      for (const delay of [3000, 10000]) {
        setTimeout(() => {
          void reattachRelaunched(store, path, terminalSessionMap, "relaunch").then((n) => { if (n > 0) updateStatusBar(); });
        }, delay);
      }
    }),
  );

  // --- claude exited inside a still-open terminal → completed (not restored later) ---
  context.subscriptions.push(
    vscode.window.onDidEndTerminalShellExecution(({ terminal, execution, exitCode }) => {
      const tracked = terminalSessionMap.get(terminal);
      const commandLine = execution.commandLine.value;
      const mapping = tracked
        ? store.getAll().find((m) => m.sessionId === tracked.sessionId)
        : store.getAll().find((m) => m.status === "active" && m.terminalName === terminal.name);
      if (!mapping || mapping.status !== "active") return;
      if (!isClaudeCommandFor(commandLine, mapping.sessionId)) return;
      log.info(`claude exited (code ${exitCode ?? "?"}) in "${terminal.name}" → completed`);
      void store.markCompletedBySessionId(mapping.sessionId, mapping.projectPath).then(updateStatusBar);
    }),
  );

  // --- Terminal lifecycle tracking ---
  context.subscriptions.push(
    vscode.window.onDidCloseTerminal((terminal) => {
      knownNames.delete(terminal);
      if (!projectPath) return;

      const reason = terminal.exitStatus?.reason;
      const tracked = terminalSessionMap.get(terminal);

      if (reason === vscode.TerminalExitReason.Process) {
        if (tracked) {
          void store.markCompletedBySessionId(tracked.sessionId, tracked.projectPath);
        } else {
          // Fallback: after reload/restart, Map is empty → use terminalName with active-priority
          void store.markCompleted(terminal.name, projectPath);
        }
      } else {
        if (tracked) {
          void store.markInactiveBySessionId(tracked.sessionId, tracked.projectPath);
        } else {
          void store.markInactive(terminal.name, projectPath);
        }
      }

      terminalSessionMap.delete(terminal);
      updateStatusBar();
    }),
  );

  // --- Initialize project-specific features ---
  const initProject = (path: string): void => {
    const config = vscode.workspace.getConfiguration("claudeResurrect");
    const autoRestore = config.get<boolean>("autoRestore", true);

    // Drop mappings older than 14 days (336 h)
    void store.pruneExpired(336);

    // Sessions that ended normally (claude exited) are already "completed" via
    // onDidEndTerminalShellExecution, so every remaining "active" entry was interrupted.
    void (async () => {
      const candidates = await reconcileActiveSessions(store, path, terminalSessionMap);
      if (autoRestore) {
        await autoRestoreSessions(store, candidates, updateStatusBar, terminalSessionMap);
      }
      await autoLaunchPresets(store, updateStatusBar, terminalSessionMap);
      updateStatusBar();
    })();
  };

  if (projectPath) {
    initProject(projectPath);
  } else {
    const folderListener = vscode.workspace.onDidChangeWorkspaceFolders(() => {
      const newPath = getProjectPath();
      if (newPath) {
        projectPath = newPath;
        folderListener.dispose();
        updateStatusBar();
        initProject(newPath);
      }
    });
    context.subscriptions.push(folderListener);
  }

  // --- Sidebar commands (tree item argument) ---
  const terminalOf = async (node: SessionNode | undefined): Promise<vscode.Terminal | undefined> => {
    if (node?.type !== "item") return undefined;
    const { item } = node;
    // Untracked terminals are identified by shell PID (names may repeat), tracked ones by mapping
    if (item.terminalPid !== undefined) {
      for (const t of vscode.window.terminals) {
        if ((await withTimeout(t.processId, 1000)) === item.terminalPid) return t;
      }
    }
    if (item.mapping) {
      const attached = [...terminalSessionMap].find(([, v]) => v.sessionId === item.mapping!.sessionId)?.[0];
      if (attached && vscode.window.terminals.includes(attached)) return attached;
    }
    const name = item.mapping?.terminalName ?? item.terminalName
      ?? (item.preset ? presetTerminalName(item.preset) : undefined);
    return name ? vscode.window.terminals.find((t) => t.name === name) : undefined;
  };
  context.subscriptions.push(
    vscode.commands.registerCommand("claudeResurrect.view.refresh", () => updateStatusBar()),
    vscode.commands.registerCommand("claudeResurrect.view.resetOrder", async () => {
      await store.setLiveOrder({ manual: false, ids: store.getLiveOrder().ids });
      updateStatusBar();
    }),
    vscode.commands.registerCommand("claudeResurrect.view.focus", async (node?: SessionNode) => {
      const t = await terminalOf(node);
      if (t) t.show();
      else vscode.window.showWarningMessage("Terminal Session Recall: Terminal not found. It may have been closed.");
    }),
    vscode.commands.registerCommand("claudeResurrect.view.rename", async (node?: SessionNode) => {
      const t = await terminalOf(node);
      if (!t) return;
      t.show();
      await vscode.commands.executeCommand("workbench.action.terminal.rename");
    }),
    vscode.commands.registerCommand("claudeResurrect.view.adopt", async (node?: SessionNode) => {
      if (!projectPath) return;
      const t = await terminalOf(node);
      if (!t) {
        vscode.window.showWarningMessage("Terminal Session Recall: that terminal is no longer open.");
        return;
      }
      await adoptSession(store, projectPath, updateStatusBar, terminalSessionMap, t);
    }),
    vscode.commands.registerCommand("claudeResurrect.view.resume", async (node?: SessionNode) => {
      if (node?.type !== "item") return;
      const { mapping, discovered, session } = node.item;
      if (session) {
        // resumeSession refuses a session that is already running (fresh check, every path)
        await resumeSession(
          store,
          { sessionId: session.sessionId, displayName: session.label, projectPath: session.cwd },
          updateStatusBar,
          terminalSessionMap,
        );
        return;
      }
      if (mapping) {
        await resumeMapping(store, mapping, updateStatusBar, terminalSessionMap);
      } else if (discovered) {
        await resumeSession(
          store,
          {
            sessionId: discovered.sessionId,
            displayName: discovered.customTitle ?? discovered.firstPrompt,
            projectPath: discovered.projectPath,
          },
          updateStatusBar,
          terminalSessionMap,
        );
      }
    }),
    // Save a running (Live) session as a preset. Optional 2nd argument: the label (tests / keybindings).
    vscode.commands.registerCommand("claudeResurrect.view.saveAsPreset", async (node?: SessionNode, labelArg?: unknown) => {
      if (node?.type !== "item") return;
      const { mapping: tracked, discovered, session } = node.item;
      // Source of the preset: a tracked session (running or not), a history session, or an All-projects session
      const m: PresetSource | undefined = tracked
        ? (tracked.launch?.extraArgs
          ? tracked
          : { ...tracked, launch: { ...tracked.launch, extraArgs: readSessionLaunchHints(tracked.projectPath, tracked.sessionId) } })
        : discovered
          ? {
            sessionId: discovered.sessionId,
            projectPath: discovered.projectPath,
            terminalName: discovered.customTitle ?? (discovered.firstPrompt.slice(0, 40) || discovered.sessionId.slice(0, 8)),
            launch: { extraArgs: readSessionLaunchHints(discovered.projectPath, discovered.sessionId) },
          }
          : session
            ? {
              sessionId: session.sessionId,
              projectPath: session.cwd,
              terminalName: session.label,
              launch: { extraArgs: readSessionLaunchHints(session.cwd, session.sessionId) },
            }
            : undefined;
      if (!m) {
        log.warn("saveAsPreset: no session behind this item");
        return;
      }
      log.info(`saveAsPreset: clicked for ${m.sessionId.slice(0, 8)} (${m.projectPath})`);
      try {
        const existing = getSessionPresets();
        const already = existing.find((p) => p.sessionId === m.sessionId);
        if (already) {
          log.info(`saveAsPreset: ${m.sessionId.slice(0, 8)} already has preset "${already.label}"`);
          vscode.window.showInformationMessage(
            `Terminal Session Recall: this session already has the preset "${already.label}".`,
          );
          return;
        }
        // Save immediately (no input box — it showed up unnoticed in the top search field and a dismissed
        // box silently cancelled the save). Name: given label or suggestion, made unique.
        const base = typeof labelArg === "string" ? labelArg : suggestPresetLabel(m, getUserName());
        const label = uniquePresetLabel(base, existing.map((p) => p.label));
        const result = presetFromMapping(m, label, existing, getUserName());
        if (result.kind === "exists") return;
        await savePresets([...existing, result.preset]);
        // A tracked session is preset-backed from now on: keep its terminal name when restored
        const current = store.getAll().find((x) => x.sessionId === m.sessionId);
        if (current) await store.upsert({ ...current, launch: { ...current.launch, presetLabel: result.preset.label } });
        log.info(`saveAsPreset: ${m.sessionId.slice(0, 8)} → preset "${result.preset.label}" saved`);
        updateStatusBar();
        void vscode.window
          .showInformationMessage(
            `Terminal Session Recall: saved preset "${result.preset.label}" (session ${m.sessionId.slice(0, 8)}).`,
            "Rename",
          )
          .then((choice) => {
            if (choice === "Rename") void vscode.commands.executeCommand("claudeResurrect.renamePreset", m.sessionId);
          });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        log.error(`saveAsPreset: failed for ${m.sessionId.slice(0, 8)}: ${msg}`);
        vscode.window.showErrorMessage(`Terminal Session Recall: could not save the preset — ${msg}`);
      }
    }),

    // Rename a preset. Args: a Presets tree item, or a session id; optional new label (else asks).
    vscode.commands.registerCommand("claudeResurrect.renamePreset", async (target?: unknown, newLabelArg?: unknown) => {
      const presets = getSessionPresets();
      const idx = typeof target === "string"
        ? presets.findIndex((p) => p.sessionId === target)
        : (target as SessionNode | undefined)?.type === "item" && (target as { item: { preset?: SessionPreset } }).item.preset
          ? presets.findIndex((p) => p.label === (target as { item: { preset: SessionPreset } }).item.preset.label)
          : -1;
      if (idx < 0) {
        vscode.window.showWarningMessage("Terminal Session Recall: preset not found.");
        return;
      }
      const old = presets[idx];
      const others = presets.filter((_, i) => i !== idx).map((p) => p.label);
      const label = typeof newLabelArg === "string"
        ? newLabelArg
        : await vscode.window.showInputBox({
          title: "Rename preset",
          prompt: `New name for preset "${old.label}"`,
          value: old.label,
          validateInput: (v) => (!v.trim() ? "Enter a name" : others.includes(v.trim()) ? "A preset with this name already exists" : undefined),
        });
      if (label === undefined || label.trim() === old.label) return;
      if (others.includes(label.trim())) {
        vscode.window.showWarningMessage(`Terminal Session Recall: a preset named "${label.trim()}" already exists.`);
        return;
      }
      await savePresets(presets.map((p, i) => (i === idx ? { ...p, label: label.trim() } : p)));
      for (const mm of store.getAll().filter((x) => x.launch?.presetLabel === old.label)) {
        await store.upsert({ ...mm, launch: { ...mm.launch, presetLabel: label.trim() } });
      }
      log.info(`renamePreset: "${old.label}" → "${label.trim()}"`);
      vscode.window.showInformationMessage(`Terminal Session Recall: preset renamed to "${label.trim()}".`);
      updateStatusBar();
    }),

    vscode.commands.registerCommand("claudeResurrect.view.launchPreset", async (node?: SessionNode) => {
      if (node?.type === "item" && node.item.preset) {
        await launchPreset(store, node.item.preset, updateStatusBar, terminalSessionMap);
      }
    }),
  );

  return {
    getMappings: () => store.getAll(),
    getSessionTree: () => tree.snapshot(),
    reorderLive,
    getLiveOrder: () => store.getLiveOrder(),
    getLastConfigDir: (key) => store.getLastConfigDir(key),
  };
}

export function deactivate(): void {
  // No cleanup needed — state is persisted immediately via globalState
}

// --- Helper functions ---

/**
 * Integration tests only: VS Code keeps globalState in memory while running extension tests,
 * so a restart cannot be simulated. If TSR_TEST_STATE_FILE is set, persist to that JSON file.
 */
function testStateOverride(): { get<T>(key: string, d: T): T; update(key: string, v: unknown): Thenable<void> } | undefined {
  const file = process.env.TSR_TEST_STATE_FILE;
  if (!file) return undefined;
  const read = (): Record<string, unknown> => {
    try {
      return JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
    } catch {
      return {};
    }
  };
  return {
    get: <T>(key: string, d: T): T => (key in read() ? (read()[key] as T) : d),
    update: (key: string, v: unknown) => {
      fs.writeFileSync(file, JSON.stringify({ ...read(), [key]: v }));
      return Promise.resolve();
    },
  };
}

function getProjectPath(): string | undefined {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return undefined;
  }
  return folders[0].uri.fsPath;
}

function cfg(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration("claudeResurrect");
}

function getClaudePath(): string {
  return cfg().get<string>("claudePath", "claude");
}

function getClaudeArgs(): readonly string[] {
  const v = cfg().get<unknown>("claudeArgs", []);
  return Array.isArray(v) ? v.filter((a): a is string => typeof a === "string") : [];
}

/** Global environment variables for every launch (XX); invalid names and CLAUDE_CONFIG_DIR dropped */
function getGlobalEnv(): Record<string, string> {
  return sanitizeEnv(cfg().get<unknown>("env", {}));
}

function getUserName(): string | undefined {
  return cfg().get<string>("userName", "").trim() || undefined;
}

function getShellWrapper(): string {
  return cfg().get<string>("shellWrapper", DEFAULT_SHELL_WRAPPER);
}

/**
 * When running as another user, that user's PATH may not contain `claude`,
 * so resolve a bare command name to an absolute path in the extension host's PATH.
 */
function resolveClaudePathForWrap(claudePath: string): string {
  if (path.isAbsolute(claudePath) || /\s/.test(claudePath)) return claudePath;
  try {
    const resolved = execFileSync("which", [claudePath], { encoding: "utf-8", timeout: 2000 }).trim();
    return resolved || claudePath;
  } catch {
    return claudePath;
  }
}

/** Terminal → session it runs (lost on reload; terminalName is the fallback) */
interface TrackedTerminal {
  readonly sessionId: string;
  readonly projectPath: string;
}
type TerminalSessionMap = Map<vscode.Terminal, TrackedTerminal>;

interface LaunchOptions extends LaunchParams {
  readonly mode: ClaudeCommandOptions["mode"];
  readonly cwd: string;
  /** Config dir chosen for this launch (chooseConfigDir); undefined = feature off */
  readonly runConfigDir?: string;
}

/** Build the final shell command for a launch (claudeArgs + optional user wrapper). */
function buildLaunchCommand(opts: LaunchOptions): string {
  const userName = opts.userName || getUserName();
  const claudePath = userName ? resolveClaudePathForWrap(getClaudePath()) : getClaudePath();
  const claudeCmd = buildClaudeCommand({
    claudePath,
    mode: opts.mode,
    extraArgs: [...getClaudeArgs(), ...(opts.extraArgs ?? [])],
  });
  const envDir = configDirEnv(opts.runConfigDir, getClaudeDir(), realConfigDirPath);
  // global env + the preset's (XX), then the config dir (never from the env settings — rule 10b)
  const env: Record<string, string | undefined> = {
    ...mergeEnv(getGlobalEnv(), sanitizeEnv(opts.env)),
    CLAUDE_CONFIG_DIR: envDir,
  };
  let cmd = claudeCmd;
  if (Object.values(env).some((v) => v !== undefined)) {
    if (process.platform === "win32") log.warn("environment prefix (env / config dir) is not supported on Windows — not applied");
    else cmd = withEnv(claudeCmd, env);
  }
  return wrapCommand({
    cmd,
    cwd: opts.cwd,
    userName,
    shellWrapper: opts.shellWrapper || getShellWrapper(),
  });
}

/** Drop empty fields so globalState stays small */
function compactLaunch(p: LaunchParams): LaunchParams | undefined {
  const out: LaunchParams = {
    ...(p.extraArgs && p.extraArgs.length > 0 ? { extraArgs: p.extraArgs } : {}),
    ...(p.userName ? { userName: p.userName } : {}),
    ...(p.shellWrapper ? { shellWrapper: p.shellWrapper } : {}),
    ...(p.presetLabel ? { presetLabel: p.presetLabel } : {}),
    ...(p.renamed ? { renamed: true } : {}),
    ...(p.adopted ? { adopted: true } : {}),
    ...(p.configDir ? { configDir: p.configDir } : {}),
    ...(p.env && Object.keys(p.env).length > 0 ? { env: p.env } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

// --- Config dir (subscription) per launch (XVII) ---

/** claudeConfigDirs when there is a choice (≥ 2 dirs), else undefined (feature off: launch as before) */
function launchConfigDirs(): string[] | undefined {
  const dirs = getClaudeDirs();
  return dirs.length >= 2 ? dirs : undefined;
}

/**
 * Config dir for a launch: fixed (preset) > last used (keys in order) > default. Asks on manual launches
 * (askConfigDirOnLaunch) with that one preselected. undefined = feature off; null = the user cancelled.
 */
async function chooseConfigDir(
  store: SessionStore,
  opts: { readonly keys: readonly (string | undefined)[]; readonly fixed?: string; readonly ask: boolean; readonly what: string },
): Promise<string | undefined | null> {
  const dirs = launchConfigDirs();
  if (!dirs) return undefined;
  const pre = effectiveConfigDir({
    configured: dirs,
    defaultDir: getClaudeDir(),
    fixed: opts.fixed,
    lastUsed: opts.keys.map((k) => (k ? store.getLastConfigDir(k) : undefined)),
  }, realConfigDirPath);
  if (!opts.ask || !cfg().get<boolean>("askConfigDirOnLaunch", true)) return pre;
  const hasHistory = opts.fixed !== undefined || opts.keys.some((k) => k && store.getLastConfigDir(k));
  const picked = await vscode.window.showQuickPick(
    orderChoices(dirs, pre, realConfigDirPath).map((d, i) => ({
      label: `$(account) ${configDirLabel(d)}`,
      description: [d, i === 0 ? (opts.fixed !== undefined ? "preset" : hasHistory ? "last used" : "default") : ""]
        .filter(Boolean).join(" · "),
      dir: d,
    })),
    { title: `Start "${opts.what}" with which Claude config dir (subscription)?`, placeHolder: "Enter = the first one" },
  );
  return picked ? picked.dir : null;
}

/** Remember the config dir of every identified running claude (its CLAUDE_CONFIG_DIR; Linux /proc) */
function learnConfigDirs(store: SessionStore, byPid: ReadonlyMap<number, string>): void {
  const dirs = launchConfigDirs();
  if (!dirs || process.platform !== "linux") return;
  for (const [pid, sessionId] of byPid) {
    const dir = configDirFromEnv(readProcessEnv(pid, "CLAUDE_CONFIG_DIR"), getClaudeDir());
    if (dir === undefined) continue;
    void store.setLastConfigDir(sessionId, matchConfigured(dir, dirs, realConfigDirPath) ?? dir);
  }
}

async function rememberConfigDir(store: SessionStore, keys: readonly (string | undefined)[], dir: string | undefined): Promise<void> {
  if (dir === undefined) return;
  for (const k of keys) if (k) await store.setLastConfigDir(k, dir);
}

interface StartSessionOptions {
  readonly projectPath: string;
  /** Explicit terminal name (presets). Default: `TS Recall #N` */
  readonly terminalName?: string;
  readonly launch?: LaunchParams;
  /** Ask for the config dir (manual launch); default true */
  readonly ask?: boolean;
  /** Key whose last config dir applies (e.g. "preset:<label>"); default "new" */
  readonly configKey?: string;
}

async function startNewSession(
  store: SessionStore,
  opts: StartSessionOptions,
  onUpdate: () => void,
  terminalSessionMap: TerminalSessionMap,
): Promise<void> {
  const { projectPath } = opts;
  const launch = opts.launch ?? {};
  const sessionId = crypto.randomUUID();
  const userName = launch.userName || getUserName();
  const name = opts.terminalName
    ?? prefixedName(`TS Recall #${store.getActive(projectPath).length + 1}`, userName);
  const configKey = opts.configKey ?? "new";
  const runConfigDir = await chooseConfigDir(store, { keys: [configKey], fixed: launch.configDir, ask: opts.ask ?? true, what: name });
  if (runConfigDir === null) return;

  // Save to globalState BEFORE creating terminal (crash-safe)
  const mapping: SessionMapping = {
    terminalName: name,
    sessionId,
    projectPath,
    lastSeen: Date.now(),
    status: "active",
    ...(compactLaunch(launch) ? { launch: compactLaunch(launch) } : {}),
  };
  await store.upsert(mapping);

  const terminal = vscode.window.createTerminal({
    name,
    cwd: projectPath,
  });
  terminal.show();
  terminal.sendText(buildLaunchCommand({ ...launch, mode: { kind: "new", sessionId }, cwd: projectPath, runConfigDir }));
  terminalSessionMap.set(terminal, { sessionId, projectPath });
  await rememberConfigDir(store, [sessionId, configKey], runConfigDir);
  log.info(`startNewSession: ${sessionId.slice(0, 8)} "${name}" cwd=${projectPath}${runConfigDir ? ` configDir=${runConfigDir}` : ""}`);

  // Record PID + real start time for liveness checking on next startup
  const proc = await shellProcess(terminal);
  if (proc) {
    await store.upsert({ ...mapping, ...proc });
  }

  onUpdate();
}

interface ResumeOptions {
  readonly sessionId: string;
  readonly displayName: string;
  /** Session's own project path (may be a subdirectory of the workspace) — also the cwd */
  readonly projectPath: string;
  /** Explicit terminal name (presets / restore of preset sessions) */
  readonly terminalName?: string;
  readonly launch?: LaunchParams;
  readonly isAutoRestore?: boolean;
}

/** Returns true if a terminal was launched */
async function resumeSession(
  store: SessionStore,
  opts: ResumeOptions,
  onUpdate: () => void,
  terminalSessionMap: TerminalSessionMap,
): Promise<boolean> {
  const { sessionId, projectPath } = opts;
  const launch = opts.launch ?? {};
  if (!isValidSessionId(sessionId)) {
    log.warn(`resumeSession: invalid session ID rejected: ${sessionId.slice(0, 20)}`);
    return false;
  }

  if (lookupSessionFileSize(projectPath, sessionId) === 0) {
    log.warn(`resumeSession: session ${sessionId.slice(0, 8)} has no conversation data, marking inactive`);
    vscode.window.showWarningMessage(
      `Terminal Session Recall: Session ${sessionId.slice(0, 8)} has no conversation data. Skipping.`,
    );
    await store.markInactiveBySessionId(sessionId, projectPath);
    return false;
  }

  // Never run a session twice (every resume path goes through here: sidebar, menu, presets, auto-restore)
  const running = identifyRunning();
  if (running.bySession.has(sessionId)) {
    log.info(`resumeSession: ${sessionId.slice(0, 8)} is already running (pid ${running.bySession.get(sessionId)?.join(", ")}) — not started again`);
    if (!opts.isAutoRestore) {
      vscode.window.showWarningMessage(
        `Terminal Session Recall: session ${sessionId.slice(0, 8)} is already running — not started again.`,
      );
    }
    onUpdate();
    return false;
  }
  if (running.unidentified.some((p) => normalizePath(p.cwd) === normalizePath(projectPath))) {
    if (opts.isAutoRestore) {
      log.info(`resumeSession: ${sessionId.slice(0, 8)} skipped — an unidentified claude runs in ${projectPath}`);
      return false;
    }
    const go = await vscode.window.showWarningMessage(
      `A claude whose session cannot be identified (started with --continue or without a name) is running in ` +
      `${projectPath}. If it is this session, resuming would run it twice. Resume anyway?`,
      { modal: true },
      "Resume",
    );
    if (go !== "Resume") return false;
  }

  const userName = launch.userName || getUserName();
  const terminalName = opts.terminalName
    ?? prefixedName(`TS Recall: ${opts.displayName.slice(0, 30)}`, userName);
  const runConfigDir = await chooseConfigDir(store, {
    keys: [sessionId], fixed: launch.configDir, ask: !opts.isAutoRestore, what: opts.displayName,
  });
  if (runConfigDir === null) return false;

  const mapping: SessionMapping = {
    terminalName,
    sessionId,
    projectPath,
    lastSeen: Date.now(),
    status: "active",
    ...(compactLaunch(launch) ? { launch: compactLaunch(launch) } : {}),
  };
  await store.upsert(mapping);

  const action = cfg().get<ResumeDialogAction>("resumeDialogAction", "summary");
  const command = buildLaunchCommand({ ...launch, mode: { kind: "resume", sessionId }, cwd: projectPath, runConfigDir });

  // After a full restart VS Code revives persistent terminals with a new, idle shell under the same name:
  // reuse it instead of opening a second terminal next to an empty one.
  const revived = await findRevivedTerminal(terminalName, terminalSessionMap);
  const terminal = revived ?? vscode.window.createTerminal({
    name: terminalName,
    cwd: projectPath,
  });
  if (revived) log.info(`resumeSession: reusing revived terminal "${terminalName}"`);
  executeClaudeCommand(terminal, revived ? withCwd(command, projectPath) : command, {
    action,
    isAutoRestore: opts.isAutoRestore ?? false,
  });
  terminal.show();
  terminalSessionMap.set(terminal, { sessionId, projectPath });
  await rememberConfigDir(store, [sessionId], runConfigDir);
  log.info(`resumeSession: ${sessionId.slice(0, 8)} "${terminalName}" cwd=${projectPath}${runConfigDir ? ` configDir=${runConfigDir}` : ""}`);

  // Record PID + real start time for liveness checking on next startup
  const proc = await shellProcess(terminal);
  if (proc) {
    await store.upsert({ ...mapping, ...proc });
  }

  onUpdate();
  return true;
}

/**
 * A terminal VS Code revived after a full restart: same name, not tracked, shell alive and idle.
 * Linux only (needs /proc to be sure nothing runs in it); elsewhere a new terminal is opened.
 */
async function findRevivedTerminal(
  name: string,
  terminalSessionMap: TerminalSessionMap,
): Promise<vscode.Terminal | undefined> {
  if (process.platform !== "linux") return undefined;
  for (const t of vscode.window.terminals) {
    if (t.name !== name || terminalSessionMap.has(t) || t.exitStatus !== undefined) continue;
    const pid = await withTimeout(t.processId, 1000);
    if (pid !== undefined && isIdleShell(pid)) return t;
  }
  return undefined;
}

/** Resume a stored mapping, honouring its remembered launch parameters */
function resumeMapping(
  store: SessionStore,
  mapping: SessionMapping,
  onUpdate: () => void,
  terminalSessionMap: TerminalSessionMap,
  isAutoRestore = false,
): Promise<boolean> {
  const info = readSessionDisplayInfo(mapping.projectPath, mapping.sessionId);
  return resumeSession(
    store,
    {
      sessionId: mapping.sessionId,
      displayName: resolveDisplayName(info, mapping.sessionId),
      projectPath: mapping.projectPath,
      terminalName: mapping.launch?.presetLabel || mapping.launch?.renamed ? mapping.terminalName : undefined,
      launch: mapping.launch,
      isAutoRestore,
    },
    onUpdate,
    terminalSessionMap,
  );
}

/** Shell PID and its real start time (falls back to now if the OS cannot tell) */
async function shellProcess(terminal: vscode.Terminal): Promise<{ pid: number; pidCreatedAt: number } | undefined> {
  const pid = await withTimeout(terminal.processId, 3000);
  if (pid == null) return undefined;
  return { pid, pidCreatedAt: (await getProcessStartTime(pid)) ?? Date.now() };
}

function withTimeout<T>(p: Thenable<T>, ms: number): Promise<T | undefined> {
  return Promise.race([
    Promise.resolve(p),
    new Promise<undefined>((r) => setTimeout(() => r(undefined), ms)),
  ]);
}

/**
 * Persistent terminals reconnect asynchronously after a reload / extension reinstall.
 * Wait until no terminal has opened for `quietMs` (at most `maxMs`) before deciding what is missing.
 */
function waitForTerminalsToSettle(quietMs = 1200, maxMs = 5000): Promise<void> {
  return new Promise((resolve) => {
    let quiet: ReturnType<typeof setTimeout>;
    const done = (): void => {
      clearTimeout(quiet);
      clearTimeout(hard);
      sub.dispose();
      resolve();
    };
    const arm = (): void => {
      clearTimeout(quiet);
      quiet = setTimeout(done, quietMs);
    };
    const sub = vscode.window.onDidOpenTerminal(arm);
    const hard = setTimeout(done, maxMs);
    arm();
  });
}

/**
 * Startup reconciliation of "active" sessions (runs even with autoRestore off):
 * re-attach terminals that are still open (same shell PID), skip sessions running elsewhere,
 * return the ones that really need restoring.
 */
async function reconcileActiveSessions(
  store: SessionStore,
  projectPath: string,
  terminalSessionMap: TerminalSessionMap,
): Promise<SessionMapping[]> {
  await waitForTerminalsToSettle();
  const { running, restorable } = await store.partitionActiveByLiveness(projectPath);
  const terminals = await Promise.all(
    vscode.window.terminals.map(async (t) => ({ terminal: t, name: t.name, pid: await withTimeout(t.processId, 2000) })),
  );
  const decisions = planRestore({
    active: [...running, ...restorable],
    aliveIds: new Set(running.map((m) => m.sessionId)),
    terminals,
    runningClaudeIds: process.platform === "linux" ? new Set(identifyRunning().bySession.keys()) : undefined,
  });

  const toRestore: SessionMapping[] = [];
  for (const d of decisions) {
    const id = d.mapping.sessionId.slice(0, 8);
    if (d.kind === "bind") {
      const t = terminals.find((x) => x.pid === d.mapping.pid)?.terminal;
      if (!t) continue;
      terminalSessionMap.set(t, { sessionId: d.mapping.sessionId, projectPath: d.mapping.projectPath });
      // Also heal pidCreatedAt recorded wrongly by 2.1.0 adopt (adopt time instead of shell start)
      const realStart = d.mapping.pid !== undefined ? await getProcessStartTime(d.mapping.pid) : undefined;
      const fixStart = realStart !== undefined && Math.abs(realStart - (d.mapping.pidCreatedAt ?? 0)) > 5000;
      if (t.name !== d.mapping.terminalName || fixStart) {
        await store.upsert({ ...d.mapping, terminalName: t.name, ...(fixStart ? { pidCreatedAt: realStart } : {}) });
      }
      log.info(`startup: ${id} re-attached to open terminal "${t.name}" (pid ${d.mapping.pid})`);
    } else if (d.kind === "skip") {
      log.info(`startup: ${id} not restored — ${d.reason}`);
    } else {
      toRestore.push(d.mapping);
    }
  }
  await reattachRelaunched(store, projectPath, terminalSessionMap, "startup");
  return toRestore;
}

/**
 * 2.6.1: a tracked session that is no longer active becomes Live again when exactly this session runs again in an
 * open terminal not bound to an active session (claude re-run by hand in the same terminal). Linux only (/proc).
 * Returns how many sessions were re-attached.
 */
let reattachRunning = false;
async function reattachRelaunched(
  store: SessionStore,
  projectPath: string,
  terminalSessionMap: TerminalSessionMap,
  why: string,
): Promise<number> {
  if (process.platform !== "linux" || reattachRunning) return 0;
  reattachRunning = true;
  try {
    const all = store.getAll().filter((m) => isSameOrSubPath(m.projectPath, projectPath));
    const dormant = all.filter((m) => m.status !== "active");
    if (dormant.length === 0) return 0;
    const activeIds = new Set(all.filter((m) => m.status === "active").map((m) => m.sessionId));
    const activeNames = new Set(all.filter((m) => m.status === "active").map((m) => m.terminalName));
    const candidates = vscode.window.terminals.filter((t) => {
      const tracked = terminalSessionMap.get(t);
      return tracked ? !activeIds.has(tracked.sessionId) : !activeNames.has(t.name);
    });
    if (candidates.length === 0) return 0;
    const running = identifyRunning();
    const infos = await Promise.all(candidates.map(async (t) => {
      const pid = t.exitStatus === undefined ? await withTimeout(t.processId, 1000) : undefined;
      const claude = pid !== undefined ? inspectClaudeProcess(pid) : undefined;
      return { name: t.name, pid, claudeSessionId: claude ? running.byPid.get(claude.pid) : undefined };
    }));
    let n = 0;
    for (const { mapping, terminalIndex } of planReattach(dormant, infos)) {
      const t = candidates[terminalIndex];
      const pid = infos[terminalIndex].pid;
      const pidCreatedAt = pid !== undefined ? await getProcessStartTime(pid) : undefined;
      terminalSessionMap.set(t, { sessionId: mapping.sessionId, projectPath: mapping.projectPath });
      await store.upsert({
        ...mapping,
        status: "active",
        terminalName: t.name,
        lastSeen: Date.now(),
        ...(pid !== undefined ? { pid } : {}),
        ...(pidCreatedAt !== undefined ? { pidCreatedAt } : {}),
      });
      log.info(`${why}: ${mapping.sessionId.slice(0, 8)} (${mapping.status}) runs again in terminal "${t.name}" → Live`);
      n++;
    }
    return n;
  } finally {
    reattachRunning = false;
  }
}

/** Auto-restore sessions that were active when VSCode died */
async function autoRestoreSessions(
  store: SessionStore,
  candidates: readonly SessionMapping[],
  onUpdate: () => void,
  terminalSessionMap: TerminalSessionMap,
): Promise<void> {
  const maxRestore = Math.max(0, cfg().get<number>("maxAutoRestore", 10));
  const maxAgeHours = cfg().get<number>("autoRestoreMaxAge", 24);
  const cutoff = Date.now() - maxAgeHours * 60 * 60 * 1000;
  const all = candidates;
  log.info(`autoRestore: ${all.length} interrupted session(s) to restore`);
  if (all.length === 0) return;

  // Too old to auto-restore → demote to inactive (still resumable from the menu).
  // Activity = latest of our lastSeen and the session file's mtime (long-running sessions).
  const active: SessionMapping[] = [];
  for (const m of all) {
    const lastActivity = Math.max(m.lastSeen, lookupSessionMtime(m.projectPath, m.sessionId));
    if (maxAgeHours > 0 && lastActivity < cutoff) {
      log.info(`autoRestore: ${m.sessionId.slice(0, 8)} older than ${maxAgeHours}h, marking inactive`);
      await store.markInactiveBySessionId(m.sessionId, m.projectPath);
    } else {
      active.push(m);
    }
  }
  if (active.length === 0) return;

  // Recreate terminals in the saved Live order → the terminal panel matches after a restart
  const toRestore = sortForRestore(active, store.getLiveOrder()).slice(0, maxRestore);
  const skipped = active.length - toRestore.length;

  let restored = 0;
  for (const mapping of toRestore) {
    // Re-check: a terminal with this name may have appeared meanwhile
    if (vscode.window.terminals.some((t) => t.name === mapping.terminalName)) continue;

    if (await resumeMapping(store, mapping, onUpdate, terminalSessionMap, true)) {
      restored++;
    }
  }

  if (restored === 0) return;
  let message = `Terminal Session Recall: Restored ${restored} interrupted session(s).`;
  if (skipped > 0) {
    message += ` ${skipped} older session(s) skipped (limit: ${maxRestore}).`;
  }
  vscode.window.showInformationMessage(message);
}

// --- Presets ---

function getSessionPresets(): readonly SessionPreset[] {
  return sanitizePresets(cfg().get<unknown>("sessionPresets", []));
}

async function savePresets(presets: readonly SessionPreset[]): Promise<void> {
  await cfg().update("sessionPresets", presets, vscode.ConfigurationTarget.Workspace);
}

function presetTerminalName(preset: SessionPreset): string {
  return prefixedName(preset.terminalName || preset.label, preset.userName || getUserName());
}

function presetLaunchParams(preset: SessionPreset): LaunchParams {
  return {
    extraArgs: preset.args ?? [],
    userName: preset.userName || undefined,
    shellWrapper: preset.shellWrapper || undefined,
    presetLabel: preset.label,
    configDir: preset.configDir || undefined,
    env: preset.env,
  };
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Launch a preset. Returns true if a new terminal was started. */
async function launchPreset(
  store: SessionStore,
  preset: SessionPreset,
  onUpdate: () => void,
  terminalSessionMap: TerminalSessionMap,
  opts: { quiet?: boolean } = {},
): Promise<boolean> {
  const warn = (msg: string): void => {
    log.warn(`launchPreset "${preset.label}": ${msg}`);
    if (!opts.quiet) vscode.window.showWarningMessage(`Preset "${preset.label}": ${msg}`);
  };

  if (!preset.cwd || !isDirectory(preset.cwd)) {
    warn(`directory "${preset.cwd}" does not exist.`);
    return false;
  }

  const terminalName = presetTerminalName(preset);
  const existing = vscode.window.terminals.find((t) => t.name === terminalName);
  if (existing) {
    if (!opts.quiet) existing.show();
    return false;
  }

  const launch = presetLaunchParams(preset);
  if (preset.sessionId) {
    if (!isValidSessionId(preset.sessionId)) {
      warn("invalid session ID.");
      return false;
    }
    if (lookupSessionFileSize(preset.cwd, preset.sessionId) === 0) {
      warn(`session ${preset.sessionId.slice(0, 8)} no longer exists.`);
      return false;
    }
    return resumeSession(
      store,
      {
        sessionId: preset.sessionId,
        displayName: preset.label,
        projectPath: preset.cwd,
        terminalName,
        launch,
        isAutoRestore: opts.quiet ?? false,
      },
      onUpdate,
      terminalSessionMap,
    );
  }

  await startNewSession(
    store,
    { projectPath: preset.cwd, terminalName, launch, ask: !opts.quiet, configKey: `preset:${preset.label}` },
    onUpdate,
    terminalSessionMap,
  );
  return vscode.window.terminals.some((t) => t.name === terminalName);
}

/** Launch presets marked autoLaunch (after auto-restore, trusted workspaces only) */
async function autoLaunchPresets(
  store: SessionStore,
  onUpdate: () => void,
  terminalSessionMap: TerminalSessionMap,
): Promise<void> {
  if (!vscode.workspace.isTrusted) {
    log.info("autoLaunch: skipped — workspace is not trusted");
    return;
  }
  const presets = getSessionPresets().filter((p) => p.autoLaunch === true);
  let launched = 0;
  for (const preset of presets) {
    if (await launchPreset(store, preset, onUpdate, terminalSessionMap, { quiet: true })) {
      launched++;
    }
  }
  if (launched > 0) {
    vscode.window.showInformationMessage(
      `Terminal Session Recall: Auto-launched ${launched} preset(s).`,
    );
  }
}

async function pickAndLaunchPreset(
  store: SessionStore,
  onUpdate: () => void,
  terminalSessionMap: TerminalSessionMap,
): Promise<void> {
  const presets = getSessionPresets();
  if (presets.length === 0) {
    vscode.window.showInformationMessage(
      "Terminal Session Recall: No presets configured. Use \"Manage Presets\" to create one.",
    );
    return;
  }
  const picked = await vscode.window.showQuickPick(
    presets.map((p) => ({
      label: `$(bookmark) ${p.label}`,
      description: `${p.cwd}${p.autoLaunch ? " · auto-launch" : ""}`,
      preset: p,
    })),
    { placeHolder: "Select preset to launch" },
  );
  if (picked) await launchPreset(store, picked.preset, onUpdate, terminalSessionMap);
}

/**
 * Did this shell command run the claude CLI for the given session?
 * Every command the extension sends contains the session ID (--session-id / --resume <id>),
 * also inside a userName wrapper. Manually typed `claude` without an ID is not matched.
 */
function isClaudeCommandFor(commandLine: string, sessionId: string): boolean {
  return commandLine.includes(sessionId);
}

// --- Rename sync ---

async function onTerminalRenamed(
  store: SessionStore,
  terminal: vscode.Terminal,
  oldName: string,
  terminalSessionMap: TerminalSessionMap,
): Promise<void> {
  const tracked = terminalSessionMap.get(terminal);
  const mapping = store.getAll().find((m) =>
    m.status === "active" &&
    (tracked ? m.sessionId === tracked.sessionId : m.terminalName === oldName),
  );
  if (!mapping) return;
  log.info(`rename: "${oldName}" → "${terminal.name}" (${mapping.sessionId.slice(0, 8)})`);
  await store.upsert({ ...mapping, terminalName: terminal.name, launch: { ...mapping.launch, renamed: true } });

  const updated = applyRenameToPresets(getSessionPresets(), {
    sessionId: mapping.sessionId,
    oldName,
    newName: terminal.name,
    userName: getUserName(),
  });
  if (updated) await savePresets(updated);
}

// --- Adopt running session ---

interface AdoptTarget {
  readonly sessionId: string;
  readonly projectPath: string;
  readonly userName?: string;
  /** Why this session was chosen (shown to the user and logged) */
  readonly reason: string;
}

/** sessionId → name of another OPEN terminal it is attached to (those must never be overwritten) */
function attachedElsewhere(
  store: SessionStore,
  terminalSessionMap: TerminalSessionMap,
  except: vscode.Terminal,
): Map<string, string> {
  const taken = new Map<string, string>();
  for (const [t, tracked] of terminalSessionMap) {
    if (t !== except && vscode.window.terminals.includes(t)) taken.set(tracked.sessionId, t.name);
  }
  const openNames = new Set(vscode.window.terminals.filter((t) => t !== except).map((t) => t.name));
  for (const m of store.getAll()) {
    if (m.status === "active" && openNames.has(m.terminalName) && !taken.has(m.sessionId)) taken.set(m.sessionId, m.terminalName);
  }
  return taken;
}

/** Work out which session runs in a terminal (see adopt-plan.ts); undefined = cancelled / impossible */
async function resolveAdoptTarget(
  store: SessionStore,
  terminal: vscode.Terminal,
  workspacePath: string,
  terminalSessionMap: TerminalSessionMap,
): Promise<AdoptTarget | undefined> {
  const shellPid = await withTimeout(terminal.processId, 3000);
  const info = shellPid ? inspectClaudeProcess(shellPid) : undefined;
  const cwd = info?.cwd ?? terminal.shellIntegration?.cwd?.fsPath;
  if (info) {
    log.info(`adopt: procfs pid=${info.pid} cwd=${info.cwd} user=${info.userName ?? "-"} launch=${JSON.stringify(info.launch)}`);
  } else {
    log.info(`adopt: no claude process found via /proc (or not Linux); terminal cwd=${cwd ?? "?"}`);
  }

  // Candidates: session files of the claude's folder, or (no folder known) history sessions
  let candidates: AdoptCandidate[];
  if (cwd) {
    candidates = listProjectSessions(cwd).slice(0, 30).map((f) => ({
      sessionId: f.sessionId,
      projectPath: cwd,
      label: resolveDisplayName(readSessionDisplayInfo(cwd, f.sessionId), f.sessionId),
      mtimeMs: f.mtimeMs,
      size: f.size,
    }));
  } else {
    candidates = discoverSessions(workspacePath, { includeSubdirs: true })
      .filter((d) => d.fileSize > 0)
      .slice(0, 30)
      .map((d) => ({
        sessionId: d.sessionId,
        projectPath: d.projectPath,
        label: d.customTitle ?? d.firstPrompt.slice(0, 50),
        mtimeMs: d.lastSeen,
        size: d.fileSize,
      }));
  }
  // Exact id from the CLI's process registry (works for --continue / plain claude too)
  const registeredId = info ? identifyRunning().byPid.get(info.pid) : undefined;
  const launch = registeredId ? { kind: "id" as const, sessionId: registeredId } : info?.launch;
  if (registeredId) log.info(`adopt: claude pid ${info?.pid} runs session ${registeredId.slice(0, 8)} (CLI registry / argv)`);
  const byName = launch?.kind === "name" && cwd ? findSessionsByName(cwd, launch.name) : [];
  const takenBy = attachedElsewhere(store, terminalSessionMap, terminal);
  const choice = chooseAdoptSession({ launch, byName, candidates, takenBy });
  const target = (sessionId: string, projectPath: string, reason: string): AdoptTarget =>
    ({ sessionId, projectPath, reason, ...(info?.userName ? { userName: info.userName } : {}) });

  switch (choice.kind) {
    case "auto": {
      const c = candidates.find((x) => x.sessionId === choice.sessionId);
      return target(choice.sessionId, c?.projectPath ?? cwd ?? workspacePath, choice.reason);
    }
    case "taken":
      vscode.window.showWarningMessage(
        `Terminal Session Recall: session ${choice.sessionId.slice(0, 8)} already belongs to the open terminal ` +
        `"${choice.takenBy}" — not adopted, nothing changed.`,
      );
      return undefined;
    case "ask": {
      const picked = await vscode.window.showQuickPick(
        choice.candidates.map((c) => ({
          label: `${c.takenBy ? "$(lock) " : ""}${c.label}`,
          description: [
            c.sessionId.slice(0, 8),
            formatSize(c.size),
            formatAge(c.mtimeMs),
            c.takenBy ? `already in "${c.takenBy}"` : "",
          ].filter(Boolean).join(" · "),
          detail: c.projectPath,
          candidate: c,
        })),
        { placeHolder: `Which session runs in "${terminal.name}"? (${choice.reason})` },
      );
      if (!picked) return undefined;
      if (picked.candidate.takenBy) {
        vscode.window.showWarningMessage(
          `Terminal Session Recall: that session already belongs to "${picked.candidate.takenBy}" — not adopted.`,
        );
        return undefined;
      }
      return target(picked.candidate.sessionId, picked.candidate.projectPath, "chosen by you");
    }
    case "none": {
      const manual = await vscode.window.showInputBox({
        prompt: `No session files found for "${terminal.name}". Enter the session ID manually:`,
        placeHolder: "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
        validateInput: (v) => (isValidSessionId(v.trim()) ? undefined : "Not a valid session ID"),
      });
      if (!manual) return undefined;
      const id = manual.trim();
      if (takenBy.has(id)) {
        vscode.window.showWarningMessage(
          `Terminal Session Recall: that session already belongs to "${takenBy.get(id)}" — not adopted.`,
        );
        return undefined;
      }
      return target(id, cwd ?? workspacePath, "entered manually");
    }
  }
}

/** Which session runs in which claude process (CLI registry first, then argv) */
function identifyRunning(): ReturnType<typeof identifyRunningSessions> {
  return identifyRunningSessions(readSessionRegistry(), (cwd, name) => {
    const ids = findSessionsByName(cwd, name);
    return ids.length === 1 ? ids[0] : undefined;
  });
}

/** Open terminals the extension does not track */
function getUntrackedTerminals(store: SessionStore, terminalSessionMap: TerminalSessionMap): vscode.Terminal[] {
  const activeNames = new Set(store.getAll().filter((m) => m.status === "active").map((m) => m.terminalName));
  return vscode.window.terminals.filter((t) => !terminalSessionMap.has(t) && !activeNames.has(t.name));
}

async function adoptSession(
  store: SessionStore,
  workspacePath: string,
  onUpdate: () => void,
  terminalSessionMap: TerminalSessionMap,
  /** Adopt this terminal directly (sidebar), skipping the picker */
  terminal?: vscode.Terminal,
): Promise<void> {
  const untracked = getUntrackedTerminals(store, terminalSessionMap);
  if (untracked.length === 0) {
    vscode.window.showInformationMessage("Terminal Session Recall: No untracked terminals to adopt.");
    return;
  }

  const pickedTerminal = terminal && untracked.includes(terminal)
    ? terminal
    : untracked.length === 1 && vscode.window.activeTerminal === untracked[0]
    ? untracked[0]
    : (await vscode.window.showQuickPick(
      untracked.map((t) => ({ label: `$(terminal) ${t.name}`, terminal: t })),
      { placeHolder: "Select the terminal running Claude" },
    ))?.terminal;
  if (!pickedTerminal) return;

  const target = await resolveAdoptTarget(store, pickedTerminal, workspacePath, terminalSessionMap);
  if (!target) {
    log.info(`adopt: "${pickedTerminal.name}" — cancelled / not adopted`);
    vscode.window.setStatusBarMessage(`Terminal Session Recall: "${pickedTerminal.name}" not adopted.`, 5000);
    return;
  }

  const extraArgs = readSessionLaunchHints(target.projectPath, target.sessionId);
  const launch: LaunchParams = {
    extraArgs,
    userName: target.userName,
    presetLabel: pickedTerminal.name,
    adopted: true,
  };
  // The adopted shell started long before now → record its REAL start time
  // (recording Date.now() made it look like a reused PID → "dead" → restored twice, fixed in 2.1.1)
  const proc = await shellProcess(pickedTerminal);
  await store.upsert({
    terminalName: pickedTerminal.name,
    sessionId: target.sessionId,
    projectPath: target.projectPath,
    lastSeen: Date.now(),
    status: "active",
    ...(compactLaunch(launch) ? { launch: compactLaunch(launch) } : {}),
    ...(proc ?? {}),
  });
  terminalSessionMap.set(pickedTerminal, { sessionId: target.sessionId, projectPath: target.projectPath });
  log.info(`adopt: "${pickedTerminal.name}" → ${target.sessionId.slice(0, 8)} (${target.reason}) args=[${extraArgs.join(" ")}]`);

  // Also save as a preset (so it can be relaunched / auto-launched later), unless one exists
  const presets = getSessionPresets();
  const existingPreset = presets.find((p) => p.sessionId === target.sessionId);
  let presetNote = existingPreset ? ` — preset "${existingPreset.label}" already exists for it` : "";
  if (!existingPreset) {
    const preset: SessionPreset = {
      label: pickedTerminal.name,
      cwd: target.projectPath,
      sessionId: target.sessionId,
      ...(extraArgs.length > 0 ? { args: extraArgs } : {}),
      ...(target.userName ? { userName: target.userName } : {}),
    };
    await savePresets([...presets, preset]);
    presetNote = ` and saved as preset "${preset.label}"`;
  }

  onUpdate();
  vscode.window.showInformationMessage(
    `Terminal Session Recall: Adopted "${pickedTerminal.name}" → session ${target.sessionId.slice(0, 8)} ` +
    `(${target.reason})${presetNote}.`,
  );
}

async function showQuickPick(
  store: SessionStore,
  projectPath: string,
  onUpdate: () => void,
  terminalSessionMap: TerminalSessionMap,
): Promise<void> {
  const QUICK_PICK_LIMIT = Math.max(1, cfg().get<number>("maxQuickPickSessions", 20));

  const activeItems = store.getActive(projectPath);
  const allByProject = store.getByProject(projectPath);
  const inactiveItems = allByProject
    .filter((m) => m.status === "inactive")
    .sort((a, b) => b.lastSeen - a.lastSeen);
  const completedItems = allByProject
    .filter((m) => m.status === "completed" && isStartableSession(m.projectPath, m.sessionId))
    .sort((a, b) => b.lastSeen - a.lastSeen);

  // Discover sessions from history.jsonl that we don't track
  const discovered = discoverSessions(projectPath);
  const trackedIds = new Set(allByProject.map((m) => m.sessionId));
  const untrackedSessions = discovered.filter(
    (d) => !trackedIds.has(d.sessionId) && d.fileSize > 0 && isStartableSession(d.projectPath, d.sessionId),
  );

  // Filter out tracked sessions with no conversation data
  const hasFile = (m: SessionMapping): boolean =>
    lookupSessionFileSize(m.projectPath, m.sessionId) > 0 && isStartableSession(m.projectPath, m.sessionId);

  // Merge inactive + untracked into resumable, sorted by lastSeen, limited to N
  const merged = [
    ...inactiveItems.filter(hasFile).map((m) => ({ lastSeen: m.lastSeen, kind: "tracked" as const, mapping: m })),
    ...untrackedSessions.map((d) => ({ lastSeen: d.lastSeen, kind: "discovered" as const, session: d })),
  ].sort((a, b) => b.lastSeen - a.lastSeen);

  interface MenuItem extends vscode.QuickPickItem {
    action: "new" | "continue" | "reset-stale" | "focus" | "resume-tracked" | "resume-discovered"
      | "launch-preset" | "manage-presets" | "adopt";
    mapping?: SessionMapping;
    discovered?: DiscoveredSession;
    preset?: SessionPreset;
  }

  const items: MenuItem[] = [];

  // Actions first
  items.push({
    label: "Actions",
    kind: vscode.QuickPickItemKind.Separator,
    action: "new",
  });
  items.push({
    label: "$(add) New Session",
    description: "Start a new Claude CLI session",
    action: "new",
  });
  items.push({
    label: "$(debug-continue) Continue Last",
    description: "Resume the most recent session (claude --continue)",
    action: "continue",
  });

  items.push({
    label: "$(link) Adopt Running Session",
    description: "Track a Claude session started manually in a terminal",
    action: "adopt",
  });
  items.push({
    label: "$(settings-gear) Manage Presets",
    description: "Create, edit and launch session presets",
    action: "manage-presets",
  });

  // Presets section
  const presets = getSessionPresets();
  if (presets.length > 0) {
    items.push({ label: "Presets", kind: vscode.QuickPickItemKind.Separator, action: "new" });
    const openNames = new Set(vscode.window.terminals.map((t) => t.name));
    for (const preset of presets) {
      const running = openNames.has(presetTerminalName(preset));
      items.push({
        label: `$(bookmark) ${preset.label}`,
        description: [
          preset.sessionId ? preset.sessionId.slice(0, 8) : "new session",
          preset.autoLaunch ? "auto-launch" : "",
          running ? "running $(arrow-right)" : "",
        ].filter(Boolean).join(" · "),
        detail: preset.cwd,
        action: "launch-preset",
        preset,
      });
    }
  }

  // Show reset action when stale active sessions exist (terminal gone but status still active)
  const liveTerminalNames = vscode.window.terminals.map((t) => t.name);
  const staleCount = activeItems.filter((m) => !liveTerminalNames.includes(m.terminalName)).length;
  if (staleCount > 0) {
    items.push({
      label: `$(refresh) Reset Stale Sessions`,
      description: `${staleCount} active session(s) with no terminal`,
      action: "reset-stale",
    });
  }

  // Active section
  if (activeItems.length > 0) {
    items.push({
      label: "Active",
      kind: vscode.QuickPickItemKind.Separator,
      action: "new",
    });
    for (const mapping of activeItems) {
      const size = formatSize(lookupSessionFileSize(mapping.projectPath, mapping.sessionId));
      const activeInfo = readSessionDisplayInfo(mapping.projectPath, mapping.sessionId);
      const activeDisplay = activeInfo.customTitle ?? activeInfo.firstPrompt;
      items.push({
        label: `$(terminal) ${mapping.terminalName}`,
        description: [
          activeDisplay ? `"${activeDisplay.slice(0, 40)}"` : mapping.sessionId.slice(0, 8),
          size,
          formatAge(mapping.lastSeen),
          "$(arrow-right)",
        ].filter(Boolean).join(" · "),
        action: "focus",
        mapping,
      });
    }
  }

  // Resumable section (inactive tracked + untracked, merged and limited)
  let remaining = QUICK_PICK_LIMIT;
  const resumableMenuItems: MenuItem[] = [];
  for (const entry of merged) {
    if (remaining <= 0) break;
    if (entry.kind === "tracked") {
      const size = formatSize(lookupSessionFileSize(entry.mapping.projectPath, entry.mapping.sessionId));
      const trackedInfo = readSessionDisplayInfo(entry.mapping.projectPath, entry.mapping.sessionId);
      const trackedDisplay = resolveDisplayName(trackedInfo, entry.mapping.sessionId);
      resumableMenuItems.push({
        label: `$(circle-outline) ${trackedDisplay}`,
        description: [size, formatAge(entry.mapping.lastSeen)].filter(Boolean).join(" · "),
        action: "resume-tracked",
        mapping: entry.mapping,
      });
    } else {
      const size = formatSize(entry.session.fileSize);
      const discoveredDisplay = entry.session.customTitle ?? entry.session.firstPrompt.slice(0, 40);
      resumableMenuItems.push({
        label: `$(circle-outline) ${discoveredDisplay}`,
        description: [size, formatAge(entry.session.lastSeen)].filter(Boolean).join(" · "),
        action: "resume-discovered",
        discovered: entry.session,
      });
    }
    remaining--;
  }

  if (resumableMenuItems.length > 0) {
    items.push({
      label: "Resumable",
      kind: vscode.QuickPickItemKind.Separator,
      action: "new",
    });
    items.push(...resumableMenuItems);
  }

  // Completed section (limited to remaining slots)
  const completedMenuItems: MenuItem[] = [];
  for (const mapping of completedItems) {
    if (remaining <= 0) break;
    const size = formatSize(lookupSessionFileSize(mapping.projectPath, mapping.sessionId));
    const completedInfo = readSessionDisplayInfo(mapping.projectPath, mapping.sessionId);
    const completedDisplay = resolveDisplayName(completedInfo, mapping.sessionId);
    completedMenuItems.push({
      label: `$(check) ${completedDisplay}`,
      description: [size, formatAge(mapping.lastSeen)].filter(Boolean).join(" · "),
      action: "resume-tracked",
      mapping,
    });
    remaining--;
  }

  if (completedMenuItems.length > 0) {
    items.push({
      label: "Completed",
      kind: vscode.QuickPickItemKind.Separator,
      action: "new",
    });
    items.push(...completedMenuItems);
  }

  const selected = await vscode.window.showQuickPick(items, {
    placeHolder: "Terminal Session Recall",
  });

  if (!selected) return;

  switch (selected.action) {
    case "new":
      await startNewSession(store, { projectPath }, onUpdate, terminalSessionMap);
      break;
    case "launch-preset":
      if (selected.preset) {
        await launchPreset(store, selected.preset, onUpdate, terminalSessionMap);
      }
      break;
    case "adopt":
      await adoptSession(store, projectPath, onUpdate, terminalSessionMap);
      break;
    case "manage-presets":
      await vscode.commands.executeCommand("claudeResurrect.managePresets");
      break;
    case "reset-stale": {
      const names = vscode.window.terminals.map((t) => t.name);
      log.info(`resetStale: live terminals=[${names.join(", ")}]`);
      const resetCount = await store.resetStale(projectPath, names);
      log.info(`resetStale: ${resetCount} session(s) marked inactive`);
      if (resetCount > 0) {
        vscode.window.showInformationMessage(
          `Terminal Session Recall: Reset ${resetCount} stale session(s).`,
        );
      }
      onUpdate();
      break;
    }
    case "continue": {
      const config = vscode.workspace.getConfiguration("claudeResurrect");
      const action = config.get<ResumeDialogAction>("resumeDialogAction", "summary");
      const runConfigDir = await chooseConfigDir(store, { keys: ["new"], ask: true, what: "continue" });
      if (runConfigDir === null) break;
      const terminal = vscode.window.createTerminal({
        name: "TS Recall: continue",
        cwd: projectPath,
          });
      executeClaudeCommand(
        terminal,
        buildLaunchCommand({ mode: { kind: "continue" }, cwd: projectPath, runConfigDir }),
        { action, isAutoRestore: false },
      );
      terminal.show();
      break;
    }
    case "focus":
      if (selected.mapping) {
        const target = vscode.window.terminals.find(
          (t) => t.name === selected.mapping!.terminalName,
        );
        if (target) {
          target.show();
        } else {
          vscode.window.showWarningMessage(
            `Terminal Session Recall: Terminal "${selected.mapping.terminalName}" not found. It may have been closed.`,
          );
        }
      }
      break;
    case "resume-tracked":
      if (selected.mapping) {
        await resumeMapping(store, selected.mapping, onUpdate, terminalSessionMap);
      }
      break;
    case "resume-discovered":
      if (selected.discovered) {
        const d = selected.discovered;
        const displayName = d.customTitle ?? d.firstPrompt;
        await resumeSession(store, { sessionId: d.sessionId, displayName, projectPath }, onUpdate, terminalSessionMap);
      }
      break;
  }
}

// --- Resume dialog detection ---

type ResumeDialogAction = "summary" | "full" | "ask";

/** Pattern to detect the Claude CLI resume dialog (v2.1.90+). Uses partial match for resilience. */
const RESUME_DIALOG_PATTERN = /Resume from summary/i;

/**
 * Execute a claude command in the terminal and watch for the resume dialog.
 *
 * Strategy:
 * 1. If Shell Integration is available → executeCommand + read() stream for output detection
 * 2. Fallback → sendText (no dialog detection, protected by timeout)
 *
 * Returns a Disposable that cleans up the watcher.
 */
function executeClaudeCommand(
  terminal: vscode.Terminal,
  command: string,
  options: {
    action: ResumeDialogAction;
    isAutoRestore: boolean;
  },
): vscode.Disposable {
  const DIALOG_TIMEOUT_MS = 15_000;
  const disposables: vscode.Disposable[] = [];
  let dialogHandled = false;

  const handleDialog = async (
    sendResponse: (text: string) => void,
  ): Promise<void> => {
    if (dialogHandled) return;
    dialogHandled = true;

    const effectiveAction =
      options.action === "ask" && options.isAutoRestore
        ? "summary" // autoRestore 中に ask は不適切 → summary にフォールバック
        : options.action;

    if (effectiveAction === "ask") {
      const choice = await vscode.window.showQuickPick(
        [
          { label: "$(sparkle) Resume from summary", description: "Saves tokens (recommended)", value: "1" },
          { label: "$(file) Resume full session", description: "Load entire context as-is", value: "2" },
        ],
        { placeHolder: "Claude CLI: How do you want to resume this session?" },
      );
      // If user cancels the picker, default to summary
      sendResponse(choice?.value ?? "1");
    } else {
      sendResponse(effectiveAction === "summary" ? "1" : "2");
    }
  };

  // Try Shell Integration first
  if (terminal.shellIntegration) {
    log.info("executeClaudeCommand: using shellIntegration.executeCommand");
    const execution = terminal.shellIntegration.executeCommand(command);
    watchExecutionStream(execution, terminal, handleDialog, DIALOG_TIMEOUT_MS, disposables);
  } else {
    // Wait for Shell Integration to become available, with timeout fallback
    const SI_WAIT_MS = 3_000;
    let resolved = false;

    const siListener = vscode.window.onDidChangeTerminalShellIntegration(({ terminal: t, shellIntegration }) => {
      if (t !== terminal || resolved) return;
      resolved = true;
      siListener.dispose();
      log.info("executeClaudeCommand: shellIntegration became available");
      const execution = shellIntegration.executeCommand(command);
      watchExecutionStream(execution, terminal, handleDialog, DIALOG_TIMEOUT_MS, disposables);
    });
    disposables.push(siListener);

    setTimeout(() => {
      if (resolved) return;
      resolved = true;
      siListener.dispose();
      log.info("executeClaudeCommand: shellIntegration timeout, falling back to sendText");
      terminal.sendText(command);
      // No dialog detection possible with sendText — just log the limitation
    }, SI_WAIT_MS);
  }

  return vscode.Disposable.from(...disposables);
}

async function watchExecutionStream(
  execution: vscode.TerminalShellExecution,
  terminal: vscode.Terminal,
  onDialogDetected: (sendResponse: (text: string) => void) => Promise<void>,
  timeoutMs: number,
  disposables: vscode.Disposable[],
): Promise<void> {
  let detected = false;

  const timer = setTimeout(() => {
    if (!detected) {
      log.info("watchExecutionStream: timeout — no dialog detected, assuming clean resume");
    }
  }, timeoutMs);

  try {
    for await (const data of execution.read()) {
      if (detected) continue; // drain remaining data
      if (RESUME_DIALOG_PATTERN.test(data)) {
        detected = true;
        clearTimeout(timer);
        log.info("watchExecutionStream: resume dialog detected");
        await onDialogDetected((text) => terminal.sendText(text));
      }
    }
  } catch {
    // Stream ended or terminal closed — safe to ignore
    log.info("watchExecutionStream: stream ended");
  } finally {
    clearTimeout(timer);
  }
}
