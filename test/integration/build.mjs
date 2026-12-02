// Bundle the integration runner and suite into out-test/
import * as esbuild from "esbuild";
const common = { bundle: true, platform: "node", format: "cjs", target: "node22", sourcemap: true };
await esbuild.build({ ...common, entryPoints: ["test/integration/runTest.ts"], outfile: "out-test/runTest.js", external: ["@vscode/test-electron"] });
await esbuild.build({ ...common, entryPoints: ["test/integration/suite/index.ts"], outfile: "out-test/suite/index.js", external: ["vscode"] });
await esbuild.build({ ...common, entryPoints: ["test/integration/experiments/terminal-order.ts"], outfile: "out-test/experiments/terminal-order.js", external: ["vscode"] });
console.log("integration build complete");
