import type { SessionPreset } from "./types";
import { sanitizeEnv } from "./env-vars";

/**
 * Validate untrusted preset data (settings.json or webview messages) into clean SessionPresets.
 * Unknown fields are dropped, empty optional fields omitted, wrong types rejected.
 */
export function sanitizePresets(value: unknown): SessionPreset[] {
  if (!Array.isArray(value)) return [];
  const out: SessionPreset[] = [];
  for (const raw of value) {
    if (typeof raw !== "object" || raw === null) continue;
    const r = raw as Record<string, unknown>;
    if (typeof r.label !== "string" || typeof r.cwd !== "string") continue;
    const str = (k: string): string | undefined =>
      typeof r[k] === "string" && (r[k] as string).trim() ? (r[k] as string).trim() : undefined;
    const args = Array.isArray(r.args)
      ? r.args.filter((a): a is string => typeof a === "string" && a.length > 0)
      : [];
    const sessionId = str("sessionId");
    const terminalName = str("terminalName");
    const userName = str("userName");
    const shellWrapper = str("shellWrapper");
    const configDir = str("configDir");
    const env = sanitizeEnv(r.env);
    out.push({
      label: r.label.trim(),
      cwd: r.cwd.trim(),
      ...(sessionId ? { sessionId } : {}),
      ...(args.length > 0 ? { args } : {}),
      ...(terminalName ? { terminalName } : {}),
      ...(r.autoLaunch === true ? { autoLaunch: true } : {}),
      ...(userName ? { userName } : {}),
      ...(shellWrapper ? { shellWrapper } : {}),
      ...(configDir ? { configDir } : {}),
      ...(Object.keys(env).length > 0 ? { env } : {}),
    });
  }
  return out;
}

/** Remove a leading `[user] ` prefix that prefixedName() adds */
export function stripUserPrefix(name: string, userName?: string): string {
  const prefix = userName ? `[${userName}] ` : "";
  return prefix && name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

/**
 * Apply a terminal rename to presets. Matches by sessionId first, then by old
 * terminalName/label. Returns undefined if nothing changed.
 */
export function applyRenameToPresets(
  presets: readonly SessionPreset[],
  rename: { sessionId?: string; oldName: string; newName: string; userName?: string },
): SessionPreset[] | undefined {
  let idx = rename.sessionId ? presets.findIndex((p) => p.sessionId === rename.sessionId) : -1;
  if (idx < 0) {
    idx = presets.findIndex(
      (p) => (p.terminalName || p.label) === stripUserPrefix(rename.oldName, p.userName || rename.userName),
    );
  }
  if (idx < 0) return undefined;

  const p = presets[idx];
  const effectiveUser = p.userName || rename.userName;
  const newBare = stripUserPrefix(rename.newName, effectiveUser);
  if ((p.terminalName || p.label) === newBare) return undefined;

  const updated: SessionPreset = {
    ...p,
    terminalName: newBare,
    // Keep label in sync when it was the visible name
    ...(p.label === (p.terminalName || p.label) ? { label: newBare } : {}),
  };
  return presets.map((q, i) => (i === idx ? updated : q));
}

/** Minimal shape of a session mapping needed to build a preset (avoids importing extension types) */
export interface PresetSource {
  readonly sessionId: string;
  readonly projectPath: string;
  readonly terminalName: string;
  readonly launch?: {
    readonly extraArgs?: readonly string[];
    readonly userName?: string;
    readonly shellWrapper?: string;
  };
}

export type PresetFromMapping =
  | { readonly kind: "exists"; readonly preset: SessionPreset }
  | { readonly kind: "new"; readonly preset: SessionPreset };

/**
 * Preset for a running session ("Save as Preset"). If a preset with the same session ID already exists,
 * return it instead of creating a duplicate.
 */
export function presetFromMapping(
  m: PresetSource,
  label: string,
  existing: readonly SessionPreset[],
  globalUserName?: string,
): PresetFromMapping {
  const found = existing.find((p) => p.sessionId === m.sessionId);
  if (found) return { kind: "exists", preset: found };
  const userName = m.launch?.userName;
  const bareTerminal = stripUserPrefix(m.terminalName, userName || globalUserName);
  const cleanLabel = label.trim() || bareTerminal;
  const args = m.launch?.extraArgs ?? [];
  return {
    kind: "new",
    preset: {
      label: cleanLabel,
      cwd: m.projectPath,
      sessionId: m.sessionId,
      ...(args.length > 0 ? { args } : {}),
      ...(bareTerminal && bareTerminal !== cleanLabel ? { terminalName: bareTerminal } : {}),
      ...(userName ? { userName } : {}),
      ...(m.launch?.shellWrapper ? { shellWrapper: m.launch.shellWrapper } : {}),
    },
  };
}

/** Default label suggestion: terminal name without the [user] prefix */
export function suggestPresetLabel(m: PresetSource, globalUserName?: string): string {
  return stripUserPrefix(m.terminalName, m.launch?.userName || globalUserName);
}

/** A label not used by any existing preset: "name", else "name (2)", "name (3)", … */
export function uniquePresetLabel(base: string, existingLabels: readonly string[]): string {
  const name = base.trim() || "preset";
  const taken = new Set(existingLabels.map((l) => l.trim()));
  if (!taken.has(name)) return name;
  for (let i = 2; ; i++) {
    const candidate = `${name} (${i})`;
    if (!taken.has(candidate)) return candidate;
  }
}
