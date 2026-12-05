/**
 * Pure helpers for building the shell command sent to the terminal.
 * No vscode dependency — fully unit-testable.
 */

/** Default wrapper used when a userName is set. {script} is a single, fully escaped shell word. */
export const DEFAULT_SHELL_WRAPPER = "su - {user} -c {script}";

/** POSIX-shell escape a single argument. Safe characters are left unquoted. */
export function shellEscape(arg: string): string {
  if (arg === "") return "''";
  if (/^[a-zA-Z0-9_./:=@%+,-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

export interface ClaudeCommandOptions {
  /** Executable (claudePath setting). Used verbatim so users can keep e.g. `npx claude`. */
  readonly claudePath: string;
  /** Mode flag: `--session-id <id>`, `--resume <id>` or `--continue` */
  readonly mode:
    | { readonly kind: "new"; readonly sessionId: string }
    | { readonly kind: "resume"; readonly sessionId: string }
    | { readonly kind: "continue" };
  /** Extra CLI args (global claudeArgs + preset args). Each one is escaped. */
  readonly extraArgs?: readonly string[];
}

/** Build `claude <mode> [args...]` */
export function buildClaudeCommand(opts: ClaudeCommandOptions): string {
  const parts = [opts.claudePath];
  switch (opts.mode.kind) {
    case "new":
      parts.push("--session-id", opts.mode.sessionId);
      break;
    case "resume":
      parts.push("--resume", opts.mode.sessionId);
      break;
    case "continue":
      parts.push("--continue");
      break;
  }
  for (const a of opts.extraArgs ?? []) {
    parts.push(shellEscape(a));
  }
  return parts.join(" ");
}

export interface WrapOptions {
  readonly cmd: string;
  readonly cwd: string;
  /** When empty/undefined no wrapping happens. */
  readonly userName?: string;
  /** Template; empty → no wrapping. Defaults to DEFAULT_SHELL_WRAPPER. */
  readonly shellWrapper?: string;
}

/**
 * Wrap a command to run as another user.
 *
 * Placeholders (substituted in a single pass, so values can never inject new placeholders):
 *   {user}   → escaped userName
 *   {cwd}    → escaped working directory
 *   {cmd}    → the raw command (already escaped per argument)
 *   {script} → `cd <cwd> && <cmd>` escaped as ONE shell word — use this for `su -c` / `bash -c`
 */
export function wrapCommand(opts: WrapOptions): string {
  if (!opts.userName) return opts.cmd;
  const template = opts.shellWrapper ?? DEFAULT_SHELL_WRAPPER;
  if (!template.trim()) return opts.cmd;

  const script = `cd ${shellEscape(opts.cwd)} && ${opts.cmd}`;
  const values: Record<string, string> = {
    user: shellEscape(opts.userName),
    cwd: shellEscape(opts.cwd),
    cmd: opts.cmd,
    script: shellEscape(script),
  };
  return template.replace(/\{(user|cwd|cmd|script)\}/g, (_m, key: string) => values[key]);
}

/**
 * Prefix environment variables: `NAME=value cmd` (POSIX shells; values escaped, names validated).
 * Placed before wrapCommand, so the variable is also set inside an `su -c` script.
 */
export function withEnv(cmd: string, env: Readonly<Record<string, string | undefined>>): string {
  const parts: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`invalid environment variable name: ${name}`);
    parts.push(`${name}=${shellEscape(value)}`);
  }
  return parts.length > 0 ? `${parts.join(" ")} ${cmd}` : cmd;
}

/** `cd <cwd> && <cmd>` — for typing into an existing shell whose directory is not known (reused terminal). */
export function withCwd(cmd: string, cwd: string): string {
  return `cd ${shellEscape(cwd)} && ${cmd}`;
}

/** Prefix a terminal name with `[user] ` when a userName is in effect. */
export function prefixedName(name: string, userName?: string): string {
  return userName ? `[${userName}] ${name}` : name;
}

/** Split a free-text args field ("--model opus --verbose") into an array. */
export function splitArgs(text: string): string[] {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/) : [];
}
