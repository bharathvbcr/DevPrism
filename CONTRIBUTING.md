# Contributing to DevPrism

Contributions are welcome! This guide covers the development environment, workflow, and testing.

## Development Environment

### Prerequisites

- [Node.js](https://nodejs.org/) 22+
- [Bun](https://bun.com/) 1.4+
- [Rust](https://rustup.rs/) (stable)
- Platform-specific native dependencies (required by [Tectonic](https://tectonic-typesetting.github.io/)):
  - **macOS:** `brew install icu4c harfbuzz pkg-config`
  - **Linux:** `apt install libicu-dev libgraphite2-dev libharfbuzz-dev libfreetype-dev libfontconfig-dev libwebkit2gtk-4.1-dev libappindicator3-dev`
  - **Windows:** Visual Studio Build Tools (C++ workload) + vcpkg — see detailed steps below

#### Windows Setup (PowerShell)

```powershell
# 1. Install Visual Studio Build Tools (if not already installed)
winget install Microsoft.VisualStudio.2022.BuildTools --override "--add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"

# 2. Install vcpkg
git clone https://github.com/microsoft/vcpkg.git C:\vcpkg
C:\vcpkg\bootstrap-vcpkg.bat

# 3. Set environment variables (persistent)
[Environment]::SetEnvironmentVariable("VCPKG_ROOT", "C:\vcpkg", "User")
$path = [Environment]::GetEnvironmentVariable("PATH", "User")
[Environment]::SetEnvironmentVariable("PATH", "$path;C:\vcpkg", "User")
[Environment]::SetEnvironmentVariable("TECTONIC_DEP_BACKEND", "vcpkg", "User")

# 4. Restart PowerShell, then install native libraries (~10-20 min)
vcpkg install harfbuzz[graphite2]:x64-windows freetype:x64-windows icu:x64-windows fontconfig:x64-windows
```

### Setup

```bash
git clone https://github.com/bharathvbcr/DevPrism.git
cd DevPrism
bun install
```

### Run

```bash
bun run dev:desktop
```

### Build

```bash
bun run build:desktop
```

## Project Structure

```
DevPrism/
├── apps/
│   └── desktop/               # Tauri desktop app
│       ├── src/               # React frontend (TypeScript)
│       │   ├── components/    # Workspace, career, chat, settings surfaces
│       │   ├── stores/        # Zustand state
│       │   └── lib/           # career/, resume-synthesis/, mcp/, mupdf/, editor/
│       ├── scripts/           # generate-previews, bench-typing
│       └── src-tauri/         # Rust backend
│           ├── src/
│           │   ├── lib.rs            # Tauri bootstrap & command registration
│           │   ├── main.rs           # GUI entrypoint + --mcp / --mcp-http CLI modes
│           │   ├── history.rs        # Git-based version history + auto-compaction
│           │   ├── latex.rs          # Tectonic/TeX Live compilation & SyncTeX
│           │   ├── claude.rs         # Claude CLI integration & sessions
│           │   ├── native_agent/     # In-process Ollama / OpenAI-compat agent loop
│           │   ├── mcp/              # MCP 2.0 server (stdio + HTTP) and tools
│           │   ├── plugins/          # Capability-pack registry (MCP + native agent)
│           │   ├── career_db/        # Career SQLite store (career.db)
│           │   ├── career_match/     # Deterministic JD-matching core
│           │   └── slash_commands.rs # Slash command discovery & CRUD
│           └── Cargo.toml
├── scripts/                   # Build/dev helpers, docs & agent-instruction checks
├── docs/                      # Architecture and feature documentation
├── .github/workflows/         # CI/CD (lint + desktop build/release)
└── biome.json                 # Linter config
```

## Testing

### Frontend (Vitest)

```bash
cd apps/desktop && bun run test

# Watch mode
cd apps/desktop && bun run test:watch
```

### Rust

```bash
cd apps/desktop/src-tauri && cargo test
```

Run `bun run --filter @devprism/desktop test` and `cargo test` for the current counts — both suites grow with every feature, so this guide does not pin numbers that would immediately go stale.

### Documentation & repo checks

- `bun run docs:verify` — re-derives stated doc facts from the code (MCP tool counts, tool identifiers, translation section parity, relative links, mermaid syntax). Run it whenever you touch docs or rename a `resume_*` / `career_*` symbol.
- `bun run agents:verify:all` — checks the AGENTS.md / CLAUDE.md instruction files stay in sync.
- `bun run map:if-stale` — refreshes the repo map (`.devcouncil/repo_map.json`) after large refactors.

### Performance benchmark

```bash
bun run --filter @devprism/desktop bench:typing
```

Simulates a 500-keystroke burst on a ~200 KB manuscript and reports editor → store commit coalescing (`p50`/`p99.9`, commit count vs per-keystroke baseline). Useful after touching the editor, document store, or chat streaming paths.

### What to test

- **Unit tests:** Pure functions, parsers, data transformations
- **Integration tests:** Filesystem/git operations using `tempfile` crate for isolation
- Tests live in `#[cfg(test)] mod tests` blocks within each source file (modules are private)

### Adding Rust integration tests

Use `tempfile::TempDir` for tests that touch the filesystem or git:

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn test_example() {
        let dir = TempDir::new().unwrap();
        // ... test with dir.path() ...
    }

    #[tokio::test]
    async fn test_async_example() {
        // For async Tauri commands that don't need the runtime
    }
}
```

## Code Style

This project uses [Biome](https://biomejs.dev/) for TypeScript/React linting and formatting.

```bash
bun run lint      # check
bun run lint:fix  # auto-fix
```

Rust code is formatted with `rustfmt` and linted with Clippy (`-D warnings`, with `unwrap_used` and `expect_used` denied in production code):

```bash
bun run fmt:rust        # format Rust code
bun run fmt:rust:check  # check Rust formatting without modifying files
bun run lint:rust       # run strict Clippy across all targets
```

### Pre-commit Hook

A [Husky](https://typicode.github.io/husky/) pre-commit hook runs automatically on every commit. Before allowing a commit, it:

1. Rejects staged added, copied, or renamed files that match `.gitignore` (`git check-ignore --no-index`).
2. Scans staged changes for exposed credentials using `gitleaks protect --staged --no-banner` (strict mode — install [gitleaks](https://github.com/gitleaks/gitleaks#installing), e.g. `brew install gitleaks` on macOS).
3. Checks and auto-fixes staged TypeScript/React files via `biome check --staged --write` and formats staged `.rs` files with `rustfmt` (or checks without writing when unstaged changes are present).

The hook is set up automatically when you run `bun install`.

### CI

A GitHub Actions workflow (`.github/workflows/lint.yml`) runs parallel jobs on every pull request and push to `main`:

- **`lint`** — runs `bun run biome ci`, `bun run docs:verify --verbose`, `bun run contrast:verify --verbose`, `bun run agents:verify:all`, `actionlint`, `zizmor`, and an advisory benchmark smoke.
- **`security`** — verifies no tracked files match `.gitignore` (`git ls-files -i -c --exclude-standard`) and scans commits for leaked secrets with `gitleaks`.
- **`frontend-test`** — runs `bun run --filter=@devprism/desktop build` (`tsc -b && vite build`) and `bun run --filter=@devprism/desktop test` (`vitest run`).
- **`rust-lint`** — runs `cargo fmt --check` and `cargo clippy --all-targets -- -D warnings`.
- **`rust-test`** — runs `cargo test` in `apps/desktop/src-tauri`.

A separate dependency audit workflow (`.github/workflows/bun-audit.yml`) runs on lockfile changes, weekly on Mondays, and via manual dispatch:

- **`audit`** — runs `bun audit` for JavaScript dependencies.
- **`rust-audit`** — runs `cargo-audit` (RustSec) against `apps/desktop/src-tauri/Cargo.lock`.

To reproduce CI and security checks locally before opening a PR, run:

```bash
bun run ci:local
bun run check:ignored
bun run audit:secrets
bun run audit:rust        # requires cargo-audit (`cargo install cargo-audit`)
cd apps/desktop/src-tauri && cargo test
```

## Pull Request Process

1. Fork the repository
2. Create a feature branch (`git checkout -b feat/my-feature`)
3. Make your changes
4. Run local CI checks: `bun run ci:local` (lint, contracts, frontend build, and Vitest) and `cd apps/desktop/src-tauri && cargo test` (Rust)
5. Commit — the pre-commit hook will auto-fix lint issues on staged files
6. Push to your fork and open a PR
7. CI will verify `lint`, `frontend-test`, and `rust-test` pass in parallel

### Commit Convention

Use [Conventional Commits](https://www.conventionalcommits.org/):

| Prefix | Usage |
|--------|-------|
| `feat:` | New feature |
| `fix:` | Bug fix |
| `docs:` | Documentation |
| `test:` | Adding or updating tests |
| `refactor:` | Code refactoring |
| `ci:` | CI/CD changes |
| `chore:` | Maintenance tasks |
