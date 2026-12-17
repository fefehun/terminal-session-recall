# Terminal Session Recall (fefehun)

> Unofficial VS Code extension — automatically restore Claude Code CLI sessions after restart.
>
> Personal fork of [orangewk/terminal-session-recall](https://github.com/orangewk/terminal-session-recall)
> (maintenance paused upstream in 2026-04). Not published to the Marketplace — install the `.vsix` locally.

![Demo](art/demo.gif)

![UI Overview](art/ui-overview.png)

## Features

- **Sessions sidebar** (own Activity Bar icon, badge = sessions waiting for you, else the live count) with groups:
  - **Live** — running tracked sessions, marked `launched` / `preset` / `adopted`, `[user]`; stale entries flagged;
    **Save as Preset** for sessions that have no preset yet (presets are only created by Adopt, Manage Presets or this button)
  - **Untracked terminals** — open terminals the extension does not track (Linux: shows whether `claude` runs inside) → **Adopt**
  - **Resumable** / **Completed** — interrupted, closed and finished sessions (incl. ones started outside the extension) → **Resume**
  - **Presets** — saved presets, running/auto-launch markers → **Launch**, **Edit**
  - **All projects** — every startable session of every project (all `claudeConfigDirs`), grouped by folder →
    **Resume**, or **Adopt** if it already runs in an untracked terminal; sessions running elsewhere are hidden.
    Only sessions that can actually be resumed are shown (anywhere in the view)
- **Working or waiting for you** — every running session in Live / Untracked terminals shows what its `claude` is
  doing, from the CLI's own process registry (`status`): ⏳ `working`, 🔔 `needs you: <reason>` (permission / question
  dialog), 🔔 `your turn` (finished); tooltip: since when. Updates when the CLI writes the registry (+ every 5 s)
- **Running sessions are identified exactly** through the Claude CLI's process registry (`<config>/sessions/<pid>.json`),
  also for `claude --continue` / plain `claude`; **Save as Preset** works on any startable session, without starting it
  - title bar: New Session, Manage Presets, Refresh; `…`: Adopt, Show Menu, Dump State, Reset Live Order
- **Live order** — follows the terminal opening order; drag & drop in the Live group for a custom order
  (Reset Live Order to go back). Auto-restore recreates terminals in that order, so after a restart the
  terminal panel matches. Dragging tabs *in the terminal panel* is invisible to extensions (VS Code API limit).
- **Status bar** — live session count and how many wait for you (`3 live · 🔔 2 waiting`); tooltip lists them
- **Session menu** (QuickPick) — new session, continue last, resume interrupted / completed sessions,
  sessions started outside the extension (from `~/.claude/history.jsonl`), reset stale entries
- **Auto-restore** — interrupted sessions are resumed when VS Code restarts (age and count limited)
- **Smart restore** — a session still running in another window is not restored twice; a session whose
  `claude` exited (even if the terminal stayed open) is marked completed and not restored
- **Survives Reload Window** — terminals are persistent: `Developer: Reload Window` keeps the tab and the running
  `claude`; after a full restart a terminal VS Code revives (same name, new idle shell) is reused for the resume
  instead of opening a second one (Linux)
- **Subscriptions (config dirs)** — with two or more `claudeConfigDirs` every session remembers the dir it last
  ran with (also learned from a running claude's `CLAUDE_CONFIG_DIR`, Linux). Manual launches (Resume, New
  Session, Continue, presets) ask which one, the last used preselected; auto-restore uses it without asking.
  Presets: **Config dir** = *Last used* (default) or a fixed dir. The default dir is launched without
  `CLAUDE_CONFIG_DIR`, any other with `CLAUDE_CONFIG_DIR=<dir>`; Live shows the dir (tooltip, non-default in the row)
- **Environment variables** — global `claudeResurrect.env` for every launch (New Session, Resume, Continue,
  auto-restore, presets) plus per-preset `env` (Manage Presets: Global Settings → Env, and the preset's details row),
  `NAME=value` per line; the preset wins on the same name, `NAME=` sets it empty. Restores reuse the preset's
  variables. Sent as `NAME=value` before the command (also inside the `userName` wrapper); `CLAUDE_CONFIG_DIR` is
  reserved for the config dir choice. **Plain text** (settings, terminal command, shell history) — not for secrets
- **Re-run by hand** — if you quit claude in a tracked terminal and start the same session there again yourself
  (`claude --resume <id>`), the session becomes Live again automatically (Linux)
- **Never twice** — resuming a session that is already running is refused on every path (sidebar, menu, presets)
- **Resume dialog handling** — answers the CLI's large-session resume dialog (`summary` / `full` / `ask`)
- **Custom CLI arguments** — `claudeArgs` for every session, plus per-preset args
- **Run as another user** — `userName` + `shellWrapper` (e.g. `su` / `sudo`), `[user]` terminal prefix
- **Session presets** — one-click launch of saved sessions/directories, optional auto-launch on startup,
  managed in a webview (**Claude Resurrect: Manage Presets**)
- **Adopt running sessions** — start tracking a `claude` you launched manually in a terminal
  (Linux: detected from `/proc`; elsewhere: chosen from history)
- **Terminal rename sync** — renaming a terminal tab updates the tracked session and its preset
- Diagnostic log: Output panel → channel **TS Recall**

## Install

1. Uninstall the original `orange-creatives.terminal-session-recall` (same command IDs).
2. `npm ci && npm run package` → `terminal-session-recall-<version>.vsix`
   (or download the `vsix` artifact from a CI run / GitHub release of this fork).
3. VS Code → Extensions → `…` → **Install from VSIX…**

Requires the Claude Code CLI on your `PATH` (or set `claudeResurrect.claudePath`).
Tested CLI versions: see [docs/cli-compatibility.md](docs/cli-compatibility.md).

## Settings

| Setting | Default | Description |
|---------|---------|-------------|
| `claudeResurrect.autoRestore` | `true` | Restore interrupted sessions on startup |
| `claudeResurrect.autoRestoreMaxAge` | `24` | Only auto-restore sessions active within this many hours (0 = no limit) |
| `claudeResurrect.maxAutoRestore` | `10` | Max sessions restored on startup |
| `claudeResurrect.maxQuickPickSessions` | `20` | Max resumable/completed entries in the menu |
| `claudeResurrect.claudePath` | `"claude"` | Claude CLI executable |
| `claudeResurrect.claudeConfigDirs` | `[]` | Claude config dirs (e.g. one per subscription); user settings only. Empty = `$CLAUDE_CONFIG_DIR` / `~/.claude`. With 2+ dirs: sessions remember the dir they last ran with and launch with it |
| `claudeResurrect.env` | `{}` | Environment variables for every launch (`NAME` → value); a preset's `env` overrides. Plain text — no secrets |
| `claudeResurrect.askConfigDirOnLaunch` | `true` | With 2+ config dirs: ask which one on manual launches (last used preselected) |
| `claudeResurrect.claudeArgs` | `[]` | Extra CLI args for every session, one per item (e.g. `["--model", "opus"]`) |
| `claudeResurrect.userName` | `""` | Run sessions as this system user (via `shellWrapper`) |
| `claudeResurrect.shellWrapper` | `su - {user} -c {script}` | Wrapper template; placeholders `{user}`, `{cwd}`, `{cmd}`, `{script}` |
| `claudeResurrect.resumeDialogAction` | `"summary"` | Resume dialog answer: `summary`, `full`, `ask` |
| `claudeResurrect.sessionPresets` | `[]` | Presets (edit via **Manage Presets**) |

`{script}` is `cd <cwd> && <claude command>` escaped as a single shell word, so it is safe after `-c`:
e.g. `sudo -iu {user} bash -c {script}`. All values are shell-escaped.

**Workspace Trust:** in untrusted workspaces the workspace-level values of `claudePath`, `claudeArgs`,
`userName`, `shellWrapper` and `sessionPresets` are ignored, and presets are never auto-launched —
a cloned repository cannot make the extension run arbitrary commands.

## Commands

| Command | |
|---------|--|
| Claude Resurrect: Show Menu | Session menu (also: click the status bar) |
| *(sidebar)* TS Recall → Sessions | Live / Untracked / Resumable / Completed / Presets with inline actions |
| Claude Resurrect: New Session | Start a new tracked session |
| Claude Resurrect: Launch Session Preset | Pick and launch a preset |
| Claude Resurrect: Manage Presets | Preset editor webview |
| Claude Resurrect: Adopt Running Session | Track a manually started session (and save it as a preset) |
| Claude Resurrect: Dump State (Debug) | Print all tracked sessions to an output channel |

## Development

```bash
npm run typecheck && npm run test && npm run compile   # quality gate (unit + real-fs + real-process tests)
npm run test:integration                               # real VS Code in Docker, fake claude, restart scenario
npm run diagnose -- /path/to/workspace                 # read-only diagnostics (processes, config dirs, presets, log)
npm run check:cli                                      # read-only check of your installed Claude CLI
                                                       #   (several dirs: -- --config-dir A --config-dir B)
```

Tests never touch your real `~/.claude`, your running VS Code or a real `claude` (temp HOME, fake binaries).

## Limitations

- Only sessions launched or adopted by the extension are tracked as "live".
- The extension depends on undocumented Claude CLI file formats — run `npm run check:cli` after CLI updates.
- WSL2: shell integration may not activate, so commands can arrive before the shell is ready
  (upstream [#77](https://github.com/orangewk/terminal-session-recall/issues/77)).
- Process-based adopt detection is Linux-only; so is reusing a revived terminal after a full restart (elsewhere a
  new terminal is opened next to the revived, empty one).
- Terminals started by versions before 2.5.2 were not persistent: a Reload Window lost their tabs while `claude`
  kept running unseen. Such processes cannot be re-attached — stop them, then resume the sessions.
- Config dir and env per launch: the `NAME=value` prefix needs a POSIX shell (not applied on Windows); a claude run as
  another user (`su`) cannot be inspected, so its dir is only known when the extension launched it.
- Activity (working / waiting) is shown only for sessions whose `claude` process is verified alive (Linux, `/proc`) and
  only as precise as the CLI's registry; it follows the session id, so after `/clear` in the same terminal the
  tracked session may show no activity.
- The terminal panel's tab order cannot be read or changed by extensions; the Live order follows the opening
  order or your drag & drop order in the sidebar (`npm run experiment:terminal-order` documents this).

## Data Access

Read-only access to `~/.claude/` (or every dir in `claudeResurrect.claudeConfigDirs`), isolated in `src/claude-dir.ts`:

- **`history.jsonl`** — session ID, project path, first prompt, timestamp
- **`projects/<slug>/` listing** — to locate session files
- **Session JSONL files** — size/mtime via `stat()`, and the content is **parsed locally** to extract
  the custom title (`/title`), the first user prompt, and (for adopt) the permission mode.
  Nothing else from the conversation is used or stored.

- **`sessions/<pid>.json`** (process registry) — pid, session ID, cwd, name, process start time, status
  (`busy` / `waiting` + reason / `idle` / `shell`) and when it changed; the directory is watched for changes.

Additionally (adopt, Linux): `/proc/<pid>/{cmdline,cwd,status,task/*/children}` of processes below
the selected terminal, and `/etc/passwd` to resolve a foreign user ID.

The extension does **not** write to `~/.claude/`, read credentials, use the network, or collect telemetry.

---

## Magyarul röviden

Saját fork, helyi `.vsix` telepítéssel. Újdonságok az upstreamhez képest: `claudeArgs`, futtatás más
felhasználóként (`userName` / `shellWrapper`), presetek webview-szerkesztővel és automatikus indítással,
futó munkamenet átvétele (adopt), terminál-átnevezés szinkron, működő `autoRestoreMaxAge`,
CLI-kompatibilitási ellenőrzés (`npm run check:cli`) és CI.
Fejlesztői szabályok: [CLAUDE.md](CLAUDE.md).

## License

MIT
