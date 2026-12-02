/**
 * Global Vitest setup (runs before every test file).
 * Isolation rule: no test may see the real home, ~/.claude, or a real `claude` binary.
 * Mirrors claude-context-sync/tests/conftest.py (temporary HOME per run).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const realHome = os.userInfo().homedir;
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "tsr-test-home-"));
const home = path.join(sandbox, "home");
fs.mkdirSync(home, { recursive: true });

process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.CLAUDE_CONFIG_DIR = path.join(home, ".claude");
process.env.TSR_TEST_SANDBOX = sandbox;

if (path.resolve(os.homedir()) === path.resolve(realHome)) {
  throw new Error(`[test/setup] os.homedir() still points to the real home (${realHome}) — refusing to run tests`);
}
if (path.resolve(process.env.CLAUDE_CONFIG_DIR).startsWith(path.resolve(realHome) + path.sep)) {
  throw new Error("[test/setup] CLAUDE_CONFIG_DIR points into the real home — refusing to run tests");
}
