/** Helpers to run commands against the fake `claude` (and fake `su`) — never the real CLI. */
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export const REPO = path.resolve(__dirname, "../..");
export const FAKE_BIN = path.join(REPO, "test/fake-bin");
export const FAKE_SU = path.join(REPO, "test/fake-su");
export const FAKE_CLAUDE = path.join(FAKE_BIN, "claude");

export interface FakeRecord {
  argv: string[];
  cwd: string;
  uid: number | null;
  pid: number;
  answer?: string;
}

export function tempLog(name = "fake-claude"): string {
  const dir = fs.mkdtempSync(path.join(process.env.TSR_TEST_SANDBOX!, `${name}-`));
  return path.join(dir, "log.jsonl");
}

export function readLog(file: string): FakeRecord[] {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf-8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as FakeRecord);
}

/** Environment where only the fake binaries come first on PATH */
export function fakeEnv(extra: Record<string, string> = {}, opts: { withFakeSu?: boolean } = {}): NodeJS.ProcessEnv {
  const prefix = [FAKE_BIN, ...(opts.withFakeSu ? [FAKE_SU] : [])].join(path.delimiter);
  return { ...process.env, PATH: `${prefix}${path.delimiter}${process.env.PATH}`, ...extra };
}

/** Run a shell command line exactly as a terminal would (POSIX sh) */
export function runShell(command: string, env: NodeJS.ProcessEnv, cwd?: string): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync("sh", ["-c", command], { env, cwd, encoding: "utf-8", timeout: 15_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** Sanity: refuse to run if `claude` on the test PATH is not the fake */
export function assertFakeClaude(env: NodeJS.ProcessEnv): void {
  const which = execFileSync("sh", ["-c", "command -v claude"], { env, encoding: "utf-8" }).trim();
  if (path.resolve(which) !== FAKE_CLAUDE) throw new Error(`claude resolves to ${which}, not the fake`);
}
