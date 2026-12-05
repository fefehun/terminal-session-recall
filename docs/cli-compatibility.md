# Claude CLI kompatibilitás

A bővítmény a Claude Code CLI nem dokumentált, belső formátumaira épül. Az upstream emiatt
állt le (2026-04). Ez a fájl rögzíti, **melyik CLI-verzióval ellenőriztük**, és **mitől függünk**.

## Tesztelt verzió

| Dátum | CLI verzió | Eredmény | Megjegyzés |
|-------|-----------|----------|------------|
| 2026-12-02 | 2.1.334 | ✅ `npm run check:cli` + contract tesztek | fork v2.0.0 |
| 2026-12-04 | 2.1.336 | ✅ `npm run check:cli` (két konfigurációs mappa, `status` értékkészlet) + contract tesztek | fork v2.6.0; 6d contract teszt |
| 2026-12-03 | 2.1.335 | ✅ `npm run check:cli` (két konfigurációs mappa, nyilvántartással) + contract tesztek | fork v2.5.1; 6b/6c contract teszt |

**Szabály:** CLI-frissítés után futtasd: `npm run check:cli`. Ha zöld, írd be ide az új sort.
Ha piros, ne frissíts tovább, amíg a bővítményt nem igazítottuk.
A CLI auto-update-et érdemes kikapcsolni, és tudatosan frissíteni (pl. `claude update` csak ellenőrzés után).

## Függőségi pontok

| # | Mitől függünk | Hol a kódban | Ha eltörik |
|---|---------------|--------------|------------|
| 1 | `--session-id <uuid>` (új munkamenet saját ID-vel) | `command-builder.ts` | Új munkamenet nem követhető |
| 2 | `--resume <uuid>`, `--continue` | `command-builder.ts` | Visszaállítás nem működik |
| 3 | `~/.claude/history.jsonl` sorai: `display`, `timestamp` (ms), `project`, `sessionId` | `claude-dir.ts` `readHistoryEntries` / `discoverSessions` | Menü „Resumable” lista üres |
| 4 | Projektmappa slug: `path.replace(/[^a-zA-Z0-9]/g, "-")` | `claude-dir.ts` `findProjectDir` | Fájlméret 0 → „no conversation data” |
| 5 | Session JSONL: `type:"user"` + `message.content` (string vagy `[{type:"text"}]`) | `parseSessionDisplayInfo` | Első prompt nem jelenik meg |
| 6 | Session JSONL: `type:"custom-title"` + `customTitle` (`/title`) | `parseSessionDisplayInfo` | Egyedi cím nem jelenik meg |
| 6b | Session JSONL: `agent-name` + `agentName` (`--name`), `ai-title` + `aiTitle`; a nevek a fájlban ismétlődnek (a végéről olvassuk) | `scanTailForTitles`, `findSessionsByName` | Név szerinti adopt nem találja a munkamenetet → választólista |
| 6c | Folyamat-nyilvántartás `<config>/sessions/<pid>.json`: `pid`, `sessionId`, `cwd`, `name`, `procStart` (= `/proc/<pid>/stat` 22. mező) | `readSessionRegistry`, `identifyRunningSessions` | `--continue` / sima `claude` nem azonosítható (marad a parancssor alapú felismerés) |
| 6d | Nyilvántartás `status` ∈ `busy` / `waiting` / `idle` / `shell` (a CLI beolvasója csak ezt a négyet fogadja el), `waitingFor` (`waiting` oka), `statusUpdatedAt` (ms) | `parseSessionRegistryRecord`, `session-activity.ts`, `watchSessionRegistry` | Az oldalsáv nem mutatja, melyik dolgozik / melyik vár (ismeretlen érték → nincs jelölés) |
| 7 | Session JSONL: felső szintű `permissionMode` (`bypassPermissions`) | `parseLaunchHints` (adopt) | Adopt nem viszi át a `--dangerously-skip-permissions`-t |
| 8 | Resume párbeszéd szövege: `Resume from summary` (CLI ≥ 2.1.90) | `extension.ts` `RESUME_DIALOG_PATTERN` | Nagy munkamenet resume-nál a dialógus kézi választást vár |
| 9 | A CLI folyamat neve `claude` (natív) vagy `node …/@anthropic-ai/claude-code/…` | `process-inspector.ts` `isClaudeArgv` | Adopt procfs-detektálás nem talál semmit (van fallback) |
| 10 | `CLAUDE_CONFIG_DIR` környezeti változó: a megadott mappát használja (beállítás, `.claude.json`, előzmények); nélküle `~/.claude` + `~/.claude.json` (ellenőrizve 2.1.336, élő folyamatok `environ`-ja) | `config-dir-choice.ts`, `buildLaunchCommand`, `learnConfigDirs` | Rossz előfizetéssel indul / a megjegyzett mappa téves |

## Több konfigurációs mappa (2.3.0)

`claudeResurrect.claudeConfigDirs`: több Claude konfigurációs mappa (pl. előfizetésenként). Függőség: minden
mappában `history.jsonl` és `projects/<slug>/<id>.jsonl` a fenti formátumban; közös `projects` symlinkkel
megengedett. Ellenőrzés: `npm run check:cli -- --config-dir <A> --config-dir <B>`.

## Ismert korlátok / megfigyelések (2.1.334)

- A modell **nincs** felső szinten rögzítve a session fájlban (csak `requestedModel` az assistant
  bejegyzésekben), ezért adoptnál nem következtetünk `--model`-re. Állítsd `claudeArgs`-ban vagy a presetben.
- `ai-title` (automatikus cím) és `agent-name` (`--name`): 2.1.2 óta használjuk; megjelenítési név sorrend
  `customTitle > agentName > aiTitle > első prompt`. A név szerinti resume (`--resume <név>`) ezek alapján
  oldódik fel munkamenet-azonosítóra.

## Contract tesztek

`src/cli-contract.test.ts` + `src/__fixtures__/cli-<verzió>/` — szanitizált, valós szerkezetű minták.
Lefedett pontok: 1–2 (kapcsolók), 3 (history), 4 (slug), 5–6b (első prompt, címek, nevek; átnevezés után a legutolsó
név — `session-renamed.jsonl`), 6c (nyilvántartás + `proc-stat.txt`), 6d (`registry-cli-2.1.336/`: mind a négy `status`, `waitingFor`), 7 (`permissionMode`). A 8. pontot csak a hamis CLI
tesztje fedi (`test/unit/launch.e2e.test.ts`, a valódi szöveget nem rögzíti), a 9.-et unit teszt (`isClaudeArgv`). A heti CI (`cli-watch.yml`) csak a kapcsolókat nézi a
legújabb CLI-n; a formátumokat a kézi `npm run check:cli` ellenőrzi valódi adaton.
Formátumváltozásnál új fixture-mappát adj hozzá (a régit hagyd meg, ha mindkettőt támogatni akarjuk).
