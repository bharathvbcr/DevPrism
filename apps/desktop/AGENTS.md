# Desktop App Scope

## Repo Map

- Canonical map: `.devcouncil/repo_map.json`
- Ownership boundaries: `docs/DEV_MAP.md`
- Refresh with `dev map` (or `dev map --if-stale`) before broad edits.

## Must Use Map

- Before broad exploration or edits, open `.devcouncil/repo_map.json` (or MCP `devcouncil_repo_map`).
- Before changing a symbol/file, check callers with `dev graph query` / `devcouncil_graph_query`.
- Before risky edits, check blast radius with `dev graph impact` / `devcouncil_impact`.

## Local CI & Verification

Before opening or updating a pull request, run the exact checks enforced by `.github/workflows/lint.yml`:

- Full JS/TS & contract suite (from repo root): `bun run ci:local`
- Frontend build & Vitest individually: `bun run --filter=@devprism/desktop build` and `bun run --filter=@devprism/desktop test`
- Rust test suite: `cd apps/desktop/src-tauri && cargo test`
