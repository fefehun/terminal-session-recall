/**
 * Build a throw-away Claude config dir with real files (like make_session() in
 * claude-context-sync/tests/conftest.py). Never touches the real ~/.claude.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface ClaudeHome {
  /** The config dir (what CLAUDE_CONFIG_DIR points to) */
  readonly dir: string;
  addHistory(entries: readonly HistoryLine[]): void;
  addSession(projectPath: string, sessionId: string, entries: readonly object[], opts?: { mtimeMs?: number }): string;
  projectDir(projectPath: string): string;
  cleanup(): void;
}

export interface HistoryLine {
  display: string;
  project: string;
  sessionId: string;
  timestamp: number;
}

export const slugOf = (p: string): string => p.replace(/[^a-zA-Z0-9]/g, "-");

/** Create an isolated config dir and point CLAUDE_CONFIG_DIR at it (restored by cleanup) */
export function makeClaudeHome(): ClaudeHome {
  const root = fs.mkdtempSync(path.join(process.env.TSR_TEST_SANDBOX ?? os.tmpdir(), "claude-"));
  const dir = path.join(root, ".claude");
  fs.mkdirSync(path.join(dir, "projects"), { recursive: true });
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = dir;

  const projectDir = (p: string): string => path.join(dir, "projects", slugOf(p));
  return {
    dir,
    projectDir,
    addHistory(entries) {
      const lines = entries.map((e) => JSON.stringify({ pastedContents: {}, ...e })).join("\n") + "\n";
      fs.appendFileSync(path.join(dir, "history.jsonl"), lines);
    },
    addSession(projectPath, sessionId, entries, opts = {}) {
      const d = projectDir(projectPath);
      fs.mkdirSync(d, { recursive: true });
      const f = path.join(d, `${sessionId}.jsonl`);
      fs.writeFileSync(f, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
      if (opts.mtimeMs !== undefined) {
        const t = new Date(opts.mtimeMs);
        fs.utimesSync(f, t, t);
      }
      return f;
    },
    cleanup() {
      process.env.CLAUDE_CONFIG_DIR = previous;
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

export const userEntry = (text: string, extra: object = {}): object => ({
  type: "user",
  message: { role: "user", content: text },
  ...extra,
});
