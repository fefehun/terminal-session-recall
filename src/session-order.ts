/**
 * Order of the Live group (pure, unit-testable).
 *
 * - automatic mode: follows vscode.window.terminals (= opening order; VS Code exposes no tab order,
 *   verified by `npm run experiment:terminal-order`)
 * - manual mode: the user dragged items in the sidebar; that order wins, sessions not yet in it go
 *   to the end (in terminal order)
 * Auto-restore recreates terminals in the saved order, so after a restart the terminal panel matches.
 */
import type { SessionMapping } from "./types";

export interface LiveOrder {
  /** true once the user reordered by drag & drop */
  readonly manual: boolean;
  /** sessionIds, first = top */
  readonly ids: readonly string[];
}

export const EMPTY_ORDER: LiveOrder = { manual: false, ids: [] };

/** Validate persisted data */
export function parseLiveOrder(value: unknown): LiveOrder {
  if (typeof value !== "object" || value === null) return EMPTY_ORDER;
  const v = value as { manual?: unknown; ids?: unknown };
  const ids = Array.isArray(v.ids) ? v.ids.filter((x): x is string => typeof x === "string") : [];
  return { manual: v.manual === true, ids: [...new Set(ids)] };
}

/**
 * Sort live (active) mappings for display.
 * @param terminalNames names of vscode.window.terminals, in its order
 */
export function orderLive(
  live: readonly SessionMapping[],
  terminalNames: readonly string[],
  saved: LiveOrder,
): SessionMapping[] {
  const termIndex = new Map<string, number>();
  terminalNames.forEach((n, i) => { if (!termIndex.has(n)) termIndex.set(n, i); });
  const savedIndex = new Map(saved.ids.map((id, i) => [id, i]));
  const big = Number.MAX_SAFE_INTEGER;

  const withTerminal = live.filter((m) => termIndex.has(m.terminalName));
  const stale = live.filter((m) => !termIndex.has(m.terminalName));

  const byTerminal = (a: SessionMapping, b: SessionMapping): number =>
    termIndex.get(a.terminalName)! - termIndex.get(b.terminalName)!;
  const bySaved = (a: SessionMapping, b: SessionMapping): number =>
    (savedIndex.get(a.sessionId) ?? big) - (savedIndex.get(b.sessionId) ?? big);

  const ordered = saved.manual
    ? [...withTerminal].sort((a, b) => bySaved(a, b) || byTerminal(a, b))
    : [...withTerminal].sort(byTerminal);
  const staleOrdered = [...stale].sort((a, b) => bySaved(a, b) || b.lastSeen - a.lastSeen);
  return [...ordered, ...staleOrdered];
}

/**
 * The order to persist for the current situation:
 * automatic → exactly the displayed live order; manual → saved ids + newcomers appended.
 * Ids of sessions that are no longer live are kept (they may be restored later) — capped.
 */
export function nextSavedOrder(displayed: readonly SessionMapping[], saved: LiveOrder, cap = 200): LiveOrder {
  const shown = displayed.map((m) => m.sessionId);
  if (!saved.manual) {
    const rest = saved.ids.filter((id) => !shown.includes(id));
    return { manual: false, ids: [...shown, ...rest].slice(0, cap) };
  }
  const newcomers = shown.filter((id) => !saved.ids.includes(id));
  return { manual: true, ids: [...saved.ids, ...newcomers].slice(0, cap) };
}

export function sameOrder(a: LiveOrder, b: LiveOrder): boolean {
  return a.manual === b.manual && a.ids.length === b.ids.length && a.ids.every((id, i) => id === b.ids[i]);
}

/**
 * Apply a drag & drop: move `moved` (in their current relative order) before `target`,
 * or to the end when target is undefined (dropped on the group header / empty space).
 * `current` is the displayed order; the result is a manual order.
 */
export function applyDrop(
  current: readonly string[],
  moved: readonly string[],
  target: string | undefined,
  saved: LiveOrder,
): LiveOrder {
  const notShown = saved.ids.filter((id) => !current.includes(id));
  const movedSet = new Set(moved.filter((id) => current.includes(id)));
  if (movedSet.size === 0 || (target !== undefined && movedSet.has(target))) {
    return { manual: true, ids: [...current, ...notShown] }; // nothing to move
  }
  const movedOrdered = current.filter((id) => movedSet.has(id));
  const remaining = current.filter((id) => !movedSet.has(id));
  const at = target === undefined ? remaining.length : Math.max(0, remaining.indexOf(target));
  return { manual: true, ids: [...remaining.slice(0, at), ...movedOrdered, ...remaining.slice(at), ...notShown] };
}

/** Sort sessions to restore by the saved order (unknown ones keep their relative order, at the end) */
export function sortForRestore<T extends { sessionId: string }>(items: readonly T[], saved: LiveOrder): T[] {
  const idx = new Map(saved.ids.map((id, i) => [id, i]));
  const big = Number.MAX_SAFE_INTEGER;
  return items
    .map((m, i) => ({ m, i }))
    .sort((a, b) => (idx.get(a.m.sessionId) ?? big) - (idx.get(b.m.sessionId) ?? big) || a.i - b.i)
    .map(({ m }) => m);
}
