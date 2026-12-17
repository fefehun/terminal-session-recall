import * as vscode from "vscode";
import * as crypto from "node:crypto";
import type { SessionPreset } from "./types";
import { getClaudeDirs, isValidSessionId, lookupSessionFileSize } from "./claude-dir";
import { sanitizePresets } from "./preset-utils";
import { formatEnvText, parseEnvText, sanitizeEnv } from "./env-vars";
import { DEFAULT_SHELL_WRAPPER, splitArgs } from "./command-builder";

/** Singleton panel instance */
let currentPanel: vscode.WebviewPanel | undefined;

/** Callback type for launching a preset */
export type LaunchPresetCallback = (preset: SessionPreset) => Promise<void>;

/**
 * Open (or reveal) the Manage Presets webview panel.
 */
export function openPresetsPanel(
  extensionUri: vscode.Uri,
  onLaunch: LaunchPresetCallback,
): void {
  if (currentPanel) {
    currentPanel.reveal(vscode.ViewColumn.One);
    sendPresets(currentPanel);
    return;
  }

  const panel = vscode.window.createWebviewPanel(
    "claudeResurrect.presets",
    "Manage Presets",
    vscode.ViewColumn.One,
    { enableScripts: true, retainContextWhenHidden: true },
  );

  currentPanel = panel;

  panel.webview.html = getWebviewHtml(panel.webview);
  // NOTE: Do NOT call sendPresets() here — the webview JS has not loaded yet.
  // The webview sends a "ready" message once its JS initialises; we respond to that.

  // Listen for messages from webview
  panel.webview.onDidReceiveMessage(async (raw: unknown) => {
    const msg = parseMessage(raw);
    if (!msg) return;
    switch (msg.type) {
      case "save": {
        const config = vscode.workspace.getConfiguration("claudeResurrect");
        await config.update("sessionPresets", sanitizePresets(msg.presets), vscode.ConfigurationTarget.Workspace);
        break;
      }
      case "remove": {
        const config = vscode.workspace.getConfiguration("claudeResurrect");
        const presets = getPresets();
        if (msg.index < presets.length) {
          const updated = presets.filter((_, i) => i !== msg.index);
          await config.update("sessionPresets", updated, vscode.ConfigurationTarget.Workspace);
        }
        break;
      }
      case "launch": {
        const presets = getPresets();
        if (msg.index >= 0 && msg.index < presets.length) {
          await onLaunch(presets[msg.index]);
        }
        break;
      }
      case "saveGlobalUserName": {
        const config = vscode.workspace.getConfiguration("claudeResurrect");
        await config.update("userName", msg.value || "", vscode.ConfigurationTarget.Workspace);
        break;
      }
      case "saveGlobalClaudeArgs": {
        const config = vscode.workspace.getConfiguration("claudeResurrect");
        await config.update("claudeArgs", splitArgs(msg.value), vscode.ConfigurationTarget.Workspace);
        break;
      }
      case "saveGlobalEnv": {
        const config = vscode.workspace.getConfiguration("claudeResurrect");
        await config.update("env", parseEnvText(msg.value), vscode.ConfigurationTarget.Workspace);
        break;
      }
      case "saveGlobalShellWrapper": {
        const config = vscode.workspace.getConfiguration("claudeResurrect");
        await config.update("shellWrapper", msg.value, vscode.ConfigurationTarget.Workspace);
        break;
      }
      case "ready": {
        sendPresets(panel);
        break;
      }
      case "pickFolder": {
        const uris = await vscode.window.showOpenDialog({
          canSelectFolders: true,
          canSelectFiles: false,
          canSelectMany: false,
          openLabel: "Select working directory",
          defaultUri: msg.currentPath ? vscode.Uri.file(msg.currentPath) : undefined,
        });
        if (uris && uris.length > 0) {
          void panel.webview.postMessage({
            type: "folderPicked",
            index: msg.index,
            path: uris[0].fsPath,
          });
        }
        break;
      }
    }
  });

  // Re-send data when config changes
  const configListener = vscode.workspace.onDidChangeConfiguration((e) => {
    if (currentPanel && (
      e.affectsConfiguration("claudeResurrect.sessionPresets") ||
      e.affectsConfiguration("claudeResurrect.userName") ||
      e.affectsConfiguration("claudeResurrect.claudeArgs") ||
      e.affectsConfiguration("claudeResurrect.shellWrapper") ||
      e.affectsConfiguration("claudeResurrect.env")
    )) {
      sendPresets(currentPanel);
    }
  });

  panel.onDidDispose(() => {
    currentPanel = undefined;
    configListener.dispose();
  });
}

// --- Internal helpers ---

interface SaveMessage {
  type: "save";
  presets: unknown;
}

interface RemoveMessage {
  type: "remove";
  index: number;
}

interface LaunchMessage {
  type: "launch";
  index: number;
}

interface PickFolderMessage {
  type: "pickFolder";
  index: number;
  currentPath?: string;
}

interface SaveGlobalUserNameMessage {
  type: "saveGlobalUserName";
  value: string;
}

interface SaveGlobalClaudeArgsMessage {
  type: "saveGlobalClaudeArgs";
  value: string;
}

interface SaveGlobalShellWrapperMessage {
  type: "saveGlobalShellWrapper";
  value: string;
}

interface SaveGlobalEnvMessage {
  type: "saveGlobalEnv";
  /** NAME=value lines (parsed + validated by parseEnvText) */
  value: string;
}

interface ReadyMessage {
  type: "ready";
}

type WebviewMessage = ReadyMessage | SaveMessage | RemoveMessage | LaunchMessage | PickFolderMessage | SaveGlobalUserNameMessage | SaveGlobalClaudeArgsMessage | SaveGlobalShellWrapperMessage | SaveGlobalEnvMessage;

/** Shape-check messages coming from the webview (never trust them blindly) */
function parseMessage(raw: unknown): WebviewMessage | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const m = raw as Record<string, unknown>;
  const isIndex = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
  switch (m.type) {
    case "ready":
      return { type: "ready" };
    case "save":
      return { type: "save", presets: m.presets };
    case "remove":
    case "launch":
      return isIndex(m.index) ? { type: m.type, index: m.index } : undefined;
    case "pickFolder":
      return isIndex(m.index)
        ? { type: "pickFolder", index: m.index, currentPath: typeof m.currentPath === "string" ? m.currentPath : undefined }
        : undefined;
    case "saveGlobalUserName":
    case "saveGlobalClaudeArgs":
    case "saveGlobalShellWrapper":
    case "saveGlobalEnv":
      return typeof m.value === "string" ? { type: m.type, value: m.value } : undefined;
    default:
      return undefined;
  }
}

function getPresets(): SessionPreset[] {
  return sanitizePresets(vscode.workspace.getConfiguration("claudeResurrect").get<unknown>("sessionPresets", []));
}

function sendPresets(panel: vscode.WebviewPanel): void {
  const config = vscode.workspace.getConfiguration("claudeResurrect");
  const presets = getPresets();
  // Annotate each preset with session file status
  const annotated = presets.map((p) => ({
    ...p,
    _sessionExists: p.sessionId
      ? isValidSessionId(p.sessionId) && lookupSessionFileSize(p.cwd, p.sessionId) > 0
      : true,
    _envText: formatEnvText(p.env),
  }));
  void panel.webview.postMessage({
    type: "init",
    presets: annotated,
    globalUserName: config.get<string>("userName", ""),
    globalClaudeArgs: config.get<string[]>("claudeArgs", []),
    globalShellWrapper: config.get<string>("shellWrapper", DEFAULT_SHELL_WRAPPER),
    globalEnv: formatEnvText(sanitizeEnv(config.get<unknown>("env", {}))),
    // XVII: config dir choice only with ≥ 2 claudeConfigDirs
    configDirs: getClaudeDirs().length >= 2 ? getClaudeDirs() : [],
  });
}

function getNonce(): string {
  return crypto.randomBytes(16).toString("base64url");
}

/** Exported for the script syntax test (preset-webview.test.ts) */
export function getWebviewHtml(_webview?: vscode.Webview): string {
  const nonce = getNonce();

  return /*html*/ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Manage Presets</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: var(--vscode-font-family, sans-serif);
      font-size: var(--vscode-font-size, 13px);
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
      padding: 16px;
    }
    h2 {
      margin-bottom: 12px;
      font-weight: 600;
      font-size: 1.15em;
    }
    .toolbar {
      display: flex;
      gap: 8px;
      margin-bottom: 16px;
    }
    button {
      font-family: inherit;
      font-size: inherit;
      color: var(--vscode-button-foreground);
      background: var(--vscode-button-background);
      border: none;
      padding: 6px 14px;
      border-radius: 2px;
      cursor: pointer;
    }
    button:hover { background: var(--vscode-button-hoverBackground); }
    button.secondary {
      color: var(--vscode-button-secondaryForeground);
      background: var(--vscode-button-secondaryBackground);
    }
    button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
    button.icon-btn {
      padding: 4px 6px;
      background: transparent;
      color: var(--vscode-foreground);
      font-size: 16px;
      line-height: 1;
    }
    button.icon-btn:hover { background: var(--vscode-toolbar-hoverBackground); }
    button.icon-btn.danger:hover { background: var(--vscode-inputValidation-errorBackground, #5a1d1d); }

    table {
      width: 100%;
      border-collapse: collapse;
      table-layout: fixed;
    }
    th {
      text-align: left;
      padding: 8px 6px;
      font-weight: 600;
      font-size: 0.9em;
      color: var(--vscode-descriptionForeground);
      border-bottom: 1px solid var(--vscode-widget-border, var(--vscode-editorWidget-border, #444));
      white-space: nowrap;
    }
    td {
      padding: 4px 6px;
      vertical-align: middle;
      border-bottom: 1px solid var(--vscode-widget-border, var(--vscode-editorWidget-border, #333));
    }
    /* Column widths: <colgroup> built by the script (COLS), always 100% (2.7.2) */
    th.col-auto, td.col-auto { text-align: center; }
    th.col-actions, td.actions-cell { text-align: right; }
    td > input[type="text"], td > select, .cwd-cell, .label-cell input { max-width: 100%; }
    select {
      width: 100%;
      font-family: inherit;
      font-size: 0.95em;
      color: var(--vscode-dropdown-foreground, var(--vscode-input-foreground));
      background: var(--vscode-dropdown-background, var(--vscode-input-background));
      border: 1px solid var(--vscode-dropdown-border, var(--vscode-input-border, transparent));
      padding: 2px 4px;
      border-radius: 2px;
      text-overflow: ellipsis;
    }
    .hint {
      font-size: 0.85em;
      color: var(--vscode-descriptionForeground);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      margin-top: 2px;
    }
    .session-cell { display: flex; align-items: center; }
    .session-cell input { flex: 1; min-width: 0; }
    tr.details td { border-bottom: 1px solid var(--vscode-widget-border, #333); background: var(--vscode-sideBar-background, transparent); }
    .details-grid { display: grid; grid-template-columns: max-content 1fr; gap: 4px 8px; align-items: center; padding: 4px 0; max-width: 700px; }
    textarea {
      width: 100%;
      min-height: 3.2em;
      resize: vertical;
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: var(--vscode-editor-font-size, 12px);
      color: var(--vscode-input-foreground);
      background: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border, transparent);
      padding: 3px 6px;
      border-radius: 2px;
    }
    textarea:focus { outline: none; border-color: var(--vscode-focusBorder); }
    .warn-note { font-size: 0.85em; color: var(--vscode-descriptionForeground); }
    .global-field textarea { flex: 1; max-width: 400px; }
    .details-grid label { font-size: 0.9em; color: var(--vscode-descriptionForeground); }
    button.icon-btn.toggle { font-size: 12px; padding: 2px 4px; }

    input[type="text"] {
      width: 100%;
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: var(--vscode-editor-font-size, 12px);
      color: var(--vscode-input-foreground);
      background: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border, transparent);
      padding: 3px 6px;
      border-radius: 2px;
    }
    input[type="text"]:focus {
      outline: none;
      border-color: var(--vscode-focusBorder);
    }
    input[type="checkbox"] {
      accent-color: var(--vscode-checkbox-background);
      cursor: pointer;
      width: 16px;
      height: 16px;
    }

    .cwd-cell {
      display: flex;
      gap: 2px;
      align-items: center;
    }
    .cwd-cell input { flex: 1; }
    .cwd-cell button { flex-shrink: 0; }

    .status-dot {
      display: inline-block;
      width: 8px;
      height: 8px;
      border-radius: 50%;
      margin-right: 4px;
      vertical-align: middle;
    }
    .status-ok { background: var(--vscode-testing-iconPassed, #4caf50); }
    .status-missing { background: var(--vscode-testing-iconFailed, #f44336); }
    .status-new { background: var(--vscode-charts-blue, #2196f3); }

    .empty-state {
      padding: 40px;
      text-align: center;
      color: var(--vscode-descriptionForeground);
    }
    .empty-state p { margin-bottom: 12px; }

    tr:hover { background: var(--vscode-list-hoverBackground); }
    .actions-cell { white-space: nowrap; }

    .global-settings {
      background: var(--vscode-sideBar-background, var(--vscode-editor-background));
      border: 1px solid var(--vscode-widget-border, #444);
      border-radius: 4px;
      padding: 12px 16px;
      margin-bottom: 16px;
    }
    .global-settings h3 {
      font-size: 0.95em;
      font-weight: 600;
      margin-bottom: 8px;
      color: var(--vscode-descriptionForeground);
    }
    .global-field {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-bottom: 6px;
    }
    .global-field label {
      min-width: 80px;
      font-size: 0.9em;
      color: var(--vscode-descriptionForeground);
    }
    .global-field input {
      flex: 1;
      max-width: 400px;
    }
  </style>
</head>
<body>
  <div class="global-settings">
    <h3>Global Settings</h3>
    <div class="global-field">
      <label>User Name:</label>
      <input type="text" id="global-userName" placeholder="System user (su). Empty = run as current user">
    </div>
    <div class="global-field">
      <label>CLI Args:</label>
      <input type="text" id="global-claudeArgs" placeholder="Global CLI args (e.g. --model opus)">
    </div>
    <div class="global-field">
      <label>Env:</label>
      <textarea id="global-env" rows="2" placeholder="NAME=value per line — every launch; a preset's Env overrides"></textarea>
      <span class="warn-note">plain text — no secrets</span>
    </div>
    <div class="global-field">
      <label>Shell Wrapper:</label>
      <input type="text" id="global-shellWrapper" placeholder="su - {user} -c {script}">
    </div>
  </div>

  <h2>Session Presets</h2>
  <div class="toolbar">
    <button id="add-btn">+ Add Preset</button>
  </div>
  <div id="content"></div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    let presets = [];
    let globalUserName = '';
    let globalClaudeArgs = [];
    let globalShellWrapper = '';
    let configDirs = [];
    let globalEnv = '';
    // newline without a backslash (this script lives in a TS template literal — see 2.7.1)
    const NL = String.fromCharCode(10);

    // Column layout (percentages, each set sums to 100 — checked by preset-webview.test.ts)
    const COLS_BASE = [['toggle', 3], ['label', 22], ['cwd', 34], ['session', 12], ['args', 15], ['auto', 4], ['actions', 10]];
    const COLS_CFG = [['toggle', 3], ['label', 20], ['cwd', 28], ['session', 11], ['args', 14], ['cfg', 10], ['auto', 4], ['actions', 10]];
    const HEAD = {
      toggle: '', label: 'Label', cwd: 'Working Directory', session: 'Session ID', args: 'CLI Args',
      cfg: 'Config dir', auto: 'Auto', actions: 'Actions',
    };
    // Rows whose details (User, Terminal Name, Shell wrapper) are open
    let expanded = new Set();

    function attr(i, field, value, placeholder, extra) {
      return '<input type="text" data-idx="' + i + '" data-field="' + field + '" value="' + esc(value || '') + '"' +
        ' placeholder="' + esc(placeholder || '') + '"' + (extra || '') + '>';
    }

    function render() {
      const container = document.getElementById('content');
      if (presets.length === 0) {
        container.innerHTML = '<div class="empty-state"><p>No presets configured.</p><p>Click <b>+ Add Preset</b> to create one, or use <b>Adopt Running Session</b> from the Command Palette.</p></div>';
        return;
      }
      const cols = configDirs.length > 0 ? COLS_CFG : COLS_BASE;

      let html = '<table><colgroup>';
      for (const c of cols) html += '<col class="col-' + c[0] + '" style="width:' + c[1] + '%">';
      html += '</colgroup><thead><tr>';
      for (const c of cols) {
        const title = c[0] === 'cfg' ? ' title="Claude config dir (subscription) to launch with"' : '';
        html += '<th class="col-' + c[0] + '"' + title + '>' + HEAD[c[0]] + '</th>';
      }
      html += '</tr></thead><tbody>';

      for (let i = 0; i < presets.length; i++) {
        const p = presets[i];
        const open = expanded.has(i);
        const statusClass = !p.sessionId ? 'status-new' : (p._sessionExists ? 'status-ok' : 'status-missing');
        const statusTitle = !p.sessionId ? 'New session' : (p._sessionExists ? 'Session file exists' : 'Session file missing');
        const hints = [];
        if (p.terminalName && p.terminalName !== p.label) hints.push('terminal: ' + p.terminalName);
        if (p.userName) hints.push('[' + p.userName + ']');
        const envText = typeof p.env === 'string' ? p.env : (p._envText || '');
        const envCount = envText.split(NL).filter(function(l) { return l.indexOf('=') > 0; }).length;
        if (envCount > 0) hints.push('env: ' + envCount);

        html += '<tr>';
        for (const c of cols) {
          const k = c[0];
          if (k === 'toggle') {
            html += '<td><button class="icon-btn toggle" data-action="toggle" data-idx="' + i + '" title="' +
              (open ? 'Hide details' : 'Details: user, terminal name, shell wrapper') + '">' + (open ? '&#9662;' : '&#9656;') + '</button></td>';
          } else if (k === 'label') {
            html += '<td class="label-cell">' + attr(i, 'label', p.label, 'Preset name');
            if (hints.length > 0) html += '<div class="hint" title="' + esc(hints.join('  ')) + '">' + esc(hints.join('  ')) + '</div>';
            html += '</td>';
          } else if (k === 'cwd') {
            html += '<td><div class="cwd-cell">' + attr(i, 'cwd', p.cwd, '/path/to/project', ' title="' + esc(p.cwd || '') + '"');
            html += '<button class="icon-btn" data-action="pickFolder" data-idx="' + i + '" title="Browse...">&#128193;</button></div></td>';
          } else if (k === 'session') {
            html += '<td><div class="session-cell"><span class="status-dot ' + statusClass + '" title="' + statusTitle + '"></span>';
            html += attr(i, 'sessionId', p.sessionId, '(new)', ' title="' + esc(p.sessionId || 'empty = new session on each launch') + '"') + '</div></td>';
          } else if (k === 'args') {
            html += '<td>' + attr(i, 'args', (p.args || []).join(' '), '--flag') + '</td>';
          } else if (k === 'cfg') {
            html += '<td><select data-idx="' + i + '" data-field="configDir" title="' + esc(p.configDir || 'Last used = the dir the session last ran with') + '">';
            html += '<option value=""' + (!p.configDir ? ' selected' : '') + '>Last used</option>';
            const opts = configDirs.slice();
            if (p.configDir && opts.indexOf(p.configDir) < 0) opts.push(p.configDir);
            for (const d of opts) {
              // no regex here: backslashes inside this TS template literal are easy to break (2.7.1)
              const name = d.split('/').filter(Boolean).pop() || d;
              html += '<option value="' + esc(d) + '"' + (p.configDir === d ? ' selected' : '') + ' title="' + esc(d) + '">' + esc(name) + '</option>';
            }
            html += '</select></td>';
          } else if (k === 'auto') {
            html += '<td class="col-auto"><input type="checkbox" data-idx="' + i + '" data-field="autoLaunch"' + (p.autoLaunch ? ' checked' : '') + ' title="Launch automatically on startup"></td>';
          } else if (k === 'actions') {
            html += '<td class="actions-cell">';
            html += '<button class="icon-btn" data-action="launch" data-idx="' + i + '" title="Launch">&#9654;</button>';
            html += '<button class="icon-btn" data-action="moveUp" data-idx="' + i + '" title="Move up"' + (i === 0 ? ' disabled' : '') + '>&#9650;</button>';
            html += '<button class="icon-btn" data-action="moveDown" data-idx="' + i + '" title="Move down"' + (i === presets.length - 1 ? ' disabled' : '') + '>&#9660;</button>';
            html += '<button class="icon-btn danger" data-action="remove" data-idx="' + i + '" title="Remove">&#10005;</button>';
            html += '</td>';
          }
        }
        html += '</tr>';

        if (open) {
          html += '<tr class="details"><td></td><td colspan="' + (cols.length - 1) + '"><div class="details-grid">';
          html += '<label>User</label>' + attr(i, 'userName', p.userName, globalUserName || 'current user (global setting)');
          html += '<label>Terminal name</label>' + attr(i, 'terminalName', p.terminalName, p.label || 'same as label');
          html += '<label>Shell wrapper</label>' + attr(i, 'shellWrapper', p.shellWrapper, globalShellWrapper || 'global setting');
          html += '<label>Env</label><textarea data-idx="' + i + '" data-field="env" rows="2" placeholder="NAME=value per line (overrides the global Env) — plain text, no secrets">' + esc(envText) + '</textarea>';
          html += '</div></td></tr>';
        }
      }

      html += '</tbody></table>';
      container.innerHTML = html;
    }

    function esc(str) {
      return str.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    function collectPresets() {
      // Build presets array from current state (not from DOM inputs, from our presets variable)
      return presets.map(function(p) {
        const cleaned = { label: p.label || '', cwd: p.cwd || '' };
        if (p.userName) cleaned.userName = p.userName;
        if (p.shellWrapper) cleaned.shellWrapper = p.shellWrapper;
        if (p.sessionId) cleaned.sessionId = p.sessionId;
        if (p.args && p.args.length > 0) cleaned.args = p.args;
        if (p.terminalName) cleaned.terminalName = p.terminalName;
        if (p.autoLaunch) cleaned.autoLaunch = true;
        if (p.configDir) cleaned.configDir = p.configDir;
        // text from the details row, or the object as loaded (the extension parses + validates both)
        if (typeof p.env === 'string') { if (p.env.trim()) cleaned.env = p.env; }
        else if (p.env && Object.keys(p.env).length > 0) cleaned.env = p.env;
        return cleaned;
      });
    }

    function savePresets() {
      vscode.postMessage({ type: 'save', presets: collectPresets() });
    }

    // Handle field changes
    document.addEventListener('change', function(e) {
      const el = e.target;
      const idx = parseInt(el.dataset.idx, 10);
      const field = el.dataset.field;
      if (isNaN(idx) || !field) return;

      if (field === 'autoLaunch') {
        presets[idx].autoLaunch = el.checked;
      } else if (field === 'args') {
        const val = el.value.trim();
        presets[idx].args = val ? val.split(/\\s+/) : [];
      } else {
        presets[idx][field] = el.value;
      }
      savePresets();
    });

    // Also save on blur for text inputs (handles tab-out without pressing Enter)
    document.addEventListener('focusout', function(e) {
      const el = e.target;
      if (el.tagName !== 'INPUT' || el.type !== 'text') return;
      const idx = parseInt(el.dataset.idx, 10);
      const field = el.dataset.field;
      if (isNaN(idx) || !field) return;

      if (field === 'args') {
        const val = el.value.trim();
        presets[idx].args = val ? val.split(/\\s+/) : [];
      } else {
        presets[idx][field] = el.value;
      }
      savePresets();
    });

    // Handle button clicks
    document.addEventListener('click', function(e) {
      const btn = e.target.closest('button[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      const idx = parseInt(btn.dataset.idx, 10);

      if (action === 'toggle') {
        if (expanded.has(idx)) expanded.delete(idx); else expanded.add(idx);
        render();
        return;
      }
      if (action === 'moveUp' || action === 'moveDown' || action === 'remove') expanded = new Set();
      if (action === 'remove') {
        vscode.postMessage({ type: 'remove', index: idx });
      } else if (action === 'launch') {
        vscode.postMessage({ type: 'launch', index: idx });
      } else if (action === 'pickFolder') {
        vscode.postMessage({ type: 'pickFolder', index: idx, currentPath: presets[idx].cwd || '' });
      } else if (action === 'moveUp' && idx > 0) {
        const tmp = presets[idx];
        presets[idx] = presets[idx - 1];
        presets[idx - 1] = tmp;
        savePresets();
        render();
      } else if (action === 'moveDown' && idx < presets.length - 1) {
        const tmp = presets[idx];
        presets[idx] = presets[idx + 1];
        presets[idx + 1] = tmp;
        savePresets();
        render();
      }
    });

    // Add preset button
    document.getElementById('add-btn').addEventListener('click', function() {
      presets.push({ label: '', cwd: '', args: [], autoLaunch: false, _sessionExists: true });
      savePresets();
      render();
      // Focus the label input of the new row
      setTimeout(function() {
        const inputs = document.querySelectorAll('input[data-field="label"]');
        if (inputs.length > 0) inputs[inputs.length - 1].focus();
      }, 50);
    });

    // Global settings change handlers
    document.getElementById('global-userName').addEventListener('change', function(e) {
      vscode.postMessage({ type: 'saveGlobalUserName', value: e.target.value });
    });
    document.getElementById('global-userName').addEventListener('focusout', function(e) {
      vscode.postMessage({ type: 'saveGlobalUserName', value: e.target.value });
    });
    document.getElementById('global-claudeArgs').addEventListener('change', function(e) {
      vscode.postMessage({ type: 'saveGlobalClaudeArgs', value: e.target.value });
    });
    document.getElementById('global-claudeArgs').addEventListener('focusout', function(e) {
      vscode.postMessage({ type: 'saveGlobalClaudeArgs', value: e.target.value });
    });
    document.getElementById('global-env').addEventListener('change', function(e) {
      vscode.postMessage({ type: 'saveGlobalEnv', value: e.target.value });
    });

    document.getElementById('global-shellWrapper').addEventListener('change', function(e) {
      vscode.postMessage({ type: 'saveGlobalShellWrapper', value: e.target.value });
    });
    document.getElementById('global-shellWrapper').addEventListener('focusout', function(e) {
      vscode.postMessage({ type: 'saveGlobalShellWrapper', value: e.target.value });
    });

    // Tell the extension we are ready to receive data
    vscode.postMessage({ type: 'ready' });

    // Messages from extension
    window.addEventListener('message', function(e) {
      const msg = e.data;
      if (msg.type === 'init') {
        presets = msg.presets || [];
        globalUserName = msg.globalUserName || '';
        globalClaudeArgs = msg.globalClaudeArgs || [];
        globalShellWrapper = msg.globalShellWrapper || '';
        configDirs = msg.configDirs || [];
        globalEnv = msg.globalEnv || '';
        var envEl = document.getElementById('global-env');
        if (document.activeElement !== envEl) envEl.value = globalEnv;
        // Update global settings inputs (only if not focused to avoid overwriting user typing)
        var userNameEl = document.getElementById('global-userName');
        if (document.activeElement !== userNameEl) userNameEl.value = globalUserName;
        var argsEl = document.getElementById('global-claudeArgs');
        if (document.activeElement !== argsEl) argsEl.value = globalClaudeArgs.join(' ');
        var wrapperEl = document.getElementById('global-shellWrapper');
        if (document.activeElement !== wrapperEl) wrapperEl.value = globalShellWrapper;
        render();
      } else if (msg.type === 'folderPicked') {
        if (msg.index >= 0 && msg.index < presets.length) {
          presets[msg.index].cwd = msg.path;
          savePresets();
          render();
        }
      }
    });
  </script>
</body>
</html>`;
}
