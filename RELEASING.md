# Releasing Zaino AI APP

The installers published on `/download` are built by
`.github/workflows/desktop-release.yml` in the gateway repository. This file
covers what that workflow needs and what has actually been proven.

## What can be built, and where

| Target | Format | Runner | Status |
|---|---|---|---|
| macOS arm64 | `.dmg` | `macos-14` | **built and launched locally** |
| macOS x64 | `.dmg` | `macos-14` + `x86_64-apple-darwin` | not yet run in CI |
| Windows x64 | `.exe` (NSIS) | `windows-2022` | not yet run in CI |
| Windows arm64 | `.exe` (NSIS) | `windows-2022` + `aarch64-pc-windows-msvc` | **opt-in**: NSIS hooks and the bundled CLI have only been produced for x64 |
| Linux x64 | `.AppImage`, `.deb`, `.rpm` | `ubuntu-22.04` | not yet run in CI |
| Linux arm64 | `.AppImage`, `.deb`, `.rpm` | `ubuntu-22.04-arm` | not yet run in CI |

There is **no cross-build path**. `apps/examples/desktop-app/scripts/package-desktop.ts`
refuses to bundle a platform from another host, because Tauri calls that
platform's own tools (`iconutil`/`hdiutil`, NSIS/WiX, `linuxdeploy`) and the
bundled ~122 MB CLI binary is compiled for the target. A single machine cannot
produce all six.

## What the workflow needs before it can run

1. **The desktop tree must be reachable from CI.** `desktop/` is gitignored in
   the gateway repository and has no `.git` of its own, so Actions cannot see
   it. Either:
   - set the repository variable `DESKTOP_REPO` (e.g. `Louay0007/zaino-desktop`)
     and push this tree there, plus `DESKTOP_REPO_TOKEN` if it is private; or
   - run the workflow from that repository with `desktop_source: current`.
2. **`DESKTOP_REF`** defaults to the tag or branch that triggered the run. When
   releasing, tag the desktop repository (`desktop-v<version>`) so the exact
   tree is reproducible.
3. **Publishing only** (`publish: true`): `DEPLOY_SSH_KEY`, `DEPLOY_HOST`, and
   optionally `DEPLOY_USER`. Files land in `/opt/gateway/data/downloads/`,
   which `/api/downloads` reads and Caddy serves from `/downloads/*`.

## Signing

- **macOS**: set `APPLE_CERTIFICATE` (base64 `.p12`) + `APPLE_CERTIFICATE_PASSWORD`
  and one notarization set: `APPLE_ID` + `APPLE_PASSWORD` + `APPLE_TEAM_ID`, or
  `APPLE_API_KEY` + `APPLE_API_KEY_ID` + `APPLE_API_ISSUER`. Without them the
  workflow passes `--allow-unsigned-mac` and produces an ad-hoc signed build,
  which macOS shows as "damaged" when downloaded through a browser. That is fine
  for internal testing and **not fine for the public page**.
- **Windows**: `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`. The
  packaging script hard-fails an unsigned Windows installer rather than shipping
  one that SmartScreen will block.

## Artifact names are a contract

`/api/downloads` classifies by extension and reads the architecture from the
file name; `/download` links straight at `/downloads/<name>`. A name that does
not match is not cosmetic — the file vanishes from the page.

The mapping lives in `scripts/normalize-desktop-artifacts.ts` and is covered by
`scripts/normalize-desktop-artifacts.test.ts`, because it is the one step that
can silently publish nothing. Verified end to end on the macOS build:

```
Zaino AI APP_0.0.51_aarch64.dmg -> zaino-desktop-mac-arm64.dmg
```

Expected names:

```
zaino-desktop-mac-arm64.dmg        zaino-desktop-win-x64.exe
zaino-desktop-mac-x64.dmg          zaino-desktop-win-arm64.exe
zaino-desktop-linux-x86_64.AppImage    zaino-desktop-linux-amd64.deb    zaino-desktop-linux-x86_64.rpm
zaino-desktop-linux-arm64.AppImage     zaino-desktop-linux-arm64.deb    zaino-desktop-linux-aarch64.rpm
```

## Building one platform locally

```bash
cd apps/examples/desktop-app
bun run build                                   # webview + sidecar + notices
bun run scripts/package-desktop.ts --platform mac --allow-unsigned-mac
bun run scripts/normalize-desktop-artifacts.ts \
  mac arm64 src-tauri/target/release/bundle "$PWD/dist/publish"
```

`--allow-unsigned-mac` only affects macOS; Windows and Linux always produce the
artifact their platform installs.

## A note on stale bundles

`src-tauri/target/release/bundle/` is not cleaned by the packaging script. A
`Cline.app` from an older build can sit next to `Zaino AI APP.app`. The
normalization step is unaffected (it reads the freshly written bundle
directory), but anything that archives the *whole* `bundle/` tree will pick up
old artifacts.
