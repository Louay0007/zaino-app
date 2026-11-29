# Zaino Desktop — what this tree is and how to update it

This directory is a **pruned copy of [cline/cline](https://github.com/cline/cline)**
(Apache-2.0, Copyright 2026 Cline Bot Inc.), vendored so the Zaino AI desktop
client can be built from it. It is gitignored in the gateway repo and excluded
from `make deploy` — see `.gitignore` and the `desktop/` exclude in the
`deploy` target.

## Provenance

| | |
|---|---|
| Upstream | `https://github.com/cline/cline` |
| Commit | `cbc7d1419a74464c622117a740fdfe87a5e0a7b2` (2026-11-26, "chore(vscode): release v4.1.28") |
| Licence | Apache-2.0 — modification and redistribution permitted; **no trademark rights** |

## What was kept, and why

```
apps/examples/desktop-app   the app: Tauri shell + Bun sidecar + Next.js 16 webview
apps/cli                    compiled into the bundled `cline-cli` binary the sidecar runs on
apps/cline-hub              @cline/cli depends on it
sdk/packages/*              core, shared, ui, llms, agents, sdk — the app imports all six
sdk/scripts                 referenced by the root build scripts
scripts/third-party-notices required by sdk/packages/*/bun.mts at build time
patches/                    bun patchedDependencies referenced from the root package.json
biome.json, vitest.config.ts, bun.lock, package.json
```

Dropped: `apps/vscode`, `apps/examples/*` other than `desktop-app`, `sdk/examples`,
`evals/`, `docs/`, `assets/`, `.github/`. The root `workspaces` array was pruned to
match; nothing else in `package.json` changed.

The desktop app is **not separable from the SDK**: 161 of its 477 source files
import `@cline/core`, `@cline/shared`, `@cline/ui` or `@cline/llms`, and the
sidecar is a client of the Hub daemon that the bundled CLI binary starts. A copy
of `desktop-app/` alone does not build.

## Build

Requires bun 1.4.2 (pinned in `packageManager`), Rust, and the platform's Tauri
prerequisites.

```bash
cd desktop
bun install
bun run build:sdk                                  # @cline/shared must build before @cline/ui
cd apps/examples/desktop-app
bun run build:web                                  # Next.js webview → webview/out
bun run build:runtime                              # 122 MB cline-cli + sidecar into src-tauri/bin/
bun run build:binary                               # Tauri release binary
```

`bun run build:sdk` from a clean tree can fail on `@cline/ui` resolving
`@cline/shared/browser`; build `@cline/shared` first (`bun -F @cline/shared build`).
This is an ordering issue in the upstream script, not a pruning artefact.

`build:runtime` shells out to `cargo metadata` for the third-party notices. Because
this tree sits inside the gateway repo, the host `Cargo.toml` carries
`exclude = ["desktop"]` — without it cargo walks up and refuses to build,
claiming a workspace the Tauri crate is not in.

## Changes already made for Zaino

- **`sdk/packages/llms/src/providers/builtins.ts`** — a `zaino` built-in provider:
  base URL `https://api.zaino.soon.it/v1`, `ZAINO_API_KEY`, default model
  `smart`, and a `buildZainoModels()` factory exposing exactly the four
  customer-facing aliases (`fast`, `smart`, `frontier`, `fable`) with the
  gateway's advertised limits (1,048,576 in / 65,536 out). Aliases only:
  no upstream model id may appear in the picker.
- **`sdk/packages/llms/src/providers/ids.ts`** — `ZAINO = "zaino"` in the id enum,
  which is what the registry-alignment test requires.
- **`sdk/packages/llms/src/providers/builtins.test.ts`** — pins the spec, the alias
  set and the limits.

`bun -F @cline/llms test` → 1,063 passing.

## Still Cline-owned (the rebrand has not been done)

- `src-tauri/tauri*.conf.json`: `productName` "Cline"/"Cline Beta"/"Cline Dev"/
  "Cline Nightly", identifiers `bot.cline.app*`, and an updater `pubkey` +
  endpoints pointing at `cline/cline` GitHub releases. **The app must not ship
  with these** — it would poll Cline's feed and auto-update itself into Cline.
- 87 files under `apps/examples/desktop-app/webview` contain the string "Cline";
  icons live in `src-tauri/icons/` and `src-tauri/app-icon.png`.
- `sidecar/cline-auth.ts` and `sdk/packages/core/src/account/` speak Cline's OAuth
  and account API; PostHog telemetry is wired through
  `sdk/packages/core/src/services/feature-flags/posthog`.

## Updating from upstream

```bash
git clone --depth 50 https://github.com/cline/cline.git /tmp/cline
git -C /tmp/cline log --oneline <commit>..HEAD -- apps/examples/desktop-app sdk/packages
```

Re-apply the sparse checkout into a scratch directory, diff against this tree, and
carry the local changes above forward. There is no merge path — the vendored tree
has no `.git`.
