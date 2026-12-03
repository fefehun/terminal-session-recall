#!/usr/bin/env bash
# Terminal Session Recall — diagnosztika (CSAK OLVAS)
#
# Használat:   bash tsr-diagnose.sh [munkaterület-mappa]
#              (alapértelmezés: az aktuális mappa)
#
# Mit NEM csinál: nem módosít, nem töröl, nem állít le semmit; beszélgetés-tartalmat nem ír ki.
# Amit ír: a kimenet másolatát egy fájlba ($TMPDIR vagy /tmp alá), és a VS Code adatbázisáról
#          (ha van) egy átmeneti másolatot, amit azonnal töröl.
# Kiírt adatok: rendszer, futó claude folyamatok (PID, mappa, munkamenet-azonosító eleje), Claude
#          konfigurációs mappák, munkamenet-fájlok azonosító/idő/méret, presetek, bővítmény-napló sorai.
set -u

WS="${1:-$PWD}"
OUT="${TMPDIR:-/tmp}/tsr-diag-$(hostname 2>/dev/null || echo host)-$(date +%Y%m%d-%H%M%S).txt"

if ! command -v python3 >/dev/null 2>&1; then
  echo "HIBA: python3 szükséges ehhez a diagnosztikához (nincs a PATH-on)." >&2
  exit 1
fi

python3 - "$WS" <<'PY' 2>&1 | tee "$OUT"
import getpass, glob, json, os, platform, re, shutil, sqlite3, subprocess, sys, tempfile, time

WS = os.path.abspath(os.path.expanduser(sys.argv[1]))
HOME = os.path.expanduser("~")
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
MYPID = os.getpid()

def head(t): print("\n=== " + t + " ===")
def ts(t): return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(t))
def run(cmd, timeout=10):
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout).stdout
    except Exception:
        return ""
def safe(fn, *a, default=None):
    try:
        return fn(*a)
    except Exception:
        return default

def jsonc_load(path):
    """settings.json may contain comments and trailing commas (JSONC)."""
    s = open(path, encoding="utf-8").read()
    out, i, n, in_str = [], 0, len(s), False
    while i < n:
        c = s[i]
        if in_str:
            out.append(c)
            if c == "\\" and i + 1 < n:
                out.append(s[i + 1]); i += 2; continue
            if c == '"': in_str = False
            i += 1; continue
        if c == '"':
            in_str = True; out.append(c); i += 1; continue
        if s.startswith("//", i):
            j = s.find("\n", i); i = n if j < 0 else j; continue
        if s.startswith("/*", i):
            j = s.find("*/", i + 2); i = n if j < 0 else j + 2; continue
        out.append(c); i += 1
    return json.loads(re.sub(r",(\s*[}\]])", r"\1", "".join(out)))

# ---------------------------------------------------------------- processes
PS = []  # (pid, ppid, user, args)
for line in run(["ps", "-eo", "pid=,ppid=,user=,args="]).splitlines():
    parts = line.strip().split(None, 3)
    if len(parts) >= 4 and parts[0].isdigit() and parts[1].isdigit():
        PS.append((int(parts[0]), int(parts[1]), parts[2], parts[3]))
BY_PID = {p[0]: p for p in PS}

def argv_of(pid, fallback):
    raw = safe(lambda: open(f"/proc/{pid}/cmdline", "rb").read())
    if raw:
        return [a.decode("utf-8", "replace") for a in raw.split(b"\0") if a]
    return fallback.split()

def cwd_of(pid):
    c = safe(os.readlink, f"/proc/{pid}/cwd")
    if c: return c
    out = run(["lsof", "-a", "-p", str(pid), "-d", "cwd", "-Fn"])
    for l in out.splitlines():
        if l.startswith("n"): return l[1:]
    return "?"

def env_of(pid, keys):
    raw = safe(lambda: open(f"/proc/{pid}/environ", "rb").read())
    if not raw: return {}
    res = {}
    for item in raw.split(b"\0"):
        k, _, v = item.partition(b"=")
        k = k.decode("utf-8", "replace")
        if k in keys: res[k] = v.decode("utf-8", "replace")  # only the listed variables
    return res

def is_claude(argv):
    if not argv: return False
    b0 = os.path.basename(argv[0])
    if b0 == "claude": return True
    if b0 in ("node", "nodejs") and len(argv) > 1:
        return os.path.basename(argv[1]) == "claude" or "@anthropic-ai/claude-code" in argv[1]
    return False

def session_of(argv):
    for i, a in enumerate(argv):
        for f in ("--resume", "--session-id", "-r"):
            if a == f and i + 1 < len(argv) and UUID.match(argv[i + 1]): return argv[i + 1]
            if a.startswith(f + "=") and UUID.match(a[len(f) + 1:]): return a[len(f) + 1:]
    return None

def launch_kind(argv):
    """How was this claude started? (the extension can only map a UUID to a session)"""
    sid = session_of(argv)
    if sid: return f"{sid[:8]} (azonosítóval)"
    for i, a in enumerate(argv):
        if a in ("--resume", "-r") and i + 1 < len(argv) and not argv[i + 1].startswith("-"):
            return f"NÉV SZERINT resume: {argv[i + 1]!r} (azonosító nincs az argumentumokban)"
        if a in ("--continue", "-c"):
            return "--continue (legutóbbi munkamenet; azonosító nincs az argumentumokban)"
    for i, a in enumerate(argv):
        if a == "--name" and i + 1 < len(argv):
            return f"új munkamenet --name {argv[i + 1]!r} (azonosító nincs az argumentumokban)"
    return "sima `claude` (azonosító nincs az argumentumokban)"

def sanitize(argv):
    out = []
    for a in argv[1:]:
        if a in ("-p", "--print", "--append-system-prompt", "--system-prompt"):
            out.append(a + " …"); break
        out.append(a if len(a) <= 60 else a[:57] + "…")
    return " ".join(out)

def chain(pid, depth=4):
    names, p = [], BY_PID.get(pid)
    while p and depth > 0:
        p = BY_PID.get(p[1]); depth -= 1
        if p: names.append(f"{os.path.basename(p[3].split()[0])}({p[0]})")
    return " ← ".join(names)

# ---------------------------------------------------------------- 1. system
head("1. Rendszer")
print("OS:", platform.platform())
print("WSL:", "igen" if "microsoft" in (safe(lambda: open("/proc/version").read(), default="") or "").lower() else "nem")
print("felhasználó:", safe(getpass.getuser, default="?"), "| HOME:", HOME)
print("CLAUDE_CONFIG_DIR (ebben a shellben):", os.environ.get("CLAUDE_CONFIG_DIR", "<nincs beállítva>"))
print("claude --version:", (run(["claude", "--version"]).strip() or "nem elérhető ebben a shellben"))
print("munkaterület (WS):", WS, "" if os.path.isdir(WS) else "  <-- NEM LÉTEZIK")

# ---------------------------------------------------------------- 2. VS Code servers
head("2. VS Code / code-server folyamatok és mappáik")
user_data = {os.path.join(HOME, p) for p in (".config/Code", "Library/Application Support/Code",
                                              ".vscode-server/data", ".local/share/code-server")}
ext_dirs = {os.path.join(HOME, p) for p in (".vscode/extensions", ".vscode-server/extensions",
                                             ".local/share/code-server/extensions")}
log_dirs = set()
seen_server = False
for pid, ppid, user, args in PS:
    if not re.search(r"code-server|vscode-server|/Code(\.app)?/|/code\b", args): continue
    if "--user-data-dir" not in args and "--logsPath" not in args and "--type=extensionHost" not in args: continue
    for flag, bucket in (("--user-data-dir", user_data), ("--extensions-dir", ext_dirs), ("--logsPath", log_dirs)):
        m = re.search(flag + r"[ =](\S+)", args)
        if m: bucket.add(m.group(1))
    if "--type=" not in args and not seen_server:
        print(f"pid={pid} {args[:160]}")
        seen_server = True
for d in list(user_data): log_dirs.add(os.path.join(d, "logs"))
print("user-data mappák (létező):", [d for d in sorted(user_data) if os.path.isdir(d)] or "nincs")
for pid, ppid, user, args in PS:
    if "--type=extensionHost" in args:
        e = env_of(pid, {"CLAUDE_CONFIG_DIR", "HOME"})
        print(f"extension host pid={pid}: HOME={e.get('HOME', '?')} CLAUDE_CONFIG_DIR={e.get('CLAUDE_CONFIG_DIR', '<nincs>')}")

# ---------------------------------------------------------------- 3. extension
head("3. Telepített Terminal Session Recall verziók")
found = []
for d in sorted(ext_dirs):
    found += glob.glob(os.path.join(d, "*terminal-session-recall*"))
print("\n".join(sorted(found)) or "nem található")

# ---------------------------------------------------------------- 4. claude processes
head("4. Futó claude folyamatok")
claude_procs = []
for pid, ppid, user, args in PS:
    if pid == MYPID: continue
    argv = argv_of(pid, args)
    if not is_claude(argv): continue
    cwd = cwd_of(pid)
    env = env_of(pid, {"CLAUDE_CONFIG_DIR"})
    sid = session_of(argv)
    claude_procs.append((pid, cwd, env.get("CLAUDE_CONFIG_DIR"), sid))
    print(f"pid={pid} user={user} cwd={cwd}")
    print(f"   indítás: {launch_kind(argv)}")
    print(f"   CLAUDE_CONFIG_DIR={env.get('CLAUDE_CONFIG_DIR', '<nincs beállítva>')}")
    print(f"   szülők: {chain(pid)}")
    print(f"   args: {sanitize(argv)}")
if not claude_procs: print("nincs futó claude folyamat")
print("Megjegyzés: a bővítmény adopt funkciója csak az argumentumokban lévő AZONOSÍTÓT ismeri fel; név szerinti")
print("resume / --continue / --name esetén a mappa legutóbb módosult munkamenet-fájlját veszi (több claude egy")
print("mappában → rossz azonosító lehet).")
by_cwd = {}
for p in claude_procs: by_cwd.setdefault(p[1], []).append(p)
for cwd, ps_ in by_cwd.items():
    if len(ps_) > 1:
        print(f"FIGYELEM: {len(ps_)} claude fut ugyanabban a mappában: {cwd} "
              f"(ebből {sum(1 for p in ps_ if not p[3])} azonosító nélkül)")

# ---------------------------------------------------------------- 5. claude config dirs
head("5. Claude konfigurációs mappák és munkamenet-fájlok")
cfg_dirs = {os.path.join(HOME, ".claude")}
if os.environ.get("CLAUDE_CONFIG_DIR"): cfg_dirs.add(os.environ["CLAUDE_CONFIG_DIR"])
for p in claude_procs:
    if p[2]: cfg_dirs.add(p[2])
configured = []
for d in sorted(user_data):
    try:
        v = jsonc_load(os.path.join(d, "User", "settings.json")).get("claudeResurrect.claudeConfigDirs", [])
        configured += [os.path.expanduser(x) for x in v if isinstance(x, str)]
    except Exception:
        pass
print("claudeResurrect.claudeConfigDirs (központi beállítás):", configured or "nincs megadva (a bővítmény csak $CLAUDE_CONFIG_DIR / ~/.claude mappát olvassa)")
cfg_dirs.update(configured)
for d in sorted(cfg_dirs):
    hist = os.path.join(d, "history.jsonl")
    if not os.path.isdir(d):
        print(f"-- {d}: nem létezik"); continue
    n = safe(lambda: sum(1 for _ in open(hist, encoding="utf-8", errors="replace")), default=0)
    print(f"-- {d}: history.jsonl {n} sor" + (f", utolsó módosítás {ts(os.path.getmtime(hist))}" if os.path.exists(hist) else " (nincs)"))
    proj = os.path.join(d, "projects")
    if os.path.islink(proj):
        print(f"   projects → symlink: {os.path.realpath(proj)} (közös munkamenetfájlok)")
    for cwd in sorted(by_cwd):
        if cwd == "?": continue
        pdir = os.path.join(d, "projects", re.sub(r"[^a-zA-Z0-9]", "-", cwd))
        files = sorted(glob.glob(os.path.join(pdir, "*.jsonl")), key=lambda f: safe(os.path.getmtime, f, default=0), reverse=True)
        if not files:
            print(f"   {cwd}: nincs munkamenet-fájl ebben a konfigurációban"); continue
        print(f"   {cwd}: {len(files)} munkamenet-fájl, a legfrissebbek:")
        for f in files[:5]:
            sid = os.path.basename(f)[:-6]
            running = [str(p[0]) for p in by_cwd[cwd] if p[3] == sid]
            print(f"      {sid[:8]}  {ts(os.path.getmtime(f))}  {os.path.getsize(f):>9} B"
                  + (f"  ← fut (pid {', '.join(running)})" if running else ""))

# ---------------------------------------------------------------- 6. settings / presets
head("6. Beállítások és presetek")
def show_settings(path, required=False):
    if not os.path.exists(path):
        if required: print(f"-- {path}: nincs ilyen fájl (a munkaterületen nincs preset/beállítás)")
        return
    try:
        s = jsonc_load(path)
    except Exception as e:
        print(f"-- {path}: NEM OLVASHATÓ ({e})"); return
    keys = {k: v for k, v in s.items() if k.startswith("claudeResurrect.")}
    print(f"-- {path} (módosítva: {ts(os.path.getmtime(path))})")
    for k, v in keys.items():
        if k == "claudeResurrect.sessionPresets": continue
        print(f"   {k} = {json.dumps(v)[:120]}")
    for p in keys.get("claudeResurrect.sessionPresets", []) or []:
        print(f"   preset {str(p.get('label'))!r:32} id={str(p.get('sessionId', '-'))[:8]:8}  cwd={p.get('cwd')}"
              f"  autoLaunch={bool(p.get('autoLaunch'))}")
    if not keys: print("   (nincs claudeResurrect beállítás)")
show_settings(os.path.join(WS, ".vscode", "settings.json"), required=True)
for f in sorted(glob.glob(os.path.join(WS, "*.code-workspace"))):
    try:
        s = jsonc_load(f)
        print(f"-- {f}: mappák = {[x.get('path') for x in s.get('folders', [])]}")
        tmp = s.get("settings", {})
        for p in tmp.get("claudeResurrect.sessionPresets", []) or []:
            print(f"   preset {str(p.get('label'))!r:32} id={str(p.get('sessionId', '-'))[:8]}  cwd={p.get('cwd')}")
    except Exception as e:
        print(f"-- {f}: NEM OLVASHATÓ ({e})")
for d in sorted(user_data):
    show_settings(os.path.join(d, "User", "settings.json"))

# ---------------------------------------------------------------- 7. extension store (globalState)
head("7. A bővítmény nyilvántartása (globalState)")
dbs = [p for d in sorted(user_data) for p in [os.path.join(d, "User", "globalStorage", "state.vscdb")] if os.path.exists(p)]
if not dbs:
    print("Nem található state.vscdb. code-server esetén a bővítmény nyilvántartása a BÖNGÉSZŐBEN van,")
    print("a szerverről nem olvasható (más böngésző/profil = külön nyilvántartás). Lásd a naplót (8. pont).")
for db in dbs:
    tmp = tempfile.mkdtemp()
    try:
        copy = os.path.join(tmp, "state.vscdb")
        shutil.copy(db, copy)
        for ext in ("-wal", "-shm"):
            if os.path.exists(db + ext): shutil.copy(db + ext, copy + ext)
        rows = sqlite3.connect(copy).execute(
            "SELECT key, value FROM ItemTable WHERE key LIKE '%terminal-session-recall%'").fetchall()
        print(f"-- {db}: {len(rows)} bejegyzés")
        for key, val in rows:
            data = json.loads(val)
            for m in data.get("claudeResurrectMappings", []):
                l = m.get("launch") or {}
                print(f"   {m.get('status', '?'):9} {str(m.get('terminalName'))!r:32} id={str(m.get('sessionId', ''))[:8]}"
                      f" pid={m.get('pid')} dir={m.get('projectPath')} adopted={bool(l.get('adopted'))}")
            print("   Live sorrend:", data.get("claudeResurrectLiveOrder"))
    except Exception as e:
        print(f"-- {db}: nem olvasható ({e})")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

# ---------------------------------------------------------------- 8. log
head("8. TS Recall napló (legfrissebb)")
logs = []
for d in sorted(log_dirs):
    base = d if os.path.basename(d) == "logs" else os.path.dirname(d)
    logs += glob.glob(os.path.join(base, "**", "TS Recall.log"), recursive=True)
logs = sorted(set(logs), key=lambda f: safe(os.path.getmtime, f, default=0), reverse=True)
if not logs: print("nem található napló (a bővítmény még nem futott, vagy más a naplómappa)")
for f in logs[:2]:
    print(f"-- {f} (módosítva: {ts(os.path.getmtime(f))})")
    lines = [l.rstrip() for l in open(f, encoding="utf-8", errors="replace")]
    keep = [l for l in lines if re.search(r"activate|adopt|startup|autoRestore|liveOrder|rename|resumeSession|startNewSession|launchPreset|claude exited|\[(warning|error)\]", l)]
    for l in keep[-60:]: print("   " + l[:220])

print("\nKész. (A diagnosztika semmit nem módosított.)")
PY

echo "Mentve: $OUT"
