# Releasing Zaino AI APP

The installers published on `/download` are built by
`.github/workflows/desktop-release.yml` in the gateway repository. This file
covers what that workflow needs and what has actually been proven.

## What can be built, and where

| Target | Format | Runner | Status |
|---|---|---|---|
| macOS arm64 | `.dmg` | `macos-15` | **built in Actions** (run 46256886154) |
| macOS x64 | `.dmg` | `macos-15` + `x86_64-apple-darwin` | **built in Actions** |
| Windows x64 | `.exe` (NSIS) | `windows-latest` | **built in Actions** |
| Linux x64 | `.deb`, `.rpm` | `ubuntu-22.04` | **built in Actions** |
| Windows arm64 | `.exe` (NSIS) | `windows-latest` + `aarch64-pc-windows-msvc` | opt-in, unproven |
| Linux arm64 | `.deb`, `.rpm` | `ubuntu-24.04-arm` | opt-in, unproven |

All four mandatory targets produce unsigned artifacts. Signing is not
configured, and has not been attempted end to end.

### What the first complete run produced

| Artifact | Size |
|---|---|
| `zaino-desktop-mac-arm64.dmg` | 161 MB |
| `zaino-desktop-mac-x64.dmg` | 163 MB |
| `zaino-desktop-win-x64.exe` | 126 MB |
| `zaino-desktop-linux-amd64.deb` | 181 MB |
| `zaino-desktop-linux-x86_64.rpm` | 181 MB |

### Failures this pipeline hit, and why (all fixed)

1. **Zero jobs.** `matrix` is not an available context in a job-level `if`;
   GitHub rejects the whole workflow. Optional targets moved to their own
   workflow.
2. **`label` undefined.** The job name referenced `matrix.label` while no entry
   defined it.
3. **`macos-14` unsupported** on this account — it resolved to
   `macos-14-arm64-us-default is not supported`. Probed `macos-15` and
   `macos-latest`, both run.
4. **`libappindicator3-dev` conflict** — it pins `libappindicator3-1`, which
   clashes with the ayatana variant already on the image. Tauri only needs
   `libayatana-appindicator3-dev`.
5. **SDK order.** `@cline/core` imports `@cline/agents` through its dist, so
   core must build after agents.
6. **Empty signing variables.** A *defined* `APPLE_CERTIFICATE` makes Tauri
   attempt `security import -f pkcs12` and fail codesign. The unsigned path
   passes nothing and unsets them in the shell.
7. **Nested bundle dirs.** Tauri writes `bundle/deb/…`, `bundle/rpm/…`,
   `bundle/dmg/…`; listing the root found nothing.
8. **Cross-arch bundle path.** A `--target` build writes to
   `target/<triple>/release/bundle`, not `target/release/bundle`.
9. **Private repo = no runners.** A private repository in this account has no
   GitHub-hosted runner assigned; every job failed with `runner: null`. The
   repository is public. This is the one to remember before making a new repo.

There is **no cross-build path**. `apps/examples/desktop-app/scripts/package-desktop.ts`
refuses to bundle a platform from another host, because Tauri calls that
platform's own tools (`iconutil`/`hdiutil`, NSIS/WiX, `linuxdeploy`) and the
bundled ~122 MB CLI binary is compiled for the target. A single machine cannot
produce all six.

## What the workflow needs before it can run

1. **The desktop tree must be reachable from CI.** The tree now lives at
   `Louay0007/zaino-app`, so the workflow runs there directly with
   `desktop_source: current` and needs no `DESKTOP_REPO`. If it is ever vendored
   back into another repo, either:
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
