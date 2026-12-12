//! Tauri surface for the in-process Typst resume engine.
//!
//! The compiler itself lives in [`engine`], which is deliberately free of any
//! Tauri or TeX dependency so it can be built and tested on its own.

pub mod engine;
pub mod project;
pub mod sync;

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;

pub use engine::{
    TypstCompileError, TypstCompileErrorResponse, TypstCompileResult, TypstDiagnostic,
};
pub use project::ProjectWorld;
pub use sync::*;

/// Maximum number of resume compile reports retained in memory.
///
/// Bounding the map ensures abandoned compiles (where the caller never fetches
/// the companion report) cannot leak memory in long-lived desktop sessions.
const MAX_COMPILE_REPORTS: usize = 32;

/// Metadata produced by a successful `career_typst_compile` call, fetched
/// separately via `career_typst_build_report` so the PDF payload itself stays
/// pure raw binary over Tauri IPC.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct TypstBuildReport {
    pub page_count: usize,
    pub duration_ms: u64,
    pub warnings: Vec<TypstDiagnostic>,
}

#[derive(Default)]
struct ReportCache {
    entries: HashMap<String, TypstBuildReport>,
    order: VecDeque<String>,
}

impl ReportCache {
    fn insert(&mut self, compile_id: String, report: TypstBuildReport) {
        if self.entries.contains_key(&compile_id) {
            self.order.retain(|id| id != &compile_id);
        } else {
            while self.entries.len() >= MAX_COMPILE_REPORTS {
                let Some(oldest) = self.order.pop_front() else {
                    break;
                };
                self.entries.remove(&oldest);
            }
        }
        self.order.push_back(compile_id.clone());
        self.entries.insert(compile_id, report);
    }

    fn take(&mut self, compile_id: &str) -> Option<TypstBuildReport> {
        let report = self.entries.remove(compile_id);
        if report.is_some() {
            self.order.retain(|id| id != compile_id);
        }
        report
    }
}

/// Managed Tauri state holding recent resume compile metadata keyed by `compile_id`.
#[derive(Default)]
pub struct TypstReportState {
    cache: Mutex<ReportCache>,
}

impl TypstReportState {
    pub fn insert(&self, compile_id: String, report: TypstBuildReport) {
        let mut guard = match self.cache.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.insert(compile_id, report);
    }

    pub fn take(&self, compile_id: &str) -> Option<TypstBuildReport> {
        let mut guard = match self.cache.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.take(compile_id)
    }
}

/// Compile Typst resume source to raw binary PDF bytes.
///
/// Links the compiler into the host process and touches no filesystem at all.
/// Warm compiles are sub-millisecond, which is what makes live preview viable.
/// Returns raw PDF bytes via `tauri::ipc::Response` (zero JSON array overhead);
/// when `compile_id` is provided, stores the compile metadata (`page_count`,
/// `duration_ms`, `warnings`) for retrieval via `career_typst_build_report`.
#[tauri::command]
pub async fn career_typst_compile(
    state: tauri::State<'_, TypstReportState>,
    source: String,
    compile_id: Option<String>,
) -> Result<tauri::ipc::Response, engine::TypstCompileErrorResponse> {
    // Typst compilation is CPU-bound and synchronous; keep it off the async
    // runtime's worker threads.
    let result = tokio::task::spawn_blocking(move || engine::compile_resume_pdf(&source))
        .await
        .map_err(|e| engine::TypstCompileErrorResponse {
            message: format!("career_typst_compile worker panicked: {e}"),
            errors: vec![engine::TypstDiagnostic {
                severity: "error".to_string(),
                message: format!("Worker thread panicked: {e}"),
                file: None,
                line: None,
                column: None,
                hints: Vec::new(),
            }],
            warnings: Vec::new(),
            duration_ms: 0,
        })?;

    if result.success {
        if let Some(pdf_bytes) = result.pdf_bytes {
            if let Some(id) = compile_id.filter(|id| !id.is_empty()) {
                state.insert(
                    id,
                    TypstBuildReport {
                        page_count: result.page_count,
                        duration_ms: result.duration_ms,
                        warnings: result.warnings,
                    },
                );
            }
            return Ok(tauri::ipc::Response::new(pdf_bytes));
        }
    }

    let message = if let Some(first) = result.errors.first() {
        if let (Some(file), Some(line)) = (&first.file, first.line) {
            format!("{file}:{line}: {}", first.message)
        } else {
            first.message.clone()
        }
    } else {
        "Typst compilation failed".to_string()
    };

    Err(engine::TypstCompileErrorResponse {
        message,
        errors: result.errors,
        warnings: result.warnings,
        duration_ms: result.duration_ms,
    })
}

/// Retrieve and remove the stored compile report for a `career_typst_compile` run.
///
/// Mirrors `latex_build_report`: returns `None` if no report exists for `compile_id`
/// or if it was already consumed/evicted.
#[tauri::command]
pub async fn career_typst_build_report(
    state: tauri::State<'_, TypstReportState>,
    compile_id: String,
) -> Result<Option<TypstBuildReport>, String> {
    Ok(state.take(&compile_id))
}

/// Compile a Typst document that lives in a workspace project directory.
///
/// Unlike `career_typst_compile` (hermetic, single in-memory source), this
/// resolves `#import` / `read()` against the project root — reads are confined
/// to that root. Use it for user-authored `.typ` files in the editor.
#[tauri::command]
pub async fn career_typst_compile_project(
    project_dir: String,
    main_file: String,
) -> Result<TypstCompileResult, String> {
    tokio::task::spawn_blocking(move || {
        project::compile_project_pdf(std::path::Path::new(&project_dir), &main_file)
    })
    .await
    .map_err(|e| format!("career_typst_compile_project task failed: {e}"))
}

/// Compile a Typst document returning raw binary PDF bytes with in-memory buffer overlay.
///
/// Provides zero-copy binary streaming via `tauri::ipc::Response` matching `compile_latex`.
#[tauri::command]
pub async fn typst_compile_document(
    project_dir: String,
    main_file: String,
    overlay: Option<std::collections::HashMap<String, String>>,
) -> Result<tauri::ipc::Response, engine::TypstCompileErrorResponse> {
    tokio::task::spawn_blocking(move || {
        let pdf_bytes = project::compile_project_document(
            std::path::Path::new(&project_dir),
            &main_file,
            overlay,
        )?;
        Ok(tauri::ipc::Response::new(pdf_bytes))
    })
    .await
    .map_err(|e| engine::TypstCompileErrorResponse {
        message: format!("typst_compile_document worker panicked: {e}"),
        errors: vec![engine::TypstDiagnostic {
            severity: "error".to_string(),
            message: format!("Worker thread panicked: {e}"),
            file: None,
            line: None,
            column: None,
            hints: Vec::new(),
        }],
        warnings: Vec::new(),
        duration_ms: 0,
    })?
}

/// Font families the Typst engine can resolve on this machine.
///
/// Exposed so the template picker can show which fonts are actually
/// selectable rather than offering families that would silently fall back.
#[tauri::command]
pub async fn career_typst_fonts() -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(engine::available_font_families)
        .await
        .map_err(|e| format!("career_typst_fonts task failed: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_report(page_count: usize) -> TypstBuildReport {
        TypstBuildReport {
            page_count,
            duration_ms: 5,
            warnings: Vec::new(),
        }
    }

    #[test]
    fn report_state_removes_on_read() {
        let state = TypstReportState::default();
        state.insert("id-1".to_string(), sample_report(2));

        let first = state.take("id-1");
        assert_eq!(first.as_ref().map(|r| r.page_count), Some(2));
        assert!(state.take("id-1").is_none());
    }

    #[test]
    fn report_state_evicts_oldest_entries_beyond_capacity() {
        let state = TypstReportState::default();
        let total = MAX_COMPILE_REPORTS + 5;
        for i in 0..total {
            state.insert(format!("id-{i}"), sample_report(i));
        }

        // First 5 entries should have been evicted.
        for i in 0..5 {
            assert!(
                state.take(&format!("id-{i}")).is_none(),
                "expected id-{i} to be evicted"
            );
        }
        // Remaining MAX_COMPILE_REPORTS entries should still be present.
        for i in 5..total {
            let report = state.take(&format!("id-{i}"));
            assert_eq!(report.as_ref().map(|r| r.page_count), Some(i));
        }
    }
}
