/**
 * What a running Claude session is doing right now, from the CLI's process registry
 * (`<config>/sessions/<pid>.json` → `status`, `waitingFor`, `statusUpdatedAt`; verified on CLI 2.1.336).
 * Pure — no vscode, no fs.
 */

/** The only values the CLI itself accepts (its registry reader: ["busy","shell","idle","waiting"]) */
export const ACTIVITY_STATUSES = ["busy", "shell", "idle", "waiting"] as const;
export type ActivityStatus = (typeof ACTIVITY_STATUSES)[number];

export interface SessionActivity {
  /**
   * busy: working (thinking / running tools); waiting: a dialog waits for the user (reason in waitingFor);
   * idle: finished, the user's turn; shell: idle, but a background shell task is running
   */
  readonly status: ActivityStatus;
  readonly waitingFor?: string;
  /** ms epoch of the last status change */
  readonly since?: number;
}

export function parseActivityStatus(v: unknown): ActivityStatus | undefined {
  return typeof v === "string" && (ACTIVITY_STATUSES as readonly string[]).includes(v) ? (v as ActivityStatus) : undefined;
}

/** The session waits for the user (answer, permission, next prompt) */
export function needsUser(a: SessionActivity | undefined): boolean {
  return a !== undefined && a.status !== "busy";
}

/** Short label for the tree item description */
export function activityLabel(a: SessionActivity): string {
  switch (a.status) {
    case "busy":
      return "working";
    case "waiting":
      return a.waitingFor ? `needs you: ${a.waitingFor}` : "needs you";
    case "idle":
      return "your turn";
    case "shell":
      return "your turn · background task";
  }
}

/** Longer text for the tooltip, with the time since the last change */
export function activityDetail(a: SessionActivity, now: number): string {
  const text: Record<ActivityStatus, string> = {
    busy: "working",
    waiting: `waiting for you${a.waitingFor ? ` (${a.waitingFor})` : ""}`,
    idle: "finished — your turn",
    shell: "finished — your turn (a background shell task is running)",
  };
  return a.since !== undefined ? `${text[a.status]} · for ${formatDuration(now - a.since)}` : text[a.status];
}

/** 45s / 12 min / 3h 05m / 2d */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const min = Math.floor(s / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h}h ${String(min % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d`;
}
