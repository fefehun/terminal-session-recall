/**
 * Decide, for every "active" session at startup, whether to re-attach, skip or restore it (pure).
 *
 * Bug this guards against (2.1.0): after reinstalling/reloading, a session whose terminal was still
 * running (adopted terminal, persistent terminals reconnecting) was restored a second time.
 *
 * 2.5.2: terminals are persistent (no isTransient). After a full restart VS Code revives them with a
 * NEW shell under the same name — that is not a running session, so it is restored (resumeSession reuses
 * the revived idle terminal). Only a same-named terminal whose PID is not known yet is still skipped.
 */
import type { SessionMapping } from "./types";

export interface OpenTerminalInfo {
  readonly name: string;
  /** Shell PID (terminal.processId); undefined if not known yet */
  readonly pid: number | undefined;
}

export type RestoreDecision =
  /** A terminal with the session's shell PID is open → track it again, do not start anything */
  | { readonly kind: "bind"; readonly mapping: SessionMapping; readonly terminalName: string }
  /** Do not restore (reason is logged) */
  | { readonly kind: "skip"; readonly mapping: SessionMapping; readonly reason: string }
  /** Start `claude --resume` (in a revived idle terminal of the same name if there is one, else a new one) */
  | { readonly kind: "restore"; readonly mapping: SessionMapping };

export interface RestoreInputs {
  /** All active mappings of the project */
  readonly active: readonly SessionMapping[];
  /** sessionIds whose recorded shell process is still alive (pid + real start time) */
  readonly aliveIds: ReadonlySet<string>;
  readonly terminals: readonly OpenTerminalInfo[];
  /** Session IDs with a running claude process (Linux /proc); undefined if unknown */
  readonly runningClaudeIds: ReadonlySet<string> | undefined;
}

export function planRestore(input: RestoreInputs): RestoreDecision[] {
  const byPid = new Map<number, string>();
  for (const t of input.terminals) if (t.pid !== undefined && !byPid.has(t.pid)) byPid.set(t.pid, t.name);
  // Same name with a known, different shell PID = revived terminal (new shell) → restorable.
  // Same name with an unknown PID (still reconnecting?) → do not risk a second copy.
  const unknownPidNames = new Set(input.terminals.filter((t) => t.pid === undefined).map((t) => t.name));

  return input.active.map((m): RestoreDecision => {
    const terminalName = m.pid !== undefined ? byPid.get(m.pid) : undefined;
    if (terminalName !== undefined) return { kind: "bind", mapping: m, terminalName };
    if (input.aliveIds.has(m.sessionId)) {
      return { kind: "skip", mapping: m, reason: "its terminal process is still running (another window?)" };
    }
    if (input.runningClaudeIds?.has(m.sessionId)) {
      return { kind: "skip", mapping: m, reason: "a claude process for this session is already running" };
    }
    if (unknownPidNames.has(m.terminalName)) {
      return { kind: "skip", mapping: m, reason: `a terminal named "${m.terminalName}" is open but its process is unknown` };
    }
    return { kind: "restore", mapping: m };
  });
}
