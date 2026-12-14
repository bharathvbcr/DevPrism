//! Native cross-platform filesystem watcher for active desktop projects.
//!
//! Replaces the frontend's 12-second directory-polling loop with an OS-backed
//! `notify` watcher that:
//! - Filters events using the same directory and extension rules as `project_scan`
//!   so hidden directories (`.git`, `.prism`), build artifacts (`.aux`, `.synctex.gz`),
//!   and access events never wake the frontend.
//! - Debounces rapid write bursts (default 300 ms) into a single typed
//!   `project-fs-changed` Tauri event with deduplicated relative paths.
//! - Releases its OS watcher handle synchronously when stopped so Windows
//!   folder rename operations do not hit directory-lock errors.

use std::collections::{BTreeSet, HashMap};
use std::path::{Component, Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::Mutex;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use notify::{Config, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

/// Event name emitted to the frontend when watched project files change.
pub const PROJECT_FS_CHANGED_EVENT: &str = "project-fs-changed";

/// Default debounce window for coalescing rapid write bursts (250–500 ms target).
pub const DEFAULT_DEBOUNCE_MS: u64 = 300;

/// Payload emitted via `project-fs-changed` after debouncing OS events.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFsChangeEvent {
    pub root_path: String,
    pub changed: Vec<String>,
    pub created: Vec<String>,
    pub deleted: Vec<String>,
    pub rescan_folders: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PendingKind {
    Created,
    Modified,
    Removed { is_folder: bool },
}

enum WorkerMessage {
    FsEvent(Event),
    Stop,
}

/// Active OS watcher and its debounce worker thread.
pub struct ActiveWatcher {
    root_path: String,
    watcher: Option<RecommendedWatcher>,
    tx: Sender<WorkerMessage>,
    worker: Option<JoinHandle<()>>,
}

impl ActiveWatcher {
    /// Returns the watched root path string.
    pub fn root_path(&self) -> &str {
        &self.root_path
    }

    /// Synchronously release the OS watcher handle and join the debounce thread.
    pub fn stop(mut self) {
        self.stop_inner();
    }

    fn stop_inner(&mut self) {
        // Drop the OS watcher handle FIRST so directory locks (especially on
        // Windows) are released before returning to the caller.
        let _ = self.watcher.take();
        let _ = self.tx.send(WorkerMessage::Stop);
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for ActiveWatcher {
    fn drop(&mut self) {
        self.stop_inner();
    }
}

/// Tauri managed state holding the currently active project watcher, if any.
#[derive(Default)]
pub struct ProjectWatcherState(pub Mutex<Option<ActiveWatcher>>);

impl ProjectWatcherState {
    /// Stop and drop any active watcher, releasing OS directory handles.
    pub fn stop(&self) {
        let active = match self.0.lock() {
            Ok(mut guard) => guard.take(),
            Err(poisoned) => poisoned.into_inner().take(),
        };
        if let Some(watcher) = active {
            watcher.stop();
        }
    }
}

/// Normalize a filesystem event path relative to the project root and apply
/// `project_scan` directory/extension filtering rules.
///
/// Returns `None` if the path is outside the project root, inside an ignored
/// directory (`.git`, `.prism`, `node_modules`, `__pycache__`, `venv`, `env`),
/// or is a file with an ignored extension (`.aux`, `.synctex.gz`, etc.).
fn filter_relative_path(
    event_path: &Path,
    raw_root: &Path,
    canonical_root: &Path,
    is_dir_hint: bool,
) -> Option<String> {
    let rel = event_path
        .strip_prefix(canonical_root)
        .or_else(|_| event_path.strip_prefix(raw_root))
        .ok()
        .map(PathBuf::from)
        .or_else(|| {
            std::fs::canonicalize(event_path)
                .ok()
                .and_then(|canon| canon.strip_prefix(canonical_root).ok().map(PathBuf::from))
        })?;

    let mut segments: Vec<String> = Vec::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(os) => {
                let s = os.to_string_lossy().into_owned();
                if !s.is_empty() {
                    segments.push(s);
                }
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }

    if segments.is_empty() {
        return None;
    }

    // Check all parent directory segments against project_scan::skip_directory.
    for dir_seg in &segments[..segments.len() - 1] {
        if crate::project_scan::skip_directory(dir_seg) {
            return None;
        }
    }

    let last = segments.last()?;

    // Determine whether the final segment is a directory (either currently on
    // disk or hinted by the OS event kind, e.g., Remove(Folder)).
    let is_dir = is_dir_hint
        || std::fs::symlink_metadata(event_path)
            .map(|m| m.is_dir())
            .unwrap_or(false);

    if is_dir {
        if crate::project_scan::skip_directory(last) {
            return None;
        }
    } else {
        // Hidden directories that were just removed may no longer exist on disk;
        // skip any ignored directory names and ignored file extensions.
        if crate::project_scan::skip_directory(last) {
            return None;
        }
        crate::project_scan::classify(last)?;
    }

    Some(segments.join("/"))
}

fn classify_event_kind(kind: &EventKind) -> Option<PendingKind> {
    match kind {
        EventKind::Access(_) => None,
        EventKind::Create(_) => Some(PendingKind::Created),
        EventKind::Remove(remove_kind) => Some(PendingKind::Removed {
            is_folder: matches!(remove_kind, notify::event::RemoveKind::Folder),
        }),
        EventKind::Modify(notify::event::ModifyKind::Name(_)) => Some(PendingKind::Created),
        EventKind::Modify(_) | EventKind::Any | EventKind::Other => Some(PendingKind::Modified),
    }
}

fn merge_pending(existing: Option<PendingKind>, incoming: PendingKind) -> PendingKind {
    match (existing, incoming) {
        (Some(PendingKind::Created), PendingKind::Modified) => PendingKind::Created,
        (
            Some(PendingKind::Removed { is_folder: true }),
            PendingKind::Removed { is_folder: false },
        ) => PendingKind::Removed { is_folder: true },
        (_, next) => next,
    }
}

/// Resolve accumulated pending paths against the current filesystem state and
/// build a deduplicated, sorted `ProjectFsChangeEvent`.
fn flush_pending(
    root_path_str: &str,
    canonical_root: &Path,
    pending: &mut HashMap<String, PendingKind>,
) -> Option<ProjectFsChangeEvent> {
    if pending.is_empty() {
        return None;
    }

    let mut changed = BTreeSet::new();
    let mut created = BTreeSet::new();
    let mut deleted = BTreeSet::new();
    let mut rescan_folders = false;

    for (rel_path, kind) in pending.drain() {
        let full_path = canonical_root.join(&rel_path);
        match std::fs::symlink_metadata(&full_path) {
            Ok(meta) if meta.is_dir() => {
                // Only non-ignored directories reach `pending`.
                rescan_folders = true;
            }
            Ok(meta) if meta.is_file() => match kind {
                PendingKind::Created => {
                    created.insert(rel_path);
                }
                PendingKind::Modified | PendingKind::Removed { .. } => {
                    changed.insert(rel_path);
                }
            },
            Ok(_) => {
                // Symlink or special file — ignore.
            }
            Err(_) => {
                // Path no longer exists on disk.
                deleted.insert(rel_path.clone());
                if matches!(kind, PendingKind::Removed { is_folder: true })
                    || !rel_path.rsplit('/').next().unwrap_or("").contains('.')
                {
                    rescan_folders = true;
                }
            }
        }
    }

    if changed.is_empty() && created.is_empty() && deleted.is_empty() && !rescan_folders {
        return None;
    }

    Some(ProjectFsChangeEvent {
        root_path: root_path_str.to_string(),
        changed: changed.into_iter().collect(),
        created: created.into_iter().collect(),
        deleted: deleted.into_iter().collect(),
        rescan_folders,
    })
}

/// Start watching `root_path` with the given debounce duration, invoking
/// `on_event` for each coalesced batch of project file changes.
pub fn start_watching<F>(
    root_path: String,
    debounce: Duration,
    on_event: F,
) -> Result<ActiveWatcher, String>
where
    F: Fn(ProjectFsChangeEvent) + Send + 'static,
{
    let raw_root = PathBuf::from(&root_path);
    if !raw_root.is_dir() {
        return Err(format!("Cannot watch non-directory path: {}", root_path));
    }
    let canonical_root = std::fs::canonicalize(&raw_root).unwrap_or_else(|_| raw_root.clone());

    let (tx, rx) = mpsc::channel::<WorkerMessage>();
    let cb_tx = tx.clone();

    let mut watcher = RecommendedWatcher::new(
        move |res: notify::Result<Event>| {
            if let Ok(event) = res {
                let _ = cb_tx.send(WorkerMessage::FsEvent(event));
            }
        },
        Config::default(),
    )
    .map_err(|e| format!("Failed to initialize filesystem watcher: {}", e))?;

    watcher
        .watch(&canonical_root, RecursiveMode::Recursive)
        .map_err(|e| format!("Failed to watch project directory '{}': {}", root_path, e))?;

    let root_path_for_thread = root_path.clone();
    let raw_root_for_thread = raw_root;
    let canonical_root_for_thread = canonical_root;

    let worker = std::thread::Builder::new()
        .name("project-fs-watcher".into())
        .spawn(move || {
            let mut pending: HashMap<String, PendingKind> = HashMap::new();
            let mut deadline: Option<Instant> = None;

            loop {
                let msg = match deadline {
                    Some(dl) => {
                        let now = Instant::now();
                        if now >= dl {
                            if let Some(ev) = flush_pending(
                                &root_path_for_thread,
                                &canonical_root_for_thread,
                                &mut pending,
                            ) {
                                on_event(ev);
                            }
                            deadline = None;
                            continue;
                        }
                        match rx.recv_timeout(dl.saturating_duration_since(now)) {
                            Ok(m) => m,
                            Err(RecvTimeoutError::Timeout) => {
                                if let Some(ev) = flush_pending(
                                    &root_path_for_thread,
                                    &canonical_root_for_thread,
                                    &mut pending,
                                ) {
                                    on_event(ev);
                                }
                                deadline = None;
                                continue;
                            }
                            Err(RecvTimeoutError::Disconnected) => break,
                        }
                    }
                    None => match rx.recv() {
                        Ok(m) => m,
                        Err(_) => break,
                    },
                };

                match msg {
                    WorkerMessage::Stop => break,
                    WorkerMessage::FsEvent(event) => {
                        let Some(kind) = classify_event_kind(&event.kind) else {
                            continue;
                        };
                        let is_dir_hint = matches!(
                            event.kind,
                            EventKind::Create(notify::event::CreateKind::Folder)
                                | EventKind::Remove(notify::event::RemoveKind::Folder)
                        );
                        let mut added_any = false;
                        for path in &event.paths {
                            if let Some(rel) = filter_relative_path(
                                path,
                                &raw_root_for_thread,
                                &canonical_root_for_thread,
                                is_dir_hint,
                            ) {
                                let merged = merge_pending(pending.get(&rel).copied(), kind);
                                pending.insert(rel, merged);
                                added_any = true;
                            }
                        }
                        if added_any {
                            deadline = Some(Instant::now() + debounce);
                        }
                    }
                }
            }
        })
        .map_err(|e| format!("Failed to spawn project watcher thread: {}", e))?;

    Ok(ActiveWatcher {
        root_path,
        watcher: Some(watcher),
        tx,
        worker: Some(worker),
    })
}

#[tauri::command]
pub fn start_project_watcher(
    app: AppHandle,
    root_path: String,
    state: tauri::State<'_, ProjectWatcherState>,
) -> Result<(), String> {
    // Release any previous watcher handle before opening a new one.
    state.stop();

    let app_handle = app.clone();
    let active = start_watching(
        root_path,
        Duration::from_millis(DEFAULT_DEBOUNCE_MS),
        move |event| {
            if let Some(outline_state) =
                app_handle.try_state::<crate::project_search::ProjectOutlineIndexState>()
            {
                outline_state.invalidate_event(&event);
            }
            let _ = app_handle.emit(PROJECT_FS_CHANGED_EVENT, event);
        },
    )?;

    match state.0.lock() {
        Ok(mut guard) => {
            *guard = Some(active);
        }
        Err(poisoned) => {
            *poisoned.into_inner() = Some(active);
        }
    }

    Ok(())
}

#[tauri::command]
pub fn stop_project_watcher(state: tauri::State<'_, ProjectWatcherState>) -> Result<(), String> {
    state.stop();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn filter_ignores_hidden_dirs_ignored_dirs_and_build_artifacts() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let canon = std::fs::canonicalize(root).unwrap();

        // Ignored directories
        assert_eq!(
            filter_relative_path(&canon.join(".git/HEAD"), root, &canon, false),
            None
        );
        assert_eq!(
            filter_relative_path(&canon.join(".prism/build/main.pdf"), root, &canon, false),
            None
        );
        assert_eq!(
            filter_relative_path(
                &canon.join("node_modules/pkg/index.js"),
                root,
                &canon,
                false
            ),
            None
        );
        assert_eq!(
            filter_relative_path(&canon.join("__pycache__/mod.pyc"), root, &canon, false),
            None
        );
        assert_eq!(
            filter_relative_path(&canon.join("venv/lib/site.py"), root, &canon, false),
            None
        );

        // Ignored build artifact extensions
        for artifact in [
            "main.aux",
            "main.synctex.gz",
            "main.log",
            "main.fls",
            "main.bbl",
            "chapters/intro.aux",
            "script.pyc",
        ] {
            assert_eq!(
                filter_relative_path(&canon.join(artifact), root, &canon, false),
                None,
                "artifact '{artifact}' should be ignored"
            );
        }

        // Allowed project files
        assert_eq!(
            filter_relative_path(&canon.join("main.tex"), root, &canon, false),
            Some("main.tex".to_string())
        );
        assert_eq!(
            filter_relative_path(&canon.join("chapters/intro.tex"), root, &canon, false),
            Some("chapters/intro.tex".to_string())
        );
        assert_eq!(
            filter_relative_path(&canon.join("resume.typ"), root, &canon, false),
            Some("resume.typ".to_string())
        );
        assert_eq!(
            filter_relative_path(&canon.join("refs.bib"), root, &canon, false),
            Some("refs.bib".to_string())
        );
    }

    #[test]
    fn watcher_emits_debounced_events_for_source_files_and_ignores_artifacts() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join(".prism/build")).unwrap();
        std::fs::create_dir_all(root.join("chapters")).unwrap();
        std::fs::write(root.join("main.tex"), "initial").unwrap();
        std::fs::write(root.join("refs.bib"), "@article{a}").unwrap();

        let (tx, rx) = mpsc::channel::<ProjectFsChangeEvent>();
        let root_str = root.to_string_lossy().to_string();
        let watcher = start_watching(root_str.clone(), Duration::from_millis(100), move |ev| {
            let _ = tx.send(ev);
        })
        .unwrap();

        // Let the OS watcher settle, then drain any late events for the files
        // created above (FSEvents can deliver them after start_watching returns,
        // especially under load) so they cannot leak into the silence check.
        std::thread::sleep(Duration::from_millis(50));
        while rx.recv_timeout(Duration::from_millis(400)).is_ok() {}

        // Write ignored files first — must NOT emit any event.
        std::fs::write(root.join(".git/index"), "git-data").unwrap();
        std::fs::write(root.join(".prism/build/main.pdf"), "pdf-bytes").unwrap();
        std::fs::write(root.join("main.aux"), "aux-data").unwrap();
        std::fs::write(root.join("main.synctex.gz"), "synctex-data").unwrap();

        assert!(
            rx.recv_timeout(Duration::from_millis(250)).is_err(),
            "ignored directories and build artifacts must not emit watcher events"
        );

        // Rapid burst of writes to .tex, .typ, and .bib files should coalesce.
        std::fs::write(root.join("main.tex"), "v1").unwrap();
        std::fs::write(root.join("main.tex"), "v2").unwrap();
        std::fs::write(root.join("main.tex"), "v3").unwrap();
        std::fs::write(root.join("chapters/new.typ"), "= Heading").unwrap();
        std::fs::write(root.join("refs.bib"), "@article{b}").unwrap();

        let ev = rx
            .recv_timeout(Duration::from_secs(3))
            .expect("expected debounced change event");

        assert_eq!(ev.root_path, root_str);

        let all_reported: BTreeSet<String> = ev
            .changed
            .iter()
            .chain(ev.created.iter())
            .cloned()
            .collect();
        assert!(
            all_reported.contains("main.tex"),
            "expected main.tex in {ev:?}"
        );
        assert!(
            all_reported.contains("chapters/new.typ"),
            "expected chapters/new.typ in {ev:?}"
        );
        assert!(
            all_reported.contains("refs.bib"),
            "expected refs.bib in {ev:?}"
        );
        assert!(
            !all_reported.iter().any(|p| p.ends_with(".aux")
                || p.ends_with(".synctex.gz")
                || p.starts_with(".git")
                || p.starts_with(".prism")),
            "ignored paths leaked into event: {ev:?}"
        );

        // No duplicate follow-up event for the coalesced burst.
        assert!(
            rx.recv_timeout(Duration::from_millis(250)).is_err(),
            "rapid burst should coalesce into a single event"
        );

        watcher.stop();
    }

    #[test]
    fn switching_or_stopping_watcher_releases_directory_and_stops_events() {
        let dir_a = tempfile::tempdir().unwrap();
        let dir_b = tempfile::tempdir().unwrap();
        let root_a = dir_a.path().join("project_a");
        let root_a_renamed = dir_a.path().join("project_a_renamed");
        let root_b = dir_b.path().join("project_b");
        std::fs::create_dir_all(&root_a).unwrap();
        std::fs::create_dir_all(&root_b).unwrap();
        std::fs::write(root_a.join("main.tex"), "a").unwrap();
        std::fs::write(root_b.join("main.tex"), "b").unwrap();

        let state = ProjectWatcherState::default();
        let (tx_a, rx_a) = mpsc::channel::<ProjectFsChangeEvent>();
        let watcher_a = start_watching(
            root_a.to_string_lossy().to_string(),
            Duration::from_millis(80),
            move |ev| {
                let _ = tx_a.send(ev);
            },
        )
        .unwrap();
        *state.0.lock().unwrap() = Some(watcher_a);

        // Stop watcher A before renaming directory A.
        state.stop();
        assert!(state.0.lock().unwrap().is_none());

        // Directory rename must succeed without lock errors.
        std::fs::rename(&root_a, &root_a_renamed).unwrap();
        std::fs::write(root_a_renamed.join("main.tex"), "a-after-stop").unwrap();

        // Stopped watcher must not emit any events.
        assert!(
            rx_a.recv_timeout(Duration::from_millis(250)).is_err(),
            "stopped watcher must not emit events"
        );

        // Now switch to project B and confirm it watches cleanly.
        let (tx_b, rx_b) = mpsc::channel::<ProjectFsChangeEvent>();
        let watcher_b = start_watching(
            root_b.to_string_lossy().to_string(),
            Duration::from_millis(80),
            move |ev| {
                let _ = tx_b.send(ev);
            },
        )
        .unwrap();
        *state.0.lock().unwrap() = Some(watcher_b);

        std::thread::sleep(Duration::from_millis(50));
        std::fs::write(root_b.join("main.tex"), "b-updated").unwrap();

        let ev_b = rx_b
            .recv_timeout(Duration::from_secs(3))
            .expect("expected event from project B");
        assert!(
            ev_b.changed.contains(&"main.tex".to_string())
                || ev_b.created.contains(&"main.tex".to_string()),
            "expected main.tex in {ev_b:?}"
        );

        state.stop();
    }
}
