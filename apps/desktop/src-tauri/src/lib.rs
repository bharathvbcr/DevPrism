// Test modules assert via unwrap/expect by convention; production code keeps
// both lints denied (verified: `cargo clippy --lib` is clean without this).
#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used))]
#![recursion_limit = "512"]

mod agent_process;
mod anthropic_proxy;
#[cfg(target_os = "macos")]
pub mod app_nap;
pub mod atomic_write;
mod career_db;
pub mod career_match;
pub mod career_typst;
mod claude;
mod claude_process;
mod comments;
mod cursor_agent;
mod elevation;
pub mod export;
mod google_auth;
mod groq_setup;
pub mod history;
pub mod latex;
pub mod latexdiff;
pub mod mcp;
pub(crate) mod native_agent;
mod personalization;
pub mod plugins;
mod proc;
mod project_context;
mod project_import;
pub mod project_search;
pub mod project_watcher;
mod retry;
mod semantic_layer;
mod skills;
mod slash_commands;
mod uv;
mod variants;
mod zotero;

use std::path::Path;
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_fs::FsExt;

/// Entry point for the `--tectonic-compile` subprocess mode.
/// Runs tectonic compilation in an isolated process so that C-level global state
/// (font cache, etc.) is cleaned up on exit, preventing assertion failures on retry.
pub fn tectonic_compile_subprocess(work_dir: &Path, main_file: &str) -> Result<(), String> {
    latex::compile_with_tectonic(work_dir, main_file)
}

// --- External editor detection & opening ---

#[derive(serde::Serialize, Clone)]
struct EditorInfo {
    id: String,
    name: String,
}

struct EditorDef {
    id: &'static str,
    name: &'static str,
    cli: &'static str,
}

const KNOWN_EDITORS: &[EditorDef] = &[
    EditorDef {
        id: "cursor",
        name: "Cursor",
        cli: "cursor",
    },
    EditorDef {
        id: "vscode",
        name: "VS Code",
        cli: "code",
    },
    EditorDef {
        id: "zed",
        name: "Zed",
        cli: "zed",
    },
    EditorDef {
        id: "sublime",
        name: "Sublime Text",
        cli: "subl",
    },
];

#[cfg(target_os = "macos")]
const MACOS_APP_PATHS: &[(&str, &str)] = &[
    ("cursor", "/Applications/Cursor.app"),
    ("vscode", "/Applications/Visual Studio Code.app"),
    ("zed", "/Applications/Zed.app"),
    ("sublime", "/Applications/Sublime Text.app"),
];

#[tauri::command]
fn detect_editors() -> Vec<EditorInfo> {
    KNOWN_EDITORS
        .iter()
        .filter(|e| is_editor_installed(e))
        .map(|e| EditorInfo {
            id: e.id.to_string(),
            name: e.name.to_string(),
        })
        .collect()
}

fn is_editor_installed(editor: &EditorDef) -> bool {
    #[cfg(target_os = "macos")]
    {
        if let Some((_, app_path)) = MACOS_APP_PATHS.iter().find(|(id, _)| *id == editor.id) {
            return Path::new(app_path).exists();
        }
    }
    // Fallback / Windows / Linux: check if CLI is on PATH
    which::which(editor.cli).is_ok()
}

/// Resolve a frontend-supplied file path onto the project root before handing
/// it to an editor CLI. Rejects absolute paths, `..`, and symlinks that leave
/// the project, so "open in editor" cannot be pointed at arbitrary files.
fn resolve_editor_file_target(
    project_path: &str,
    file_path: &str,
) -> Result<std::path::PathBuf, String> {
    export::resolve_project_relative(Path::new(project_path), file_path)
        .map_err(|e| format!("Cannot open file in editor: {e}"))
}

#[tauri::command]
fn open_in_editor(
    editor_id: String,
    project_path: String,
    file_path: Option<String>,
    line: Option<u32>,
) -> Result<(), String> {
    let editor = KNOWN_EDITORS
        .iter()
        .find(|e| e.id == editor_id)
        .ok_or_else(|| format!("Unknown editor: {}", editor_id))?;

    // On macOS, GUI apps don't inherit the shell's PATH, so CLI tools like
    // "code", "cursor", etc. won't be found. Use the login shell to resolve them.
    let cli_path = resolve_editor_cli(editor.cli)?;

    let mut cmd = std::process::Command::new(&cli_path);

    // Open the project folder
    cmd.arg(&project_path);

    // If a specific file is given, confine it to the project, then open it
    // (with optional line number via -g)
    if let Some(ref fp) = file_path {
        let full_path = resolve_editor_file_target(&project_path, fp)?;
        if let Some(ln) = line {
            cmd.arg("-g");
            cmd.arg(format!("{}:{}", full_path.display(), ln));
        } else {
            cmd.arg(full_path);
        }
    }

    cmd.spawn()
        .map_err(|e| format!("Failed to open {}: {}", editor.name, e))?;
    Ok(())
}

/// Resolve an editor CLI command to its full path.
/// On macOS, GUI apps lack the user's shell PATH, so we ask the login shell.
fn resolve_editor_cli(cli: &str) -> Result<String, String> {
    // First try the inherited PATH (works when launched from terminal)
    if let Ok(path) = which::which(cli) {
        return Ok(path.to_string_lossy().into_owned());
    }

    // On macOS, ask the login shell for the full PATH
    #[cfg(target_os = "macos")]
    {
        let output = std::process::Command::new("/bin/zsh")
            .args(["-l", "-c", &format!("which {}", cli)])
            .output()
            .map_err(|e| format!("Failed to resolve {}: {}", cli, e))?;
        if output.status.success() {
            let resolved = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if !resolved.is_empty() && Path::new(&resolved).exists() {
                return Ok(resolved);
            }
        }
    }

    // Fallback: return bare name and hope for the best
    Ok(cli.to_string())
}

#[cfg(target_os = "macos")]
fn set_macos_app_icon() {
    use objc2::{AnyThread, MainThreadMarker};
    use objc2_app_kit::{NSApplication, NSImage};
    use objc2_foundation::NSData;

    let icon_bytes = include_bytes!("../icons/icon.png");

    if let Some(mtm) = MainThreadMarker::new() {
        unsafe {
            let data = NSData::with_bytes(icon_bytes);
            if let Some(image) = NSImage::initWithData(NSImage::alloc(), &data) {
                let app = NSApplication::sharedApplication(mtm);
                app.setApplicationIconImage(Some(&image));
            }
        }
    }
}

/// Remove the 1px hairline macOS draws under the titlebar so the overlay
/// titlebar blends seamlessly into the app's top bar.
///
/// `NSWindow` is `MainThreadOnly`; only call this on the main thread (setup,
/// RunEvent::Ready, or a command handler — never a spawned async task).
/// `titlebarSeparatorStyle` is macOS 11.0+, at/above our deployment floor, so
/// no runtime version gate is needed.
#[cfg(target_os = "macos")]
fn hide_titlebar_separator(window: &tauri::WebviewWindow) {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSTitlebarSeparatorStyle, NSWindow};

    if MainThreadMarker::new().is_none() {
        return;
    }
    if let Ok(ptr) = window.ns_window() {
        if ptr.is_null() {
            return;
        }
        let ns: &NSWindow = unsafe { &*(ptr as *const NSWindow) };
        ns.setTitlebarSeparatorStyle(NSTitlebarSeparatorStyle::None);
    }
}

#[tauri::command]
fn create_new_window(app: tauri::AppHandle) -> Result<(), String> {
    let label = format!(
        "window-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
    );

    #[allow(unused_mut)]
    let mut builder = WebviewWindowBuilder::new(&app, &label, WebviewUrl::default())
        .title("DevPrism")
        .inner_size(1400.0, 900.0)
        .min_inner_size(800.0, 600.0)
        .zoom_hotkeys_enabled(true)
        .visible(false);

    #[cfg(target_os = "macos")]
    {
        builder = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .traffic_light_position(tauri::LogicalPosition::new(12.0, 12.0));
    }

    #[allow(unused_variables)]
    let win = builder
        .build()
        .map_err(|e| format!("Failed to create window: {}", e))?;

    #[cfg(target_os = "macos")]
    hide_titlebar_separator(&win);

    Ok(())
}

#[cfg(target_os = "windows")]
fn apply_windows_titlebar_theme(window: &tauri::WebviewWindow, dark: bool) -> Result<(), String> {
    use std::ffi::c_void;

    #[link(name = "dwmapi")]
    extern "system" {
        #[link_name = "DwmSetWindowAttribute"]
        fn dwm_set_window_attribute(
            hwnd: isize,
            dwattribute: u32,
            pvattribute: *const c_void,
            cbattribute: u32,
        ) -> i32;
    }

    #[link(name = "user32")]
    extern "system" {
        #[link_name = "SetWindowPos"]
        fn set_window_pos(
            hwnd: isize,
            hwnd_insert_after: isize,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            flags: u32,
        ) -> i32;
    }

    const DWMWA_USE_IMMERSIVE_DARK_MODE: u32 = 20;
    const SWP_NOSIZE: u32 = 0x0001;
    const SWP_NOMOVE: u32 = 0x0002;
    const SWP_NOZORDER: u32 = 0x0004;
    const SWP_NOACTIVATE: u32 = 0x0010;
    const SWP_FRAMECHANGED: u32 = 0x0020;

    let hwnd = window
        .hwnd()
        .map_err(|e| format!("Failed to resolve native window handle: {}", e))?;
    let hwnd = hwnd.0 as isize;
    let dark_value: i32 = if dark { 1 } else { 0 };
    let attr_size = std::mem::size_of_val(&dark_value) as u32;

    let mut result = unsafe {
        dwm_set_window_attribute(
            hwnd,
            DWMWA_USE_IMMERSIVE_DARK_MODE,
            &dark_value as *const _ as *const _,
            attr_size,
        )
    };
    if result < 0 {
        // Older Windows 10 builds used attribute 19 before Microsoft documented 20.
        result = unsafe {
            dwm_set_window_attribute(hwnd, 19, &dark_value as *const _ as *const _, attr_size)
        };
    }

    // Windows 11 honors explicit caption/text colors more reliably than the
    // immersive flag alone, especially after runtime theme switches.
    const DWMWA_CAPTION_COLOR: u32 = 35;
    const DWMWA_TEXT_COLOR: u32 = 36;
    let caption_color: u32 = if dark { 0x0010_1010 } else { 0x00F9_F9F9 };
    let text_color: u32 = if dark { 0x00FF_FFFF } else { 0x0000_0000 };
    unsafe {
        let _ = dwm_set_window_attribute(
            hwnd,
            DWMWA_CAPTION_COLOR,
            &caption_color as *const _ as *const _,
            std::mem::size_of_val(&caption_color) as u32,
        );
        let _ = dwm_set_window_attribute(
            hwnd,
            DWMWA_TEXT_COLOR,
            &text_color as *const _ as *const _,
            std::mem::size_of_val(&text_color) as u32,
        );
        let _ = set_window_pos(
            hwnd,
            0,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
        );
    }

    if result < 0 {
        return Err(format!(
            "Failed to update Windows title bar theme: HRESULT 0x{:08X}",
            result as u32
        ));
    }

    Ok(())
}

#[tauri::command]
fn set_native_window_theme(window: tauri::WebviewWindow, theme: String) -> Result<(), String> {
    let theme = theme.trim().to_ascii_lowercase();
    let dark = theme == "dark";
    let tauri_theme = if dark {
        tauri::Theme::Dark
    } else {
        tauri::Theme::Light
    };

    window
        .set_theme(Some(tauri_theme))
        .map_err(|e| format!("Failed to set window theme: {}", e))?;

    #[cfg(target_os = "windows")]
    apply_windows_titlebar_theme(&window, dark)?;

    Ok(())
}

#[tauri::command]
fn allow_project_directory(app: tauri::AppHandle, root_path: String) -> Result<(), String> {
    let fs_scope = app.fs_scope();
    fs_scope
        .allow_directory(&root_path, true)
        .map_err(|e| format!("Failed to allow project directory: {}", e))?;

    let asset_scope = app.state::<tauri::scope::Scopes>();
    asset_scope
        .allow_directory(&root_path, true)
        .map_err(|e| format!("Failed to allow project assets: {}", e))?;

    Ok(())
}

/// Mirrors the webview's project-file classification (`fs-shared.ts`) so the
/// whole tree can be scanned in one IPC round trip instead of one `read_dir`
/// per directory plus one `stat` per file.
mod project_scan {
    #[derive(serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ScannedFile {
        pub relative_path: String,
        pub absolute_path: String,
        pub r#type: &'static str,
        pub file_size: u64,
        pub mtime_ms: u64,
    }

    #[derive(serde::Serialize)]
    pub struct ScanResult {
        pub files: Vec<ScannedFile>,
        pub folders: Vec<String>,
    }

    const IGNORED_DIRECTORY_NAMES: [&str; 4] = ["node_modules", "__pycache__", "venv", "env"];

    /// Same file `IGNORED_EXTENSIONS` is imported from in `src/lib/tauri/fs-shared.ts`.
    fn ignored_extensions() -> &'static [String] {
        static EXTENSIONS: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();
        EXTENSIONS.get_or_init(|| {
            // Compile-time JSON. `classify_matches_fs_shared_ts_rules` parses the
            // same file, so a bad list fails the test rather than shipping quietly.
            #[allow(clippy::expect_used)]
            serde_json::from_str(include_str!("../../src/lib/tauri/ignored-extensions.json"))
                .expect("ignored-extensions.json must be a JSON array of strings")
        })
    }

    const IMAGE_EXTENSIONS: [&str; 7] = [".png", ".jpg", ".jpeg", ".gif", ".svg", ".bmp", ".webp"];

    /// Keep in sync with `STYLE_EXTENSIONS` in `src/lib/tauri/fs-shared.ts`.
    const STYLE_EXTENSIONS: [&str; 8] = [
        ".sty", ".cls", ".bst", ".def", ".cfg", ".fd", ".dtx", ".ins",
    ];

    pub(crate) fn skip_directory(name: &str) -> bool {
        name.starts_with('.')
            || IGNORED_DIRECTORY_NAMES.contains(&name.to_ascii_lowercase().as_str())
    }

    pub(crate) fn classify(name: &str) -> Option<&'static str> {
        let lower = name.to_ascii_lowercase();
        for ext in ignored_extensions() {
            if lower.ends_with(ext) {
                return None;
            }
        }
        if lower.ends_with(".tex") || lower.ends_with(".ltx") {
            return Some("tex");
        }
        if lower.ends_with(".typ") {
            return Some("typst");
        }
        if lower.ends_with(".bib") {
            return Some("bib");
        }
        if lower.ends_with(".pdf") {
            return Some("pdf");
        }
        for ext in IMAGE_EXTENSIONS {
            if lower.ends_with(ext) {
                return Some("image");
            }
        }
        for ext in STYLE_EXTENSIONS {
            if lower.ends_with(ext) {
                return Some("style");
            }
        }
        Some("other")
    }

    #[allow(clippy::only_used_in_recursion)]
    pub fn walk(
        _root: &std::path::Path,
        dir: &std::path::Path,
        prefix: &str,
        files: &mut Vec<ScannedFile>,
        folders: &mut Vec<String>,
    ) -> std::io::Result<()> {
        let mut entries: Vec<std::fs::DirEntry> =
            std::fs::read_dir(dir)?.collect::<Result<Vec<_>, _>>()?;
        entries.sort_by_key(|e| e.file_name());

        for entry in entries {
            let entry_path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            let relative_path = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{}/{}", prefix, name)
            };

            let file_type = entry.file_type()?;
            if file_type.is_dir() {
                if skip_directory(&name) {
                    continue;
                }
                folders.push(relative_path.clone());
                walk(_root, &entry_path, &relative_path, files, folders)?;
            } else if file_type.is_file() {
                let Some(r#type) = classify(&name) else {
                    continue;
                };
                // Only pay for metadata where the size matters to the UI.
                let file_size = if r#type == "image" || r#type == "other" {
                    entry.metadata().map(|m| m.len()).unwrap_or(0)
                } else {
                    0
                };
                let mtime_ms = super::modified_ms(&entry_path);
                files.push(ScannedFile {
                    relative_path,
                    absolute_path: entry_path.to_string_lossy().into_owned(),
                    r#type,
                    file_size,
                    mtime_ms,
                });
            }
        }
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn classify_matches_fs_shared_ts_rules() {
            assert_eq!(classify("main.tex"), Some("tex"));
            assert_eq!(classify("chapter.TEX"), Some("tex"));
            assert_eq!(classify("paper.ltx"), Some("tex"));
            assert_eq!(classify("refs.bib"), Some("bib"));
            assert_eq!(classify("output.pdf"), Some("pdf"));
            assert_eq!(classify("figure.png"), Some("image"));
            assert_eq!(classify("figure.PNG"), Some("image"));
            assert_eq!(classify("custom.sty"), Some("style"));
            assert_eq!(classify("notes.md"), Some("other"));
            assert_eq!(classify("script.py"), Some("other"));
            // A user reference named `.bin` stays visible unless the shared list says otherwise.
            assert_eq!(classify("reference.bin"), Some("other"));
            assert_eq!(classify("weights.BIN"), Some("other"));
            let listed: Vec<String> =
                serde_json::from_str(include_str!("../../src/lib/tauri/ignored-extensions.json"))
                    .unwrap();
            assert!(
                !listed.iter().any(|ext| ext.eq_ignore_ascii_case(".bin")),
                ".bin is hidden only when the shared list names it"
            );
            for ext in &listed {
                assert_eq!(classify(&format!("sample{ext}")), None, "{ext}");
            }

            // Compiled artifacts are dropped entirely.
            for artifact in [
                "main.aux",
                "main.synctex.gz",
                "module.pyc",
                "module.pyo",
                "native.pyd",
                "lib.so",
                "app.exe",
                "obj.o",
                "lib.dylib",
                "main.fls",
                "main.bbl",
            ] {
                assert_eq!(classify(artifact), None, "{}", artifact);
            }
        }

        #[test]
        fn skip_directory_matches_fs_shared_ts_rules() {
            assert!(skip_directory(".git"));
            assert!(skip_directory(".venv"));
            assert!(skip_directory("node_modules"));
            assert!(skip_directory("__pycache__"));
            assert!(skip_directory("venv"));
            assert!(skip_directory("ENV"));
            assert!(!skip_directory("chapters"));
            assert!(!skip_directory("figures"));
        }

        #[test]
        fn walk_skips_generated_directories_and_artifacts() {
            let tmp =
                std::env::temp_dir().join(format!("devprism-scan-test-{}", std::process::id()));
            let project = tmp.join("project");
            std::fs::create_dir_all(project.join("__pycache__")).unwrap();
            std::fs::create_dir_all(project.join(".git")).unwrap();
            std::fs::create_dir_all(project.join("chapters")).unwrap();

            std::fs::write(project.join("main.tex"), "").unwrap();
            std::fs::write(project.join("compiled.pyc"), b"junk").unwrap();
            std::fs::write(project.join("__pycache__/x.pyc"), b"junk").unwrap();
            std::fs::write(project.join(".git/config"), b"junk").unwrap();
            std::fs::write(project.join("chapters/intro.tex"), "").unwrap();

            let mut files = Vec::new();
            let mut folders = Vec::new();
            walk(&project, &project, "", &mut files, &mut folders).unwrap();

            let paths: Vec<String> = files.iter().map(|f| f.relative_path.clone()).collect();
            // Depth-first walk with per-directory name sorting.
            assert_eq!(paths, ["chapters/intro.tex", "main.tex"]);
            assert_eq!(folders, ["chapters"]);
            assert!(files.iter().all(|f| f.mtime_ms > 0));

            std::fs::remove_dir_all(&tmp).ok();
        }
    }
}

pub mod close_guard {
    #[derive(Debug, Default, Clone, Copy, PartialEq, Eq, serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct UnsavedCounts {
        pub dirty_count: usize,
        pub conflict_count: usize,
    }

    #[derive(Debug, Default)]
    struct UnsavedInner {
        dirty_count: usize,
        conflict_count: usize,
        allow_close: bool,
    }

    /// Tracks unsaved and conflicted buffer counts reported by the frontend so
    /// `WindowEvent::CloseRequested` can intercept native OS closes without racing
    /// the webview.
    #[derive(Default)]
    pub struct UnsavedState {
        inner: std::sync::Mutex<UnsavedInner>,
    }

    impl UnsavedState {
        pub fn set_counts(&self, dirty_count: usize, conflict_count: usize) {
            if let Ok(mut guard) = self.inner.lock() {
                guard.dirty_count = dirty_count;
                guard.conflict_count = conflict_count;
                if dirty_count > 0 || conflict_count > 0 {
                    guard.allow_close = false;
                }
            }
        }

        pub fn snapshot(&self) -> UnsavedCounts {
            self.inner
                .lock()
                .map(|guard| UnsavedCounts {
                    dirty_count: guard.dirty_count,
                    conflict_count: guard.conflict_count,
                })
                .unwrap_or_default()
        }

        pub fn should_prevent_close(&self) -> bool {
            self.inner
                .lock()
                .map(|guard| {
                    !guard.allow_close && (guard.dirty_count > 0 || guard.conflict_count > 0)
                })
                .unwrap_or(false)
        }

        pub fn mark_allow_close(&self) {
            if let Ok(mut guard) = self.inner.lock() {
                guard.allow_close = true;
            }
        }
    }

    #[tauri::command]
    pub fn set_unsaved_state(
        state: tauri::State<'_, UnsavedState>,
        dirty_count: usize,
        conflict_count: usize,
    ) -> Result<(), String> {
        state.set_counts(dirty_count, conflict_count);
        Ok(())
    }

    #[tauri::command]
    pub fn confirm_window_close(
        window: tauri::WebviewWindow,
        state: tauri::State<'_, UnsavedState>,
    ) -> Result<(), String> {
        state.mark_allow_close();
        window
            .close()
            .map_err(|e| format!("Failed to close window: {e}"))
    }
}

#[tauri::command]
async fn scan_project_folder(root_path: String) -> Result<project_scan::ScanResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = std::path::PathBuf::from(&root_path);
        if !root.is_dir() {
            return Err(format!("Not a directory: {}", root_path));
        }
        let mut files = Vec::new();
        let mut folders = Vec::new();
        project_scan::walk(&root, &root, "", &mut files, &mut folders)
            .map_err(|e| format!("Failed to scan project folder: {}", e))?;
        Ok(project_scan::ScanResult { files, folders })
    })
    .await
    .map_err(|e| format!("Scan task failed: {}", e))?
}

#[derive(serde::Serialize)]
struct ProjectCandidate {
    path: String,
    name: String,
    last_modified: u64,
    has_main_tex: bool,
}

pub(crate) fn modified_ms(path: &Path) -> u64 {
    std::fs::metadata(path)
        .and_then(|metadata| metadata.modified())
        .ok()
        .and_then(|modified| modified.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn has_tex_file(dir: &Path) -> bool {
    if dir.join("main.tex").is_file() || dir.join("document.tex").is_file() {
        return true;
    }

    std::fs::read_dir(dir)
        .ok()
        .into_iter()
        .flat_map(|entries| entries.flatten())
        .any(|entry| {
            let path = entry.path();
            if !path.is_file() {
                return false;
            }
            matches!(
                path.extension()
                    .and_then(|ext| ext.to_str())
                    .map(|ext| ext.to_ascii_lowercase())
                    .as_deref(),
                Some("tex" | "ltx")
            )
        })
}

fn project_modified_ms(dir: &Path) -> u64 {
    let mut latest = modified_ms(dir);
    for relative in [
        "main.tex",
        "document.tex",
        ".prism/build/main.pdf",
        ".claudeprism/history.git/.git/refs/heads/master",
    ] {
        latest = latest.max(modified_ms(&dir.join(relative)));
    }

    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                latest = latest.max(modified_ms(&path));
            }
        }
    }

    latest
}

#[tauri::command]
fn list_default_projects() -> Result<Vec<ProjectCandidate>, String> {
    let Some(home) = dirs::home_dir() else {
        return Ok(Vec::new());
    };

    let base = home.join("Documents").join("DevPrism");
    if !base.is_dir() {
        return Ok(Vec::new());
    }

    let mut projects = Vec::new();
    let entries = std::fs::read_dir(&base)
        .map_err(|e| format!("Failed to read default project directory: {}", e))?;

    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }

        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') || !has_tex_file(&path) {
            continue;
        }

        projects.push(ProjectCandidate {
            path: path.to_string_lossy().to_string(),
            name,
            last_modified: project_modified_ms(&path),
            has_main_tex: path.join("main.tex").is_file() || path.join("document.tex").is_file(),
        });
    }

    projects.sort_by_key(|p| std::cmp::Reverse(p.last_modified));
    Ok(projects)
}

// --- Debug logging from JS (survives white-screen crashes) ---

#[tauri::command]
fn js_log(msg: String) {
    eprintln!("[js] {}", msg);
}

// --- Debug window ---

#[tauri::command]
fn open_debug_window(app: tauri::AppHandle) -> Result<(), String> {
    // If a debug window already exists, just focus it
    if let Some(win) = app.get_webview_window("debug") {
        win.set_focus().map_err(|e| e.to_string())?;
        return Ok(());
    }

    let url = WebviewUrl::App("index.html?debug=1".into());
    WebviewWindowBuilder::new(&app, "debug", url)
        .title("DevPrism — Debug")
        .inner_size(560.0, 700.0)
        .min_inner_size(400.0, 400.0)
        .zoom_hotkeys_enabled(true)
        .visible(true)
        .build()
        .map_err(|e| format!("Failed to create debug window: {}", e))?;

    Ok(())
}

// --- System info for debug panel & bug reports ---

#[derive(serde::Serialize)]
struct SystemInfo {
    os: String,
    os_version: String,
    arch: String,
    app_version: String,
}

#[tauri::command]
fn get_system_info(app: tauri::AppHandle) -> SystemInfo {
    // Get OS version from uname on unix, or fallback to "unknown"
    let os_version = {
        #[cfg(unix)]
        {
            std::process::Command::new("uname")
                .arg("-r")
                .output()
                .ok()
                .and_then(|o| String::from_utf8(o.stdout).ok())
                .map(|s| s.trim().to_string())
                .unwrap_or_else(|| "unknown".to_string())
        }
        #[cfg(not(unix))]
        {
            "unknown".to_string()
        }
    };

    SystemInfo {
        os: std::env::consts::OS.to_string(),
        os_version,
        arch: std::env::consts::ARCH.to_string(),
        app_version: app.package_info().version.to_string(),
    }
}

// --- Clipboard file paths (for Cmd+V paste in file tree) ---

#[tauri::command]
async fn read_clipboard_file_paths() -> Result<Vec<String>, String> {
    #[cfg(target_os = "macos")]
    {
        tokio::task::spawn_blocking(|| {
            let script = concat!(
                "set thePaths to \"\"\n",
                "try\n",
                "\tset theFiles to the clipboard as \u{00ab}class furl\u{00bb}\n",
                "\tset thePaths to POSIX path of theFiles\n",
                "on error\n",
                "\ttry\n",
                "\t\trepeat with f in (the clipboard as list)\n",
                "\t\t\ttry\n",
                "\t\t\t\tset thePaths to thePaths & POSIX path of (f as \u{00ab}class furl\u{00bb}) & linefeed\n",
                "\t\t\tend try\n",
                "\t\tend repeat\n",
                "\tend try\n",
                "end try\n",
                "return thePaths",
            );

            let output = std::process::Command::new("osascript")
                .arg("-e")
                .arg(script)
                .output()
                .map_err(|e| e.to_string())?;

            let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if stdout.is_empty() {
                Ok(vec![])
            } else {
                Ok(stdout.lines().filter(|l| !l.is_empty()).map(|s| s.to_string()).collect())
            }
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(vec![])
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
/// The app's complete command surface.
///
/// Extracted from `run()` so `tests/ipc.rs` can assert, statically, that every
/// command the frontend invokes is registered here.
///
/// Not generic over the runtime: many commands take a concrete `AppHandle` or
/// `WebviewWindow` (i.e. `Wry`), so this list cannot be built on Tauri's
/// `MockRuntime`. The IPC tests therefore register their own runtime-agnostic
/// subset and rely on the static check to catch drift.
pub fn command_handler() -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static
{
    tauri::generate_handler![
        create_new_window,
        set_native_window_theme,
        allow_project_directory,
        list_default_projects,
        scan_project_folder,
        project_watcher::start_project_watcher,
        project_watcher::stop_project_watcher,
        project_search::search_project_text,
        project_search::replace_project_text,
        project_search::get_project_outline,
        latex::check_tectonic_bundle,
        project_import::import_zip_project,
        project_import::import_loose_files,
        project_import::clone_git_project,
        variants::diff_variant,
        variants::variant_list,
        variants::variant_get,
        variants::variant_create,
        variants::variant_update,
        variants::variant_delete,
        variants::variant_bind_jd,
        native_agent::manvi_resume_bridge::manvi_tailor_resume,
        native_agent::manvi_resume_bridge::manvi_approve_action,
        native_agent::manvi_resume_bridge::manvi_send_approval,
        native_agent::manvi_resume_bridge::manvi_cancel_run,
        native_agent::manvi_resume_bridge::manvi_check_status,
        career_match::tailor::vani_parse_job_description,
        career_match::tailor::vani_plan_tailoring,
        career_match::tailor::vani_generate_variant,
        career_db::career_list_blocks,
        career_db::career_upsert_block,
        career_db::career_delete_block,
        career_db::career_list_personas,
        career_db::career_upsert_persona,
        career_db::career_delete_persona,
        career_db::career_upsert_kb_source,
        career_db::career_list_kb_sources,
        career_db::career_list_kb_chunks,
        career_db::career_count_kb_chunks_missing_embeddings,
        career_db::career_delete_kb_source,
        career_db::career_store_embeddings,
        career_db::career_vector_search,
        career_db::career_save_run,
        career_db::career_list_runs,
        career_db::career_upsert_known_project,
        career_db::career_remove_known_project,
        career_db::career_list_known_projects,
        mcp::mcp_list_tools,
        mcp::mcp_list_resources,
        mcp::mcp_get_task_status,
        mcp::mcp_cancel_task,
        detect_editors,
        open_in_editor,
        js_log,
        read_clipboard_file_paths,
        latex::compile_latex,
        latex::synctex_edit,
        latex::synctex_forward,
        latex::detect_texlive,
        latex::latex_build_report,
        latex::latex_raw_log,
        career_typst::career_typst_compile,
        career_typst::career_typst_build_report,
        career_typst::career_typst_compile_project,
        career_typst::career_typst_fonts,
        career_typst::typst_compile_document,
        career_typst::typst_sync_forward,
        career_typst::typst_sync_inverse,
        latexdiff::detect_latexdiff,
        latexdiff::latexdiff_generate,
        export::export_document,
        claude::check_claude_status,
        claude::install_claude_cli,
        claude::login_claude,
        claude::save_anthropic_api_key,
        claude::verify_openai_compatible_api_key,
        claude::list_openai_compatible_models,
        claude::list_openai_compatible_credential_models,
        claude::clear_anthropic_api_key,
        claude::list_openai_compatible_credentials,
        claude::delete_openai_compatible_credential,
        claude::set_active_openai_compatible_credential,
        claude::execute_claude_code,
        claude::continue_claude_code,
        claude::resume_claude_code,
        claude::cancel_claude_execution,
        claude::interrupt_claude_execution,
        claude::run_shell_command,
        claude::migrate_project_sessions,
        claude::get_claude_fast_mode,
        claude::set_claude_fast_mode,
        claude::list_claude_sessions,
        claude::generate_claude_session_title,
        claude::load_session_history,
        claude::delete_claude_session,
        zotero::zotero_start_oauth,
        zotero::zotero_complete_oauth,
        zotero::zotero_cancel_oauth,
        history::history_init,
        history::history_snapshot,
        history::history_list,
        history::history_diff,
        history::history_file_at,
        history::history_restore,
        history::history_add_label,
        history::history_remove_label,
        history::history_compact,
        slash_commands::slash_commands_list,
        slash_commands::slash_command_get,
        slash_commands::slash_command_save,
        slash_commands::slash_command_delete,
        skills::install_scientific_skills,
        skills::install_scientific_skills_global,
        skills::import_skill_from_folder,
        skills::install_bundled_skills,
        skills::create_custom_skill,
        skills::create_skill_from_markdown,
        project_context::count_project_context,
        personalization::record_personalization_event,
        personalization::sync_identity_profile,
        personalization::get_personalization_profile,
        personalization::set_personalization_enabled,
        personalization::clear_personalization_profile,
        semantic_layer::sync_semantic_layer_config,
        semantic_layer::semantic_cache_lookup,
        semantic_layer::semantic_cache_store,
        semantic_layer::semantic_cache_clear,
        native_agent::run_native_agent,
        native_agent::deliver_cached_native_reply,
        native_agent::inline_transform_text,
        native_agent::ai_complete,
        native_agent::ai_embed,
        native_agent::ai_resolve_embed_model,
        native_agent::ai_complete_stream,
        native_agent::ai_cancel_request,
        native_agent::ai_caption,
        native_agent::stop_native_agent,
        native_agent::answer_native_agent_question,
        native_agent::clear_native_session,
        native_agent::list_ollama_models,
        native_agent::ollama_status,
        native_agent::ollama_ps,
        native_agent::ollama_model_capabilities,
        native_agent::pull_ollama_model,
        native_agent::delete_ollama_model,
        native_agent::copy_ollama_model,
        groq_setup::check_groq_cli_status,
        groq_setup::install_groq_cli,
        groq_setup::verify_groq_api_key,
        groq_setup::save_groq_api_key,
        groq_setup::list_groq_models,
        cursor_agent::setup::check_cursor_cli_status,
        cursor_agent::setup::install_cursor_cli,
        cursor_agent::setup::login_cursor_cli,
        cursor_agent::setup::save_cursor_api_key,
        cursor_agent::stream_spawn::execute_cursor_agent,
        cursor_agent::stream_spawn::resume_cursor_agent,
        cursor_agent::stream_spawn::cancel_cursor_agent,
        skills::check_skills_installed,
        skills::list_installed_skills,
        skills::delete_installed_skill,
        skills::uninstall_scientific_skills,
        skills::get_skill_categories,
        skills::get_skill_content,
        uv::check_uv_status,
        uv::install_uv,
        uv::setup_project_venv,
        uv::uv_add_packages,
        uv::uv_run_command,
        comments::comments_list,
        comments::comments_add,
        comments::comments_update,
        comments::comments_reply,
        comments::comments_start_watcher,
        comments::comments_stop_watcher,
        get_system_info,
        open_debug_window,
        atomic_write::write_file_if_unmodified,
        close_guard::set_unsaved_state,
        close_guard::confirm_window_close,
    ]
}

pub fn run() {
    // Load .env file (walks up from cwd to find it)
    let _ = dotenvy::dotenv();

    #[allow(clippy::expect_used)]
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_process::init())
        .manage(claude::ClaudeProcessState::default())
        .manage(latex::LatexCompilerState::default())
        .manage(career_typst::TypstReportState::default())
        .manage(history::HistoryState::default())
        .manage(zotero::ZoteroOAuthState::default())
        .manage(comments::CommentsWatcherState::default())
        .manage(project_watcher::ProjectWatcherState::default())
        .manage(project_search::ProjectOutlineIndexState::default())
        .manage(close_guard::UnsavedState::default())
        .manage(career_db::CareerDbState::default())
        .manage(mcp::McpServerState::new(career_db::CareerDbState::default()))
        .setup(|app| {
            // Safety net: force-show the main window after a timeout if the
            // frontend JS never calls `getCurrentWindow().show()`.
            // This prevents the window from staying permanently hidden when
            // WKWebView fails to execute JS (e.g. WebKit top-level-await bug
            // on macOS 12). See https://bugs.webkit.org/show_bug.cgi?id=242740
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(8)).await;
                if let Some(window) = handle.get_webview_window("main") {
                    if !window.is_visible().unwrap_or(true) {
                        eprintln!("[safety] Main window still hidden after 8s, force-showing");
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                }
            });

            // Push notifications for career.db commits made outside the UI's
            // own connection (in-app MCP server, `--mcp-stdio` process), so
            // Career surfaces can refetch instead of serving stale data.
            let watch_handle = app.handle().clone();
            if let Err(e) = std::thread::Builder::new()
                .name("career-db-watcher".into())
                .spawn(move || career_db::watch_external_changes(watch_handle))
            {
                eprintln!("[career_db] failed to spawn change watcher: {e}");
            }
            Ok(())
        })
        .invoke_handler(command_handler())
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        match event {
            // Set the dock icon after the app is fully initialized.
            // Doing this in setup() causes SIGBUS on first launch from signed
            // binaries due to Gatekeeper App Translocation (#38).
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Ready => {
                set_macos_app_icon();
                // Main window is declared in tauri.conf.json (not built in Rust),
                // so Ready is the correct main-thread hook to polish its titlebar.
                if let Some(win) = app_handle.get_webview_window("main") {
                    hide_titlebar_separator(&win);
                }
            }
            // Workaround: WKWebView sometimes fails to repaint after the app
            // returns from background, leaving a black screen.  We apply two
            // complementary fixes on focus-restore:
            //   1. Nudge the window size by 1 px and back (forces native
            //      compositing layer to re-composite).
            //   2. Trigger a DOM reflow via JS (forces WKWebView render tree
            //      rebuild without losing app state).
            // Either one alone may not cover all cases.
            // See https://github.com/tauri-apps/tauri/issues/5226
            //     https://github.com/tauri-apps/tauri/issues/14843
            tauri::RunEvent::WindowEvent {
                ref label,
                event: tauri::WindowEvent::Focused(true),
                ..
            } => {
                if let Some(window) = app_handle.get_webview_window(label) {
                    // macOS: nudge window size to fix black screen after wake/focus
                    // See https://github.com/tauri-apps/tauri/issues/5226
                    #[cfg(target_os = "macos")]
                    {
                        if let Ok(size) = window.inner_size() {
                            let _ = window.set_size(tauri::Size::Physical(tauri::PhysicalSize {
                                width: size.width + 1,
                                height: size.height,
                            }));
                            let _ = window.set_size(tauri::Size::Physical(size));
                        }
                        let _ = window.eval(
                            "document.body.style.display='none';\
                             document.body.offsetHeight;\
                             document.body.style.display='';",
                        );
                    }
                    let _ = window.emit("window-focus-restored", ());
                }
            }
            tauri::RunEvent::WindowEvent {
                ref label,
                event: tauri::WindowEvent::CloseRequested { api, .. },
                ..
            } => {
                let unsaved = app_handle.state::<close_guard::UnsavedState>();
                if unsaved.should_prevent_close() {
                    api.prevent_close();
                    if let Some(window) = app_handle.get_webview_window(label) {
                        let counts = unsaved.snapshot();
                        let _ = window.emit("window-close-requested", counts);
                    }
                }
            }
            tauri::RunEvent::WindowEvent {
                label,
                event: tauri::WindowEvent::Destroyed,
                ..
            } => {
                // Kill Claude process associated with this window
                let claude_state = app_handle.state::<claude::ClaudeProcessState>();
                let label_clone = label.clone();
                let state_clone = claude_state.inner().clone();
                tauri::async_runtime::spawn(async move {
                    claude::kill_process_for_window(&state_clone, &label_clone).await;
                    cursor_agent::cleanup_all_acp_sessions().await;
                });

                // Quit the app when the last window is closed
                if app_handle.webview_windows().is_empty() {
                    app_handle.exit(0);
                }
            }
            tauri::RunEvent::ExitRequested { api, code, .. } => {
                let unsaved = app_handle.state::<close_guard::UnsavedState>();
                if code.is_none() && unsaved.should_prevent_close() {
                    api.prevent_exit();
                    if let Some(window) = app_handle.get_webview_window("main") {
                        let counts = unsaved.snapshot();
                        let _ = window.emit("window-close-requested", counts);
                    }
                    return;
                }

                // Stop active project filesystem watcher
                let watcher_state = app_handle.state::<project_watcher::ProjectWatcherState>();
                watcher_state.stop();

                // Clean up LaTeX build temp directories
                let latex_state = app_handle.state::<latex::LatexCompilerState>();
                let state_clone = latex_state.inner().clone();
                tauri::async_runtime::spawn(async move {
                    latex::cleanup_all_builds(&state_clone).await;
                });
            }
            _ => {}
        }
    });
}

#[cfg(test)]
mod editor_target_tests {
    use super::*;

    #[test]
    fn resolves_a_file_inside_the_project() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("main.tex"), "x").unwrap();
        let got = resolve_editor_file_target(&dir.path().to_string_lossy(), "./main.tex").unwrap();
        assert!(got.ends_with("main.tex"));
    }

    #[test]
    fn rejects_paths_that_leave_the_project() {
        let dir = tempfile::tempdir().unwrap();
        for bad in ["../escape.tex", "/etc/passwd", "-flag.tex"] {
            let err = resolve_editor_file_target(&dir.path().to_string_lossy(), bad).unwrap_err();
            assert!(
                err.contains("Cannot open file in editor"),
                "'{bad}' must be refused at the seam, got: {err}"
            );
        }
    }

    #[test]
    fn unsaved_state_guards_close_until_confirmed_or_clean() {
        let state = close_guard::UnsavedState::default();
        assert!(!state.should_prevent_close());

        state.set_counts(2, 0);
        assert!(state.should_prevent_close());
        assert_eq!(
            state.snapshot(),
            close_guard::UnsavedCounts {
                dirty_count: 2,
                conflict_count: 0,
            }
        );

        state.mark_allow_close();
        assert!(!state.should_prevent_close());

        // New edits re-arm the close guard.
        state.set_counts(0, 1);
        assert!(state.should_prevent_close());

        // Clearing both counts disarms the guard.
        state.set_counts(0, 0);
        assert!(!state.should_prevent_close());
    }
}
