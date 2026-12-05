/**
 * Which Claude config dir (= subscription) a launch uses (XVII, 2.7.0). Pure — the realpath function is injected.
 *
 * Without CLAUDE_CONFIG_DIR the CLI uses ~/.claude together with ~/.claude.json; setting CLAUDE_CONFIG_DIR=~/.claude
 * would make it read ~/.claude/.claude.json instead (another login). So the default dir is launched WITHOUT the
 * variable, every other dir with it.
 */

export type RealPath = (p: string) => string;

/** Same directory (symlinks resolved; trailing slashes ignored) */
export function sameDir(a: string, b: string, real: RealPath): boolean {
  const norm = (p: string): string => {
    const t = p.replace(/\/+$/, "") || "/";
    try {
      return real(t);
    } catch {
      return t;
    }
  };
  return norm(a) === norm(b);
}

/** The configured dir that equals `dir` (so stored values map onto the list), else undefined */
export function matchConfigured(dir: string, configured: readonly string[], real: RealPath): string | undefined {
  return configured.find((c) => sameDir(c, dir, real));
}

export interface ChoiceInputs {
  /** claudeConfigDirs (≥ 2 entries for the feature to be active) */
  readonly configured: readonly string[];
  /** The dir the CLI uses without CLAUDE_CONFIG_DIR ($CLAUDE_CONFIG_DIR of the extension host or ~/.claude) */
  readonly defaultDir: string;
  /** Fixed by a preset (wins) */
  readonly fixed?: string;
  /** Last used dirs in priority order (e.g. the session's, then the last one chosen for new sessions) */
  readonly lastUsed: readonly (string | undefined)[];
}

/** The dir to preselect / use without asking: fixed > last used > default (only configured dirs count) */
export function effectiveConfigDir(input: ChoiceInputs, real: RealPath): string {
  for (const c of [input.fixed, ...input.lastUsed]) {
    if (c === undefined) continue;
    const m = matchConfigured(c, input.configured, real);
    if (m) return m;
  }
  return matchConfigured(input.defaultDir, input.configured, real) ?? input.configured[0] ?? input.defaultDir;
}

/** Choice list: the preselected dir first, then the rest in configured order */
export function orderChoices(configured: readonly string[], preselected: string, real: RealPath): string[] {
  const first = configured.filter((c) => sameDir(c, preselected, real));
  return [...first, ...configured.filter((c) => !sameDir(c, preselected, real))];
}

/** CLAUDE_CONFIG_DIR value for a launch: undefined for the default dir (see the header) */
export function configDirEnv(dir: string | undefined, defaultDir: string, real: RealPath): string | undefined {
  if (dir === undefined || sameDir(dir, defaultDir, real)) return undefined;
  return dir;
}

/**
 * The dir a running claude uses, from its CLAUDE_CONFIG_DIR: null = variable not set → default dir;
 * undefined = environment not readable (e.g. another user's process) → unknown.
 */
export function configDirFromEnv(value: string | null | undefined, defaultDir: string): string | undefined {
  if (value === undefined) return undefined;
  return value === null || !value.trim() ? defaultDir : value.trim();
}

/** Short label for a dir (".claude-alter") */
export function configDirLabel(dir: string): string {
  return dir.replace(/\/+$/, "").split("/").pop() || dir;
}
