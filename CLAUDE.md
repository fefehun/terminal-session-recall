# Terminal Session Recall (fefehun fork) — Claude Code szabályok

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
```

**Minőségkapu** (minden munka végén kötelező): `npm run typecheck && npm run test && npm run compile`

Kiadás: `/vsix-release` skill (`.claude/skills/vsix-release/`).

## Architektúra

| Fájl | Szerep | Vitest |
|------|--------|:-:|
| `extension.ts` | vscode API: parancsok, menü, terminálok, auto-restore, presetek, adopt, rename-szinkron | csak aktiválás (mock) |
| `claude-dir.ts` | **egyetlen** `~/.claude/` hozzáférés (csak olvasás) | ✅ |
| `session-store.ts` | munkamenet-nyilvántartás (globalState, persist callback DI) | ✅ |
| `command-builder.ts` | shell-parancs építés, escape, `shellWrapper` | ✅ (valódi shell-lel is) |
| `process-inspector.ts` | Linux `/proc` bejárás (adopt) | ✅ (fake procfs) |
| `preset-utils.ts` | preset validálás, átnevezés | ✅ |
| `preset-webview.ts` | Manage Presets webview | ❌ (F5) |
| `process-check.ts` | PID + indulási idő alapú élő-ellenőrzés | ✅ |
| `normalize-path.ts` | útvonal-normalizálás, `isSameOrSubPath` | ✅ |

## Kemény szabályok

1. **`~/.claude/` csak a `claude-dir.ts`-ből**, és csak olvasva. Más modul nem nyúlhat hozzá fs-sel.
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
9. **CLI-függés:** ha a CLI formátumára/kapcsolójára építesz, vedd fel a `docs/cli-compatibility.md`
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
