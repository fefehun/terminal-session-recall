---
name: vsix-release
description: Saját fork kiadása — minőségkapu → verzió → CHANGELOG → .vsix build → git tag → (opcionálisan) GitHub Release a fefehun/terminal-session-recall forkon. Marketplace-re NEM publikál.
---

# /vsix-release

A fork helyi használatra készül: a kimenet egy `.vsix` fájl, amit VS Code-ba kézzel telepítünk.
Marketplace-publikálás nincs (a publisher `fefehun`, nincs hozzá PAT).

## Lépések (Claude hajtja végre)

### 1. Minőségkapu

```bash
git status            # tiszta munkafa kell
npm ci
npm run typecheck && npm run test && npm run compile
```

Ha bármi elbukik: állj meg, jelezd.

### 2. Verzió

- Ha argumentumban kapsz verziót (pl. `/vsix-release 2.1.0`), azt használd.
- Különben javasolj semver szerint (fix → patch, új funkció → minor) és kérj megerősítést.

### 3. Verzió + CHANGELOG

- `npm version <VERSION> --no-git-tag-version` (package.json + package-lock.json)
- `CHANGELOG.md` tetejére új szakasz az utolsó tag óta készült commitokból (`git log v<előző>..HEAD --oneline`)
- `docs/cli-compatibility.md`: frissítsd a „tesztelt Claude CLI verzió” sort, ha a kiadás előtt más verzióval teszteltünk
- Mutasd meg a felhasználónak, várd meg a jóváhagyást

### 4. Build

```bash
npm run package       # vscode:prepublish → compile, majd vsce package
```

Kimenet: `terminal-session-recall-<VERSION>.vsix` (git-ignored).

### 5. Commit + tag (push csak jóváhagyással)

```bash
git add package.json package-lock.json CHANGELOG.md docs/cli-compatibility.md
git commit -m "chore: release v<VERSION>"
git tag v<VERSION>
```

Kérdezd meg, pusholjon-e: `git push origin <branch> --tags`.

### 6. GitHub Release (opcionális, csak ha kérik)

```bash
gh release create v<VERSION> terminal-session-recall-<VERSION>.vsix \
  -R fefehun/terminal-session-recall --title "v<VERSION>" --notes-file <changelog-részlet>
```

Soha ne az upstream (`orangewk/...`) repóba.

### 7. Telepítés

VS Code: Extensions nézet → `...` → **Install from VSIX...** → a fenti fájl.
(`code --install-extension` Claude Code terminálból néha más profilba telepít — ne erre hagyatkozz.)
Az eredeti `orange-creatives.terminal-session-recall` bővítményt előtte el kell távolítani,
mert ugyanazokat a parancs-azonosítókat regisztrálja.
