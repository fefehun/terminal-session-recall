import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import type { HistoryEntry } from "./types";
import { normalizePath, isSameOrSubPath } from "./normalize-path";

/**
 * Resolve the Claude config directory: $CLAUDE_CONFIG_DIR (also honoured by the CLI), else ~/.claude.
 */
export function getClaudeDir(): string {
  const override = process.env.CLAUDE_CONFIG_DIR?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), ".claude");
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Validate that a session ID is a well-formed lowercase UUID */
export function isValidSessionId(id: string): boolean {
  return UUID_RE.test(id);
}

/** Display info extracted from a session JSONL file */
export interface SessionDisplayInfo {
  readonly customTitle: string | undefined;
  readonly firstPrompt: string | undefined;
}

/** Discovered session from history.jsonl */
export interface DiscoveredSession {
  readonly sessionId: string;
  readonly projectPath: string; // project path recorded in history.jsonl
  readonly firstPrompt: string;
  readonly customTitle: string | undefined;
  readonly lastSeen: number; // Unix ms timestamp
  readonly fileSize: number; // bytes, 0 if file not found
}

/**
 * Discover sessions for a project by reading history.jsonl.
 * Returns unique sessions sorted by last seen (newest first).
 */
export function discoverSessions(
  workspacePath: string,
  options: { readonly includeSubdirs?: boolean } = {},
): readonly DiscoveredSession[] {
  const entries = readHistoryEntries();
  const normalizedWorkspace = normalizePath(workspacePath);
  const matches = options.includeSubdirs
    ? (p: string): boolean => isSameOrSubPath(p, workspacePath)
    : (p: string): boolean => normalizePath(p) === normalizedWorkspace;

  // Group by sessionId, keep latest timestamp and first prompt per session
  const sessionMap = new Map<
    string,
    { firstPrompt: string; lastSeen: number; projectPath: string }
  >();

  for (const entry of entries) {
    if (typeof entry.project !== "string" || !matches(entry.project)) continue;
    if (!isValidSessionId(entry.sessionId)) continue;

    const existing = sessionMap.get(entry.sessionId);
    if (existing) {
      // Update lastSeen to the most recent entry
      if (entry.timestamp > existing.lastSeen) {
        sessionMap.set(entry.sessionId, {
          ...existing,
          lastSeen: entry.timestamp,
        });
      }
    } else {
      sessionMap.set(entry.sessionId, {
        firstPrompt: entry.display,
        lastSeen: entry.timestamp,
        projectPath: entry.project,
      });
    }
  }

  const sessions: DiscoveredSession[] = [];
  const projectDirCache = new Map<string, string | undefined>();
  const projectDirFor = (p: string): string | undefined => {
    const key = normalizePath(p);
    if (!projectDirCache.has(key)) projectDirCache.set(key, findProjectDir(p));
    return projectDirCache.get(key);
  };
  for (const [sessionId, data] of sessionMap) {
    const projectDir = projectDirFor(data.projectPath);
    const fileSize = projectDir ? getSessionFileSize(projectDir, sessionId) : 0;
    const displayInfo = readSessionDisplayInfo(data.projectPath, sessionId);
    sessions.push({ sessionId, ...data, customTitle: displayInfo.customTitle, fileSize });
  }

  return sessions.sort((a, b) => b.lastSeen - a.lastSeen);
}

/**
 * Get session .jsonl file size in bytes.
 * Returns 0 if file not found or if the path is a symbolic link.
 */
function getSessionFileSize(projectDir: string, sessionId: string): number {
  const filePath = path.join(projectDir, `${sessionId}.jsonl`);
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) return 0;
    return stat.size;
  } catch {
    return 0;
  }
}

/**
 * Return true if the path exists and is NOT a symbolic link.
 */
function existsAndNotSymlink(p: string): boolean {
  try {
    return !fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Find the project directory under ~/.claude/projects/ matching a workspace path.
 * CLI slug: path.replace(/[^a-zA-Z0-9]/g, "-") — case-sensitive, so we try both.
 * Directories that are symbolic links are ignored.
 */
export function findProjectDir(workspacePath: string): string | undefined {
  const projectsDir = path.join(getClaudeDir(), "projects");
  if (!existsAndNotSymlink(projectsDir)) return undefined;
  const slug = workspacePath.replace(/[^a-zA-Z0-9]/g, "-");
  const candidate = path.join(projectsDir, slug);
  if (existsAndNotSymlink(candidate)) return candidate;
  // Case mismatch fallback: scan dirs
  try {
    const normalizedSlug = slug.toLowerCase();
    for (const dir of fs.readdirSync(projectsDir)) {
      const dirPath = path.join(projectsDir, dir);
      if (dir.toLowerCase() === normalizedSlug && existsAndNotSymlink(dirPath)) {
        return dirPath;
      }
    }
  } catch {
    // ignore
  }
  return undefined;
}

/**
 * Look up the .jsonl file size for a session.
 */
export function lookupSessionFileSize(
  workspacePath: string,
  sessionId: string,
): number {
  const projectDir = findProjectDir(workspacePath);
  if (!projectDir) return 0;
  return getSessionFileSize(projectDir, sessionId);
}

/**
 * Read display info (customTitle + firstPrompt) from a session JSONL file.
 * Scans the entire file once to find:
 * - The last `type: "custom-title"` entry (most recent rename)
 * - The first `type: "user"` message text
 */
export function readSessionDisplayInfo(
  workspacePath: string,
  sessionId: string,
): SessionDisplayInfo {
  const empty: SessionDisplayInfo = { customTitle: undefined, firstPrompt: undefined };
  if (!isValidSessionId(sessionId)) return empty;
  const projectDir = findProjectDir(workspacePath);
  if (!projectDir) return empty;
  const filePath = path.join(projectDir, `${sessionId}.jsonl`);
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) return empty;
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY);
    try {
      const content = fs.readFileSync(fd, "utf-8");
      return parseSessionDisplayInfo(content);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return empty;
  }
}

/** Parse JSONL content to extract customTitle and firstPrompt */
export function parseSessionDisplayInfo(content: string): SessionDisplayInfo {
  let customTitle: string | undefined;
  let firstPrompt: string | undefined;

  for (const line of content.split("\n")) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line) as {
        type?: string;
        customTitle?: string;
        message?: { content?: unknown };
      };
      if (entry.type === "custom-title" && typeof entry.customTitle === "string") {
        customTitle = entry.customTitle;
      }
      if (!firstPrompt && entry.type === "user" && entry.message?.content) {
        const text =
          typeof entry.message.content === "string"
            ? entry.message.content
            : Array.isArray(entry.message.content)
              ? (entry.message.content as { type: string; text?: string }[]).find(
                  (c) => c.type === "text",
                )?.text ?? ""
              : "";
        const trimmed = text.slice(0, 80);
        if (trimmed) firstPrompt = trimmed;
      }
    } catch {
      // skip malformed line
    }
  }

  return { customTitle, firstPrompt };
}

/** Resolve display name with priority: customTitle > firstPrompt > short sessionId */
export function resolveDisplayName(
  info: SessionDisplayInfo,
  sessionId: string,
): string {
  return info.customTitle ?? info.firstPrompt ?? sessionId.slice(0, 8);
}

/**
 * Read the first user prompt from a session JSONL file.
 * @deprecated Use readSessionDisplayInfo() + resolveDisplayName() instead.
 */
export function readFirstPrompt(
  workspacePath: string,
  sessionId: string,
): string | undefined {
  return readSessionDisplayInfo(workspacePath, sessionId).firstPrompt;
}

/**
 * Read and parse all entries from history.jsonl.
 * Returns entries in file order (oldest first).
 */
export function readHistoryEntries(): readonly HistoryEntry[] {
  const historyPath = path.join(getClaudeDir(), "history.jsonl");
  if (!fs.existsSync(historyPath)) {
    return [];
  }

  const content = fs.readFileSync(historyPath, "utf-8");
  const lines = content.trim().split("\n");
  const entries: HistoryEntry[] = [];

  for (const line of lines) {
    if (!line) continue;
    try {
      entries.push(JSON.parse(line) as HistoryEntry);
    } catch {
      // skip malformed lines
    }
  }

  return entries;
}

/**
 * Most recently modified session file for a project directory.
 * Used by "adopt" when the running process does not reveal its session ID.
 */
export function findMostRecentSessionId(projectPath: string): string | undefined {
  const projectDir = findProjectDir(projectPath);
  if (!projectDir) return undefined;
  let best: { id: string; mtime: number } | undefined;
  try {
    for (const entry of fs.readdirSync(projectDir)) {
      if (!entry.endsWith(".jsonl")) continue;
      const id = entry.slice(0, -".jsonl".length);
      if (!isValidSessionId(id)) continue;
      try {
        const stat = fs.lstatSync(path.join(projectDir, entry));
        if (stat.isSymbolicLink()) continue;
        if (!best || stat.mtimeMs > best.mtime) best = { id, mtime: stat.mtimeMs };
      } catch {
        // skip unreadable entry
      }
    }
  } catch {
    return undefined;
  }
  return best?.id;
}

/** Last modification time (Unix ms) of a session file, 0 if unknown. */
export function lookupSessionMtime(projectPath: string, sessionId: string): number {
  if (!isValidSessionId(sessionId)) return 0;
  const projectDir = findProjectDir(projectPath);
  if (!projectDir) return 0;
  try {
    const stat = fs.lstatSync(path.join(projectDir, `${sessionId}.jsonl`));
    return stat.isSymbolicLink() ? 0 : stat.mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Infer CLI flags a session was started with from the head of its JSONL file.
 * (Node rewrites /proc/<pid>/cmdline, so the real argv is not reliably available.)
 * Reads at most the first 8 KB.
 */
export function readSessionLaunchHints(projectPath: string, sessionId: string): string[] {
  if (!isValidSessionId(sessionId)) return [];
  const projectDir = findProjectDir(projectPath);
  if (!projectDir) return [];
  const filePath = path.join(projectDir, `${sessionId}.jsonl`);
  try {
    if (fs.lstatSync(filePath).isSymbolicLink()) return [];
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY);
    try {
      const buf = Buffer.alloc(8192);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return parseLaunchHints(buf.toString("utf-8", 0, n));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

/**
 * Pure part of readSessionLaunchHints (exported for tests).
 * Only permissionMode is recorded by the CLI (verified on 2.1.334: top-level field on
 * `user` and `permission-mode` entries). The model is NOT recorded at top level, so no
 * --model is inferred — set it via claudeArgs / preset args instead.
 */
export function parseLaunchHints(content: string): string[] {
  for (const line of content.split("\n")) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line) as { permissionMode?: unknown };
      if (entry.permissionMode === "bypassPermissions") return ["--dangerously-skip-permissions"];
    } catch {
      // truncated / malformed line
    }
  }
  return [];
}

/** Cheap change stamp of history.jsonl ("mtime:size", "" if missing) — for caching discoverSessions() */
export function historyStamp(): string {
  try {
    const st = fs.statSync(path.join(getClaudeDir(), "history.jsonl"));
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "";
  }
}
