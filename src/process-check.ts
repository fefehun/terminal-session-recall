import { execFile } from "node:child_process";

/**
 * Process start time (Unix ms) from the OS, or undefined if the process does not exist /
 * cannot be inspected. Used both to record pidCreatedAt and to verify liveness.
 */
export async function getProcessStartTime(pid: number): Promise<number | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  return process.platform === "win32" ? startTimeWin32(pid) : startTimeUnix(pid);
}

/**
 * Check whether a process is alive by PID + creation time.
 *
 * Returns:
 *   true  — process exists and (if expectedCreatedAt is given) its start time matches
 *   false — process does not exist, or PID was reused (start time mismatch)
 *   undefined — unable to determine (e.g. command failed)
 *
 * expectedCreatedAt undefined → existence check only (older mappings / unknown start time).
 */
export async function isProcessAlive(
  pid: number,
  expectedCreatedAt: number | undefined,
  toleranceMs = 5000,
): Promise<boolean | undefined> {
  const exists = await processExists(pid);
  if (exists !== true) return exists;
  if (expectedCreatedAt === undefined || expectedCreatedAt <= 0) return true;
  const started = await getProcessStartTime(pid);
  if (started === undefined) return undefined;
  return Math.abs(started - expectedCreatedAt) <= toleranceMs;
}

async function processExists(pid: number): Promise<boolean | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0); // signal 0: existence/permission check only, nothing is sent
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true; // exists, owned by another user
    return undefined;
  }
}

async function startTimeUnix(pid: number): Promise<number | undefined> {
  try {
    // ps -o lstart= gives e.g. "Wed Dec  2 10:11:12 2026" (1 s resolution)
    const stdout = await execFileAsync("ps", ["-o", "lstart=", "-p", String(pid)]);
    const t = Date.parse(stdout.trim());
    return Number.isNaN(t) ? undefined : t;
  } catch {
    return undefined; // ps exits 1 if the process does not exist
  }
}

async function startTimeWin32(pid: number): Promise<number | undefined> {
  try {
    // PowerShell: process start time as Unix ms (wmic removed in Win11)
    const script = `try { (Get-Process -Id ${pid}).StartTime.ToUniversalTime().Subtract([datetime]'1970-01-01').TotalMilliseconds } catch { 'NOT_FOUND' }`;
    const stdout = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
    const trimmed = stdout.trim();
    if (!trimmed || trimmed === "NOT_FOUND") return undefined;
    const t = Number(trimmed);
    return Number.isNaN(t) ? undefined : t;
  } catch {
    return undefined;
  }
}

function execFileAsync(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 5000 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}
