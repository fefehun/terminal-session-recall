/**
 * Environment variables for launches (XX, 2.8.0): global `claudeResurrect.env` + per-preset `env`. Pure.
 * Values end up as `NAME=value` prefixes (command-builder withEnv) — plain text, not for secrets.
 */

export type EnvVars = Readonly<Record<string, string>>;

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Managed by the Config dir setting (rule 10b) — never accepted here */
const RESERVED = new Set(["CLAUDE_CONFIG_DIR"]);

export function isValidEnvName(name: string): boolean {
  return NAME_RE.test(name) && !RESERVED.has(name);
}

/** Untrusted value (settings / webview): object of name → string, or `NAME=value` lines. Invalid entries dropped. */
export function sanitizeEnv(value: unknown): Record<string, string> {
  if (typeof value === "string") return parseEnvText(value);
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const name = k.trim();
    if (isValidEnvName(name) && (typeof v === "string" || typeof v === "number" || typeof v === "boolean")) {
      out[name] = String(v);
    }
  }
  return out;
}

/** `NAME=value` per line (value may contain `=` and spaces; `#` lines and blanks ignored; later lines win) */
export function parseEnvText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const name = line.slice(0, eq).trim();
    if (isValidEnvName(name)) out[name] = line.slice(eq + 1);
  }
  return out;
}

export function formatEnvText(env: EnvVars | undefined): string {
  return Object.entries(env ?? {}).map(([k, v]) => `${k}=${v}`).join("\n");
}

/** Global first, then the preset's (same name → the preset wins) */
export function mergeEnv(global: EnvVars | undefined, preset: EnvVars | undefined): Record<string, string> {
  return { ...(global ?? {}), ...(preset ?? {}) };
}
