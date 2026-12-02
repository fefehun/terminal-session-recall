/** Normalize path for cross-platform, case-insensitive comparison */
export function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** True if `candidate` equals `root` or lies inside it (separator-aware: /app ≠ /app-x). */
export function isSameOrSubPath(candidate: string, root: string): boolean {
  const c = normalizePath(candidate);
  const r = normalizePath(root);
  if (r === "") return c === "";
  return c === r || c.startsWith(r + "/");
}
