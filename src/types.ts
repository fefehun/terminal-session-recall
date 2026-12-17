export type SessionStatus = "active" | "inactive" | "completed";

/** Terminal-to-session mapping persisted in globalState */
export interface SessionMapping {
  readonly terminalName: string;
  readonly sessionId: string;
  readonly projectPath: string;
  readonly lastSeen: number; // Unix ms timestamp
  readonly status: SessionStatus;
  readonly pid?: number;
  readonly pidCreatedAt?: number; // Unix ms — approximate process creation time
  /** Launch parameters remembered so auto-restore relaunches the same way */
  readonly launch?: LaunchParams;
}

/** Per-session launch parameters (on top of global settings) */
export interface LaunchParams {
  readonly extraArgs?: readonly string[];
  readonly userName?: string;
  readonly shellWrapper?: string;
  /** If set, the session was launched from a preset; keep its terminal name on restore */
  readonly presetLabel?: string;
  /** The user renamed the terminal; keep that name on restore */
  readonly renamed?: boolean;
  /** Started outside the extension and adopted */
  readonly adopted?: boolean;
  /** Fixed config dir (from a preset); undefined = the one the session last ran with (XVII) */
  readonly configDir?: string;
  /** Environment variables of the preset (merged over the global claudeResurrect.env at launch; XX) */
  readonly env?: Readonly<Record<string, string>>;
}

/** Entry from ~/.claude/history.jsonl */
export interface HistoryEntry {
  readonly display: string;
  readonly pastedContents: Record<string, unknown>;
  readonly timestamp: number; // Unix ms
  readonly project: string; // absolute path
  readonly sessionId: string; // UUID v4
}

/** Pre-configured session template for one-click launch (setting: claudeResurrect.sessionPresets) */
export interface SessionPreset {
  readonly label: string;
  readonly cwd: string;
  readonly sessionId?: string;
  readonly args?: readonly string[];
  readonly terminalName?: string;
  readonly autoLaunch?: boolean;
  readonly userName?: string;
  readonly shellWrapper?: string;
  /** Config dir (subscription) to launch with; undefined = the one it last ran with (default) */
  readonly configDir?: string;
  /** Environment variables for this preset (override the global claudeResurrect.env) */
  readonly env?: Readonly<Record<string, string>>;
}
