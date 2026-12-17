import { describe, it, expect, vi } from "vitest";

vi.mock("vscode", () => ({}));

import { getWebviewHtml } from "./preset-webview";

function pageScript(): string {
  const m = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(getWebviewHtml());
  if (!m) throw new Error("no script");
  return m[1];
}

interface FakeEl { value: string; innerHTML: string; addEventListener: () => void; focus: () => void }

/** Run the page script against a minimal DOM stub; returns a function that sends a message and the rendered HTML */
function runPage(): { post: (msg: unknown) => string; sent: unknown[]; click: (action: string, idx: number) => string } {
  const els = new Map<string, FakeEl>();
  const el = (id: string): FakeEl => {
    if (!els.has(id)) els.set(id, { value: "", innerHTML: "", addEventListener: () => undefined, focus: () => undefined });
    return els.get(id)!;
  };
  let onMessage: ((e: { data: unknown }) => void) | undefined;
  let onClick: ((e: unknown) => void) | undefined;
  const sent: unknown[] = [];
  const document = {
    getElementById: el,
    addEventListener: (type: string, fn: (e: unknown) => void) => { if (type === "click") onClick = fn; },
    querySelectorAll: () => [],
    activeElement: null,
  };
  const window = {
    addEventListener: (type: string, fn: (e: { data: unknown }) => void) => { if (type === "message") onMessage = fn; },
  };
  const acquireVsCodeApi = () => ({ postMessage: (m: unknown) => sent.push(m) });
  new Function("document", "window", "acquireVsCodeApi", "setTimeout", pageScript())(
    document, window, acquireVsCodeApi, () => undefined,
  );
  return {
    sent,
    post: (msg) => {
      onMessage!({ data: msg });
      return el("content").innerHTML;
    },
    click: (action, idx) => {
      const btn = { dataset: { action, idx: String(idx) } };
      onClick!({ target: { closest: () => btn } });
      return el("content").innerHTML;
    },
  };
}

const PRESETS = [
  { label: "api", cwd: "/w/api", sessionId: "e1ad280b-f2bd-4de6-a627-1034afca6728", _sessionExists: true },
  { label: "web", cwd: "/w/web", terminalName: "web tab", userName: "bob", autoLaunch: true, configDir: "/c/.claude-alter" },
];
const init = (configDirs: string[]) => ({
  type: "init", presets: PRESETS, globalUserName: "", globalClaudeArgs: [], globalShellWrapper: "su - {user} -c {script}", configDirs,
});
const widths = (html: string): number[] => [...html.matchAll(/<col class="col-[a-z]+" style="width:(\d+)%">/g)].map((m) => Number(m[1]));

describe("Manage Presets webview", () => {
  // Regression (2.7.1): `/\/+$/` inside the TS template literal became `//+$/` in the page → syntax error, empty table
  it("the page script is valid JavaScript and asks for its data", () => {
    expect(() => new Function(pageScript())).not.toThrow();
    expect(runPage().sent).toContainEqual({ type: "ready" });
  });

  it("2.7.2: column widths always add up to 100% (with and without the Config dir column)", () => {
    const one = runPage().post(init([]));
    expect(widths(one).reduce((a, b) => a + b, 0)).toBe(100);
    expect(one).not.toContain("Config dir");
    const two = runPage().post(init(["/c/.claude", "/c/.claude-alter"]));
    expect(widths(two).reduce((a, b) => a + b, 0)).toBe(100);
    expect(two).toContain('data-field="configDir"');
    expect(two).toContain('<option value="/c/.claude-alter" selected');
  });

  it("2.7.2: no User / Terminal Name columns; they show as a hint and in the details row", () => {
    const html = runPage().post(init(["/c/.claude", "/c/.claude-alter"]));
    expect(html).not.toMatch(/<th[^>]*>(User|Terminal Name)<\/th>/);
    expect(html).toContain("terminal: web tab");
    expect(html).toContain("[bob]");
    expect(html).not.toContain('class="details"'); // collapsed by default
    expect(html).toContain('data-action="toggle"');
  });

  it("2.7.2: the details row opens per preset with User, Terminal name and Shell wrapper", () => {
    const page = runPage();
    page.post(init([]));
    const html = page.click("toggle", 1);
    expect(html).toContain('class="details"');
    expect(html).toContain('data-field="userName" value="bob"');
    expect(html).toContain('data-field="terminalName" value="web tab"');
    expect(html).toContain('data-field="shellWrapper"');
    expect(page.click("toggle", 1)).not.toContain('class="details"');
  });

  it("2.8.0: global Env and the preset's Env (details row); env count hint; edited text is saved for parsing", () => {
    const page = runPage();
    const msg = {
      ...init([]),
      globalEnv: "DISABLE_TELEMETRY=1",
      presets: [{ ...PRESETS[0], env: { A: "1", B: "two words" }, _envText: "A=1" + String.fromCharCode(10) + "B=two words" }],
    };
    const html = page.post(msg);
    expect(html).toContain("env: 2");
    const open = page.click("toggle", 0);
    expect(open).toContain('data-field="env"');
    expect(open).toContain("B=two words");
  });
});
