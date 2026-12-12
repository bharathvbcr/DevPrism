//! Tauri surface for the in-process Typst resume engine.
//!
//! The compiler itself lives in [`engine`], which is deliberately free of any
//! Tauri or TeX dependency so it can be built and tested on its own.

pub mod engine;
pub mod project;
pub mod sync;

pub use engine::{
    TypstCompileError, TypstCompileErrorResponse, TypstCompileResult, TypstDiagnostic,
};
pub use project::ProjectWorld;
pub use sync::*;

/// Metadata header serialized as UTF-8 JSON inside the binary frame returned
/// by [`career_typst_compile`].
///
/// Wire layout: `[4-byte little-endian u32 metadata length][UTF-8 JSON metadata][raw PDF bytes]`.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct TypstCompileFrameMetadata {
    pub page_count: usize,
    pub duration_ms: u64,
    pub warnings: Vec<engine::TypstDiagnostic>,
}

/// Format the summary message for a failed [`engine::TypstCompileResult`].
fn compile_failure_message(result: &engine::TypstCompileResult) -> String {
    if let Some(first) = result.errors.first() {
        if let (Some(file), Some(line)) = (&first.file, first.line) {
            format!("{file}:{line}: {}", first.message)
        } else {
            first.message.clone()
        }
    } else {
        "Typst compilation failed".to_string()
    }
}

/// Pack a successful [`engine::TypstCompileResult`] into a length-prefixed
/// binary IPC frame, or convert a failed compile into
/// [`engine::TypstCompileErrorResponse`].
///
/// Frame layout:
/// `[4-byte little-endian u32 metadata length][UTF-8 JSON metadata][raw PDF bytes]`.
pub fn encode_framed_compile_response(
    result: &engine::TypstCompileResult,
) -> Result<Vec<u8>, engine::TypstCompileErrorResponse> {
    if !result.success {
        return Err(engine::TypstCompileErrorResponse {
            message: compile_failure_message(result),
            errors: result.errors.clone(),
            warnings: result.warnings.clone(),
            duration_ms: result.duration_ms,
        });
    }

    let Some(pdf_bytes) = result.pdf_bytes.as_deref() else {
        return Err(engine::TypstCompileErrorResponse {
            message: "Typst compilation succeeded without PDF output".to_string(),
            errors: vec![engine::TypstDiagnostic {
                severity: "error".to_string(),
                message: "Typst compilation succeeded without PDF output".to_string(),
                file: None,
                line: None,
                column: None,
                hints: Vec::new(),
            }],
            warnings: result.warnings.clone(),
            duration_ms: result.duration_ms,
        });
    };

    let metadata = TypstCompileFrameMetadata {
        page_count: result.page_count,
        duration_ms: result.duration_ms,
        warnings: result.warnings.clone(),
    };
    let meta_bytes =
        serde_json::to_vec(&metadata).map_err(|e| engine::TypstCompileErrorResponse {
            message: format!("Failed to serialize Typst compile metadata: {e}"),
            errors: vec![engine::TypstDiagnostic {
                severity: "error".to_string(),
                message: format!("Failed to serialize Typst compile metadata: {e}"),
                file: None,
                line: None,
                column: None,
                hints: Vec::new(),
            }],
            warnings: result.warnings.clone(),
            duration_ms: result.duration_ms,
        })?;

    let meta_len =
        u32::try_from(meta_bytes.len()).map_err(|_| engine::TypstCompileErrorResponse {
            message: "Typst compile metadata exceeds 4 GiB frame header limit".to_string(),
            errors: vec![engine::TypstDiagnostic {
                severity: "error".to_string(),
                message: "Typst compile metadata exceeds 4 GiB frame header limit".to_string(),
                file: None,
                line: None,
                column: None,
                hints: Vec::new(),
            }],
            warnings: result.warnings.clone(),
            duration_ms: result.duration_ms,
        })?;

    let mut frame = Vec::with_capacity(4 + meta_bytes.len() + pdf_bytes.len());
    frame.extend_from_slice(&meta_len.to_le_bytes());
    frame.extend_from_slice(&meta_bytes);
    frame.extend_from_slice(pdf_bytes);
    Ok(frame)
}

/// Compile Typst resume source to a length-prefixed binary IPC frame.
///
/// Links the compiler into the host process and touches no filesystem at all.
/// Warm compiles are sub-millisecond, which is what makes live preview viable.
/// This replaced a Tectonic subprocess that recompiled from a fresh temp
/// directory on every call.
#[tauri::command]
pub async fn career_typst_compile(
    source: String,
) -> Result<tauri::ipc::Response, engine::TypstCompileErrorResponse> {
    // Typst compilation is CPU-bound and synchronous; keep it off the async
    // runtime's worker threads.
    tokio::task::spawn_blocking(move || {
        let result = engine::compile_resume_pdf(&source);
        let frame = encode_framed_compile_response(&result)?;
        Ok(tauri::ipc::Response::new(frame))
    })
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
    })?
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
