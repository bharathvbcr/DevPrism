# Desktop App Scope

## Repo Map

- Canonical map: `.devcouncil/repo_map.json`
- Ownership boundaries: `docs/DEV_MAP.md`
- Refresh with `dev map` (or `dev map --if-stale`) before broad edits.

## Must Use Map

- Before broad exploration or edits, open `.devcouncil/repo_map.json` (or MCP `devcouncil_repo_map`).
- Before changing a symbol/file, check callers with `dev graph query` / `devcouncil_graph_query`.
- Before risky edits, check blast radius with `dev graph impact` / `devcouncil_impact`.

## Local Testing & Platform Prerequisites

- Full local lint, contract, and frontend gate (from repo root): `bun run ci:local`
- Desktop frontend build and Vitest suite (from repo root):
  - `bun run --filter=@devprism/desktop build` (`tsc -b && vite build`)
  - `bun run --filter=@devprism/desktop test` (`vitest run`)
- Rust unit and integration tests: `cd apps/desktop/src-tauri && cargo test`
- Native platform prerequisites required to compile and run `cargo test` (Tectonic + Tauri):
  - **macOS:** `brew install icu4c harfbuzz pkg-config` (CI uses vcpkg with `TECTONIC_DEP_BACKEND=vcpkg` and `arm64-osx` static ports for `harfbuzz[graphite2]`, `fontconfig`, `freetype`, `icu`).
  - **Linux:** `apt install libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf autoconf autoconf-archive automake libtool pkg-config libgraphite2-dev libicu-dev libfontconfig1-dev libharfbuzz-dev libssl-dev libfreetype-dev libpng-dev zlib1g-dev` with `TECTONIC_DEP_BACKEND=pkg-config` and `CXXFLAGS=-std=c++17`.
  - **Windows:** Visual Studio Build Tools (C++ workload) + vcpkg (`harfbuzz[graphite2]`, `fontconfig`, `freetype`, `icu`) with `TECTONIC_DEP_BACKEND=vcpkg` and `VCPKG_ROOT` set (see `CONTRIBUTING.md`).
