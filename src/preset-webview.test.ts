import { describe, it, expect, vi } from "vitest";

vi.mock("vscode", () => ({}));

import { getWebviewHtml } from "./preset-webview";

describe("Manage Presets webview", () => {
  // Regression (2.7.1): `/\/+$/` inside the TS template literal became `//+$/` in the page → the whole script was a
  // syntax error and the presets table stayed empty.
  it("the page script is valid JavaScript", () => {
    const html = getWebviewHtml();
    const m = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html);
    expect(m).not.toBeNull();
    expect(() => new Function(m![1])).not.toThrow();
  });

  it("renders the Config dir column only when config dirs are sent", () => {
    const html = getWebviewHtml();
    expect(html).toContain("if (configDirs.length > 0)");
    expect(html).toContain("data-field=\"configDir\"");
  });
});
