import type { SessionPreset } from "./types";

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
    out.push({
      label: r.label.trim(),
      cwd: r.cwd.trim(),
      ...(sessionId ? { sessionId } : {}),
      ...(args.length > 0 ? { args } : {}),
      ...(terminalName ? { terminalName } : {}),
      ...(r.autoLaunch === true ? { autoLaunch: true } : {}),
      ...(userName ? { userName } : {}),
      ...(shellWrapper ? { shellWrapper } : {}),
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
