//! Import a LaTeX or Typst project from a `.zip` archive, loose files, or Git repository.
//!
//! Users can import via the ProjectWizard Import tab or drag-and-drop onto the
//! Project Picker; this module inspects archives without writing to disk,
//! extracts/copies/clones into a fresh project folder under
//! `~/Documents/DevPrism/<name>`, and returns the new path so the frontend can
//! open it like any other project.
//!
//! Robustness notes:
//!   - zip-slip is prevented via `ZipFile::enclosed_name()` (never trusts the
//!     archive's stored path verbatim).
//!   - A single wrapper directory (the common Overleaf / `zip -r foo foo/`
//!     layout) is flattened so files land at the project root, not one level
//!     deep.
//!   - The destination name is made unique (`name`, `name-2`, …) so importing
//!     twice never clobbers an existing project.
//!   - Extraction / cloning is validated to contain at least one `.tex`, `.ltx`,
//!     or `.typ` file; otherwise the half-written folder is removed and an error
//!     is returned.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Refuse pathological archives (zip bombs) before they fill the disk. These
/// ceilings are far above any real LaTeX/Typst project yet small enough to fail fast.
const MAX_ENTRIES: usize = 20_000;
const MAX_TOTAL_BYTES: u64 = 2 * 1024 * 1024 * 1024; // 2 GiB uncompressed
const GIT_CLONE_TIMEOUT_SECS: u64 = 120;

#[derive(Debug, Clone, serde::Serialize)]
pub struct ImportedProject {
    pub path: String,
    pub name: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ZipProjectInspection {
    pub suggested_name: String,
    pub format: String,
    pub entry_file: String,
    pub file_count: usize,
    pub total_bytes: u64,
    pub tex_count: usize,
    pub typst_count: usize,
}

/// Turn an arbitrary string into a safe single-segment folder name.
fn sanitize_project_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| match c {
            // Reject path separators and characters illegal on Windows/macOS.
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0' => '-',
            c if c.is_control() => '-',
            c => c,
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.').trim();
    if trimmed.is_empty() {
        "latex-project".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Pick a not-yet-existing directory: `base/name`, else `base/name-2`, …
fn unique_dir(base: &Path, name: &str) -> PathBuf {
    let first = base.join(name);
    if !first.exists() {
        return first;
    }
    let mut n = 2;
    loop {
        let candidate = base.join(format!("{}-{}", name, n));
        if !candidate.exists() {
            return candidate;
        }
        n += 1;
    }
}

/// If every entry lives under one common top-level directory, return that
/// directory's name so it can be stripped during extraction. Returns `None`
/// when files exist at the archive root (nothing to flatten).
fn single_root_prefix(names: &[String]) -> Option<String> {
    let mut root: Option<String> = None;
    let mut saw_child = false;

    for raw in names {
        let name = raw.trim_start_matches('/');
        if name.is_empty() {
            continue;
        }
        // Ignore common junk that would otherwise defeat flattening.
        let top = name.split('/').next().unwrap_or("");
        if top.is_empty() || top == "__MACOSX" {
            continue;
        }
        match &root {
            None => root = Some(top.to_string()),
            Some(existing) if existing != top => return None,
            _ => {}
        }
        // Does this entry go deeper than the top-level segment itself?
        if name.len() > top.len() {
            saw_child = true;
        }
    }

    match root {
        Some(r) if saw_child => Some(r),
        _ => None,
    }
}

fn is_source_extension(ext: Option<&str>) -> bool {
    matches!(ext, Some("tex" | "ltx" | "typ"))
}

fn is_typst_extension(ext: Option<&str>) -> bool {
    matches!(ext, Some("typ"))
}

fn path_ext_lower(path: &Path) -> Option<String> {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
}

/// Recursively check whether `dir` contains any `.tex`, `.ltx`, or `.typ` file.
fn contains_tex(dir: &Path) -> bool {
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            // Skip `.git` metadata directories when validating cloned repositories.
            if path
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n == ".git")
            {
                continue;
            }
            if contains_tex(&path) {
                return true;
            }
        } else if is_source_extension(path_ext_lower(&path).as_deref()) {
            return true;
        }
    }
    false
}

/// Rank candidate entry files so conventional root-level entry points
/// (`main.typ`, `main.tex`, `document.*`, `paper.*`, `thesis.*`) win over
/// nested subfiles.
fn entry_file_priority(rel_path: &str) -> (u8, usize, String) {
    let normalized = rel_path.replace('\\', "/");
    let depth = normalized.matches('/').count();
    let lower = normalized.to_ascii_lowercase();
    let base = lower.rsplit('/').next().unwrap_or(&lower);
    let rank = if depth == 0 {
        match base {
            "main.typ" | "main.tex" | "main.ltx" => 0,
            "document.typ" | "document.tex" | "paper.typ" | "paper.tex" | "thesis.typ"
            | "thesis.tex" => 1,
            _ => 2,
        }
    } else {
        match base {
            "main.typ" | "main.tex" | "main.ltx" => 3,
            _ => 4,
        }
    };
    (rank, depth, lower)
}

fn inspect_zip_blocking(zip_path: &str) -> Result<ZipProjectInspection, String> {
    let zip = Path::new(zip_path);
    if !zip.is_file() {
        return Err("Selected item is not a file.".to_string());
    }

    let file = fs::File::open(zip).map_err(|e| format!("Failed to open archive: {}", e))?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|e| format!("Not a valid zip archive: {}", e))?;

    if archive.len() > MAX_ENTRIES {
        return Err(format!(
            "Archive has too many entries ({}); refusing to inspect.",
            archive.len()
        ));
    }

    let names: Vec<String> = archive
        .file_names()
        .map(|n| n.map(|n| n.into_owned()))
        .collect::<Result<_, _>>()
        .map_err(|e| format!("Failed to read zip entry name: {}", e))?;
    let strip = single_root_prefix(&names);

    let mut total_bytes: u64 = 0;
    let mut file_count: usize = 0;
    let mut tex_count: usize = 0;
    let mut typst_count: usize = 0;
    let mut source_candidates: Vec<String> = Vec::new();

    for i in 0..archive.len() {
        let entry = archive
            .by_index_raw(i)
            .map_err(|e| format!("Failed to read zip entry: {}", e))?;

        let Some(enclosed) = entry.enclosed_name() else {
            continue;
        };

        if enclosed.components().any(|c| c.as_os_str() == "__MACOSX") {
            continue;
        }

        let relative = match &strip {
            Some(prefix) => match enclosed.strip_prefix(prefix) {
                Ok(stripped) => stripped.to_path_buf(),
                Err(_) => enclosed.clone(),
            },
            None => enclosed.clone(),
        };
        if relative.as_os_str().is_empty() || entry.is_dir() {
            continue;
        }

        total_bytes = total_bytes.saturating_add(entry.size());
        if total_bytes > MAX_TOTAL_BYTES {
            return Err("Archive is too large to import.".to_string());
        }

        file_count += 1;
        let ext = path_ext_lower(&relative);
        if is_typst_extension(ext.as_deref()) {
            typst_count += 1;
            source_candidates.push(relative.to_string_lossy().replace('\\', "/"));
        } else if is_source_extension(ext.as_deref()) {
            tex_count += 1;
            source_candidates.push(relative.to_string_lossy().replace('\\', "/"));
        }
    }

    if source_candidates.is_empty() {
        return Err(
            "The archive does not contain any LaTeX (.tex) or Typst (.typ) files.".to_string(),
        );
    }

    source_candidates.sort_by_key(|p| entry_file_priority(p));
    let entry_file = source_candidates.into_iter().next().ok_or_else(|| {
        "The archive does not contain any LaTeX (.tex) or Typst (.typ) files.".to_string()
    })?;

    let format = if entry_file.to_ascii_lowercase().ends_with(".typ") {
        "typst".to_string()
    } else {
        "latex".to_string()
    };

    let stem = zip
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("latex-project");
    let suggested_name = sanitize_project_name(stem);

    Ok(ZipProjectInspection {
        suggested_name,
        format,
        entry_file,
        file_count,
        total_bytes,
        tex_count,
        typst_count,
    })
}

/// Inspect a `.zip` archive's metadata without writing any files to disk.
#[tauri::command]
pub async fn inspect_zip_project(zip_path: String) -> Result<ZipProjectInspection, String> {
    tokio::task::spawn_blocking(move || inspect_zip_blocking(&zip_path))
        .await
        .map_err(|e| format!("Inspect task failed: {}", e))?
}

fn extract_zip(zip_path: &Path, dest: &Path) -> Result<(), String> {
    let file = fs::File::open(zip_path).map_err(|e| format!("Failed to open archive: {}", e))?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|e| format!("Not a valid zip archive: {}", e))?;

    if archive.len() > MAX_ENTRIES {
        return Err(format!(
            "Archive has too many entries ({}); refusing to extract.",
            archive.len()
        ));
    }

    let names: Vec<String> = archive
        .file_names()
        .map(|n| n.map(|n| n.into_owned()))
        .collect::<Result<_, _>>()
        .map_err(|e| format!("Failed to read zip entry name: {}", e))?;
    let strip = single_root_prefix(&names);

    let mut total_bytes: u64 = 0;
    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("Failed to read zip entry: {}", e))?;

        // `enclosed_name` rejects absolute paths and `..` traversal (zip-slip).
        let Some(enclosed) = entry.enclosed_name() else {
            continue;
        };

        // Skip macOS resource-fork noise.
        if enclosed.components().any(|c| c.as_os_str() == "__MACOSX") {
            continue;
        }

        // Flatten the single wrapper directory if present.
        let relative = match &strip {
            Some(prefix) => match enclosed.strip_prefix(prefix) {
                Ok(stripped) => stripped.to_path_buf(),
                Err(_) => enclosed.clone(),
            },
            None => enclosed.clone(),
        };
        if relative.as_os_str().is_empty() {
            continue;
        }

        let out_path = dest.join(&relative);
        if entry.is_dir() {
            fs::create_dir_all(&out_path)
                .map_err(|e| format!("Failed to create directory: {}", e))?;
        } else {
            total_bytes = total_bytes.saturating_add(entry.size());
            if total_bytes > MAX_TOTAL_BYTES {
                return Err("Archive is too large to import.".to_string());
            }
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("Failed to create directory: {}", e))?;
            }
            let mut out = fs::File::create(&out_path)
                .map_err(|e| format!("Failed to write extracted file: {}", e))?;
            io::copy(&mut entry, &mut out).map_err(|e| format!("Failed to extract file: {}", e))?;
        }
    }

    Ok(())
}

fn import_zip_blocking(
    zip_path: &str,
    project_name: Option<&str>,
) -> Result<ImportedProject, String> {
    let zip = Path::new(zip_path);
    if !zip.is_file() {
        return Err("Dropped item is not a file.".to_string());
    }

    let home =
        dirs::home_dir().ok_or_else(|| "Could not locate the home directory.".to_string())?;
    let base = home.join("Documents").join("DevPrism");
    fs::create_dir_all(&base)
        .map_err(|e| format!("Failed to create the DevPrism projects folder: {}", e))?;

    let raw_name = project_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| zip.file_stem().and_then(|s| s.to_str()))
        .unwrap_or("latex-project");
    let name = sanitize_project_name(raw_name);
    let dest = unique_dir(&base, &name);

    fs::create_dir_all(&dest).map_err(|e| format!("Failed to create the project folder: {}", e))?;

    if let Err(err) = extract_zip(zip, &dest) {
        let _ = fs::remove_dir_all(&dest);
        return Err(err);
    }

    if !contains_tex(&dest) {
        let _ = fs::remove_dir_all(&dest);
        return Err(
            "The archive does not contain any LaTeX (.tex) or Typst (.typ) files.".to_string(),
        );
    }

    let final_name = dest
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&name)
        .to_string();

    Ok(ImportedProject {
        path: dest.to_string_lossy().to_string(),
        name: final_name,
    })
}

/// Extract a `.zip` LaTeX or Typst project into a new folder under
/// `~/Documents/DevPrism` and return the created project path.
#[tauri::command]
pub async fn import_zip_project(
    zip_path: String,
    project_name: Option<String>,
) -> Result<ImportedProject, String> {
    tokio::task::spawn_blocking(move || import_zip_blocking(&zip_path, project_name.as_deref()))
        .await
        .map_err(|e| format!("Import task failed: {}", e))?
}

/// Remaining headroom while copying loose files, so a stray drop of a giant
/// directory can't silently copy gigabytes.
struct CopyBudget {
    entries: usize,
    bytes: u64,
}

fn is_tex_file(path: &Path) -> bool {
    path.is_file() && is_source_extension(path_ext_lower(path).as_deref())
}

/// Copy a dropped file (or recursively a dropped folder, e.g. `figures/`) into
/// the new project, preserving its base name so relative `\input`/`\includegraphics`
/// paths keep working.
fn copy_item(src: &Path, dest_dir: &Path, budget: &mut CopyBudget) -> Result<(), String> {
    let Some(name) = src.file_name() else {
        return Ok(()); // Skip rootless paths like "/".
    };
    let target = dest_dir.join(name);

    if src.is_dir() {
        fs::create_dir_all(&target).map_err(|e| format!("Failed to create directory: {}", e))?;
        let entries = fs::read_dir(src).map_err(|e| format!("Failed to read directory: {}", e))?;
        for entry in entries.flatten() {
            copy_item(&entry.path(), &target, budget)?;
        }
    } else if src.is_file() {
        if budget.entries == 0 {
            return Err("Too many files to import.".to_string());
        }
        budget.entries -= 1;
        let size = src.metadata().map(|m| m.len()).unwrap_or(0);
        if size > budget.bytes {
            return Err("The dropped files are too large to import.".to_string());
        }
        budget.bytes -= size;
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("Failed to create directory: {}", e))?;
        }
        fs::copy(src, &target).map_err(|e| format!("Failed to copy file: {}", e))?;
    }

    Ok(())
}

fn import_loose_blocking(
    paths: &[String],
    project_name: Option<&str>,
) -> Result<ImportedProject, String> {
    let sources: Vec<PathBuf> = paths
        .iter()
        .map(PathBuf::from)
        .filter(|p| p.exists())
        .collect();
    if sources.is_empty() {
        return Err("Nothing to import.".to_string());
    }

    // A project needs at least one LaTeX or Typst file among the dropped items.
    let Some(source_file) = sources.iter().find(|p| is_tex_file(p)) else {
        return Err(
            "Drop at least one LaTeX (.tex) or Typst (.typ) file to create a project.".to_string(),
        );
    };

    let home =
        dirs::home_dir().ok_or_else(|| "Could not locate the home directory.".to_string())?;
    let base = home.join("Documents").join("DevPrism");
    fs::create_dir_all(&base)
        .map_err(|e| format!("Failed to create the DevPrism projects folder: {}", e))?;

    // Name the project after the custom name or source file, unless it's a
    // generic stem that would collide across many projects.
    let default_stem = if is_typst_extension(path_ext_lower(source_file).as_deref()) {
        "typst-project"
    } else {
        "latex-project"
    };
    let name = if let Some(custom) = project_name.map(str::trim).filter(|s| !s.is_empty()) {
        sanitize_project_name(custom)
    } else {
        let raw_stem = source_file
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(default_stem);
        let stem = match raw_stem.to_ascii_lowercase().as_str() {
            "main" | "document" => default_stem,
            _ => raw_stem,
        };
        sanitize_project_name(stem)
    };
    let dest = unique_dir(&base, &name);
    fs::create_dir_all(&dest).map_err(|e| format!("Failed to create the project folder: {}", e))?;

    let mut budget = CopyBudget {
        entries: MAX_ENTRIES,
        bytes: MAX_TOTAL_BYTES,
    };
    for src in &sources {
        if let Err(err) = copy_item(src, &dest, &mut budget) {
            let _ = fs::remove_dir_all(&dest);
            return Err(err);
        }
    }

    if !contains_tex(&dest) {
        let _ = fs::remove_dir_all(&dest);
        return Err(
            "The dropped files do not contain any LaTeX (.tex) or Typst (.typ) files.".to_string(),
        );
    }

    let final_name = dest
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&name)
        .to_string();

    Ok(ImportedProject {
        path: dest.to_string_lossy().to_string(),
        name: final_name,
    })
}

/// Create a new project under `~/Documents/DevPrism` from loose dropped files
/// (a bare `main.tex` or `main.typ`, plus optional `.bib`, images, and figure
/// folders) and return the created project path.
#[tauri::command]
pub async fn import_loose_files(
    paths: Vec<String>,
    project_name: Option<String>,
) -> Result<ImportedProject, String> {
    tokio::task::spawn_blocking(move || import_loose_blocking(&paths, project_name.as_deref()))
        .await
        .map_err(|e| format!("Import task failed: {}", e))?
}

/// Validate a Git repository URL against allowed remote schemes (`https://`,
/// `http://`, `ssh://`, and SCP-style `git@host:path`).
fn validate_git_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Enter a Git repository URL.".to_string());
    }
    if trimmed.starts_with('-') {
        return Err("Invalid Git repository URL.".to_string());
    }
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("Git repository URL must not contain whitespace.".to_string());
    }

    if let Some(rest) = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .or_else(|| trimmed.strip_prefix("ssh://"))
    {
        if rest.is_empty() || rest.starts_with('/') {
            return Err("Git repository URL is missing a host.".to_string());
        }
        return Ok(trimmed.to_string());
    }

    if let Some(rest) = trimmed.strip_prefix("git@") {
        let Some((host, path)) = rest.split_once(':') else {
            return Err("SSH Git URL must use the format git@host:owner/repo.git.".to_string());
        };
        if host.is_empty() || path.is_empty() || host.contains('/') {
            return Err("SSH Git URL must use the format git@host:owner/repo.git.".to_string());
        }
        return Ok(trimmed.to_string());
    }

    Err(
        "Unsupported Git URL scheme. Use https://, http://, ssh://, or git@host:owner/repo.git."
            .to_string(),
    )
}

fn validate_git_branch(raw: Option<&str>) -> Result<Option<String>, String> {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if trimmed.starts_with('-')
        || trimmed.contains("..")
        || trimmed.contains("@{")
        || trimmed.contains('\\')
        || trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err("Branch name contains unsupported characters.".to_string());
    }
    Ok(Some(trimmed.to_string()))
}

fn repo_name_from_git_url(url: &str) -> String {
    let trimmed = url.trim().trim_end_matches('/');
    let segment = trimmed.rsplit(['/', ':']).next().unwrap_or("git-project");
    let stripped = segment.strip_suffix(".git").unwrap_or(segment);
    if stripped.is_empty() {
        "git-project".to_string()
    } else {
        sanitize_project_name(stripped)
    }
}

/// Clone a Git repository into `~/Documents/DevPrism/<unique_name>`, validate
/// that it contains at least one `.tex`, `.ltx`, or `.typ` file, and return
/// the created project path.
#[tauri::command]
pub async fn clone_git_project(
    url: String,
    branch: Option<String>,
    project_name: Option<String>,
) -> Result<ImportedProject, String> {
    let validated_url = validate_git_url(&url)?;
    let validated_branch = validate_git_branch(branch.as_deref())?;

    let home =
        dirs::home_dir().ok_or_else(|| "Could not locate the home directory.".to_string())?;
    let base = home.join("Documents").join("DevPrism");
    fs::create_dir_all(&base)
        .map_err(|e| format!("Failed to create the DevPrism projects folder: {}", e))?;

    let name = project_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(sanitize_project_name)
        .unwrap_or_else(|| repo_name_from_git_url(&validated_url));
    let dest = unique_dir(&base, &name);

    let mut cmd = tokio::process::Command::new("git");
    cmd.env("GIT_TERMINAL_PROMPT", "0")
        .arg("clone")
        .arg("--depth")
        .arg("1");
    if let Some(ref b) = validated_branch {
        cmd.arg("--branch").arg(b).arg("--single-branch");
    }
    cmd.arg("--")
        .arg(&validated_url)
        .arg(&dest)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);

    let child = cmd.spawn().map_err(|e| {
        if e.kind() == io::ErrorKind::NotFound {
            "Git is not installed or not available on PATH.".to_string()
        } else {
            format!("Failed to start git clone: {}", e)
        }
    })?;

    let output = match tokio::time::timeout(
        Duration::from_secs(GIT_CLONE_TIMEOUT_SECS),
        child.wait_with_output(),
    )
    .await
    {
        Ok(Ok(out)) => out,
        Ok(Err(e)) => {
            let _ = fs::remove_dir_all(&dest);
            return Err(format!("Git clone failed: {}", e));
        }
        Err(_) => {
            let _ = fs::remove_dir_all(&dest);
            return Err(format!(
                "Git clone timed out after {} seconds.",
                GIT_CLONE_TIMEOUT_SECS
            ));
        }
    };

    if !output.status.success() {
        let _ = fs::remove_dir_all(&dest);
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let summary = stderr
            .lines()
            .rev()
            .find(|line| !line.trim().is_empty())
            .unwrap_or("Check the repository URL, branch name, and access permissions.");
        return Err(format!("Git clone failed: {}", summary));
    }

    let check_dest = dest.clone();
    let has_source = tokio::task::spawn_blocking(move || contains_tex(&check_dest))
        .await
        .map_err(|e| format!("Validation task failed: {}", e))?;

    if !has_source {
        let _ = fs::remove_dir_all(&dest);
        return Err(
            "The cloned repository does not contain any LaTeX (.tex) or Typst (.typ) files."
                .to_string(),
        );
    }

    let final_name = dest
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&name)
        .to_string();

    Ok(ImportedProject {
        path: dest.to_string_lossy().to_string(),
        name: final_name,
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_unsafe_names() {
        assert_eq!(sanitize_project_name("my paper"), "my paper");
        assert_eq!(sanitize_project_name("a/b:c"), "a-b-c");
        assert_eq!(sanitize_project_name("   "), "latex-project");
        assert_eq!(sanitize_project_name("..."), "latex-project");
    }

    #[test]
    fn detects_single_root_wrapper() {
        let names = vec![
            "thesis/".to_string(),
            "thesis/main.tex".to_string(),
            "thesis/chapters/intro.tex".to_string(),
        ];
        assert_eq!(single_root_prefix(&names), Some("thesis".to_string()));
    }

    #[test]
    fn no_flatten_when_files_at_root() {
        let names = vec![
            "main.tex".to_string(),
            "refs.bib".to_string(),
            "figures/plot.png".to_string(),
        ];
        assert_eq!(single_root_prefix(&names), None);
    }

    #[test]
    fn no_flatten_with_multiple_roots() {
        let names = vec!["a/main.tex".to_string(), "b/extra.tex".to_string()];
        assert_eq!(single_root_prefix(&names), None);
    }

    #[test]
    fn ignores_macosx_when_flattening() {
        let names = vec!["__MACOSX/".to_string(), "paper/main.tex".to_string()];
        assert_eq!(single_root_prefix(&names), Some("paper".to_string()));
    }

    #[test]
    fn extracts_flattens_and_validates() {
        use std::io::Write;
        use zip::write::SimpleFileOptions;

        let tmp = tempfile::tempdir().unwrap();
        let zip_path = tmp.path().join("paper.zip");
        {
            let file = fs::File::create(&zip_path).unwrap();
            let mut writer = zip::ZipWriter::new(file);
            let opts = SimpleFileOptions::default();
            writer.start_file("paper/main.tex", opts).unwrap();
            writer.write_all(b"\\documentclass{article}").unwrap();
            writer.start_file("paper/refs.bib", opts).unwrap();
            writer.write_all(b"@book{x}").unwrap();
            writer.finish().unwrap();
        }

        let dest = tmp.path().join("out");
        fs::create_dir_all(&dest).unwrap();
        extract_zip(&zip_path, &dest).unwrap();

        // The single "paper/" wrapper is flattened to the project root.
        assert!(dest.join("main.tex").is_file());
        assert!(dest.join("refs.bib").is_file());
        assert!(!dest.join("paper").exists());
        assert!(contains_tex(&dest));
    }

    #[test]
    fn inspects_typst_zip_without_extracting() {
        use std::io::Write;
        use zip::write::SimpleFileOptions;

        let tmp = tempfile::tempdir().unwrap();
        let zip_path = tmp.path().join("typst-thesis-2026.zip");
        {
            let file = fs::File::create(&zip_path).unwrap();
            let mut writer = zip::ZipWriter::new(file);
            let opts = SimpleFileOptions::default();
            writer
                .start_file("thesis/chapters/intro.typ", opts)
                .unwrap();
            writer.write_all(b"= Intro").unwrap();
            writer.start_file("thesis/main.typ", opts).unwrap();
            writer.write_all(b"#set page(paper: \"a4\")").unwrap();
            writer.start_file("thesis/refs.bib", opts).unwrap();
            writer.write_all(b"@article{a}").unwrap();
            writer.finish().unwrap();
        }

        let info = inspect_zip_blocking(&zip_path.to_string_lossy()).unwrap();
        assert_eq!(info.suggested_name, "typst-thesis-2026");
        assert_eq!(info.format, "typst");
        assert_eq!(info.entry_file, "main.typ");
        assert_eq!(info.file_count, 3);
        assert_eq!(info.typst_count, 2);
        assert_eq!(info.tex_count, 0);
        // Ensure nothing was extracted beside the zip.
        assert!(!tmp.path().join("thesis").exists());
    }

    #[test]
    fn inspects_latex_zip_and_rejects_non_project_zip() {
        use std::io::Write;
        use zip::write::SimpleFileOptions;

        let tmp = tempfile::tempdir().unwrap();
        let tex_zip = tmp.path().join("overleaf-paper.zip");
        {
            let file = fs::File::create(&tex_zip).unwrap();
            let mut writer = zip::ZipWriter::new(file);
            let opts = SimpleFileOptions::default();
            writer.start_file("main.tex", opts).unwrap();
            writer.write_all(b"\\documentclass{article}").unwrap();
            writer.finish().unwrap();
        }
        let info = inspect_zip_blocking(&tex_zip.to_string_lossy()).unwrap();
        assert_eq!(info.format, "latex");
        assert_eq!(info.entry_file, "main.tex");
        assert_eq!(info.tex_count, 1);

        let empty_zip = tmp.path().join("notes.zip");
        {
            let file = fs::File::create(&empty_zip).unwrap();
            let mut writer = zip::ZipWriter::new(file);
            let opts = SimpleFileOptions::default();
            writer.start_file("notes.txt", opts).unwrap();
            writer.write_all(b"hello").unwrap();
            writer.finish().unwrap();
        }
        assert!(inspect_zip_blocking(&empty_zip.to_string_lossy()).is_err());
    }

    #[test]
    fn accepts_typst_files_in_contains_tex_and_is_tex_file() {
        let tmp = tempfile::tempdir().unwrap();
        let typ = tmp.path().join("main.typ");
        fs::write(&typ, b"= Hello").unwrap();
        assert!(is_tex_file(&typ));
        assert!(contains_tex(tmp.path()));
    }

    #[test]
    fn copies_loose_files_and_figure_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("src");
        let figures = src.join("figures");
        fs::create_dir_all(&figures).unwrap();
        fs::write(src.join("main.tex"), b"\\documentclass{article}").unwrap();
        fs::write(src.join("refs.bib"), b"@book{x}").unwrap();
        fs::write(figures.join("plot.png"), b"PNG").unwrap();

        let dest = tmp.path().join("out");
        fs::create_dir_all(&dest).unwrap();
        let mut budget = CopyBudget {
            entries: MAX_ENTRIES,
            bytes: MAX_TOTAL_BYTES,
        };
        for item in ["main.tex", "refs.bib", "figures"] {
            copy_item(&src.join(item), &dest, &mut budget).unwrap();
        }

        assert!(dest.join("main.tex").is_file());
        assert!(dest.join("refs.bib").is_file());
        // The figure folder is copied recursively, preserving relative paths.
        assert!(dest.join("figures").join("plot.png").is_file());
        assert!(contains_tex(&dest));
    }

    #[test]
    fn rejects_loose_drop_without_tex() {
        let tmp = tempfile::tempdir().unwrap();
        fs::write(tmp.path().join("notes.txt"), b"hi").unwrap();
        let paths = vec![tmp.path().join("notes.txt").to_string_lossy().to_string()];
        assert!(import_loose_blocking(&paths, None).is_err());
    }

    #[test]
    fn validates_git_urls_and_branches() {
        assert!(validate_git_url("https://github.com/org/paper.git").is_ok());
        assert!(validate_git_url("http://example.com/repo.git").is_ok());
        assert!(validate_git_url("ssh://git@github.com/org/paper.git").is_ok());
        assert!(validate_git_url("git@github.com:org/paper.git").is_ok());

        assert!(validate_git_url("").is_err());
        assert!(validate_git_url("file:///tmp/repo").is_err());
        assert!(validate_git_url("/tmp/local-repo").is_err());
        assert!(validate_git_url("--upload-pack=evil").is_err());
        assert!(validate_git_url("https://github.com/org/paper.git --flag").is_err());
        assert!(validate_git_url("git@github.com/org/paper.git").is_err());

        assert_eq!(validate_git_branch(None).unwrap(), None);
        assert_eq!(validate_git_branch(Some("  ")).unwrap(), None);
        assert_eq!(
            validate_git_branch(Some("main")).unwrap(),
            Some("main".to_string())
        );
        assert_eq!(
            validate_git_branch(Some("feat/overleaf-2026")).unwrap(),
            Some("feat/overleaf-2026".to_string())
        );
        assert!(validate_git_branch(Some("--evil")).is_err());
        assert!(validate_git_branch(Some("a..b")).is_err());

        assert_eq!(
            repo_name_from_git_url("https://github.com/org/paper.git"),
            "paper"
        );
        assert_eq!(
            repo_name_from_git_url("git@github.com:org/my-thesis.git/"),
            "my-thesis"
        );
    }
}
