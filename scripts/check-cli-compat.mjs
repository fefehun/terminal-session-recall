#!/usr/bin/env node
// Read-only smoke check of the installed Claude CLI against what this extension relies on.
// Prints structure only (keys, counts) — never prompt or conversation content.
// Usage: npm run check:cli [-- [--flags-only] [--config-dir <dir>]... [<claudePath>]]
//   --flags-only        only check the CLI binary (for CI, where ~/.claude has no data)
//   --config-dir <dir>  config dir(s) to check (repeatable, e.g. one per subscription);
//                       default: $CLAUDE_CONFIG_DIR or ~/.claude
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const args = process.argv.slice(2);
const flagsOnly = args.includes("--flags-only");
const configDirs = [];
const rest = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--config-dir" && args[i + 1]) configDirs.push(args[++i].replace(/^~(?=$|\/)/, os.homedir()));
  else rest.push(args[i]);
}
const claude = rest.find((a) => !a.startsWith("--")) ?? "claude";
const claudeDirs = configDirs.length > 0
  ? configDirs
  : [process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".claude")];
let failed = 0;
const ok = (m) => console.log(`  ✓ ${m}`);
const bad = (m) => { failed++; console.log(`  ✗ ${m}`); };
const warn = (m) => console.log(`  ! ${m}`);

console.log("Claude CLI");
let help = "";
try {
  ok(`version: ${execFileSync(claude, ["--version"], { encoding: "utf-8" }).trim()}`);
  help = execFileSync(claude, ["--help"], { encoding: "utf-8" });
} catch (e) {
  bad(`cannot run "${claude}": ${e.message}`);
}
for (const flag of ["--session-id", "--resume", "--continue"]) {
  help.includes(flag) ? ok(`flag ${flag}`) : bad(`flag ${flag} missing from --help`);
}

if (flagsOnly) {
  console.log(failed ? `\n${failed} check(s) FAILED` : "\nCLI flag checks passed.");
  process.exit(failed ? 1 : 0);
}

for (const claudeDir of claudeDirs) {
  console.log(`\n[${claudeDir}] history.jsonl`);
  const histPath = path.join(claudeDir, "history.jsonl");
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  let lastEntry;
  if (!fs.existsSync(histPath)) {
    bad("missing");
  } else {
    const lines = fs.readFileSync(histPath, "utf-8").trim().split("\n").slice(-200);
    let good = 0;
    for (const l of lines) {
      try {
        const e = JSON.parse(l);
        if (typeof e.display === "string" && typeof e.timestamp === "number" &&
            typeof e.project === "string" && uuid.test(e.sessionId ?? "")) { good++; lastEntry = e; }
      } catch { /* ignore */ }
    }
    good > 0 ? ok(`${good}/${lines.length} recent entries have display/timestamp/project/sessionId`)
             : bad("no entry has the expected fields");
  }

  console.log(`[${claudeDir}] projects/<slug>/<sessionId>.jsonl`);
  if (lastEntry) {
    const slug = lastEntry.project.replace(/[^a-zA-Z0-9]/g, "-");
    const dir = path.join(claudeDir, "projects", slug);
    if (!fs.existsSync(dir)) {
      bad(`slug dir for latest project not found (slug scheme changed?)`);
    } else {
      ok("slug scheme matches");
      const file = path.join(dir, `${lastEntry.sessionId}.jsonl`);
      if (!fs.existsSync(file)) {
        warn("latest session file not found (session may have had no conversation)");
      } else {
        const types = new Set();
        let userWithContent = false, permissionMode = false;
        for (const l of fs.readFileSync(file, "utf-8").split("\n")) {
          try {
            const e = JSON.parse(l);
            types.add(e.type);
            if (e.type === "user" && e.message?.content !== undefined) userWithContent = true;
            if ("permissionMode" in e) permissionMode = true;
          } catch { /* ignore */ }
        }
        userWithContent ? ok("user entries carry message.content (first prompt)") : bad("no user entry with message.content");
        permissionMode ? ok("permissionMode field present (adopt hints)") : warn("no permissionMode field seen");
        types.has("custom-title") ? ok("custom-title entries present") : warn("no custom-title entry in this session (fine if never renamed)");
        console.log(`    entry types: ${[...types].filter(Boolean).sort().join(", ")}`);
      }
    }
  }

  // cli-compatibility #6c: process registry <config>/sessions/<pid>.json (only keys/counts are printed)
  console.log(`[${claudeDir}] sessions/<pid>.json (process registry)`);
  const sessionsDir = path.join(claudeDir, "sessions");
  const regFiles = fs.existsSync(sessionsDir) ? fs.readdirSync(sessionsDir).filter((f) => /^\d+\.json$/.test(f)) : [];
  if (regFiles.length === 0) {
    warn("no registry file (no claude running from this config dir, or the CLI stopped writing it)");
  } else {
    // cli-compatibility #6d: status values (session-activity.ts ACTIVITY_STATUSES)
    const knownStatus = ["busy", "shell", "idle", "waiting"];
    const statusCounts = {};
    let unknownStatus = 0;
    let valid = 0, live = 0, startMatch = 0;
    for (const f of regFiles) {
      try {
        const d = JSON.parse(fs.readFileSync(path.join(sessionsDir, f), "utf-8"));
        if (Number.isInteger(d.pid) && `${d.pid}.json` === f && uuid.test(d.sessionId ?? "") &&
            typeof d.cwd === "string" && /^\d+$/.test(String(d.procStart ?? ""))) valid++;
        else continue;
        if (d.status !== undefined) {
          if (knownStatus.includes(d.status)) statusCounts[d.status] = (statusCounts[d.status] ?? 0) + 1;
          else unknownStatus++;
        }
        const statPath = `/proc/${d.pid}/stat`;
        if (process.platform === "linux" && fs.existsSync(statPath)) {
          live++;
          const stat = fs.readFileSync(statPath, "utf-8");
          const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
          if (fields[22 - 3] === String(d.procStart)) startMatch++;
        }
      } catch { /* vanished / unreadable */ }
    }
    valid > 0 ? ok(`${valid}/${regFiles.length} records have pid (= file name), sessionId, cwd, procStart`)
              : bad("no registry record has the expected fields");
    const seen = Object.entries(statusCounts).map(([k, v]) => `${k} ${v}`).join(", ");
    if (unknownStatus > 0) bad(`${unknownStatus} record(s) with an unknown status value (expected ${knownStatus.join("/")})`);
    else if (seen) ok(`status values known (${seen})`);
    else warn("no status field seen (activity display shows nothing)");
    if (live > 0) {
      startMatch > 0 ? ok(`procStart = /proc/<pid>/stat field 22 for ${startMatch}/${live} live process(es)`)
                     : bad("procStart does not match /proc/<pid>/stat field 22 for any live process");
    }
  }
}

console.log(failed ? `\n${failed} check(s) FAILED — see docs/cli-compatibility.md` : "\nAll required checks passed.");
process.exit(failed ? 1 : 0);
