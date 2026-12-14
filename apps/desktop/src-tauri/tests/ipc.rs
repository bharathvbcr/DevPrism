//! Headless integration tests over the real Tauri IPC layer.
//!
//! The unit tests call engine functions directly, which skips everything the
//! app actually goes through: command registration, argument deserialization
//! (the frontend sends camelCase; Rust declares snake_case), `spawn_blocking`
//! on Tauri's runtime, and result serialization back to the webview.
//!
//! These tests build a real `App` on Tauri's `MockRuntime` and dispatch
//! commands using the exact JSON payloads the TypeScript call sites send. A
//! renamed parameter or a serde shape the frontend cannot read fails here
//! instead of at runtime in front of a user.
//!
//! Registration is checked separately and statically against the app's real
//! `command_handler()`, because that list is `Wry`-typed and cannot be built
//! on `MockRuntime` — see `every_command_the_frontend_calls_is_registered`.

// Integration-test asserts panic via unwrap by convention; production keeps
// both lints denied (this file is its own crate root).
#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used))]

use serde_json::{json, Value};
use tauri::test::MockRuntime;
use tauri::test::{mock_builder, mock_context, noop_assets, INVOKE_KEY};
use tauri::webview::InvokeRequest;
use tauri::{ipc::CallbackFn, App, WebviewWindow};

/// Commands exercised over real IPC here.
///
/// A subset rather than the app's full `command_handler()`: many commands take
/// a concrete `AppHandle`/`WebviewWindow` (i.e. `Wry`) and cannot be built on
/// `MockRuntime`. `every_command_the_frontend_calls_is_registered` covers the
/// full list statically, and `ipc_tested_commands_are_registered_in_the_app`
/// makes sure this subset never drifts out of the real handler.
const IPC_TESTED_COMMANDS: &[&str] = &[
    "career_typst_compile",
    "career_typst_build_report",
    "career_typst_compile_project",
    "career_typst_fonts",
    "typst_compile_document",
    "typst_sync_forward",
    "typst_sync_inverse",
    "export_document",
    "compile_latex",
    "detect_latexdiff",
    "search_project_text",
    "replace_project_text",
    "get_project_outline",
    "write_file_if_unmodified",
    "set_unsaved_state",
];

/// Build an app with the same managed state `run()` installs.
fn app() -> App<MockRuntime> {
    mock_builder()
        .manage(claude_prism_desktop_lib::latex::LatexCompilerState::default())
        .manage(claude_prism_desktop_lib::career_typst::TypstReportState::default())
        .manage(claude_prism_desktop_lib::history::HistoryState::default())
        .manage(claude_prism_desktop_lib::project_search::ProjectOutlineIndexState::default())
        .manage(claude_prism_desktop_lib::close_guard::UnsavedState::default())
        .invoke_handler(tauri::generate_handler![
            claude_prism_desktop_lib::career_typst::career_typst_compile,
            claude_prism_desktop_lib::career_typst::career_typst_build_report,
            claude_prism_desktop_lib::career_typst::career_typst_compile_project,
            claude_prism_desktop_lib::career_typst::career_typst_fonts,
            claude_prism_desktop_lib::career_typst::typst_compile_document,
            claude_prism_desktop_lib::career_typst::typst_sync_forward,
            claude_prism_desktop_lib::career_typst::typst_sync_inverse,
            claude_prism_desktop_lib::export::export_document,
            claude_prism_desktop_lib::latex::compile_latex,
            claude_prism_desktop_lib::latexdiff::detect_latexdiff,
            claude_prism_desktop_lib::project_search::search_project_text,
            claude_prism_desktop_lib::project_search::replace_project_text,
            claude_prism_desktop_lib::project_search::get_project_outline,
            claude_prism_desktop_lib::atomic_write::write_file_if_unmodified,
            claude_prism_desktop_lib::close_guard::set_unsaved_state,
        ])
        .build(mock_context(noop_assets()))
        .expect("failed to build mock app")
}

fn webview(app: &App<MockRuntime>) -> WebviewWindow<MockRuntime> {
    tauri::WebviewWindowBuilder::new(app, "main", Default::default())
        .build()
        .expect("failed to build mock webview")
}

/// Dispatch a command the way the frontend does, returning the JSON result.
fn invoke(webview: &WebviewWindow<MockRuntime>, cmd: &str, args: Value) -> Result<Value, Value> {
    let request = InvokeRequest {
        cmd: cmd.into(),
        callback: CallbackFn(0),
        error: CallbackFn(1),
        url: if cfg!(any(windows, target_os = "android")) {
            "http://tauri.localhost"
        } else {
            "tauri://localhost"
        }
        .parse()
        .unwrap(),
        body: tauri::ipc::InvokeBody::Json(args),
        headers: Default::default(),
        invoke_key: INVOKE_KEY.to_string(),
    };
    tauri::test::get_ipc_response(webview, request)
        .map(|b| b.deserialize::<Value>().unwrap_or(Value::Null))
}

/// Dispatch a command returning the raw invoke response body (for binary IPC).
fn invoke_raw(
    webview: &WebviewWindow<MockRuntime>,
    cmd: &str,
    args: Value,
) -> Result<tauri::ipc::InvokeResponseBody, Value> {
    let request = InvokeRequest {
        cmd: cmd.into(),
        callback: CallbackFn(0),
        error: CallbackFn(1),
        url: if cfg!(any(windows, target_os = "android")) {
            "http://tauri.localhost"
        } else {
            "tauri://localhost"
        }
        .parse()
        .unwrap(),
        body: tauri::ipc::InvokeBody::Json(args),
        headers: Default::default(),
        invoke_key: INVOKE_KEY.to_string(),
    };
    tauri::test::get_ipc_response(webview, request)
}

// --- Typst resume engine -------------------------------------------------

#[test]
fn career_typst_compile_round_trips_through_ipc() {
    let app = app();
    let wv = webview(&app);

    // Exactly what `typstCompile()` sends.
    let res = invoke_raw(
        &wv,
        "career_typst_compile",
        json!({
            "source": "#set page(paper: \"us-letter\")\n= Hello\nBody.\n",
            "compileId": "ipc-round-trip-1"
        }),
    )
    .expect("command should succeed");

    match res {
        tauri::ipc::InvokeResponseBody::Raw(bytes) => {
            assert!(bytes.len() > 1000, "suspiciously small pdf");
            assert!(bytes.starts_with(b"%PDF-"), "response is not a PDF");
        }
        tauri::ipc::InvokeResponseBody::Json(body) => {
            panic!(
                "expected raw binary PDF response, got JSON payload: {}",
                &body[..body.len().min(120)]
            );
        }
    }

    let report = invoke(
        &wv,
        "career_typst_build_report",
        json!({ "compileId": "ipc-round-trip-1" }),
    )
    .expect("report query should succeed");

    assert_eq!(report["page_count"], json!(1), "got {report}");
    assert!(report["duration_ms"].is_number(), "got {report}");
    assert!(report["warnings"].is_array(), "got {report}");

    // Report is removed on read so stale metadata cannot leak.
    let second = invoke(
        &wv,
        "career_typst_build_report",
        json!({ "compileId": "ipc-round-trip-1" }),
    )
    .expect("second report query should succeed");
    assert!(second.is_null(), "expected consumed report to return null");
}

#[test]
fn career_typst_compile_never_reverts_to_json_number_array_encoding() {
    let app = app();
    let wv = webview(&app);

    let res = invoke_raw(
        &wv,
        "career_typst_compile",
        json!({
            "source": "#set page(paper: \"us-letter\")\n= Regression Check\n",
            "compileId": "regression-raw-ipc"
        }),
    )
    .expect("compile should succeed");

    let tauri::ipc::InvokeResponseBody::Raw(bytes) = res else {
        panic!("regression: career_typst_compile returned JSON instead of raw binary IPC");
    };
    assert!(
        bytes.starts_with(b"%PDF-"),
        "raw response must begin with %PDF- header"
    );
}

#[test]
fn career_typst_compile_concurrent_compiles_isolate_reports_by_compile_id() {
    let app = app();
    let wv = webview(&app);
    let wv1 = wv.clone();
    let wv2 = wv.clone();

    let one_page = "#set page(paper: \"us-letter\")\n= One Page\n";
    let two_pages = "#set page(paper: \"us-letter\")\n= Page 1\n#pagebreak()\n= Page 2\n";

    let (res1, res2) = std::thread::scope(|s| {
        let t1 = s.spawn(move || {
            invoke_raw(
                &wv1,
                "career_typst_compile",
                json!({
                    "source": one_page,
                    "compileId": "concurrent-a"
                }),
            )
        });
        let t2 = s.spawn(move || {
            invoke_raw(
                &wv2,
                "career_typst_compile",
                json!({
                    "source": two_pages,
                    "compileId": "concurrent-b"
                }),
            )
        });
        (t1.join().unwrap(), t2.join().unwrap())
    });

    assert!(matches!(
        res1.expect("first compile should succeed"),
        tauri::ipc::InvokeResponseBody::Raw(ref b) if b.starts_with(b"%PDF-")
    ));
    assert!(matches!(
        res2.expect("second compile should succeed"),
        tauri::ipc::InvokeResponseBody::Raw(ref b) if b.starts_with(b"%PDF-")
    ));

    let report_b = invoke(
        &wv,
        "career_typst_build_report",
        json!({ "compileId": "concurrent-b" }),
    )
    .expect("report B should succeed");
    let report_a = invoke(
        &wv,
        "career_typst_build_report",
        json!({ "compileId": "concurrent-a" }),
    )
    .expect("report A should succeed");

    assert_eq!(report_a["page_count"], json!(1), "got {report_a}");
    assert_eq!(report_b["page_count"], json!(2), "got {report_b}");
}

#[test]
fn career_typst_compile_reports_errors_in_the_shape_the_ui_reads() {
    let app = app();
    let wv = webview(&app);

    let err = invoke_raw(
        &wv,
        "career_typst_compile",
        json!({ "source": "#set page(paper: \"us-letter\")\n#strong(\n" }),
    )
    .expect_err("syntax error should return structured TypstCompileErrorResponse");

    assert!(err["message"].is_string(), "missing message: {err}");
    assert!(err["duration_ms"].is_number(), "missing duration_ms: {err}");
    assert!(err["warnings"].is_array(), "missing warnings: {err}");
    let errors = err["errors"].as_array().expect("errors array");
    assert!(!errors.is_empty(), "expected a diagnostic");
    // `TypstDiagnostic` in typst-compile.ts.
    let first = &errors[0];
    assert_eq!(first["severity"], json!("error"));
    assert!(first["message"].is_string());
    assert!(first.get("file").is_some(), "missing `file` key");
    assert!(first.get("line").is_some(), "missing `line` key");
    assert!(first["hints"].is_array());
}

#[test]
fn career_typst_compile_project_accepts_camel_case_arguments() {
    // The single highest-value assertion here: the frontend sends
    // `projectDir`/`mainFile`, Rust declares `project_dir`/`main_file`. If that
    // mapping ever breaks the app fails only at runtime.
    let dir = tempfile::TempDir::new().unwrap();
    std::fs::write(dir.path().join("lib.typ"), "#let greet(n) = [Hello #n]\n").unwrap();
    std::fs::write(
        dir.path().join("main.typ"),
        "#set page(paper: \"us-letter\")\n#import \"lib.typ\": greet\n#greet(\"world\")\n",
    )
    .unwrap();

    let app = app();
    let wv = webview(&app);
    let res = invoke(
        &wv,
        "career_typst_compile_project",
        json!({
            "projectDir": dir.path().to_string_lossy(),
            "mainFile": "main.typ",
        }),
    )
    .expect("command should succeed");

    assert_eq!(res["success"], json!(true), "got {res}");
    assert_eq!(res["page_count"], json!(1));
    assert!(
        !res["pdf_bytes"].is_array(),
        "pdf_bytes must not serialize as a JSON number array"
    );
    let encoded = res["pdf_bytes"]
        .as_str()
        .expect("pdf_bytes should serialize as a Base64 string");
    let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, encoded)
        .expect("pdf_bytes should be valid Base64");
    assert!(bytes.len() > 1000, "suspiciously small pdf");
    assert!(bytes.starts_with(b"%PDF-"), "pdf_bytes is not a PDF");
}

#[test]
fn career_typst_compile_ipc_never_serializes_pdf_bytes_as_json_array() {
    let dir = tempfile::TempDir::new().unwrap();
    std::fs::write(
        dir.path().join("main.typ"),
        "#set page(paper: \"us-letter\")\n= Base64 IPC Regression\n",
    )
    .unwrap();

    let app = app();
    let wv = webview(&app);

    let single = invoke_raw(
        &wv,
        "career_typst_compile",
        json!({ "source": "#set page(paper: \"us-letter\")\n= Single\n" }),
    )
    .expect("career_typst_compile should succeed");
    let tauri::ipc::InvokeResponseBody::Raw(single_bytes) = single else {
        panic!("regression: career_typst_compile serialized PDF as JSON instead of raw binary");
    };
    assert!(
        single_bytes.starts_with(b"%PDF-"),
        "career_typst_compile raw binary response must start with %PDF-"
    );

    let project = invoke(
        &wv,
        "career_typst_compile_project",
        json!({
            "projectDir": dir.path().to_string_lossy(),
            "mainFile": "main.typ",
        }),
    )
    .expect("career_typst_compile_project should succeed");
    assert!(
        !project["pdf_bytes"].is_array(),
        "regression: career_typst_compile_project serialized pdf_bytes as JSON array"
    );
    assert!(
        project["pdf_bytes"].is_string(),
        "career_typst_compile_project must serialize pdf_bytes as a Base64 string"
    );
}

#[test]
fn career_typst_compile_project_confines_reads_to_the_project() {
    let dir = tempfile::TempDir::new().unwrap();
    std::fs::write(
        dir.path().join("main.typ"),
        "#set page(paper: \"us-letter\")\n#read(\"../outside.txt\")\n",
    )
    .unwrap();
    std::fs::write(dir.path().parent().unwrap().join("outside.txt"), "secret").ok();

    let app = app();
    let wv = webview(&app);
    let res = invoke(
        &wv,
        "career_typst_compile_project",
        json!({
            "projectDir": dir.path().to_string_lossy(),
            "mainFile": "main.typ",
        }),
    )
    .expect("command should return a result");

    assert_eq!(
        res["success"],
        json!(false),
        "a read outside the project must not resolve"
    );
}

#[test]
fn career_typst_fonts_returns_the_embedded_families() {
    let app = app();
    let wv = webview(&app);
    let res = invoke(&wv, "career_typst_fonts", json!({})).expect("should succeed");

    let families: Vec<String> = serde_json::from_value(res).expect("string array");
    for want in [
        "Libertinus Serif",
        "New Computer Modern",
        "DejaVu Sans Mono",
    ] {
        assert!(
            families.iter().any(|f| f == want),
            "missing embedded family {want}"
        );
    }
}

#[test]
fn typst_compile_document_returns_raw_pdf_bytes_over_ipc() {
    let dir = tempfile::TempDir::new().unwrap();
    std::fs::write(
        dir.path().join("main.typ"),
        "#set page(paper: \"us-letter\")\n= Hello Binary IPC\n",
    )
    .unwrap();

    let app = app();
    let wv = webview(&app);
    let res = invoke_raw(
        &wv,
        "typst_compile_document",
        json!({
            "projectDir": dir.path().to_string_lossy(),
            "mainFile": "main.typ",
        }),
    )
    .expect("command should return raw response");

    match res {
        tauri::ipc::InvokeResponseBody::Raw(bytes) => {
            assert!(
                bytes.starts_with(b"%PDF-"),
                "response must start with %PDF-"
            );
            assert!(bytes.len() > 1000);
        }
        _ => panic!("expected raw binary response"),
    }
}

#[test]
fn typst_compile_document_with_overlay_compiles_unsaved_buffer_over_ipc() {
    let dir = tempfile::TempDir::new().unwrap();

    let app = app();
    let wv = webview(&app);
    let res = invoke_raw(
        &wv,
        "typst_compile_document",
        json!({
            "projectDir": dir.path().to_string_lossy(),
            "mainFile": "main.typ",
            "overlay": {
                "main.typ": "#set page(paper: \"us-letter\")\n= Live In-Memory Edits\n"
            }
        }),
    )
    .expect("overlay compilation should succeed");

    match res {
        tauri::ipc::InvokeResponseBody::Raw(bytes) => {
            assert!(bytes.starts_with(b"%PDF-"));
        }
        _ => panic!("expected raw binary response"),
    }
}

#[test]
fn typst_sync_forward_and_inverse_round_trip_over_ipc() {
    let dir = tempfile::TempDir::new().unwrap();
    std::fs::write(
        dir.path().join("main.typ"),
        "#set page(paper: \"us-letter\", margin: 1in)\n= Heading\nLine 3 Content.\n",
    )
    .unwrap();

    let app = app();
    let wv = webview(&app);

    // Forward sync
    let fwd = invoke(
        &wv,
        "typst_sync_forward",
        json!({
            "projectDir": dir.path().to_string_lossy(),
            "mainFile": "main.typ",
            "file": "main.typ",
            "line": 2,
        }),
    )
    .expect("typst_sync_forward should succeed");

    assert_eq!(fwd["page"], json!(1));
    assert!(fwd["x"].as_f64().unwrap() > 0.0);
    assert!(fwd["y"].as_f64().unwrap() > 0.0);

    // Inverse sync
    let inv = invoke(
        &wv,
        "typst_sync_inverse",
        json!({
            "projectDir": dir.path().to_string_lossy(),
            "mainFile": "main.typ",
            "page": 1,
            "x": 100.0,
            "y": 90.0,
        }),
    )
    .expect("typst_sync_inverse should succeed");

    assert_eq!(inv["file"], json!("main.typ"));
    assert!(inv["line"].as_u64().unwrap() >= 1);
}

// --- Export --------------------------------------------------------------

#[test]
fn export_document_accepts_camel_case_and_rejects_traversal() {
    let dir = tempfile::TempDir::new().unwrap();
    std::fs::write(dir.path().join("main.tex"), "x").unwrap();

    let app = app();
    let wv = webview(&app);
    // Payload shape from export-menu.tsx.
    let err = invoke(
        &wv,
        "export_document",
        json!({
            "projectRoot": dir.path().to_string_lossy(),
            "texPath": "../escape.tex",
            "format": "docx",
            "outputPath": "/tmp/devprism-ipc-test.docx",
            "bibPath": null,
        }),
    )
    .expect_err("traversal must be rejected");

    let msg = err.as_str().unwrap_or_default();
    assert!(
        msg.contains("must not leave the project"),
        "unexpected error: {msg}"
    );
}

#[test]
fn export_document_rejects_an_unsupported_format() {
    let dir = tempfile::TempDir::new().unwrap();
    std::fs::write(dir.path().join("main.tex"), "x").unwrap();

    let app = app();
    let wv = webview(&app);
    let err = invoke(
        &wv,
        "export_document",
        json!({
            "projectRoot": dir.path().to_string_lossy(),
            "texPath": "main.tex",
            "format": "pdf",
            "outputPath": "/tmp/devprism-ipc-test.pdf",
            "bibPath": null,
        }),
    )
    .expect_err("pdf is not a pandoc target here");

    assert!(
        err.as_str()
            .unwrap_or_default()
            .contains("Unsupported export format"),
        "unexpected error: {err}"
    );
}

// --- LaTeX ---------------------------------------------------------------

#[test]
fn compile_latex_accepts_camel_case_and_reports_a_missing_project() {
    // Exercises the managed-state path (`LatexCompilerState`) and the
    // camelCase mapping, without needing a TeX engine on the machine.
    let app = app();
    let wv = webview(&app);
    let err = invoke(
        &wv,
        "compile_latex",
        json!({
            "projectDir": "/definitely/not/a/real/project",
            "mainFile": "main.tex",
            "useTexlive": false,
        }),
    )
    .expect_err("a missing project must not compile");

    let msg = err.as_str().unwrap_or_default();
    assert!(
        msg.contains("Compilation failed"),
        "expected a compile failure message, got: {msg}"
    );
}

#[test]
fn detect_latexdiff_answers_without_hanging() {
    // Whether latexdiff exists is machine-dependent; the contract is that the
    // probe is bounded and returns a bool either way.
    let app = app();
    let wv = webview(&app);
    let started = std::time::Instant::now();
    let res = invoke(&wv, "detect_latexdiff", json!({})).expect("should succeed");
    assert!(res.is_boolean(), "expected a bool, got {res}");
    assert!(
        started.elapsed() < std::time::Duration::from_secs(30),
        "probe took {:?}",
        started.elapsed()
    );
}

// --- Registration --------------------------------------------------------

#[test]
fn an_unregistered_command_is_rejected() {
    // Proves the harness would actually notice a missing registration rather
    // than silently passing.
    let app = app();
    let wv = webview(&app);
    let err = invoke(&wv, "no_such_command_xyz", json!({}))
        .expect_err("unknown commands must not resolve");
    assert!(
        err.as_str().unwrap_or_default().contains("not found"),
        "unexpected error: {err}"
    );
}

/// Command names inside `command_handler()` in `lib.rs`.
fn registered_commands() -> std::collections::BTreeSet<String> {
    let lib = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/src/lib.rs"))
        .expect("read lib.rs");
    let start = lib
        .find("pub fn command_handler(")
        .expect("command_handler not found in lib.rs");
    let list_start = lib[start..]
        .find("generate_handler![")
        .expect("handler list")
        + start;
    let list_end = lib[list_start..].find("\n    ]").expect("handler list end") + list_start;
    lib[list_start..list_end]
        .lines()
        .skip(1)
        .filter_map(|l| {
            let l = l.trim().trim_end_matches(',');
            if l.is_empty() || l.starts_with("//") {
                return None;
            }
            l.rsplit("::").next().map(|s| s.to_string())
        })
        .collect()
}

#[test]
fn write_file_if_unmodified_ipc_returns_structured_conflict_on_stale_hash() {
    let app = app();
    let w = webview(&app);
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("main.tex");
    std::fs::write(&target, "disk version").unwrap();

    let stale_hash = claude_prism_desktop_lib::atomic_write::sha256_hex(b"older version");
    let err = invoke(
        &w,
        "write_file_if_unmodified",
        json!({
            "path": target.to_string_lossy(),
            "content": "my unsaved edits",
            "expectedMtimeMs": null,
            "expectedSha256": stale_hash,
            "force": false,
        }),
    )
    .expect_err("stale hash must return WriteConflict");

    assert_eq!(err["kind"], "write_conflict");
    assert_eq!(err["disk_content"], "disk version");
    assert_eq!(
        err["disk_sha256"],
        claude_prism_desktop_lib::atomic_write::sha256_hex(b"disk version")
    );
    assert!(err["disk_mtime_ms"].as_u64().unwrap_or(0) > 0);
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "disk version");
}

#[test]
fn set_unsaved_state_ipc_accepts_camel_case_counts() {
    let app = app();
    let w = webview(&app);
    let res = invoke(
        &w,
        "set_unsaved_state",
        json!({
            "dirtyCount": 2,
            "conflictCount": 1,
        }),
    );
    assert!(res.is_ok(), "set_unsaved_state failed: {res:?}");
}

#[test]
fn every_command_the_frontend_calls_is_registered() {
    // Scrapes `invoke("...")` from the TypeScript sources and checks each name
    // against the real handler list. A command the UI calls but the app never
    // registered fails only at runtime otherwise — this catches it in CI, and
    // covers all of them, not just the subset the mock runtime can build.
    let registered = registered_commands();
    assert!(
        registered.len() > 100,
        "parsed only {} registered commands — the lib.rs scrape is wrong",
        registered.len()
    );

    let src_root = concat!(env!("CARGO_MANIFEST_DIR"), "/../src");
    let mut invoked = std::collections::BTreeSet::new();
    collect_invoked_commands(std::path::Path::new(src_root), &mut invoked);
    assert!(
        invoked.len() > 50,
        "scraper found only {} invoked commands",
        invoked.len()
    );

    // Plugin commands are handled by their own plugins, not this handler.
    let missing: Vec<&String> = invoked
        .iter()
        .filter(|c| !registered.contains(*c))
        .filter(|c| !c.starts_with("plugin:"))
        .collect();
    assert!(
        missing.is_empty(),
        "frontend invokes commands absent from command_handler(): {missing:?}"
    );
}

#[test]
fn ipc_tested_commands_are_registered_in_the_app() {
    // The mock handler above is hand-written; this stops it drifting into
    // testing commands the real app no longer ships.
    let registered = registered_commands();
    for cmd in IPC_TESTED_COMMANDS {
        assert!(
            registered.contains(*cmd),
            "{cmd} is IPC-tested but missing from command_handler()"
        );
    }
}

#[test]
fn project_search_replace_and_outline_round_trip_over_ipc() {
    let app = app();
    let wv = webview(&app);

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    std::fs::create_dir_all(root.join("chapters")).unwrap();
    std::fs::write(
        root.join("main.tex"),
        "\\chapter{Overview}\n\\input{chapters/methods}\nLet \\vect{x} be a vector.\n",
    )
    .unwrap();
    std::fs::write(
        root.join("chapters/methods.tex"),
        "\\section{Optimization}\n\\min \\vect{x} - \\vect{y}\n\\include{main}\n",
    )
    .unwrap();
    std::fs::write(root.join("refs.bib"), "@article{a, title={\\vect{z}}}\n").unwrap();

    let root_str = root.to_string_lossy().to_string();

    // 1. Search with extension filter and dirty buffer override.
    let search_res = invoke(
        &wv,
        "search_project_text",
        json!({
            "request": {
                "projectRoot": root_str,
                "query": "\\vect{",
                "caseSensitive": true,
                "wholeWord": false,
                "isRegex": false,
                "extensions": [".tex"],
                "dirtyBuffers": {
                    "main.tex": "\\chapter{Overview}\n\\input{chapters/methods}\nLet \\vect{a} and \\vect{b}.\n"
                }
            }
        }),
    )
    .expect("search_project_text should succeed");

    assert_eq!(search_res["totalFilesMatched"], json!(2));
    assert_eq!(search_res["totalMatches"], json!(4));
    assert_eq!(
        search_res["groups"][0]["relativePath"],
        json!("chapters/methods.tex")
    );
    assert_eq!(search_res["groups"][1]["relativePath"], json!("main.tex"));

    // 2. Reject path traversal over IPC.
    let traversal_err = invoke(
        &wv,
        "search_project_text",
        json!({
            "request": {
                "projectRoot": root_str,
                "query": "x",
                "dirtyBuffers": { "../escape.tex": "evil" }
            }
        }),
    );
    assert!(traversal_err.is_err(), "path traversal must be rejected");

    // 3. Dry-run replace preview does not mutate disk.
    let preview = invoke(
        &wv,
        "replace_project_text",
        json!({
            "request": {
                "projectRoot": root_str,
                "query": "\\vect{",
                "replacement": "\\bm{",
                "caseSensitive": true,
                "extensions": [".tex"],
                "dryRun": true
            }
        }),
    )
    .expect("dry-run replace_project_text should succeed");
    assert_eq!(preview["dryRun"], json!(true));
    assert_eq!(preview["totalReplacements"], json!(3));
    assert!(std::fs::read_to_string(root.join("main.tex"))
        .unwrap()
        .contains("\\vect{x}"));

    // 4. Apply replace creates a history snapshot and writes atomically.
    let applied = invoke(
        &wv,
        "replace_project_text",
        json!({
            "request": {
                "projectRoot": root_str,
                "query": "\\vect{",
                "replacement": "\\bm{",
                "caseSensitive": true,
                "extensions": [".tex"],
                "selectedFiles": ["chapters/methods.tex"],
                "dryRun": false
            }
        }),
    )
    .expect("apply replace_project_text should succeed");
    assert_eq!(applied["dryRun"], json!(false));
    assert_eq!(applied["totalReplacements"], json!(2));
    assert!(applied["updatedContents"]["chapters/methods.tex"]
        .as_str()
        .unwrap()
        .contains("\\bm{x}"));
    // Unselected file remains unchanged on disk.
    assert!(std::fs::read_to_string(root.join("main.tex"))
        .unwrap()
        .contains("\\vect{x}"));
    assert!(std::fs::read_to_string(root.join("chapters/methods.tex"))
        .unwrap()
        .contains("\\bm{x}"));

    // 5. Multi-file outline follows includes, guards circular include, and caches.
    let outline = invoke(
        &wv,
        "get_project_outline",
        json!({
            "request": {
                "projectRoot": root_str,
                "entryFile": "main.tex"
            }
        }),
    )
    .expect("get_project_outline should succeed");
    let items = outline["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["title"], json!("Overview"));
    assert_eq!(items[1]["title"], json!("Optimization"));
    assert_eq!(items[1]["filePath"], json!("chapters/methods.tex"));
}

fn collect_invoked_commands(dir: &std::path::Path, out: &mut std::collections::BTreeSet<String>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if path.is_dir() {
            if name != "__tests__" && name != "node_modules" {
                collect_invoked_commands(&path, out);
            }
            continue;
        }
        if !(name.ends_with(".ts") || name.ends_with(".tsx")) {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        // `invoke("cmd"` and `invoke<T>("cmd"`.
        for part in text.split("invoke").skip(1) {
            let part = part.trim_start();
            let part = if part.starts_with('<') {
                match part.find('>') {
                    Some(i) => part[i + 1..].trim_start(),
                    None => continue,
                }
            } else {
                part
            };
            let Some(rest) = part.strip_prefix('(') else {
                continue;
            };
            let rest = rest.trim_start();
            let Some(rest) = rest.strip_prefix('"') else {
                continue;
            };
            if let Some(end) = rest.find('"') {
                let cmd = &rest[..end];
                if !cmd.is_empty()
                    && cmd
                        .chars()
                        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
                {
                    out.insert(cmd.to_string());
                }
            }
        }
    }
}
