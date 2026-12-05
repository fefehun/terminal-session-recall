import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isValidSessionId } from "./claude-dir";
import type { ActivityStatus, SessionActivity } from "./session-activity";

/**
 * Linux procfs inspection of a terminal's process tree to find a running Claude CLI.
 * Does NOT touch ~/.claude/ — that is claude-dir.ts's job (CLAUDE.md rule).
 */

export interface ClaudeProcessInfo {
  readonly pid: number;
  readonly cwd: string;
  /** Set only if the process runs as a different user than the extension host */
  readonly userName: string | undefined;
  /** Session ID from argv (--resume / --session-id), if present */
  readonly sessionId: string | undefined;
  /** How claude was started (name / continue / plain) — see launchFromArgv */
  readonly launch: LaunchInfo;
}

/** How a claude process was started, as far as argv tells */
export type LaunchInfo =
  | { readonly kind: "id"; readonly sessionId: string }
  /** `--resume <name>` (resume by session name) or `--name <name>` (new named session) */
  | { readonly kind: "name"; readonly name: string }
  | { readonly kind: "continue" }
  | { readonly kind: "plain" };

export function launchFromArgv(argv: readonly string[]): LaunchInfo {
  const id = sessionIdFromArgv(argv);
  if (id) return { kind: "id", sessionId: id };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    const next = argv[i + 1];
    if ((a === "--resume" || a === "-r") && next && !next.startsWith("-")) return { kind: "name", name: next };
    if (a.startsWith("--resume=") && a.length > 9) return { kind: "name", name: a.slice(9) };
  }
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--name" && argv[i + 1]) return { kind: "name", name: argv[i + 1] };
    if (a.startsWith("--name=") && a.length > 7) return { kind: "name", name: a.slice(7) };
  }
  if (argv.includes("--continue") || argv.includes("-c")) return { kind: "continue" };
  return { kind: "plain" };
}

/** Find a Claude CLI process below `shellPid`. Linux only; undefined elsewhere or if none. */
export function inspectClaudeProcess(shellPid: number, procRoot = "/proc"): ClaudeProcessInfo | undefined {
  if (process.platform !== "linux" && procRoot === "/proc") return undefined;
  const pid = findClaudeDescendant(shellPid, procRoot, 0);
  if (pid === undefined) return undefined;

  let cwd: string;
  try {
    cwd = fs.readlinkSync(path.join(procRoot, String(pid), "cwd"));
  } catch {
    return undefined;
  }

  const argv = readArgv(pid, procRoot) ?? [];
  return {
    pid,
    cwd,
    userName: readForeignUserName(pid, procRoot),
    sessionId: sessionIdFromArgv(argv),
    launch: launchFromArgv(argv),
  };
}

// --- pure helpers (exported for tests) ---

/** Parse /proc/<pid>/task/<tid>/children content */
export function parseChildPids(content: string): number[] {
  return content
    .trim()
    .split(/\s+/)
    .map((p) => parseInt(p, 10))
    .filter((n) => Number.isInteger(n) && n > 0);
}

/** True if argv belongs to the Claude CLI (native binary, or node running the npm package) */
export function isClaudeArgv(argv: readonly string[]): boolean {
  if (argv.length === 0) return false;
  const base0 = path.basename(argv[0]);
  if (base0 === "claude") return true;
  if (base0 === "node" || base0 === "nodejs") {
    const script = argv[1] ?? "";
    return path.basename(script) === "claude" || script.includes("@anthropic-ai/claude-code");
  }
  return false;
}

/** Extract --resume / --session-id <uuid> (also --flag=uuid) */
export function sessionIdFromArgv(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    for (const flag of ["--resume", "--session-id", "-r"]) {
      if (a === flag && isValidSessionId(argv[i + 1] ?? "")) return argv[i + 1];
      if (a.startsWith(flag + "=") && isValidSessionId(a.slice(flag.length + 1))) {
        return a.slice(flag.length + 1);
      }
    }
  }
  return undefined;
}

/** Real UID from /proc/<pid>/status content */
export function parseRealUid(status: string): number | undefined {
  const line = status.split("\n").find((l) => l.startsWith("Uid:"));
  if (!line) return undefined;
  const uid = parseInt(line.slice(4).trim().split(/\s+/)[0], 10);
  return Number.isInteger(uid) ? uid : undefined;
}

/** Resolve a UID via /etc/passwd content */
export function userNameFromPasswd(passwd: string, uid: number): string | undefined {
  for (const line of passwd.split("\n")) {
    const parts = line.split(":");
    if (parts.length > 2 && parts[2] === String(uid)) return parts[0];
  }
  return undefined;
}

/**
 * True if the shell process exists and runs nothing (no child process) — safe to type a command into.
 * Used to reuse a terminal VS Code revived after a full restart. Linux only; false if unknown.
 */
export function isIdleShell(shellPid: number, procRoot = "/proc"): boolean {
  if (!fs.existsSync(path.join(procRoot, String(shellPid), "task"))) return false;
  return childPids(shellPid, procRoot).length === 0;
}

// --- procfs access ---

const MAX_DEPTH = 6; // shell → su → bash → claude is depth 3; keep a safety bound

function findClaudeDescendant(pid: number, procRoot: string, depth: number): number | undefined {
  if (depth > MAX_DEPTH) return undefined;
  for (const child of childPids(pid, procRoot)) {
    const argv = readArgv(child, procRoot);
    if (argv && isClaudeArgv(argv)) return child;
    const deeper = findClaudeDescendant(child, procRoot, depth + 1);
    if (deeper !== undefined) return deeper;
  }
  return undefined;
}

function childPids(pid: number, procRoot: string): number[] {
  const taskDir = path.join(procRoot, String(pid), "task");
  const out: number[] = [];
  try {
    for (const tid of fs.readdirSync(taskDir)) {
      try {
        out.push(...parseChildPids(fs.readFileSync(path.join(taskDir, tid, "children"), "utf-8")));
      } catch {
        // thread vanished or unreadable
      }
    }
  } catch {
    // process vanished or not accessible
  }
  return out;
}

function readArgv(pid: number, procRoot: string): string[] | undefined {
  try {
    const raw = fs.readFileSync(path.join(procRoot, String(pid), "cmdline"), "utf-8");
    return raw.split("\0").filter((a) => a.length > 0);
  } catch {
    return undefined;
  }
}

function readForeignUserName(pid: number, procRoot: string): string | undefined {
  try {
    const uid = parseRealUid(fs.readFileSync(path.join(procRoot, String(pid), "status"), "utf-8"));
    if (uid === undefined || uid === os.userInfo().uid) return undefined;
    try {
      return userNameFromPasswd(fs.readFileSync("/etc/passwd", "utf-8"), uid) ?? String(uid);
    } catch {
      return String(uid);
    }
  } catch {
    return undefined;
  }
}

/**
 * Session IDs of all Claude CLI processes visible in /proc (Linux), from their argv
 * (--resume / --session-id). Sessions started as plain `claude` have no ID in argv and are not listed.
 * Returns undefined when unsupported (not Linux / no procfs).
 */
export function findRunningClaudeSessionIds(procRoot = "/proc"): Set<string> | undefined {
  if (process.platform !== "linux" && procRoot === "/proc") return undefined;
  let entries: string[];
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return undefined;
  }
  const ids = new Set<string>();
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue;
    const argv = readArgv(Number(e), procRoot);
    if (!argv || !isClaudeArgv(argv)) continue;
    const id = sessionIdFromArgv(argv);
    if (id) ids.add(id);
  }
  return ids;
}

export interface ClaudeProcess {
  readonly pid: number;
  readonly cwd: string;
  readonly launch: LaunchInfo;
}

/** Every Claude CLI process visible in /proc (Linux), with cwd and launch kind; undefined if unsupported. */
export function listClaudeProcesses(procRoot = "/proc"): ClaudeProcess[] | undefined {
  if (process.platform !== "linux" && procRoot === "/proc") return undefined;
  let entries: string[];
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return undefined;
  }
  const out: ClaudeProcess[] = [];
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue;
    const pid = Number(e);
    const argv = readArgv(pid, procRoot);
    if (!argv || !isClaudeArgv(argv)) continue;
    let cwd: string;
    try {
      cwd = fs.readlinkSync(path.join(procRoot, e, "cwd"));
    } catch {
      continue;
    }
    out.push({ pid, cwd, launch: launchFromArgv(argv) });
  }
  return out;
}

/** starttime (clock ticks since boot, field 22 of /proc/<pid>/stat) as string; undefined if unknown */
export function procStartTicks(pid: number, procRoot = "/proc"): string | undefined {
  try {
    const stat = fs.readFileSync(path.join(procRoot, String(pid), "stat"), "utf-8");
    return parseStatStartTime(stat);
  } catch {
    return undefined;
  }
}

/** Pure: field 22 of a /proc/<pid>/stat line (comm may contain spaces/parentheses) */
export function parseStatStartTime(stat: string): string | undefined {
  const close = stat.lastIndexOf(")");
  if (close < 0) return undefined;
  const fields = stat.slice(close + 2).trim().split(/\s+/); // fields[0] = field 3 (state)
  const v = fields[22 - 3];
  return v && /^\d+$/.test(v) ? v : undefined;
}

export interface RegistryEntry {
  readonly pid: number;
  readonly sessionId: string;
  readonly procStart?: string;
  readonly status?: ActivityStatus;
  readonly waitingFor?: string;
  readonly statusUpdatedAt?: number;
}

/**
 * pid → sessionId for every running Claude process: first from the CLI's own registry
 * (process alive, is claude, procStart matches), else from argv (id, or name resolved by `resolveName`).
 * Linux only (procfs); elsewhere only what argv-free registry entries can tell is skipped.
 * `activityBySession`: status of the session, only from a registry record verified against a live claude process
 * (a dead process leaves its file behind with a stale "idle").
 */
export function identifyRunningSessions(
  registry: readonly RegistryEntry[],
  resolveName: (cwd: string, name: string) => string | undefined,
  procRoot = "/proc",
): {
  bySession: Map<string, number[]>;
  byPid: Map<number, string>;
  unidentified: ClaudeProcess[];
  activityBySession: Map<string, SessionActivity>;
} {
  const procs = listClaudeProcesses(procRoot) ?? [];
  const regByPid = new Map(registry.map((r) => [r.pid, r]));
  const byPid = new Map<number, string>();
  const unidentified: ClaudeProcess[] = [];
  const activityBySession = new Map<string, SessionActivity>();
  for (const p of procs) {
    const reg = regByPid.get(p.pid);
    let id: string | undefined;
    if (reg && (reg.procStart === undefined || reg.procStart === procStartTicks(p.pid, procRoot))) {
      id = reg.sessionId;
      if (reg.status) {
        const a: SessionActivity = {
          status: reg.status,
          ...(reg.waitingFor ? { waitingFor: reg.waitingFor } : {}),
          ...(reg.statusUpdatedAt ? { since: reg.statusUpdatedAt } : {}),
        };
        // same session in two processes: the most recently changed status wins
        const prev = activityBySession.get(id);
        if (!prev || (a.since ?? 0) > (prev.since ?? 0)) activityBySession.set(id, a);
      }
    }
    if (!id && p.launch.kind === "id") id = p.launch.sessionId;
    if (!id && p.launch.kind === "name") id = resolveName(p.cwd, p.launch.name);
    if (id) byPid.set(p.pid, id);
    else unidentified.push(p);
  }
  const bySession = new Map<string, number[]>();
  for (const [pid, id] of byPid) bySession.set(id, [...(bySession.get(id) ?? []), pid]);
  return { bySession, byPid, unidentified, activityBySession };
}

/**
 * Value of an environment variable of a process (/proc/<pid>/environ — the environment it was STARTED with).
 * null = not set; undefined = not readable (gone, or another user's process).
 */
export function readProcessEnv(pid: number, name: string, procRoot = "/proc"): string | null | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(procRoot, String(pid), "environ"), "utf-8");
  } catch {
    return undefined;
  }
  const prefix = `${name}=`;
  const entry = raw.split("\0").find((e) => e.startsWith(prefix));
  return entry === undefined ? null : entry.slice(prefix.length);
}
