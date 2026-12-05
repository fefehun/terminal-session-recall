import type { SessionMapping } from "./types";
import { normalizePath, isSameOrSubPath } from "./normalize-path";
import { isProcessAlive } from "./process-check";
import { EMPTY_ORDER, parseLiveOrder, sameOrder, type LiveOrder } from "./session-order";

const STORAGE_KEY = "claudeResurrectMappings";
const ORDER_KEY = "claudeResurrectLiveOrder";
const CONFIG_DIRS_KEY = "claudeResurrectConfigDirs";

/** Parse the persisted "last config dir" map (untrusted shape) */
function parseConfigDirs(v: unknown): Record<string, string> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return {};
  const out: Record<string, string> = {};
  for (const [k, d] of Object.entries(v as Record<string, unknown>)) if (typeof d === "string" && d) out[k] = d;
  return out;
}

/**
 * In-memory session store backed by a persistence callback.
 * Decoupled from vscode.Memento so it can be tested with Vitest.
 */
export class SessionStore {
  private mappings: SessionMapping[];
  private readonly persist: (key: string, value: unknown) => Thenable<void>;
  private readonly listeners = new Set<() => void>();
  private liveOrder: LiveOrder;
  /** session id / "preset:<label>" / "new" → config dir it last ran with (XVII) */
  private configDirs: Record<string, string>;

  constructor(
    initial: SessionMapping[],
    persist: (key: string, value: unknown) => Thenable<void>,
    initialOrder: unknown = EMPTY_ORDER,
    initialConfigDirs: unknown = {},
  ) {
    this.liveOrder = parseLiveOrder(initialOrder);
    this.configDirs = parseConfigDirs(initialConfigDirs);
    // Migrate legacy entries that lack a status field
    this.mappings = initial.map((m) => ({
      ...m,
      status: m.status ?? "inactive",
    }));
    // Every state change goes through persist → notify listeners (e.g. the sidebar view)
    this.persist = async (key, value) => {
      await persist(key, value);
      for (const l of this.listeners) {
        try {
          l();
        } catch {
          // a failing listener must not break persistence
        }
      }
    };
  }

  /** Subscribe to state changes. Returns an unsubscribe function. */
  onDidChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Load from globalState */
  static fromState(state: {
    get<T>(key: string, defaultValue: T): T;
    update(key: string, value: unknown): Thenable<void>;
  }): SessionStore {
    const saved = state.get<SessionMapping[]>(STORAGE_KEY, []);
    return new SessionStore(
      saved, (k, v) => state.update(k, v), state.get<unknown>(ORDER_KEY, EMPTY_ORDER), state.get<unknown>(CONFIG_DIRS_KEY, {}),
    );
  }

  /** Config dir the session (or "preset:<label>" / "new") last ran with */
  getLastConfigDir(key: string): string | undefined {
    return this.configDirs[key];
  }

  /** Remember the config dir; no-op (no event) if unchanged */
  async setLastConfigDir(key: string, dir: string): Promise<void> {
    if (!key || !dir || this.configDirs[key] === dir) return;
    this.configDirs = { ...this.configDirs, [key]: dir };
    await this.persist(CONFIG_DIRS_KEY, this.configDirs);
  }

  /** Saved order of the Live group (see session-order.ts) */
  getLiveOrder(): LiveOrder {
    return this.liveOrder;
  }

  /** Persist a new Live order; no-op (no event) if unchanged */
  async setLiveOrder(order: LiveOrder): Promise<void> {
    if (sameOrder(order, this.liveOrder)) return;
    this.liveOrder = order;
    await this.persist(ORDER_KEY, order);
  }

  getAll(): readonly SessionMapping[] {
    return this.mappings;
  }

  /** Get mappings for a project path, including sessions started in its subdirectories (e.g. presets) */
  getByProject(projectPath: string): readonly SessionMapping[] {
    return this.mappings.filter((m) => isSameOrSubPath(m.projectPath, projectPath));
  }

  /** Get active sessions (interrupted by VSCode restart) for auto-restore */
  getActive(projectPath: string): readonly SessionMapping[] {
    return this.getByProject(projectPath).filter(
      (m) => m.status === "active",
    );
  }

  /** Get inactive sessions within TTL for Quick Pick display */
  getRestorable(projectPath: string, ttlHours: number): readonly SessionMapping[] {
    const cutoff = Date.now() - ttlHours * 60 * 60 * 1000;
    return this.getByProject(projectPath).filter(
      (m) => m.status === "inactive" && m.lastSeen >= cutoff,
    );
  }

  /** Get completed sessions within TTL for Quick Pick display */
  getCompleted(projectPath: string, ttlHours: number): readonly SessionMapping[] {
    const cutoff = Date.now() - ttlHours * 60 * 60 * 1000;
    return this.getByProject(projectPath).filter(
      (m) => m.status === "completed" && m.lastSeen >= cutoff,
    );
  }

  /** Add or update a mapping (keyed by sessionId + projectPath) */
  async upsert(mapping: SessionMapping): Promise<void> {
    const idx = this.mappings.findIndex(
      (m) => m.sessionId === mapping.sessionId &&
        normalizePath(m.projectPath) === normalizePath(mapping.projectPath),
    );
    if (idx >= 0) {
      this.mappings = [
        ...this.mappings.slice(0, idx),
        mapping,
        ...this.mappings.slice(idx + 1),
      ];
    } else {
      this.mappings = [...this.mappings, mapping];
    }
    await this.persist(STORAGE_KEY, this.mappings);
  }

  /** Mark a session as inactive by sessionId (primary path) */
  async markInactiveBySessionId(sessionId: string, projectPath: string): Promise<void> {
    const idx = this.mappings.findIndex(
      (m) => m.sessionId === sessionId &&
        isSameOrSubPath(m.projectPath, projectPath),
    );
    if (idx < 0) return;

    const existing = this.mappings[idx];
    // completed is a terminal state — don't regress to inactive
    if (existing.status === "completed") return;

    this.mappings = [
      ...this.mappings.slice(0, idx),
      { ...existing, status: "inactive", lastSeen: Date.now() },
      ...this.mappings.slice(idx + 1),
    ];
    await this.persist(STORAGE_KEY, this.mappings);
  }

  /** Mark a session as completed by sessionId (primary path) */
  async markCompletedBySessionId(sessionId: string, projectPath: string): Promise<void> {
    const idx = this.mappings.findIndex(
      (m) => m.sessionId === sessionId &&
        isSameOrSubPath(m.projectPath, projectPath),
    );
    if (idx < 0) return;

    const existing = this.mappings[idx];
    this.mappings = [
      ...this.mappings.slice(0, idx),
      { ...existing, status: "completed", lastSeen: Date.now() },
      ...this.mappings.slice(idx + 1),
    ];
    await this.persist(STORAGE_KEY, this.mappings);
  }

  /** Mark a session as inactive by terminalName (fallback for reload/restart) */
  async markInactive(terminalName: string, projectPath: string): Promise<void> {
    // Active-priority match: prefer active entries over inactive/completed
    // to avoid the ghost terminal bug with duplicate terminalNames
    let idx = this.mappings.findIndex(
      (m) => m.terminalName === terminalName &&
        isSameOrSubPath(m.projectPath, projectPath) &&
        m.status === "active",
    );
    if (idx < 0) {
      idx = this.mappings.findIndex(
        (m) => m.terminalName === terminalName &&
          isSameOrSubPath(m.projectPath, projectPath),
      );
    }
    if (idx < 0) return;

    const existing = this.mappings[idx];
    // completed is a terminal state — don't regress to inactive
    if (existing.status === "completed") return;

    this.mappings = [
      ...this.mappings.slice(0, idx),
      { ...existing, status: "inactive", lastSeen: Date.now() },
      ...this.mappings.slice(idx + 1),
    ];
    await this.persist(STORAGE_KEY, this.mappings);
  }

  /** Mark a session as completed by terminalName (fallback for reload/restart) */
  async markCompleted(terminalName: string, projectPath: string): Promise<void> {
    // Active-priority match: prefer active entries over inactive/completed
    let idx = this.mappings.findIndex(
      (m) => m.terminalName === terminalName &&
        isSameOrSubPath(m.projectPath, projectPath) &&
        m.status === "active",
    );
    if (idx < 0) {
      idx = this.mappings.findIndex(
        (m) => m.terminalName === terminalName &&
          isSameOrSubPath(m.projectPath, projectPath),
      );
    }
    if (idx < 0) return;

    const existing = this.mappings[idx];
    this.mappings = [
      ...this.mappings.slice(0, idx),
      { ...existing, status: "completed", lastSeen: Date.now() },
      ...this.mappings.slice(idx + 1),
    ];
    await this.persist(STORAGE_KEY, this.mappings);
  }

  /**
   * Split the project's active sessions by whether their terminal process still runs.
   *
   * An "active" entry at startup means VS Code went away without the terminal being closed.
   * - process still alive (pid + start time match) → the terminal lives on (e.g. another window):
   *   restoring it would create a duplicate → `running`
   * - process dead, or unknown (no pid / check failed) → `restorable`
   *
   * (Upstream ran pruneDeadProcesses() before auto-restore, which demoted exactly the sessions
   * that should be restored, because the old shells always die with VS Code — upstream #57.)
   */
  async partitionActiveByLiveness(
    projectPath: string,
  ): Promise<{ running: SessionMapping[]; restorable: SessionMapping[] }> {
    const running: SessionMapping[] = [];
    const restorable: SessionMapping[] = [];
    for (const m of this.getActive(projectPath)) {
      const alive = m.pid == null ? undefined : await isProcessAlive(m.pid, m.pidCreatedAt);
      (alive === true ? running : restorable).push(m);
    }
    return { running, restorable };
  }


  /** Mark active sessions whose terminal no longer exists as inactive */
  async resetStale(projectPath: string, liveTerminalNames: readonly string[]): Promise<number> {
    const actives = this.getActive(projectPath);
    let reset = 0;
    for (const m of actives) {
      if (!liveTerminalNames.includes(m.terminalName)) {
        await this.markInactiveBySessionId(m.sessionId, m.projectPath);
        reset++;
      }
    }
    return reset;
  }

  /** Remove all expired mappings */
  async pruneExpired(ttlHours: number): Promise<number> {
    const cutoff = Date.now() - ttlHours * 60 * 60 * 1000;
    const before = this.mappings.length;
    this.mappings = this.mappings.filter((m) => m.lastSeen >= cutoff);
    const removed = before - this.mappings.length;
    if (removed > 0) {
      await this.persist(STORAGE_KEY, this.mappings);
    }
    return removed;
  }
}
