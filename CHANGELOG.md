# Changelog

## 2.8.0 (fefehun)

- Add: **environment variables for launches** — global `claudeResurrect.env` (every launch: New Session, Resume,
  Continue, auto-restore, presets) and per-preset `env`; merged with the preset winning on the same name (`NAME=`
  sets it empty). A session remembers its preset's variables, so restores use them too; the global ones always come
  from the current setting (like `claudeArgs`)
- Manage Presets: **Env** in Global Settings and in each preset's details row (`NAME=value` per line), `env: N`
  hint under the label
- Sent as `NAME=value` prefixes (escaped; also inside the `userName` wrapper; not on Windows). Invalid names and
  `CLAUDE_CONFIG_DIR` (config dir choice) are dropped. `claudeResurrect.env` is restricted in untrusted workspaces.
  Values are plain text (settings file, terminal command, shell history) — not for secrets

## 2.7.2 (fefehun)

- Fix: **Manage Presets table layout** — the Config dir dropdown overlapped the Auto checkbox (the new column had no
  width in the fixed table layout). Columns now always add up to 100%: ▸ | Label | Working Directory | Session ID |
  CLI Args | Config dir (only with 2+ config dirs) | Auto | Actions; fields and dropdowns stay inside their cell,
  the Actions buttons sit under their header
- The rarely used User and Terminal Name columns are gone: a per-row details line (▸) edits User, Terminal name and
  Shell wrapper (the latter was not editable in the UI before); a differing terminal name / user shows as a hint under
  the label. Session ID is a narrow field (its start is visible, the full id in the tooltip)
- Test: the page script is run against a minimal DOM stub — widths add up to 100%, no User/Terminal Name columns,
  details row toggles

## 2.7.1 (fefehun)

- Fix: **Manage Presets showed an empty page in 2.7.0** — a regex in the new Config dir column was mangled inside the
  page template (`/\/+$/` → `//+$/`), turning the rest of the line into a comment and the whole page script into a
  syntax error. The presets themselves were never touched (settings intact, sidebar showed them)
- Test: the Manage Presets page script is syntax-checked in the unit tests

## 2.7.0 (fefehun)

- Add: **launch with a chosen subscription (config dir)** — with two or more `claudeConfigDirs`:
  - every session remembers the config dir it last ran with: recorded when the extension launches it and learned
    from any running claude's `CLAUDE_CONFIG_DIR` (manual / adopted, Linux `/proc/<pid>/environ`)
  - manual launches (Resume, New Session, Continue, launching a preset) ask which dir to use, the last used (or the
    preset's fixed one) preselected — Enter keeps it; `claudeResurrect.askConfigDirOnLaunch: false` never asks
  - auto-restore uses the last used dir; presets have a **Config dir** setting (Manage Presets column / `configDir`):
    *Last used* (default) or a fixed dir — also for auto-launch
  - the default dir is launched without `CLAUDE_CONFIG_DIR` (setting it to `~/.claude` would switch to another
    `.claude.json` login), other dirs with `CLAUDE_CONFIG_DIR=<dir>` (also inside a `userName` wrapper)
  - Live shows the dir: tooltip "Config dir", non-default dir in the row
- `claudeConfigDirs` now affects launch commands → restricted in untrusted workspaces

## 2.6.2 (fefehun)

- CI: the `isProcessAlive` tests get a 30 s timeout on Windows — each check spawns `powershell.exe`, which on GitHub
  runners sometimes takes longer than the 5 s default (flaky `quality-gate (windows-latest)`). No product change

## 2.6.1 (fefehun)

- Fix: **a session whose claude was re-run by hand in its terminal becomes Live again** — after claude exited in a
  tracked terminal the session was "completed"; running `claude --resume <id>` again in the same terminal was not
  noticed, so the session showed up only under Untracked terminals with an Adopt button (preset or not). Now, when
  exactly that session runs again in its terminal (same shell PID, or same name after a restart; identified via the
  CLI registry / argv), it is re-attached as Live — at startup and a few seconds after a `claude` command starts in
  a terminal (Linux, `/proc`)

## 2.6.0 (fefehun)

- Add: **see which session is working and which is waiting for you** — Live and Untracked terminal items show the
  state of their `claude` from the CLI's process registry (`<config>/sessions/<pid>.json` → `status`):
  spinner `working`; bell `needs you: <reason>` (permission / question dialog, `waitingFor`); bell `your turn`
  (finished; `· background task` when a background shell runs). Tooltip: "Activity … · for 12 min"
- The view badge counts the sessions waiting for you (falls back to the live count); the status bar shows
  `N live · M waiting` and lists them in its tooltip
- Updates immediately when the CLI writes the registry (directory watch) and every 5 s; only records verified
  against a live claude process count (a dead process leaves a stale `idle` file behind)
- Test: contract fixture `registry-cli-2.1.336` (all four status values, `waitingFor`); `npm run check:cli` checks
  the status values; verified on CLI 2.1.336

## 2.5.2 (fefehun)

- Fix: **terminals started by the extension are lost after `Developer: Reload Window`** — they were created with
  `isTransient: true`, which excludes them from VS Code's terminal persistence on reload too: the tab vanished while
  `claude` kept running unseen (in code-server's pty host), and at startup the session was only logged as
  "still running (another window?)". Now terminals are persistent; after a reload they are re-attached (same shell PID)
- Full restart: VS Code revives persistent terminals with a new shell under the same name — the restore now reuses
  such an idle, untracked terminal (Linux, `/proc`) instead of skipping the session or opening a second terminal;
  a same-named terminal whose PID is not known yet is still skipped
- Fix: **resuming a session that is already running is refused on every path** (sidebar Live/Resumable items,
  menu, presets, auto-restore) — before, only All projects items were checked, so a session could run twice
- Test: contract tests for the newest CLI dependencies — names read from the end of the session file (latest name
  after a rename) and the process registry `<config>/sessions/<pid>.json` (`procStart` = `/proc/<pid>/stat` field 22)
- `npm run check:cli` also checks the process registry of every config dir (fields, file name = pid, `procStart`
  of live processes); verified on CLI 2.1.335

## 2.5.1 (fefehun)

- Fix: **Save as Preset saves immediately** — it used to ask for the name in the top search field, which was easy to
  miss; dismissing it silently cancelled the save. Now: suggested name (terminal name / session title), a taken
  name gets a number ("name (2)"), then a notification "Saved preset …" with a **Rename** button
- Add: **Rename Preset** (notification button and Presets context menu)
- Every Save as Preset outcome is logged and shown (saved / already has a preset / error) — no silent cancel

## 2.5.0 (fefehun)

- Add: **exact identification of every running claude** via the CLI's own process registry
  `<config>/sessions/<pid>.json` (session id, cwd, name, procStart) — sessions started with `--continue`, plain
  `claude` or the interactive `--resume` picker are recognised now (before: only ids/names in the command line).
  Stale files / reused PIDs are ignored (procStart must equal the process start in `/proc/<pid>/stat`).
  Used by Adopt (exact session, no picker), All projects (Adopt vs hidden), Resume safety and startup restore.
  A session running in several processes at once is logged as a warning.
- Add: **Save as Preset without starting** — also on All projects, Resumable and Completed items (only when the
  session has no preset yet); startup flags read from the session file

## 2.4.0 (fefehun)

- Add: **All projects** group in the Sessions sidebar — every STARTABLE session of every project of every configured
  config dir (parity with claude-context-sync's session list), grouped by working directory, no limit:
  - **Resume** in its own directory, or **Adopt** when it already runs in an untracked terminal of this window
  - not listed: sessions live in this window (they are under Live) and sessions running elsewhere
  - built in the background in chunks; file heads cached by size+mtime
- Only startable sessions are shown anywhere (also Resumable / Completed / menu): a startable session has a
  conversation, a recorded working directory that exists, and its file lives where `claude --resume` looks for it.
  Empty files, `agent-*` files, sessions without a conversation, with a deleted or moved directory are hidden.
- Resume safety: never starts a session that is running; asks first if an unidentifiable claude
  (`--continue` / plain) runs in the same folder

## 2.3.0 (fefehun)

- Add: **several Claude config dirs** — `claudeResurrect.claudeConfigDirs` (user/remote settings only), e.g. one
  per subscription: `["/config/.claude", "/config/.claude-alter"]`. All `history.jsonl` files are merged
  (a session appears once, with its latest activity); session files are looked up in every `projects` folder;
  a `projects` symlink between the configured dirs is accepted and counted once. Read-only — it does not change
  which subscription new sessions are launched with (separate, open question)
- Add: session files of the workspace folder that no `history.jsonl` mentions are listed under Resumable too
- `check:cli` accepts several `--config-dir`; `tsr-diagnose.sh` shows the configured dirs and `projects` symlinks

## 2.2.0 (fefehun)

- Add: **Save as Preset** on Live items (inline button / context menu, only when the session has no preset yet):
  turns any running session — also `launched` ones (New Session, Continue, Resume, auto-restore) — into a
  preset (folder, session ID, args, user, wrapper); asks for a name (default: terminal name); if a preset for
  the session already exists it says which one instead of duplicating
- Live tooltip shows the session's preset ("none — use Save as Preset" otherwise)

## 2.1.2 (fefehun)

- Fix: **several claudes started by name in one folder were adopted with the same session id** and overwrote
  each other's Live entry (only one preset, terminals vanished from Untracked without appearing in Live).
  - `--resume <name>` / `--name <name>` are resolved to the exact session via the session files'
    `custom-title` / `agent-name` entries (`findSessionsByName`)
  - a session already attached to another open terminal is never overwritten (warning, nothing changes)
  - `--continue` / plain `claude` with several candidates → you choose (attached ones are marked 🔒);
    no more blind "most recently modified file"
  - clear feedback: chosen session + reason, "preset already exists", "not adopted"
  - decision logic in `adopt-plan.ts` (+ tests)
- Fix: tracked sessions outside the workspace folder (e.g. adopted) are shown in Live, marked "outside workspace"
- Fix: the sidebar Adopt button identifies the terminal by shell PID (terminals with the same name)
- Perf: session files are read in chunks — first prompt from the start, titles from the end — instead of
  reading whole files (1 GB+ files seen in the field; >512 MB could not be read at all)
- Display name: custom title > `--name` > AI title > first prompt

## 2.1.1 (fefehun)

- Fix: **a running session was restored a second time after reinstalling/reloading the extension**
  (reported with an adopted terminal). Causes and fixes:
  - adopt recorded the adopt moment as the shell's start time → the liveness check treated the live shell as a
    reused PID ("dead"). Now the real process start time is recorded everywhere (`ps` / PowerShell); an unknown
    start time means existence check only. Wrong values from 2.1.0 are healed on the next startup.
  - persistent terminals reconnect asynchronously: startup now waits until terminals settle (max 5 s)
  - startup reconciliation (also with `autoRestore` off): a terminal with the session's shell PID is re-attached
    instead of restored; sessions whose terminal runs elsewhere, a same-named terminal exists, or a `claude`
    process for the session ID is running (Linux `/proc`) are skipped — `restore-plan.ts` (+ tests)

## 2.1.0 (fefehun)

- Add: **Live order** in the Sessions sidebar
  - by default follows the terminal opening order (`window.terminals`)
  - drag & drop inside the Live group sets a custom order (shown as "custom order"); new sessions go to the end
  - **Reset Live Order** (view `…` menu / Live header) returns to the automatic order
  - auto-restore recreates terminals in the saved order, so the terminal panel matches after a restart
- Note: VS Code exposes no terminal tab order to extensions — dragging tabs in the terminal panel is not
  visible to the extension (verified: `npm run experiment:terminal-order`)

## 2.0.0 (fefehun)

Fork of upstream 1.1.0. Not published to the Marketplace.

- Add: **Sessions sidebar** (Activity Bar "TS Recall"): Live (launched/preset/adopted), Untracked terminals
  with Adopt, Resumable + Completed with Resume, Presets with Launch/Edit; live-count badge
- Add: `claudeArgs` — extra CLI arguments for every session (shell-escaped)
- Add: `userName` + `shellWrapper` — run sessions as another user; safe default `su - {user} -c {script}`
- Add: session presets (`sessionPresets`), **Launch Session Preset**, **Manage Presets** webview, `autoLaunch`
- Add: **Adopt Running Session** — Linux `/proc` detection, history fallback, saves a preset
- Add: terminal rename sync (session store + preset), status bar tooltip
- Add: sessions remember launch params, so auto-restore relaunches presets identically
- Add: `maxAutoRestore` and `maxQuickPickSessions` settings
- Fix: **auto-restore after a full VS Code restart never worked** for sessions the extension launched
  (upstream ran `pruneDeadProcesses` first, which demoted exactly those sessions because their shells die
  with VS Code — upstream #57 vs #82). Now: interrupted sessions are restored unless their terminal
  process is still running elsewhere; a `claude` that exits inside an open terminal is detected via
  shell integration and marked completed (so it is not restored) — found by the new integration tests
- Fix: user-renamed terminals keep their name when restored
- Add: `Launch Session Preset` accepts a preset label argument (keybindings)
- Fix: `autoRestoreMaxAge` was declared but ignored — now limits auto-restore by last activity
- Fix: path matching is separator-aware (`/app` no longer matches `/app-x`)
- Security: Workspace Trust — command-related settings are restricted; no auto-launch in untrusted workspaces
- Build: `@vscode/vsce` dev dependency, `vscode:prepublish`, `.vsix` slimmed from 7.8 MB to 1 MB
- Test: Claude CLI 2.1.334 contract tests, `npm run check:cli`; CI on Linux + Windows, weekly latest-CLI check
- Test: isolated temp Claude home, fake `claude`/`su`, real-process tests, VS Code integration tests in Docker
  (two launches = restart), all without touching real sessions
- Docs: README rewritten (accurate data-access section), Hungarian CLAUDE.md, `docs/cli-compatibility.md`

## 1.1.0 (pre-release)

> **Beta**: Claude CLI v2.1.90+ のダイアログ変更への緊急対応。ターミナル出力のパターンマッチに依存しており、動作が不安定になる可能性があります。

- Add: Claude CLI v2.1.90+ の resume ダイアログ（"Resume from summary" / "Resume full session"）を検知し自動応答 (#92)
- Add: `resumeDialogAction` 設定 — `summary`（デフォルト）/ `full` / `ask` で応答を制御
- Add: Shell Integration `executeCommand` + `read()` によるターミナル出力監視（Shell Integration 無効時は `sendText` フォールバック）
- Add: 15 秒タイムアウト保護 — CLI のダイアログ文言変更・廃止時にもハングしない

## 1.0.8

- Revert: WSL2 対策の sendTextWhenReady 遅延処理を削除 — 根本原因は起動スクリプトのクォーテーション差異であり、遅延は不要かつ動作を阻害していた (#77)

## 1.0.7

- Docs: README にデモ GIF を追加（Marketplace ストアページ用）

## 1.0.6

- Fix: conversation data なしセッションが active のまま残り、毎起動時に警告が繰り返される問題を修正 (#64)
- Fix: WSL2 環境で sendText が早すぎてシェルパースエラーになる問題を改善 — 3 段フォールバック（Shell Integration → shell type 検出+遅延 → 15s タイムアウト）に変更 (#63)
- Add: QuickPick に「Reset Stale Sessions」アクションを追加 — ターミナルが消失した active セッションを手動リセット可能に (#62)
- Add: LogOutputChannel によるランタイムログ出力（「出力」パネル → TS Recall で確認可能）

## 1.0.5

- Fix: WSL2 環境で autoRestore 時にシェル構文エラーが発生する問題を修正（Shell Integration API でシェル ready を待機）

## 1.0.4

- Fix: Full Close → Restart 後に autoRestore が動作しない問題を修正（pruneDeadProcesses との実行順序を修正）

## 1.0.3

- Fix: Windows 11 でゾンビセッションが残り続ける問題を修正（`wmic` → PowerShell に差し替え）

## 1.0.2

- Prune dead processes on startup — sessions whose OS process has died are marked inactive instead of resurrecting as zombies
- Record terminal PID and creation time for liveness verification (PID reuse safe)
- Add `Dump State (Debug)` command to inspect all session mappings in Output Channel

## 1.0.0

- Focus active terminal from QuickPick instead of opening a duplicate
- Fix session duplication when terminal is dragged to another window
- Custom title (`/title`) support in session list
- Session deduplication by sessionId in QuickPick

## 0.1.0

- Status bar showing live / idle session counts per project
- Quick Pick session manager: new session, continue last, resume past sessions
- Auto-restore interrupted sessions on VSCode restart
- Session discovery from `~/.claude/history.jsonl`
- File size and first prompt display in session list
- `isTransient` terminals — no ghost terminals after restart
