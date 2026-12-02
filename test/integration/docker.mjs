// npm run test:integration — build the image and run the VS Code integration tests in Docker.
// The repo (git-tracked + unignored files) is streamed into the container as a tar archive,
// so it also works with a remote Docker daemon. Host VS Code and ~/.claude are never mounted.
import { execFileSync, spawn } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const image = "tsr-integration:dev";

execFileSync("docker", ["build", "-q", "-t", image, path.join(repo, "test/integration")], { stdio: "inherit" });

const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: repo });
const tar = spawn("tar", ["--null", "-T", "-", "-c"], { cwd: repo, stdio: ["pipe", "pipe", "inherit"] });
tar.stdin.end(files);

const inner = [
  "tar -x -C /work",
  "npm ci --no-audit --no-fund --loglevel=error",
  "npm run compile",
  "node test/integration/build.mjs",
  "xvfb-run -a node out-test/runTest.js",
].join(" && ");

const docker = spawn("docker", [
  "run", "--rm", "-i", "--init", "--shm-size=1g",
  "-v", "tsr-vscode-cache:/cache",
  "-e", "TSR_VSCODE_CACHE=/cache",
  ...(process.env.TSR_KEEP_SANDBOX ? ["-e", "TSR_KEEP_SANDBOX=1"] : []),
  ...(process.env.TSR_SUITE ? ["-e", `TSR_SUITE=${process.env.TSR_SUITE}`] : []),
  ...(process.env.TSR_PHASES ? ["-e", `TSR_PHASES=${process.env.TSR_PHASES}`] : []),
  image, "bash", "-c", inner,
], { stdio: ["pipe", "inherit", "inherit"] });
tar.stdout.pipe(docker.stdin);
docker.on("exit", (code) => process.exit(code ?? 1));
