# Terminal Session Recall (fefehun) — Claude Code szabályok

## Projekt

VS Code bővítmény, amely a Claude Code CLI munkameneteit követi és VS Code újraindítás után visszaállítja.
Az upstream (`orangewk/terminal-session-recall`) 2026-04 óta szünetel; ez a fork saját használatra,
saját igények szerint fejlődik. **Marketplace-re nem publikálunk**, helyi `.vsix` a kimenet.

- `origin` = `fefehun/terminal-session-recall` (ide dolgozunk)
- `upstream` = `orangewk/terminal-session-recall` (csak olvasásra; oda nem pusholunk, nem nyitunk PR-t)

## Parancsok

```bash
npm run typecheck   # tsc
npm run test        # vitest
npm run compile     # esbuild → out/
npm run watch       # fejlesztés közben
npm run package     # .vsix (vscode:prepublish lefordítja előtte)
npm run check:cli   # a telepített Claude CLI kompatibilitásának ellenőrzése (csak olvas)
npm run diagnose -- <munkaterület>   # hibakereséshez: futó claude-ok, konfigurációs mappák, presetek, napló (csak olvas)
```

**Minőségkapu** (minden munka végén kötelező): `npm run typecheck && npm run test && npm run compile`

Integrációs tesztek (valódi VS Code Dockerben, ~3 perc): `npm run test:integration`
— viselkedést érintő változásnál (indítás, visszaállítás, presetek, adopt, terminál-életciklus) futtasd.

## Tesztelési szabályok (izoláció)

- **Teszt soha nem érheti el a valódi `~/.claude`-ot, a futó VS Code-ot vagy a valódi `claude`-ot.**
  A `test/setup.ts` minden futáshoz ideiglenes `HOME`/`USERPROFILE`/`CLAUDE_CONFIG_DIR`-t állít, és leáll,
  ha a valódi home látszik.
- Fájlrendszeres teszt: `test/helpers/claude-home.ts` (`makeClaudeHome`, `addHistory`, `addSession`) — valódi
  fájlok ideiglenes mappában, fs-mock helyett.
- CLI helyett: `test/fake-bin/claude` (argv/cwd naplózás, resume-dialógus, `--fake-exit`), `test/fake-su/su`.
  Segédek: `test/helpers/fake-claude.ts`.
- Valódi folyamatot indító teszt saját process groupot indít, és `afterEach`-ben SIGKILL-lel takarít.
- Integráció: `test/integration/` — két VS Code-indítás (újraindítás szimulálása); a `globalState`
  tesztmódban memóriában él, ezért a `TSR_TEST_STATE_FILE` kapcsoló fájlba menti (csak tesztben aktív).
- A valódi gépen csak a `npm run check:cli` olvas (`~/.claude`, csak szerkezetet ír ki).

Kiadás: `/vsix-release` skill (`.claude/skills/vsix-release/`) — verziócímke (`vX.Y.Z`) kötelező.

Tervezés: minden nagyobb fejlesztés terve és naplója a `docs/planning/ÉÉÉÉ-HH-NN-<téma>.md` fájlba kerül
(nem ideiglenes helyre). Aktuális: [`docs/planning/2026-12-02-fork-v2.md`](docs/planning/2026-12-02-fork-v2.md).

## Architektúra

| Fájl | Szerep | Vitest |
|------|--------|:-:|
| `extension.ts` | vscode API: parancsok, menü, terminálok, auto-restore, presetek, adopt, rename-szinkron | integrációs (Docker) |
| `claude-dir.ts` | **egyetlen** `~/.claude/` hozzáférés (csak olvasás) | ✅ |
| `session-store.ts` | munkamenet-nyilvántartás (globalState, persist callback DI) | ✅ |
| `command-builder.ts` | shell-parancs építés, escape, `shellWrapper` | ✅ (valódi shell-lel is) |
| `process-inspector.ts` | Linux `/proc` bejárás (adopt) | ✅ (fake procfs) |
| `preset-utils.ts` | preset validálás, átnevezés | ✅ |
| `preset-webview.ts` | Manage Presets webview | szkript-szintaxis ✅, működés: F5 / kézi (template literálban ne használj backslash-t) |
| `session-tree-model.ts` | oldalsávos nézet adatmodellje (csoportok, jelölések) — tiszta | ✅ |
| `session-tree.ts` | oldalsávos nézet TreeDataProvider (vscode) | integrációs |
| `format.ts` | kor / méret feliratok | ✅ |
| `adopt-plan.ts` | adopt: melyik munkamenet fut a terminálban (név/ID/kérdés/foglalt) — tiszta | ✅ |
| `restore-plan.ts` | indításkori döntés: bind (azonos shell-PID) / skip / restore — tiszta | ✅ |
| `session-order.ts` | Live sorrend: megnyitási sorrend / kézi (drag & drop), restore sorrend — tiszta | ✅ |
| `session-activity.ts` | futó munkamenet állapota (dolgozik / vár rád) a nyilvántartás `status` mezőjéből — tiszta | ✅ |
| `config-dir-choice.ts` | indítási konfigurációs mappa (előfizetés): fix > utolsó > alapértelmezett, `CLAUDE_CONFIG_DIR` csak nem alapértelmezettnél — tiszta | ✅ |
| `env-vars.ts` | indítási env változók: ellenőrzés, `NÉV=érték` szöveg, globális + preset összefésülés — tiszta | ✅ |
| `process-check.ts` | PID + indulási idő alapú élő-ellenőrzés | ✅ |
| `normalize-path.ts` | útvonal-normalizálás, `isSameOrSubPath` | ✅ |

## Kemény szabályok

1. **`~/.claude/` csak a `claude-dir.ts`-ből**, és csak olvasva. Más modul nem nyúlhat hozzá fs-sel.
   Több konfigurációs mappa lehet (`claudeResurrect.claudeConfigDirs` → `setClaudeConfigDirs` / `getClaudeDirs`):
   új olvasó függvény mindig az összes mappán dolgozzon (`findProjectDirs`, `sessionFilePath`).
2. **Shell-parancs csak a `command-builder.ts`-en át.** Minden felhasználói/beállításból jövő érték
   `shellEscape()`-elve kerül a parancsba; sablon-helyettesítés egy menetben (`wrapCommand`).
3. **Workspace Trust:** parancsot befolyásoló új beállítást fel kell venni a `package.json`
   `capabilities.untrustedWorkspaces.restrictedConfigurations` listájába. Automatikus indítás csak
   `vscode.workspace.isTrusted` esetén.
4. **Útvonal-egyezés:** soha ne nyers `startsWith` — `isSameOrSubPath()` (a `/app` ne egyezzen a `/app-x`-szel).
5. **Webview-ból jövő üzenet nem megbízható:** alak-ellenőrzés (`parseMessage`) + `sanitizePresets`.
6. **Session ID** mindig `isValidSessionId()`-dal ellenőrizve, mielőtt parancsba vagy útvonalba kerül.
7. **Naplózás** a `log` (LogOutputChannel, „TS Recall”) csatornára; `console.log` nem.
8. **Terminálba indítás:** resume/continue → `executeClaudeCommand` (resume-dialógus kezelés);
   új munkamenet → `sendText(buildLaunchCommand(...))`. Ne építs parancsot kézzel.
9. **Terminálsorrend:** a VS Code nem ad API-t a fülsorrendhez; a `window.terminals` csak megnyitási
   sorrend (kísérlet: `npm run experiment:terminal-order`). Ne építs arra, hogy a panel átrendezése látszik.
9b. **Terminál-megőrzés:** a bővítmény termináljai megőrzöttek — `isTransient` tilos (Reload Window után elveszne a
    fül, a claude láthatatlanul futna tovább; XIII). Teljes újraindítás utáni felélesztett terminál: `findRevivedTerminal`.
    Futó munkamenet elleni védelem a `resumeSession`-ben van — új indítási útvonal is azon menjen át.
10. **Munkamenetfájlok olvasása:** soha ne olvasd be egészben (1 GB+ is előfordul) — `claude-dir.ts` darabolt
    olvasói (eleje: első prompt, vége: címek). Adopt: soha ne „legutóbb módosult fájl” alapján válassz.
10b. **Konfigurációs mappa indításkor (XVII):** minden indítás a `chooseConfigDir`-en megy át (új indítási útvonal is);
    az alapértelmezett mappa **soha** nem kap `CLAUDE_CONFIG_DIR`-t (más `.claude.json` → más bejelentkezés).
    Env változók (XX): globális `claudeResurrect.env` + preset `env` → `buildLaunchCommand` fésüli össze (`env-vars.ts`);
    a `CLAUDE_CONFIG_DIR` ott tiltott, csak a Config dir választás állíthatja.
11. **CLI-függés:** ha a CLI formátumára/kapcsolójára építesz, vedd fel a `docs/cli-compatibility.md`
   táblázatába és írj hozzá contract tesztet (`src/cli-contract.test.ts`, `src/__fixtures__/cli-<ver>/`).

## Munkamódszer

- Írás előtt olvasd el az érintett modult és a meglévő segédfüggvényeket — ne implementálj újra.
- Kis, fókuszált commitok; ág: `feature/<név>` vagy `fix/<név>` → `main`.
- Commit előtt: `git status` (minden új fájl benne van?), minőségkapu.
- Push / PR / release csak a felhasználó kérésére.

## Kódstílus

- TypeScript strict, `any` tilos (`unknown` + szűkítés)
- Immutábilis műveletek (spread, új objektum)
- Dokumentáció és commit üzenetek: kód/commit angolul, projekt-dokumentáció magyarul
