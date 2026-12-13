//! Parallel project-wide disk search, atomic multi-file replacement with diff
//! preview, and incrementally-cached multi-file outline index.
//!
//! Design invariants:
//! - Reuses `project_scan::skip_directory` and `project_scan::classify` so hidden
//!   directories (`.git`, `.prism`, `node_modules`) and LaTeX build artifacts
//!   (`.aux`, `.synctex.gz`, `.pdf`) are ignored consistently with `project_watcher`.
//! - Canonicalizes and confines every target path against `project_root` via
//!   `plugins::path_guard::confine` before any read or write.
//! - Enforces configurable match limits (default 2,000) and per-file size caps
//!   (default 10 MB) and skips binary/non-UTF-8 files.
//! - Dirty editor buffer overrides passed from the frontend take precedence over
//!   on-disk contents during search, replace, and outline resolution.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Instant, UNIX_EPOCH};

use rayon::prelude::*;
use regex::{NoExpand, Regex, RegexBuilder};
use serde::{Deserialize, Serialize};

use crate::history::HistoryState;
use crate::plugins::path_guard;
use crate::project_scan;
use crate::project_watcher::ProjectFsChangeEvent;

/// Default maximum total matches returned by `search_project_text`.
pub const DEFAULT_MAX_MATCHES: usize = 2_000;

/// Default per-file size cap (10 MB) to avoid reading huge generated/binary files.
pub const DEFAULT_MAX_FILE_SIZE_BYTES: u64 = 10 * 1024 * 1024;

/// Maximum include traversal depth to guard against pathological include chains.
const MAX_INCLUDE_DEPTH: usize = 64;

// ─── Shared Request / Response Types ───

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSearchRequest {
    pub project_root: String,
    pub query: String,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub whole_word: bool,
    #[serde(default)]
    pub is_regex: bool,
    #[serde(default)]
    pub extensions: Vec<String>,
    #[serde(default)]
    pub dirty_buffers: HashMap<String, String>,
    pub max_matches: Option<usize>,
    pub max_file_size_bytes: Option<u64>,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SearchMatch {
    pub line: usize,
    pub column: usize,
    pub line_text: String,
    pub match_start: usize,
    pub match_end: usize,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileMatchGroup {
    pub relative_path: String,
    pub matches: Vec<SearchMatch>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSearchResponse {
    pub groups: Vec<FileMatchGroup>,
    pub total_matches: usize,
    pub total_files_matched: usize,
    pub indexed_file_count: usize,
    pub truncated: bool,
    pub duration_ms: u64,
}

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProjectReplaceRequest {
    pub project_root: String,
    pub query: String,
    pub replacement: String,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub whole_word: bool,
    #[serde(default)]
    pub is_regex: bool,
    #[serde(default)]
    pub extensions: Vec<String>,
    #[serde(default)]
    pub dirty_buffers: HashMap<String, String>,
    #[serde(default)]
    pub selected_files: Option<Vec<String>>,
    #[serde(default = "default_dry_run")]
    pub dry_run: bool,
    pub max_file_size_bytes: Option<u64>,
}

fn default_dry_run() -> bool {
    true
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceHunk {
    pub line: usize,
    pub before: String,
    pub after: String,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileReplacePreview {
    pub relative_path: String,
    pub replacement_count: usize,
    pub hunks: Vec<ReplaceHunk>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProjectReplaceResponse {
    pub dry_run: bool,
    pub files: Vec<FileReplacePreview>,
    pub total_replacements: usize,
    pub snapshot_id: Option<String>,
    pub updated_contents: HashMap<String, String>,
}

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProjectOutlineRequest {
    pub project_root: String,
    pub entry_file: Option<String>,
    #[serde(default)]
    pub dirty_buffers: HashMap<String, String>,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectOutlineItem {
    pub id: String,
    pub title: String,
    pub level: usize,
    pub line: usize,
    pub pos: usize,
    pub file_path: String,
    pub language: String,
    pub included_from: Option<String>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProjectOutlineResponse {
    pub entry_file: String,
    pub items: Vec<ProjectOutlineItem>,
    pub file_count: usize,
    pub cache_hits: usize,
    pub cache_misses: usize,
}

// ─── Path Validation & File Discovery ───

fn canonical_project_root(project_root: &str) -> Result<PathBuf, String> {
    let raw = Path::new(project_root);
    if !raw.is_dir() {
        return Err(format!("Project root is not a directory: {project_root}"));
    }
    std::fs::canonicalize(raw)
        .map_err(|e| format!("Failed to canonicalize project root '{project_root}': {e}"))
}

/// Normalize a relative path string to forward slashes without leading `./` or `/`.
fn normalize_rel_path(path: &str) -> String {
    let replaced = path.replace('\\', "/");
    let trimmed = replaced.trim_start_matches("./").trim_start_matches('/');
    trimmed.to_string()
}

/// Validate a project-relative path against `canonical_root` and return both the
/// confined absolute path and the normalized relative path string.
fn confine_relative(canonical_root: &Path, raw_rel: &str) -> Result<(PathBuf, String), String> {
    let confined = path_guard::confine(canonical_root, raw_rel)?;
    let stripped = confined
        .strip_prefix(canonical_root)
        .map_err(|_| format!("Path '{raw_rel}' is outside project root"))?;
    let rel = stripped
        .components()
        .filter_map(|c| match c {
            std::path::Component::Normal(s) => Some(s.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/");
    if rel.is_empty() {
        return Err("Target path must refer to a file inside the project".to_string());
    }
    Ok((confined, rel))
}

fn normalize_extensions(extensions: &[String]) -> Vec<String> {
    extensions
        .iter()
        .filter_map(|ext| {
            let trimmed = ext.trim().to_ascii_lowercase();
            if trimmed.is_empty() {
                None
            } else if trimmed.starts_with('.') {
                Some(trimmed)
            } else {
                Some(format!(".{trimmed}"))
            }
        })
        .collect()
}

fn matches_extension_filter(rel_path: &str, normalized_exts: &[String]) -> bool {
    if normalized_exts.is_empty() {
        return true;
    }
    let lower = rel_path.to_ascii_lowercase();
    normalized_exts.iter().any(|ext| lower.ends_with(ext))
}

fn is_searchable_classification(kind: &str) -> bool {
    !matches!(kind, "pdf" | "image")
}

/// Walk `dir` collecting searchable text-like files while respecting
/// `project_scan::skip_directory` and `project_scan::classify` rules.
fn collect_searchable_files(
    dir: &Path,
    prefix: &str,
    out: &mut Vec<(String, PathBuf)>,
) -> std::io::Result<()> {
    let mut entries: Vec<std::fs::DirEntry> =
        std::fs::read_dir(dir)?.collect::<Result<Vec<_>, _>>()?;
    entries.sort_by_key(|e| e.file_name());

    for entry in entries {
        let entry_path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        let rel = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{prefix}/{name}")
        };

        let file_type = entry.file_type()?;
        // Never follow symlinks during project walk to prevent escaping root or loops.
        if file_type.is_symlink() {
            continue;
        }
        if file_type.is_dir() {
            if project_scan::skip_directory(&name) {
                continue;
            }
            collect_searchable_files(&entry_path, &rel, out)?;
        } else if file_type.is_file() {
            let Some(kind) = project_scan::classify(&name) else {
                continue;
            };
            if !is_searchable_classification(kind) {
                continue;
            }
            out.push((rel, entry_path));
        }
    }
    Ok(())
}

/// Read a UTF-8 text file if it is within `max_bytes` and does not look binary.
fn read_text_file_bounded(path: &Path, max_bytes: u64) -> Option<String> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > max_bytes {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    // Quick binary check: reject files containing NUL bytes in the first 8 KB.
    let probe_len = bytes.len().min(8192);
    if bytes[..probe_len].contains(&0) {
        return None;
    }
    String::from_utf8(bytes).ok()
}

// ─── Regex Builder ───

fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

fn build_search_regex(
    query: &str,
    case_sensitive: bool,
    whole_word: bool,
    is_regex: bool,
) -> Result<Regex, String> {
    if query.is_empty() {
        return Err("Search query cannot be empty".to_string());
    }

    let pattern = if is_regex {
        if whole_word {
            format!(r"\b(?:{query})\b")
        } else {
            query.to_string()
        }
    } else {
        let escaped = regex::escape(query);
        if whole_word {
            let lead = query.chars().next().is_some_and(is_word_char);
            let trail = query.chars().last().is_some_and(is_word_char);
            match (lead, trail) {
                (true, true) => format!(r"\b{escaped}\b"),
                (true, false) => format!(r"\b{escaped}"),
                (false, true) => format!(r"{escaped}\b"),
                (false, false) => escaped,
            }
        } else {
            escaped
        }
    };

    RegexBuilder::new(&pattern)
        .case_insensitive(!case_sensitive)
        .build()
        .map_err(|e| format!("Invalid regular expression: {e}"))
}

/// Convert a UTF-8 byte offset within `s` into a UTF-16 code-unit index (matching JS String.slice).
fn byte_to_utf16_offset(s: &str, byte_idx: usize) -> usize {
    s.get(..byte_idx)
        .map(|prefix| prefix.encode_utf16().count())
        .unwrap_or(0)
}

/// Validate and normalize dirty buffer map so every key is confined inside `canonical_root`.
fn validate_dirty_buffers(
    canonical_root: &Path,
    dirty_buffers: &HashMap<String, String>,
) -> Result<HashMap<String, String>, String> {
    let mut validated = HashMap::with_capacity(dirty_buffers.len());
    for (raw_rel, content) in dirty_buffers {
        let (_, norm_rel) = confine_relative(canonical_root, raw_rel)?;
        validated.insert(norm_rel, content.clone());
    }
    Ok(validated)
}

// ─── Parallel Project Search ───

fn search_content(content: &str, regex: &Regex, per_file_limit: usize) -> Vec<SearchMatch> {
    let mut matches = Vec::new();
    for (idx, raw_line) in content.split('\n').enumerate() {
        let line_text = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        for m in regex.find_iter(line_text) {
            if matches.len() >= per_file_limit {
                return matches;
            }
            let start_u16 = byte_to_utf16_offset(line_text, m.start());
            let end_u16 = byte_to_utf16_offset(line_text, m.end());
            matches.push(SearchMatch {
                line: idx + 1,
                column: start_u16 + 1,
                line_text: line_text.to_string(),
                match_start: start_u16,
                match_end: end_u16,
            });
        }
    }
    matches
}

pub fn search_project_text_blocking(
    req: ProjectSearchRequest,
) -> Result<ProjectSearchResponse, String> {
    let started = Instant::now();
    let canonical_root = canonical_project_root(&req.project_root)?;
    let validated_dirty = validate_dirty_buffers(&canonical_root, &req.dirty_buffers)?;

    let max_matches = req.max_matches.unwrap_or(DEFAULT_MAX_MATCHES).max(1);
    let max_file_size = req
        .max_file_size_bytes
        .unwrap_or(DEFAULT_MAX_FILE_SIZE_BYTES);
    let normalized_exts = normalize_extensions(&req.extensions);

    // Collect disk files and merge any unsaved dirty buffer paths that aren't on disk yet.
    let mut disk_files = Vec::new();
    collect_searchable_files(&canonical_root, "", &mut disk_files)
        .map_err(|e| format!("Failed to walk project directory: {e}"))?;

    let mut candidates: BTreeMap<String, Option<PathBuf>> = BTreeMap::new();
    for (rel, abs) in disk_files {
        candidates.insert(rel, Some(abs));
    }
    for rel in validated_dirty.keys() {
        candidates.entry(rel.clone()).or_insert(None);
    }

    let indexed_file_count = candidates.len();

    if req.query.is_empty() {
        return Ok(ProjectSearchResponse {
            groups: Vec::new(),
            total_matches: 0,
            total_files_matched: 0,
            indexed_file_count,
            truncated: false,
            duration_ms: started.elapsed().as_millis() as u64,
        });
    }

    let regex = build_search_regex(&req.query, req.case_sensitive, req.whole_word, req.is_regex)?;

    let filtered_candidates: Vec<(String, Option<PathBuf>)> = candidates
        .into_iter()
        .filter(|(rel, _)| matches_extension_filter(rel, &normalized_exts))
        .collect();

    // Scan candidate files in parallel across Rayon worker threads.
    let per_file_cap = max_matches.saturating_add(1);
    let mut raw_groups: Vec<FileMatchGroup> = filtered_candidates
        .par_iter()
        .filter_map(|(rel, abs_opt)| {
            let content = if let Some(dirty) = validated_dirty.get(rel) {
                if dirty.len() as u64 > max_file_size {
                    return None;
                }
                dirty.clone()
            } else {
                let abs = abs_opt.as_ref()?;
                read_text_file_bounded(abs, max_file_size)?
            };

            let file_matches = search_content(&content, &regex, per_file_cap);
            if file_matches.is_empty() {
                None
            } else {
                Some(FileMatchGroup {
                    relative_path: rel.clone(),
                    matches: file_matches,
                })
            }
        })
        .collect();

    // Deterministic path-sorted order.
    raw_groups.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));

    // Apply total match limit deterministically.
    let mut groups = Vec::new();
    let mut total_matches = 0usize;
    let mut truncated = false;

    for mut group in raw_groups {
        if total_matches >= max_matches {
            truncated = true;
            break;
        }
        let remaining = max_matches - total_matches;
        if group.matches.len() > remaining {
            group.matches.truncate(remaining);
            truncated = true;
        }
        total_matches += group.matches.len();
        groups.push(group);
    }

    let total_files_matched = groups.len();
    Ok(ProjectSearchResponse {
        groups,
        total_matches,
        total_files_matched,
        indexed_file_count,
        truncated,
        duration_ms: started.elapsed().as_millis() as u64,
    })
}

#[tauri::command]
pub async fn search_project_text(
    request: ProjectSearchRequest,
) -> Result<ProjectSearchResponse, String> {
    tauri::async_runtime::spawn_blocking(move || search_project_text_blocking(request))
        .await
        .map_err(|e| format!("search_project_text task failed: {e}"))?
}

// ─── Multi-File Replace (Dry-Run Preview & Atomic Apply) ───

struct ComputedFileReplacement {
    relative_path: String,
    new_content: String,
    preview: FileReplacePreview,
}

fn compute_file_replacement(
    relative_path: &str,
    original: &str,
    regex: &Regex,
    replacement: &str,
    is_regex: bool,
) -> Option<ComputedFileReplacement> {
    let mut replacement_count = 0usize;
    let mut hunks = Vec::new();
    let mut rebuilt = String::with_capacity(original.len());

    let segments: Vec<&str> = original.split('\n').collect();
    for (idx, raw_line) in segments.iter().enumerate() {
        let has_cr = raw_line.ends_with('\r');
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let matches_on_line = regex.find_iter(line).count();
        if matches_on_line > 0 {
            replacement_count += matches_on_line;
            let replaced = if is_regex {
                regex.replace_all(line, replacement)
            } else {
                regex.replace_all(line, NoExpand(replacement))
            };
            hunks.push(ReplaceHunk {
                line: idx + 1,
                before: line.to_string(),
                after: replaced.to_string(),
            });
            rebuilt.push_str(&replaced);
        } else {
            rebuilt.push_str(line);
        }
        if has_cr {
            rebuilt.push('\r');
        }
        if idx + 1 < segments.len() {
            rebuilt.push('\n');
        }
    }

    if replacement_count == 0 {
        return None;
    }

    Some(ComputedFileReplacement {
        relative_path: relative_path.to_string(),
        new_content: rebuilt,
        preview: FileReplacePreview {
            relative_path: relative_path.to_string(),
            replacement_count,
            hunks,
        },
    })
}

/// Atomically write `content` to `target_path` by writing to a sibling temp file
/// in the same directory and renaming it into place. Refuses symlinks.
fn write_file_atomic(canonical_root: &Path, rel_path: &str, content: &str) -> Result<(), String> {
    let (target_path, _) = confine_relative(canonical_root, rel_path)?;

    if let Ok(meta) = std::fs::symlink_metadata(&target_path) {
        if meta.file_type().is_symlink() {
            return Err(format!(
                "Refusing to overwrite symlink during replace: {rel_path}"
            ));
        }
    }

    let parent = target_path
        .parent()
        .ok_or_else(|| format!("Target path has no parent directory: {rel_path}"))?;
    if !parent.exists() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create parent directory for '{rel_path}': {e}"))?;
    }

    let mut tmp = tempfile::NamedTempFile::new_in(parent)
        .map_err(|e| format!("Failed to create temp file for '{rel_path}': {e}"))?;
    tmp.write_all(content.as_bytes())
        .map_err(|e| format!("Failed to write temp file for '{rel_path}': {e}"))?;
    tmp.as_file()
        .sync_all()
        .map_err(|e| format!("Failed to sync temp file for '{rel_path}': {e}"))?;
    tmp.persist(&target_path)
        .map_err(|e| format!("Failed to atomically replace '{rel_path}': {}", e.error))?;
    Ok(())
}

fn prepare_replacements(
    req: &ProjectReplaceRequest,
) -> Result<(PathBuf, Vec<ComputedFileReplacement>), String> {
    let canonical_root = canonical_project_root(&req.project_root)?;
    let validated_dirty = validate_dirty_buffers(&canonical_root, &req.dirty_buffers)?;
    let regex = build_search_regex(&req.query, req.case_sensitive, req.whole_word, req.is_regex)?;
    let max_file_size = req
        .max_file_size_bytes
        .unwrap_or(DEFAULT_MAX_FILE_SIZE_BYTES);
    let normalized_exts = normalize_extensions(&req.extensions);

    let selected_set: Option<BTreeSet<String>> = match &req.selected_files {
        Some(list) => {
            let mut set = BTreeSet::new();
            for raw in list {
                let (_, norm) = confine_relative(&canonical_root, raw)?;
                set.insert(norm);
            }
            Some(set)
        }
        None => None,
    };

    let mut disk_files = Vec::new();
    collect_searchable_files(&canonical_root, "", &mut disk_files)
        .map_err(|e| format!("Failed to walk project directory: {e}"))?;

    let mut candidates: BTreeMap<String, PathBuf> = BTreeMap::new();
    for (rel, abs) in disk_files {
        candidates.insert(rel, abs);
    }
    for rel in validated_dirty.keys() {
        let (abs, norm) = confine_relative(&canonical_root, rel)?;
        candidates.entry(norm).or_insert(abs);
    }

    let filtered: Vec<(String, PathBuf)> = candidates
        .into_iter()
        .filter(|(rel, _)| {
            if let Some(ref sel) = selected_set {
                if !sel.contains(rel) {
                    return false;
                }
            }
            matches_extension_filter(rel, &normalized_exts)
        })
        .collect();

    let mut computed: Vec<ComputedFileReplacement> = filtered
        .par_iter()
        .filter_map(|(rel, abs)| {
            let content = if let Some(dirty) = validated_dirty.get(rel) {
                if dirty.len() as u64 > max_file_size {
                    return None;
                }
                dirty.clone()
            } else {
                read_text_file_bounded(abs, max_file_size)?
            };
            compute_file_replacement(rel, &content, &regex, &req.replacement, req.is_regex)
        })
        .collect();

    computed.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
    Ok((canonical_root, computed))
}

#[tauri::command]
pub async fn replace_project_text(
    request: ProjectReplaceRequest,
    history_state: tauri::State<'_, HistoryState>,
    outline_state: tauri::State<'_, ProjectOutlineIndexState>,
) -> Result<ProjectReplaceResponse, String> {
    let req_clone = request.clone();
    let (canonical_root, computed) =
        tauri::async_runtime::spawn_blocking(move || prepare_replacements(&req_clone))
            .await
            .map_err(|e| format!("replace_project_text preparation failed: {e}"))??;

    let total_replacements: usize = computed.iter().map(|c| c.preview.replacement_count).sum();
    let previews: Vec<FileReplacePreview> = computed.iter().map(|c| c.preview.clone()).collect();

    if request.dry_run || computed.is_empty() {
        return Ok(ProjectReplaceResponse {
            dry_run: request.dry_run,
            files: previews,
            total_replacements,
            snapshot_id: None,
            updated_contents: HashMap::new(),
        });
    }

    // Create a pre-replace history snapshot so the user can always revert.
    let snapshot_msg = format!(
        "[replace] Replaced '{}' across {} file(s)",
        request.query,
        computed.len()
    );
    let snapshot = history_state
        .snapshot_for_project(request.project_root.clone(), snapshot_msg)
        .await?;
    let snapshot_id = snapshot.map(|s| s.id);

    // Write updated files atomically on the blocking pool.
    let root_for_write = canonical_root.clone();
    let modified_paths: Vec<String> = computed.iter().map(|c| c.relative_path.clone()).collect();
    let updated_contents = tauri::async_runtime::spawn_blocking(move || {
        let mut updated = HashMap::with_capacity(computed.len());
        for item in computed {
            write_file_atomic(&root_for_write, &item.relative_path, &item.new_content)?;
            updated.insert(item.relative_path, item.new_content);
        }
        Ok::<HashMap<String, String>, String>(updated)
    })
    .await
    .map_err(|e| format!("replace_project_text write task failed: {e}"))??;

    // Invalidate outline cache entries for replaced files immediately.
    outline_state.invalidate_paths(&canonical_root, &modified_paths);

    Ok(ProjectReplaceResponse {
        dry_run: false,
        files: previews,
        total_replacements,
        snapshot_id,
        updated_contents,
    })
}

// ─── Cached Multi-File Outline Index ───

#[derive(Debug, Clone)]
enum OutlineEvent {
    Heading {
        level: usize,
        title: String,
        line: usize,
        pos: usize,
    },
    Include {
        target: String,
    },
}

#[derive(Debug, Clone)]
struct ParsedFileOutline {
    mtime_ms: u64,
    size: u64,
    language: String,
    events: Vec<OutlineEvent>,
}

#[derive(Default)]
struct ProjectOutlineCache {
    files: HashMap<String, ParsedFileOutline>,
}

/// Tauri managed state caching parsed per-file headings and include edges.
/// Invalidated incrementally when `ProjectWatcherState` detects edits.
#[derive(Default)]
pub struct ProjectOutlineIndexState(Mutex<HashMap<PathBuf, ProjectOutlineCache>>);

impl ProjectOutlineIndexState {
    /// Invalidate only the changed, created, or deleted files reported by
    /// `ProjectWatcherState`.
    pub fn invalidate_event(&self, event: &ProjectFsChangeEvent) {
        let root = std::fs::canonicalize(&event.root_path)
            .unwrap_or_else(|_| PathBuf::from(&event.root_path));
        let mut paths =
            Vec::with_capacity(event.changed.len() + event.created.len() + event.deleted.len());
        paths.extend(event.changed.iter().cloned());
        paths.extend(event.created.iter().cloned());
        paths.extend(event.deleted.iter().cloned());
        self.invalidate_paths(&root, &paths);
    }

    /// Invalidate specific relative paths for a canonical project root.
    pub fn invalidate_paths(&self, canonical_root: &Path, rel_paths: &[String]) {
        let mut guard = match self.0.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(cache) = guard.get_mut(canonical_root) {
            for rel in rel_paths {
                let norm = normalize_rel_path(rel);
                cache.files.remove(&norm);
            }
        }
    }

    fn get_cached(&self, canonical_root: &Path, rel_path: &str) -> Option<ParsedFileOutline> {
        let guard = match self.0.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard
            .get(canonical_root)
            .and_then(|c| c.files.get(rel_path))
            .cloned()
    }

    fn put_cached(&self, canonical_root: &Path, rel_path: String, parsed: ParsedFileOutline) {
        let mut guard = match self.0.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard
            .entry(canonical_root.to_path_buf())
            .or_default()
            .files
            .insert(rel_path, parsed);
    }
}

fn detect_outline_language(rel_path: &str) -> &'static str {
    let lower = rel_path.to_ascii_lowercase();
    if lower.ends_with(".typ") {
        "typst"
    } else if lower.ends_with(".md") || lower.ends_with(".markdown") {
        "markdown"
    } else {
        "latex"
    }
}

fn file_mtime_and_size(path: &Path) -> Option<(u64, u64)> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Some((mtime_ms, meta.len()))
}

fn strip_latex_comment(line: &str) -> &str {
    let bytes = line.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        if b == b'%' {
            let mut backslashes = 0usize;
            let mut j = i;
            while j > 0 && bytes[j - 1] == b'\\' {
                backslashes += 1;
                j -= 1;
            }
            if backslashes.is_multiple_of(2) {
                return &line[..i];
            }
        }
    }
    line
}

fn extract_balanced_braces(s: &str) -> Option<String> {
    let mut depth = 0usize;
    let mut started = false;
    let mut out = String::new();
    let chars: Vec<char> = s.chars().collect();
    for (i, &ch) in chars.iter().enumerate() {
        let mut backslashes = 0usize;
        let mut j = i;
        while j > 0 && chars[j - 1] == '\\' {
            backslashes += 1;
            j -= 1;
        }
        let escaped = backslashes % 2 == 1;

        if ch == '{' && !escaped && !started {
            started = true;
            depth = 1;
            continue;
        }
        if !started {
            continue;
        }
        if ch == '{' && !escaped {
            depth += 1;
            out.push(ch);
        } else if ch == '}' && !escaped {
            depth -= 1;
            if depth == 0 {
                return Some(out);
            }
            out.push(ch);
        } else {
            out.push(ch);
        }
    }
    if started {
        Some(out)
    } else {
        None
    }
}

fn clean_latex_title(raw: &str) -> String {
    let mut cleaned = raw.to_string();
    let Ok(macro_arg_re) = Regex::new(r"\\[a-zA-Z]+\*?\{([^{}]*)\}") else {
        return raw.trim().to_string();
    };
    let Ok(bare_macro_re) = Regex::new(r"\\[a-zA-Z]+\*?") else {
        return raw.trim().to_string();
    };

    for _ in 0..8 {
        let next = macro_arg_re.replace_all(&cleaned, " $1 ").into_owned();
        if next == cleaned {
            break;
        }
        cleaned = next;
    }
    let cleaned = bare_macro_re.replace_all(&cleaned, "");
    cleaned
        .replace(['{', '}'], "")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn latex_heading_level(cmd: &str) -> usize {
    match cmd {
        "part" => 0,
        "chapter" => 1,
        "section" => 2,
        "subsection" => 3,
        "subsubsection" => 4,
        "paragraph" => 5,
        "subparagraph" => 6,
        _ => 2,
    }
}

/// Parse a single file's headings and include edges in document order.
fn parse_file_outline(source: &str, language: &str) -> Vec<OutlineEvent> {
    let mut events = Vec::new();
    let mut in_code_block = false;
    let mut in_block_comment = false;
    let mut in_verbatim = false;
    let mut current_offset = 0usize;

    let latex_heading_re = Regex::new(
        r"\\(part|chapter|section|subsection|subsubsection|paragraph|subparagraph)\*?(?:\[[^\]]*\])?\{",
    )
    .ok();
    let latex_include_re = Regex::new(r"\\(input|include|subfile)\s*\{([^}]+)\}").ok();
    let latex_verbatim_begin_re = Regex::new(r"\\begin\{(verbatim|lstlisting|minted)\}").ok();
    let latex_verbatim_end_re = Regex::new(r"\\end\{(verbatim|lstlisting|minted)\}").ok();
    let typst_heading_re = Regex::new(r"^(=+)\s+(.+)$").ok();
    let typst_include_re = Regex::new(r#"#include\s*"([^"]+)""#).ok();
    let typst_label_re = Regex::new(r"\s*<[^>]+>\s*$").ok();
    let md_heading_re = Regex::new(r"^(#{1,6})\s+(.+)$").ok();

    for (idx, raw_line) in source.split('\n').enumerate() {
        let line_num = idx + 1;
        let line_offset = current_offset;
        // UTF-16 offset matches CodeMirror's JS string offsets.
        current_offset += raw_line.encode_utf16().count() + 1;
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let trimmed = line.trim();

        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            let fence = if trimmed.starts_with("```") {
                "```"
            } else {
                "~~~"
            };
            if !in_code_block && trimmed.get(3..).is_some_and(|rest| rest.contains(fence)) {
                continue;
            }
            in_code_block = !in_code_block;
            continue;
        }
        if in_code_block {
            continue;
        }

        if language == "typst" {
            if trimmed.contains("/*") && !trimmed.contains("*/") {
                in_block_comment = true;
                continue;
            }
            if in_block_comment {
                if trimmed.contains("*/") {
                    in_block_comment = false;
                }
                continue;
            }
            if trimmed.starts_with("//") {
                continue;
            }

            // Strip inline // comments (avoiding https://)
            let active = match line.find("//") {
                Some(pos) if pos == 0 || line.as_bytes().get(pos - 1) != Some(&b':') => {
                    &line[..pos]
                }
                _ => line,
            };

            if let Some(ref inc_re) = typst_include_re {
                for cap in inc_re.captures_iter(active) {
                    if let Some(target) = cap.get(1) {
                        let t = target.as_str().trim();
                        if !t.is_empty() {
                            events.push(OutlineEvent::Include {
                                target: t.to_string(),
                            });
                        }
                    }
                }
            }

            if let Some(ref h_re) = typst_heading_re {
                if let Some(cap) = h_re.captures(active.trim_start()) {
                    if let (Some(eqs), Some(raw_title)) = (cap.get(1), cap.get(2)) {
                        let mut title = raw_title.as_str().trim().to_string();
                        if let Some(ref lbl_re) = typst_label_re {
                            title = lbl_re.replace(&title, "").trim().to_string();
                        }
                        if !title.is_empty() {
                            events.push(OutlineEvent::Heading {
                                level: eqs.as_str().len(),
                                title,
                                line: line_num,
                                pos: line_offset,
                            });
                        }
                    }
                }
            }
        } else if language == "latex" {
            let has_begin = latex_verbatim_begin_re
                .as_ref()
                .is_some_and(|re| re.is_match(line));
            let has_end = latex_verbatim_end_re
                .as_ref()
                .is_some_and(|re| re.is_match(line));
            if has_begin && has_end {
                continue;
            }
            if has_begin {
                in_verbatim = true;
                continue;
            }
            if has_end {
                in_verbatim = false;
                continue;
            }
            if in_verbatim {
                continue;
            }

            let active = strip_latex_comment(line);
            if active.trim().is_empty() {
                continue;
            }

            // Collect headings and includes in column order on this line.
            let mut line_events: Vec<(usize, OutlineEvent)> = Vec::new();

            if let Some(ref h_re) = latex_heading_re {
                for cap in h_re.captures_iter(active) {
                    if let (Some(full), Some(cmd)) = (cap.get(0), cap.get(1)) {
                        let brace_start = full.end().saturating_sub(1);
                        let rest = active.get(brace_start..).unwrap_or("");
                        let raw_title = extract_balanced_braces(rest).unwrap_or_default();
                        let cleaned = clean_latex_title(&raw_title);
                        let final_title = if cleaned.is_empty() {
                            raw_title.trim().to_string()
                        } else {
                            cleaned
                        };
                        let col_u16 = byte_to_utf16_offset(active, full.start());
                        line_events.push((
                            full.start(),
                            OutlineEvent::Heading {
                                level: latex_heading_level(cmd.as_str()),
                                title: final_title,
                                line: line_num,
                                pos: line_offset + col_u16,
                            },
                        ));
                    }
                }
            }

            if let Some(ref inc_re) = latex_include_re {
                for cap in inc_re.captures_iter(active) {
                    if let (Some(full), Some(target)) = (cap.get(0), cap.get(2)) {
                        let t = target.as_str().trim();
                        if !t.is_empty() {
                            line_events.push((
                                full.start(),
                                OutlineEvent::Include {
                                    target: t.to_string(),
                                },
                            ));
                        }
                    }
                }
            }

            line_events.sort_by_key(|(col, _)| *col);
            for (_, ev) in line_events {
                events.push(ev);
            }
        } else if language == "markdown" {
            if let Some(ref h_re) = md_heading_re {
                if let Some(cap) = h_re.captures(line) {
                    if let (Some(hashes), Some(raw_title)) = (cap.get(1), cap.get(2)) {
                        let title = raw_title.as_str().trim().to_string();
                        if !title.is_empty() {
                            events.push(OutlineEvent::Heading {
                                level: hashes.as_str().len(),
                                title,
                                line: line_num,
                                pos: line_offset,
                            });
                        }
                    }
                }
            }
        }
    }

    events
}

fn resolve_include_target(
    canonical_root: &Path,
    current_rel: &str,
    raw_target: &str,
    language: &str,
    dirty_buffers: &HashMap<String, String>,
) -> Option<String> {
    let target = raw_target.trim().trim_matches('"').trim_matches('\'');
    if target.is_empty() {
        return None;
    }

    let current_dir = Path::new(current_rel).parent().unwrap_or(Path::new(""));
    let default_ext = if language == "typst" { ".typ" } else { ".tex" };

    let mut candidates = Vec::new();
    let has_ext = Path::new(target).extension().is_some();

    // 1. Relative to current file's parent directory
    if !current_dir.as_os_str().is_empty() {
        let joined = current_dir.join(target).to_string_lossy().into_owned();
        candidates.push(joined.clone());
        if !has_ext {
            candidates.push(format!("{joined}{default_ext}"));
        }
    }
    // 2. Relative to project root
    candidates.push(target.to_string());
    if !has_ext {
        candidates.push(format!("{target}{default_ext}"));
    }

    for cand in candidates {
        let Ok((abs, norm)) = confine_relative(canonical_root, &cand) else {
            continue;
        };
        if dirty_buffers.contains_key(&norm) || abs.is_file() {
            return Some(norm);
        }
    }
    None
}

fn choose_default_entry_file(
    canonical_root: &Path,
    dirty_buffers: &HashMap<String, String>,
) -> Option<String> {
    for preferred in ["main.tex", "document.tex", "main.typ", "README.md"] {
        if dirty_buffers.contains_key(preferred) || canonical_root.join(preferred).is_file() {
            return Some(preferred.to_string());
        }
    }
    let mut disk_files = Vec::new();
    let _ = collect_searchable_files(canonical_root, "", &mut disk_files);
    for (rel, _) in &disk_files {
        let lower = rel.to_ascii_lowercase();
        if lower.ends_with(".tex") || lower.ends_with(".typ") || lower.ends_with(".md") {
            return Some(rel.clone());
        }
    }
    dirty_buffers.keys().next().cloned()
}

struct OutlineTraverseCtx<'a> {
    canonical_root: &'a Path,
    dirty_buffers: &'a HashMap<String, String>,
    cache_state: &'a ProjectOutlineIndexState,
    visiting: HashSet<String>,
    visited_files: HashSet<String>,
    items: Vec<ProjectOutlineItem>,
    cache_hits: usize,
    cache_misses: usize,
}

impl<'a> OutlineTraverseCtx<'a> {
    fn get_or_parse_file(&mut self, rel_path: &str) -> Option<ParsedFileOutline> {
        let language = detect_outline_language(rel_path);

        // Dirty editor buffers override on-disk content without poisoning the disk cache.
        if let Some(dirty) = self.dirty_buffers.get(rel_path) {
            let events = parse_file_outline(dirty, language);
            return Some(ParsedFileOutline {
                mtime_ms: 0,
                size: dirty.len() as u64,
                language: language.to_string(),
                events,
            });
        }

        let (abs_path, norm_rel) = confine_relative(self.canonical_root, rel_path).ok()?;
        let (mtime_ms, size) = file_mtime_and_size(&abs_path)?;

        if let Some(cached) = self.cache_state.get_cached(self.canonical_root, &norm_rel) {
            if cached.mtime_ms == mtime_ms && cached.size == size {
                self.cache_hits += 1;
                return Some(cached);
            }
        }

        self.cache_misses += 1;
        let content = read_text_file_bounded(&abs_path, DEFAULT_MAX_FILE_SIZE_BYTES)?;
        let parsed = ParsedFileOutline {
            mtime_ms,
            size,
            language: language.to_string(),
            events: parse_file_outline(&content, language),
        };
        self.cache_state
            .put_cached(self.canonical_root, norm_rel, parsed.clone());
        Some(parsed)
    }

    fn traverse(&mut self, rel_path: &str, included_from: Option<&str>, depth: usize) {
        if depth > MAX_INCLUDE_DEPTH || self.visiting.contains(rel_path) {
            return;
        }
        let Some(parsed) = self.get_or_parse_file(rel_path) else {
            return;
        };

        self.visiting.insert(rel_path.to_string());
        self.visited_files.insert(rel_path.to_string());

        for ev in &parsed.events {
            match ev {
                OutlineEvent::Heading {
                    level,
                    title,
                    line,
                    pos,
                } => {
                    self.items.push(ProjectOutlineItem {
                        id: format!("{}:{}:{}", rel_path, line, pos),
                        title: title.clone(),
                        level: *level,
                        line: *line,
                        pos: *pos,
                        file_path: rel_path.to_string(),
                        language: parsed.language.clone(),
                        included_from: included_from.map(|s| s.to_string()),
                    });
                }
                OutlineEvent::Include { target } => {
                    if let Some(resolved) = resolve_include_target(
                        self.canonical_root,
                        rel_path,
                        target,
                        &parsed.language,
                        self.dirty_buffers,
                    ) {
                        self.traverse(&resolved, Some(rel_path), depth + 1);
                    }
                }
            }
        }

        self.visiting.remove(rel_path);
    }
}

pub fn get_project_outline_blocking(
    req: ProjectOutlineRequest,
    cache_state: &ProjectOutlineIndexState,
) -> Result<ProjectOutlineResponse, String> {
    let canonical_root = canonical_project_root(&req.project_root)?;
    let validated_dirty = validate_dirty_buffers(&canonical_root, &req.dirty_buffers)?;

    let entry_file = match req.entry_file {
        Some(ref raw) if !raw.trim().is_empty() => {
            let (_, norm) = confine_relative(&canonical_root, raw)?;
            norm
        }
        _ => match choose_default_entry_file(&canonical_root, &validated_dirty) {
            Some(f) => f,
            None => {
                return Ok(ProjectOutlineResponse {
                    entry_file: String::new(),
                    items: Vec::new(),
                    file_count: 0,
                    cache_hits: 0,
                    cache_misses: 0,
                });
            }
        },
    };

    let mut ctx = OutlineTraverseCtx {
        canonical_root: &canonical_root,
        dirty_buffers: &validated_dirty,
        cache_state,
        visiting: HashSet::new(),
        visited_files: HashSet::new(),
        items: Vec::new(),
        cache_hits: 0,
        cache_misses: 0,
    };

    ctx.traverse(&entry_file, None, 0);

    Ok(ProjectOutlineResponse {
        entry_file,
        items: ctx.items,
        file_count: ctx.visited_files.len(),
        cache_hits: ctx.cache_hits,
        cache_misses: ctx.cache_misses,
    })
}

#[tauri::command]
pub async fn get_project_outline(
    request: ProjectOutlineRequest,
    state: tauri::State<'_, ProjectOutlineIndexState>,
) -> Result<ProjectOutlineResponse, String> {
    // Run synchronously on the blocking pool by locking only around cache lookups.
    // Because `state` is borrowed from Tauri managed state, we execute directly
    // (outline reads only cached/small source files and stays sub-millisecond on hits).
    get_project_outline_blocking(request, &state)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_req(root: &Path, query: &str) -> ProjectSearchRequest {
        ProjectSearchRequest {
            project_root: root.to_string_lossy().into_owned(),
            query: query.to_string(),
            case_sensitive: false,
            whole_word: false,
            is_regex: false,
            extensions: vec![],
            dirty_buffers: HashMap::new(),
            max_matches: None,
            max_file_size_bytes: None,
        }
    }

    #[test]
    fn search_respects_extension_filters_ignores_artifacts_and_sorts_by_path() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("chapters")).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join("node_modules/pkg")).unwrap();

        std::fs::write(root.join("main.tex"), "Let \\vect{x} be a vector.\n").unwrap();
        std::fs::write(
            root.join("chapters/methods.tex"),
            "\\min \\vect{x} - \\vect{y}\n",
        )
        .unwrap();
        std::fs::write(root.join("refs.bib"), "@article{k, title={\\vect{z}}}\n").unwrap();
        std::fs::write(root.join("main.aux"), "\\vect{ignored_aux}\n").unwrap();
        std::fs::write(root.join(".git/config"), "\\vect{ignored_git}\n").unwrap();
        std::fs::write(root.join("node_modules/pkg/a.tex"), "\\vect{ignored_nm}\n").unwrap();

        let mut req = make_req(root, "\\vect{");
        req.extensions = vec![".tex".to_string()];

        let res = search_project_text_blocking(req).unwrap();
        assert_eq!(res.total_files_matched, 2);
        assert_eq!(res.total_matches, 3);
        assert_eq!(res.groups[0].relative_path, "chapters/methods.tex");
        assert_eq!(res.groups[0].matches.len(), 2);
        assert_eq!(res.groups[1].relative_path, "main.tex");
        assert_eq!(res.groups[1].matches.len(), 1);
    }

    #[test]
    fn search_supports_regex_case_sensitive_and_whole_word() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(
            root.join("main.tex"),
            "alpha ALPHA alphabet\n\\vect{x} \\vector{y}\n",
        )
        .unwrap();

        let mut req = make_req(root, "alpha");
        req.case_sensitive = true;
        req.whole_word = true;
        let res = search_project_text_blocking(req).unwrap();
        assert_eq!(res.total_matches, 1);
        assert_eq!(res.groups[0].matches[0].column, 1);

        let mut regex_req = make_req(root, r"\\vect(or)?\{[xy]\}");
        regex_req.is_regex = true;
        let regex_res = search_project_text_blocking(regex_req).unwrap();
        assert_eq!(regex_res.total_matches, 2);

        let mut bad_regex = make_req(root, "[unclosed");
        bad_regex.is_regex = true;
        assert!(search_project_text_blocking(bad_regex).is_err());
    }

    #[test]
    fn search_gives_precedence_to_dirty_buffers() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(root.join("main.tex"), "old_token on disk\n").unwrap();

        let mut req = make_req(root, "unsaved_token");
        req.dirty_buffers.insert(
            "main.tex".to_string(),
            "unsaved_token in memory\n".to_string(),
        );
        let res = search_project_text_blocking(req).unwrap();
        assert_eq!(res.total_matches, 1);
        assert_eq!(res.groups[0].relative_path, "main.tex");

        // Old disk token must no longer match when dirty buffer overwrote it.
        let mut old_req = make_req(root, "old_token");
        old_req.dirty_buffers.insert(
            "main.tex".to_string(),
            "unsaved_token in memory\n".to_string(),
        );
        let old_res = search_project_text_blocking(old_req).unwrap();
        assert_eq!(old_res.total_matches, 0);
    }

    #[test]
    fn rejects_path_traversal_in_dirty_buffers_and_outline_entry() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(root.join("main.tex"), "hello\n").unwrap();

        let mut req = make_req(root, "hello");
        req.dirty_buffers
            .insert("../escape.tex".to_string(), "evil".to_string());
        assert!(search_project_text_blocking(req).is_err());

        let state = ProjectOutlineIndexState::default();
        let outline_req = ProjectOutlineRequest {
            project_root: root.to_string_lossy().into_owned(),
            entry_file: Some("../escape.tex".to_string()),
            dirty_buffers: HashMap::new(),
        };
        assert!(get_project_outline_blocking(outline_req, &state).is_err());
    }

    #[test]
    fn search_enforces_match_limit_and_file_size_cap() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(root.join("a.tex"), "foo\n".repeat(50)).unwrap();
        std::fs::write(root.join("big.tex"), "foo ".repeat(500)).unwrap();

        let mut req = make_req(root, "foo");
        req.max_matches = Some(10);
        req.max_file_size_bytes = Some(500);
        let res = search_project_text_blocking(req).unwrap();
        assert_eq!(res.total_matches, 10);
        assert!(res.truncated);
        assert_eq!(res.groups.len(), 1);
        assert_eq!(res.groups[0].relative_path, "a.tex");
    }

    #[test]
    fn replace_literal_preserves_dollar_signs_and_builds_hunks() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(root.join("main.tex"), "Let \\vect{x} + \\vect{y} = 0\n").unwrap();

        let req = ProjectReplaceRequest {
            project_root: root.to_string_lossy().into_owned(),
            query: "\\vect{".to_string(),
            replacement: "$\\bm{".to_string(),
            case_sensitive: true,
            whole_word: false,
            is_regex: false,
            extensions: vec![".tex".to_string()],
            dirty_buffers: HashMap::new(),
            selected_files: None,
            dry_run: true,
            max_file_size_bytes: None,
        };

        let (_, computed) = prepare_replacements(&req).unwrap();
        assert_eq!(computed.len(), 1);
        assert_eq!(computed[0].preview.replacement_count, 2);
        assert_eq!(computed[0].new_content, "Let $\\bm{x} + $\\bm{y} = 0\n");
        assert_eq!(computed[0].preview.hunks.len(), 1);
        assert_eq!(computed[0].preview.hunks[0].line, 1);
    }

    #[test]
    fn outline_follows_includes_guards_cycles_and_uses_incremental_cache() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("chapters")).unwrap();
        std::fs::write(
            root.join("main.tex"),
            "\\chapter{Intro}\n\\input{chapters/a}\n\\section{Conclusion}\n",
        )
        .unwrap();
        // Circular include back to main.tex!
        std::fs::write(
            root.join("chapters/a.tex"),
            "\\section{Methods}\n\\include{main}\n",
        )
        .unwrap();

        let state = ProjectOutlineIndexState::default();
        let req = ProjectOutlineRequest {
            project_root: root.to_string_lossy().into_owned(),
            entry_file: Some("main.tex".to_string()),
            dirty_buffers: HashMap::new(),
        };

        let first = get_project_outline_blocking(req.clone(), &state).unwrap();
        let titles: Vec<&str> = first.items.iter().map(|i| i.title.as_str()).collect();
        assert_eq!(titles, vec!["Intro", "Methods", "Conclusion"]);
        assert_eq!(first.items[1].file_path, "chapters/a.tex");
        assert_eq!(first.items[1].included_from.as_deref(), Some("main.tex"));
        assert_eq!(first.cache_misses, 2);
        assert_eq!(first.cache_hits, 0);

        // Second call hits cache for both files.
        let second = get_project_outline_blocking(req.clone(), &state).unwrap();
        assert_eq!(second.cache_hits, 2);
        assert_eq!(second.cache_misses, 0);

        // Invalidate only chapters/a.tex via watcher event.
        state.invalidate_event(&ProjectFsChangeEvent {
            root_path: root.to_string_lossy().into_owned(),
            changed: vec!["chapters/a.tex".to_string()],
            created: vec![],
            deleted: vec![],
            rescan_folders: false,
        });
        std::fs::write(root.join("chapters/a.tex"), "\\section{Updated Methods}\n").unwrap();

        let third = get_project_outline_blocking(req, &state).unwrap();
        let titles3: Vec<&str> = third.items.iter().map(|i| i.title.as_str()).collect();
        assert_eq!(titles3, vec!["Intro", "Updated Methods", "Conclusion"]);
        // main.tex was still cached; only chapters/a.tex was re-parsed!
        assert_eq!(third.cache_hits, 1);
        assert_eq!(third.cache_misses, 1);
    }

    #[test]
    fn outline_supports_typst_includes_and_dirty_buffers() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(
            root.join("main.typ"),
            "= Top\n#include \"sec.typ\"\n= End\n",
        )
        .unwrap();
        std::fs::write(root.join("sec.typ"), "== From Disk\n").unwrap();

        let state = ProjectOutlineIndexState::default();
        let mut dirty = HashMap::new();
        dirty.insert("sec.typ".to_string(), "== From Dirty Buffer\n".to_string());

        let res = get_project_outline_blocking(
            ProjectOutlineRequest {
                project_root: root.to_string_lossy().into_owned(),
                entry_file: Some("main.typ".to_string()),
                dirty_buffers: dirty,
            },
            &state,
        )
        .unwrap();
        let titles: Vec<&str> = res.items.iter().map(|i| i.title.as_str()).collect();
        assert_eq!(titles, vec!["Top", "From Dirty Buffer", "End"]);
    }
}
