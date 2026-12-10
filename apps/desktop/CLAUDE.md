# Desktop App Scope

## Repo Map

- Canonical map: `.devcouncil/repo_map.json`
- Ownership boundaries: `docs/DEV_MAP.md`
- Refresh with `dev map` (or `dev map --if-stale`) before broad edits.

## Must Use Map

- Before broad exploration or edits, open `.devcouncil/repo_map.json` (or MCP `devcouncil_repo_map`).
- Before changing a symbol/file, check callers with `dev graph query` / `devcouncil_graph_query`.
- Before risky edits, check blast radius with `dev graph impact` / `devcouncil_impact`.

## Local Checks & CI

- Full local frontend & contract check: `bun run ci:local` (runs `lint`, `docs:verify`, `agents:verify:all`, `@devprism/desktop build`, and `@devprism/desktop test`).
- Targeted desktop commands: `bun run --filter=@devprism/desktop build`, `bun run --filter=@devprism/desktop test`, and `cd apps/desktop/src-tauri && cargo test`.
- CI (`.github/workflows/lint.yml`) runs `lint` unconditionally, gates `frontend-test` on `apps/desktop/src/**`, `apps/desktop/public/**`, `apps/desktop/index.html`, `apps/desktop/package.json`, desktop config files, root `package.json`, `bun.lock`, or `.github/workflows/lint.yml`, and gates `rust-test` on `apps/desktop/src-tauri/**` or `.github/workflows/lint.yml`. Pushes to `main` run all suites unconditionally, and `ci-gate` aggregates the required status check.
