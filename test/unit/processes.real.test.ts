/**
 * Real child processes (fake claude only): procfs inspection and liveness checks.
 * Every spawned process is killed in afterEach.
 */
import { describe, it, expect, afterEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { inspectClaudeProcess } from "../../src/process-inspector";
import { isProcessAlive } from "../../src/process-check";
import { fakeEnv, FAKE_SU } from "../helpers/fake-claude";

const ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const children: ChildProcess[] = [];

afterEach(() => {
  for (const c of children.splice(0)) {
    if (c.exitCode === null && c.pid) {
      try { process.kill(-c.pid, "SIGKILL"); } catch { c.kill("SIGKILL"); }
    }
  }
});

/** Start `sh -c <script>` as its own process group (so the whole tree can be killed) */
function startShell(script: string, cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  const c = spawn("sh", ["-c", script], { cwd, env, detached: true, stdio: "ignore" });
  children.push(c);
  return c;
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 5000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error("waitFor: timeout");
    await new Promise((r) => setTimeout(r, 50));
  }
}

const sandboxDir = (name: string): string => fs.mkdtempSync(path.join(process.env.TSR_TEST_SANDBOX!, `${name}-`));

describe.runIf(process.platform === "linux")("process-inspector on real /proc", () => {
  it("finds the fake claude below a shell, with cwd and session id", async () => {
    const cwd = sandboxDir("proj");
    // "; true" stops sh from exec-ing claude in place, so claude is a real child
    const sh = startShell(`claude --resume ${ID}; true`, cwd, fakeEnv({ FAKE_CLAUDE_STAY_MS: "10000" }));
    const info = await waitFor(() => inspectClaudeProcess(sh.pid!));
    expect(info.cwd).toBe(fs.realpathSync(cwd));
    expect(info.sessionId).toBe(ID);
    expect(info.userName).toBeUndefined(); // same user
    expect(info.pid).not.toBe(sh.pid);
  });

  it("finds claude as a grandchild through the (fake) su wrapper", async () => {
    const cwd = sandboxDir("proj");
    const sh = startShell(
      `su - bob -c 'cd ${cwd} && claude --session-id ${ID}; true'; true`,
      "/",
      fakeEnv({ FAKE_CLAUDE_STAY_MS: "10000" }, { withFakeSu: true }),
    );
    const info = await waitFor(() => inspectClaudeProcess(sh.pid!));
    expect(info.sessionId).toBe(ID);
    expect(info.cwd).toBe(fs.realpathSync(cwd));
    expect(FAKE_SU).toBeTruthy();
  });

  it("returns undefined for a shell without claude", async () => {
    const sh = startShell("sleep 10; true", "/", fakeEnv());
    await waitFor(() => (fs.existsSync(`/proc/${sh.pid}/task`) ? true : undefined));
    expect(inspectClaudeProcess(sh.pid!)).toBeUndefined();
  });
});

describe.runIf(process.platform !== "win32")("process-check with real processes", () => {
  it("alive: running process with matching start time", async () => {
    const startedAt = Date.now();
    const sh = startShell("sleep 10", "/", fakeEnv());
    await waitFor(() => (sh.pid ? true : undefined));
    expect(await isProcessAlive(sh.pid!, startedAt)).toBe(true);
  });

  it("dead: process that has exited", async () => {
    const startedAt = Date.now();
    const sh = startShell("exit 0", "/", fakeEnv());
    await new Promise((r) => sh.once("exit", r));
    expect(await isProcessAlive(sh.pid!, startedAt)).toBe(false);
  });

  it("PID reuse: running process but start time far off", async () => {
    const sh = startShell("sleep 10", "/", fakeEnv());
    await waitFor(() => (sh.pid ? true : undefined));
    expect(await isProcessAlive(sh.pid!, Date.now() - 3_600_000)).toBe(false);
  });
});

describe.runIf(process.platform !== "win32")("SessionStore.partitionActiveByLiveness with real processes", () => {
  it("live terminal → running, dead or pid-less → restorable", async () => {
    const { SessionStore } = await import("../../src/session-store");
    const now = Date.now();
    const live = startShell("sleep 10", "/", fakeEnv());
    const dead = startShell("exit 0", "/", fakeEnv());
    await new Promise((r) => dead.once("exit", r));
    const base = { projectPath: "/w/app", lastSeen: now, status: "active" as const, pidCreatedAt: now };
    const store = new SessionStore(
      [
        { ...base, terminalName: "live", sessionId: "s-live", pid: live.pid! },
        { ...base, terminalName: "dead", sessionId: "s-dead", pid: dead.pid! },
        { ...base, terminalName: "nopid", sessionId: "s-nopid" },
      ],
      () => Promise.resolve(),
    );
    const r = await store.partitionActiveByLiveness("/w/app");
    expect(r.running.map((m) => m.terminalName)).toEqual(["live"]);
    expect(r.restorable.map((m) => m.terminalName)).toEqual(["dead", "nopid"]);
  });
});

describe.runIf(process.platform !== "win32")("getProcessStartTime / existence-only liveness", () => {
  it("returns the real start time of a process (not 'now')", async () => {
    const { getProcessStartTime } = await import("../../src/process-check");
    const expected = Date.now() - process.uptime() * 1000;
    const t = await getProcessStartTime(process.pid);
    expect(t).toBeDefined();
    expect(Math.abs(t! - expected)).toBeLessThan(2500);
  });

  it("undefined for a non-existing pid", async () => {
    const { getProcessStartTime } = await import("../../src/process-check");
    expect(await getProcessStartTime(99_999_999)).toBeUndefined();
  });

  it("unknown expected start time → existence check only (alive process is NOT reported dead)", async () => {
    const sh = startShell("sleep 10", "/", fakeEnv());
    await waitFor(() => (sh.pid ? true : undefined));
    expect(await isProcessAlive(sh.pid!, undefined)).toBe(true);
    expect(await isProcessAlive(99_999_999, undefined)).toBe(false);
  });

  it("regression: a shell started long before 'now' is alive when its REAL start time is recorded", async () => {
    const { getProcessStartTime } = await import("../../src/process-check");
    // the test runner process itself started well before now → simulates an old, adopted shell
    const real = await getProcessStartTime(process.pid);
    expect(await isProcessAlive(process.pid, real)).toBe(true);
    if (process.uptime() > 6) {
      // what the old adopt code recorded (Date.now()) → wrongly "dead"
      expect(await isProcessAlive(process.pid, Date.now())).toBe(false);
    }
  });
});

describe.runIf(process.platform === "linux")("findRunningClaudeSessionIds on real /proc", () => {
  it("sees a running fake claude by its --resume id, and forgets it after it exits", async () => {
    const { findRunningClaudeSessionIds } = await import("../../src/process-inspector");
    const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const sh = startShell(`claude --resume ${OTHER}; true`, "/", fakeEnv({ FAKE_CLAUDE_STAY_MS: "10000" }));
    await waitFor(() => (findRunningClaudeSessionIds()!.has(OTHER) ? true : undefined));
    process.kill(-sh.pid!, "SIGKILL");
    await waitFor(() => (!findRunningClaudeSessionIds()!.has(OTHER) ? true : undefined));
  });
});

describe.runIf(process.platform === "linux")("registry-based identification with real processes", () => {
  it("a claude started with --continue is identified only through the registry (procStart must match)", async () => {
    const { identifyRunningSessions, procStartTicks } = await import("../../src/process-inspector");
    const CONT = "c0c0c0c0-c0c0-4c0c-8c0c-c0c0c0c0c0c0";
    const sh = startShell("claude --continue; true", "/", fakeEnv({ FAKE_CLAUDE_STAY_MS: "10000" }));
    const { inspectClaudeProcess: inspect } = await import("../../src/process-inspector");
    const info = await waitFor(() => inspect(sh.pid!));
    const start = procStartTicks(info.pid);
    expect(start).toMatch(/^\d+$/);
    const noReg = identifyRunningSessions([], () => undefined);
    expect(noReg.byPid.has(info.pid)).toBe(false);
    expect(noReg.unidentified.some((p) => p.pid === info.pid)).toBe(true);
    const withReg = identifyRunningSessions([{ pid: info.pid, sessionId: CONT, procStart: start }], () => undefined);
    expect(withReg.byPid.get(info.pid)).toBe(CONT);
    const stale = identifyRunningSessions([{ pid: info.pid, sessionId: CONT, procStart: "1" }], () => undefined);
    expect(stale.byPid.has(info.pid)).toBe(false);
  });
});
