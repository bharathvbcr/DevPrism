//! Chat turns are `manvi run`. One-shot completion, embeddings, captions, and
//! Ollama admin stay in this module. The chat UI still receives `claude-output`
//! and `claude-complete`.

pub mod delta_coalesce;
pub mod manvi_resume_bridge;
pub mod manvi_sidecar;
pub mod manvi_turn;
pub(crate) mod ollama;
pub mod openai_compat;

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{Emitter, WebviewWindow};
use tokio::sync::Notify;

/// Keep the frontend idle watchdog from tripping during long tool runs or AskUser waits.
const TOOL_HEARTBEAT_SECS: u64 = 30;

// ─── Cancellation registry (per tab) ───
//
// The flag is checked at sync points; the Notify aborts an in-flight HTTP/Bash
// await (via tokio::select!) so "stop" is responsive mid-generation.

struct CancelHandle {
    flag: Arc<AtomicBool>,
    notify: Arc<Notify>,
}

impl Clone for CancelHandle {
    fn clone(&self) -> Self {
        Self {
            flag: Arc::clone(&self.flag),
            notify: Arc::clone(&self.notify),
        }
    }
}

/// Separate cancel registry for one-shot `ai_complete` / `ai_complete_stream` /
/// `ai_embed` requests (keyed by frontend-generated request id).
fn ai_request_cancels() -> &'static Mutex<HashMap<String, CancelHandle>> {
    static A: OnceLock<Mutex<HashMap<String, CancelHandle>>> = OnceLock::new();
    A.get_or_init(|| Mutex::new(HashMap::new()))
}

const CLAUDE_CODE_PROVIDER_ID: &str = "__claude-code__";
const CURSOR_CLI_PROVIDER_ID: &str = "__cursor-cli__";

fn register_ai_request_cancel(request_id: &str) -> CancelHandle {
    let handle = CancelHandle {
        flag: Arc::new(AtomicBool::new(false)),
        notify: Arc::new(Notify::new()),
    };
    if let Ok(mut guard) = ai_request_cancels().lock() {
        guard.insert(request_id.to_string(), handle.clone());
    }
    handle
}

fn take_ai_request_cancel(request_id: &str) {
    if let Ok(mut guard) = ai_request_cancels().lock() {
        guard.remove(request_id);
    }
}

fn clone_cancel_parts(handle: &CancelHandle) -> (Arc<AtomicBool>, Arc<Notify>) {
    (Arc::clone(&handle.flag), Arc::clone(&handle.notify))
}

/// Deliver the user's reply to a pending AskUser question (called by the chat
/// widget). Errors when the question is no longer pending — already answered,
/// timed out, or the run was stopped.
#[tauri::command]
pub fn answer_native_agent_question(request_id: String, answer: String) -> Result<(), String> {
    manvi_turn::answer(&request_id, &answer)
}

/// Clear a tab's native conversation memory (e.g. on "new chat").
#[tauri::command]
pub fn clear_native_session(tab_id: String) {
    manvi_turn::forget_tab(&tab_id);
    // The sidecar holds this conversation's compaction ledger and calibrator.
    // Left behind, they would shorten a fresh conversation's first tool result
    // to text it never produced, and a desktop app that opens tabs all day
    // would accumulate one ledger per closed tab.
    //
    // Spawned rather than awaited: this is called from a synchronous command
    // whose caller is clearing the UI, and a missing sidecar must not make
    // "new chat" fail.
    //
    // `tokio::spawn` panics outside a runtime, and this function is reachable
    // from plain synchronous contexts as well as from Tauri commands. Asking
    // for the handle instead means the no-runtime case skips the notification
    // rather than taking the caller down — and skipping it is survivable: the
    // ledger is bounded by the number of tabs and costs only memory in the
    // sidecar, whereas panicking loses the user's "new chat".
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        let id = tab_id.clone();
        handle.spawn(async move { manvi_sidecar::forget_session(&id).await });
    }
}

#[derive(Serialize, Clone)]
struct OutputEvent {
    tab_id: String,
    data: String,
}

#[derive(Serialize, Clone)]
struct CompleteEvent {
    tab_id: String,
    success: bool,
}

/// Emit one stream-json message line to the chat UI (same shape as the CLI path).
fn emit_msg(window: &WebviewWindow, tab_id: &str, msg: &Value) {
    let _ = window.emit(
        "claude-output",
        OutputEvent {
            tab_id: tab_id.to_string(),
            data: msg.to_string(),
        },
    );
}

/// Lightweight keepalive so the chat UI knows a long-running tool or AskUser wait
/// is still active (resets the frontend stream watchdog without appending to chat).
fn stream_heartbeat_message(phase: &str, detail: Option<&str>) -> Value {
    let mut payload = json!({
        "type": "system",
        "subtype": "heartbeat",
        "phase": phase,
    });
    if let Some(detail) = detail {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("detail".to_string(), json!(detail));
        }
    }
    payload
}

fn emit_stream_heartbeat(window: &WebviewWindow, tab_id: &str, phase: &str, detail: Option<&str>) {
    emit_msg(window, tab_id, &stream_heartbeat_message(phase, detail));
}

fn emit_result(window: &WebviewWindow, tab_id: &str, ok: bool, text: &str) {
    emit_msg(
        window,
        tab_id,
        &json!({
            "type": "result",
            "subtype": if ok { "success" } else { "error" },
            "is_error": !ok,
            "result": text,
        }),
    );
}

/// Deliver a semantic-cache hit to the chat UI without invoking the model.
#[tauri::command]
pub async fn deliver_cached_native_reply(
    window: WebviewWindow,
    tab_id: String,
    response: String,
) -> Result<(), String> {
    let text = response.trim();
    if text.is_empty() {
        return Err("Cached response is empty.".into());
    }
    emit_msg(
        &window,
        &tab_id,
        &json!({
            "type": "assistant",
            "message": { "content": [{ "type": "text", "text": text }] },
        }),
    );
    emit_result(&window, &tab_id, true, text);
    finish(&window, &tab_id, true);
    Ok(())
}

/// Run one chat turn. Manvi owns the tool loop for local and Claude chat.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn run_native_agent(
    window: WebviewWindow,
    project_path: String,
    prompt: String,
    tab_id: String,
    model: Option<String>,
    base_url: Option<String>,
    // Base64 image data (no data: prefix) for vision-capable models.
    images: Option<Vec<String>>,
    num_ctx: Option<u32>,
    temperature: Option<f32>,
    // Ollama `keep_alive`. Forwarded only for that provider. Anthropic and
    // other OpenAI-compatible hosts never see it.
    keep_alive: Option<String>,
    active_file: Option<String>,
    selection: Option<String>,
    selection_start_line: Option<u32>,
    selection_end_line: Option<u32>,
    // On-device profile. The host puts it in the user prefix. Manvi keeps
    // its own system prompt.
    personalization_prompt: Option<String>,
    compile_state_prompt: Option<String>,
    // When true, `manvi run --chat-only` offers no tools. Ollama also forces
    // this when the model reports that it has no tool capability.
    chat_only: Option<bool>,
    effort_level: Option<String>,
    api_key: Option<String>,
    chat_provider: Option<String>,
    provider_credential_id: Option<String>,
    session_id: Option<String>,
) -> Result<(), String> {
    manvi_turn::run(manvi_turn::RunRequest {
        window,
        project_path,
        prompt,
        tab_id,
        model,
        base_url,
        images,
        num_ctx,
        temperature,
        keep_alive,
        active_file,
        selection,
        selection_start_line,
        selection_end_line,
        personalization_prompt,
        compile_state_prompt,
        chat_only,
        effort_level,
        api_key,
        chat_provider,
        provider_credential_id,
        session_id,
    })
    .await
}

fn finish(window: &WebviewWindow, tab_id: &str, success: bool) {
    let _ = window.emit(
        "claude-complete",
        CompleteEvent {
            tab_id: tab_id.to_string(),
            success,
        },
    );
}

const INLINE_TRANSFORM_SYSTEM: &str = concat!(
    "You rewrite LaTeX or plain document text for the user. ",
    "Preserve all LaTeX commands, environments, citations, labels, and math unless ",
    "the instruction explicitly asks to change them. ",
    "Return ONLY the rewritten text — no markdown fences, no explanation, no quotes."
);

fn inline_transform_instruction(action: &str, custom: Option<&str>) -> String {
    match action.trim().to_ascii_lowercase().as_str() {
        "rephrase" => {
            "Rephrase this text to improve clarity and flow while preserving meaning.".into()
        }
        "expand" => {
            "Expand this text with more detail and specificity while preserving meaning and structure."
                .into()
        }
        "proofread" | "grammar" => {
            "Proofread and fix grammar, spelling, and punctuation while preserving meaning and LaTeX."
                .into()
        }
        "shorten" => {
            "Shorten this text while preserving the key meaning and all LaTeX commands.".into()
        }
        "formalize" => {
            "Rewrite this text in a more formal, professional tone while preserving meaning and LaTeX."
                .into()
        }
        "simplify" => {
            "Simplify this text for clarity; use plain language while preserving meaning and LaTeX."
                .into()
        }
        _ => custom
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Improve this text.")
            .to_string(),
    }
}

/// Shared one-shot chat completion for inline transforms and lightweight AI assist.
async fn complete_chat_messages(
    messages: Vec<Value>,
    model: Option<String>,
    base_url: Option<String>,
    num_ctx: Option<u32>,
    temperature: Option<f32>,
    provider_credential_id: Option<String>,
    json_format: bool,
) -> Result<String, String> {
    if let Some(cred_id) = provider_credential_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        return crate::claude::complete_openai_compatible_chat_with_format(
            Some(cred_id),
            messages,
            model.as_deref(),
            temperature,
            json_format,
        )
        .await;
    }

    let base = base_url.unwrap_or_else(|| "http://localhost:11434".to_string());
    let model = match model {
        Some(m) if !m.trim().is_empty() => m,
        _ => match ollama::first_installed_model(&base).await {
            Ok(Some(m)) => m,
            Ok(None) => {
                return Err(format!(
                    "[E_NO_MODEL] No Ollama model is available at {}. Start Ollama and pull a chat model.",
                    ollama::native_base(&base)
                ));
            }
            Err(e) => return Err(e),
        },
    };
    let mut client = ollama::OllamaClient::new(&base, &model, num_ctx, temperature);
    if json_format {
        client = client.with_json_format();
    }
    let turn = client
        .chat(&json!(messages), &json!([]), |_, _| {})
        .await
        .map_err(|e| e.to_string())?;

    if !turn.tool_calls.is_empty() {
        return Err("Expected text only, but the model returned tool calls.".into());
    }
    Ok(turn.content)
}

/// Strip optional markdown code fences from a model reply.
fn strip_inline_fences(s: &str) -> String {
    let trimmed = s.trim();
    if !trimmed.starts_with("```") {
        return trimmed.to_string();
    }
    let mut lines = trimmed.lines();
    let _ = lines.next();
    let body: Vec<&str> = lines.collect();
    if body.is_empty() {
        return String::new();
    }
    if body.last().map(|l| l.trim()) == Some("```") {
        body[..body.len() - 1].join("\n").trim().to_string()
    } else {
        body.join("\n").trim().to_string()
    }
}

/// One-shot selection rewrite (no tools) for inline Rephrase/Expand/Edit actions.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn inline_transform_text(
    text: String,
    action: String,
    custom_instruction: Option<String>,
    model: Option<String>,
    base_url: Option<String>,
    num_ctx: Option<u32>,
    temperature: Option<f32>,
    provider_credential_id: Option<String>,
) -> Result<String, String> {
    let selection = text.trim();
    if selection.is_empty() {
        return Err("Nothing selected to transform.".to_string());
    }

    let instruction = inline_transform_instruction(&action, custom_instruction.as_deref());
    let user = format!("{instruction}\n\n---\n\n{selection}");
    let system =
        crate::personalization::augment_system_prompt(Some(INLINE_TRANSFORM_SYSTEM.to_string()));
    let messages = vec![
        json!({ "role": "system", "content": system.unwrap_or_else(|| INLINE_TRANSFORM_SYSTEM.to_string()) }),
        json!({ "role": "user", "content": user }),
    ];

    let content = complete_chat_messages(
        messages,
        model,
        base_url,
        num_ctx,
        temperature,
        provider_credential_id,
        false,
    )
    .await?;

    let out = strip_inline_fences(&content);
    if out.is_empty() {
        return Err("The model returned an empty rewrite.".into());
    }
    Ok(out)
}

/// Lightweight one-shot completion for predictive text, grammar hints, and suggestions.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn ai_complete(
    prompt: String,
    system: Option<String>,
    model: Option<String>,
    base_url: Option<String>,
    num_ctx: Option<u32>,
    temperature: Option<f32>,
    provider_credential_id: Option<String>,
    format: Option<String>,
    request_id: Option<String>,
) -> Result<String, String> {
    let user = prompt.trim();
    if user.is_empty() {
        return Err("Prompt is empty.".to_string());
    }

    let cancel = request_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(register_ai_request_cancel);
    let cancel_parts = cancel.as_ref().map(clone_cancel_parts);

    let result = ai_complete_inner(
        user.to_string(),
        system,
        model,
        base_url,
        num_ctx,
        temperature,
        provider_credential_id,
        format,
        cancel_parts,
    )
    .await;

    if let Some(id) = request_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        take_ai_request_cancel(id);
    }
    result
}

#[allow(clippy::too_many_arguments)]
async fn ai_complete_inner(
    user: String,
    system: Option<String>,
    model: Option<String>,
    base_url: Option<String>,
    num_ctx: Option<u32>,
    temperature: Option<f32>,
    provider_credential_id: Option<String>,
    format: Option<String>,
    cancel_parts: Option<(Arc<AtomicBool>, Arc<Notify>)>,
) -> Result<String, String> {
    if cancel_parts
        .as_ref()
        .is_some_and(|(f, _)| f.load(Ordering::Relaxed))
    {
        return Err("cancelled".into());
    }

    let cred_id = provider_credential_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty());

    // Claude Code / Cursor CLI print-mode backends (synthesis + assist).
    if cred_id == Some(CLAUDE_CODE_PROVIDER_ID) {
        let (flag, notify) = match cancel_parts {
            Some((f, n)) => (Some(f), Some(n)),
            None => (None, None),
        };
        let system = crate::personalization::augment_system_prompt(system);
        let out =
            crate::claude::complete_claude_print(&user, system.as_deref(), flag, notify).await?;
        let out = strip_inline_fences(&out);
        if out.is_empty() {
            return Err("The model returned an empty response.".into());
        }
        return Ok(out);
    }
    if cred_id == Some(CURSOR_CLI_PROVIDER_ID) {
        let (flag, notify) = match cancel_parts {
            Some((f, n)) => (Some(f), Some(n)),
            None => (None, None),
        };
        let system = crate::personalization::augment_system_prompt(system);
        let out = crate::cursor_agent::stream_spawn::complete_cursor_print(
            &user,
            system.as_deref(),
            flag,
            notify,
        )
        .await?;
        let out = strip_inline_fences(&out);
        if out.is_empty() {
            return Err("The model returned an empty response.".into());
        }
        return Ok(out);
    }

    // `format: "json"` asks the local model for a strict JSON object, hardening
    // the callers (grammar, suggestions, follow-ups, bib, etc.) that parse JSON.
    let json_format = format
        .as_deref()
        .map(|f| f.trim().eq_ignore_ascii_case("json"))
        .unwrap_or(false);

    let system = crate::personalization::augment_system_prompt(system);
    let mut messages = Vec::new();
    if let Some(sys) = system.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        messages.push(json!({ "role": "system", "content": sys }));
    }
    messages.push(json!({ "role": "user", "content": user }));

    let work = complete_chat_messages(
        messages,
        model,
        base_url,
        num_ctx,
        temperature,
        provider_credential_id,
        json_format,
    );

    let content = if let Some((_, notify)) = cancel_parts.as_ref() {
        tokio::select! {
            _ = notify.notified() => return Err("cancelled".into()),
            result = work => result?,
        }
    } else {
        work.await?
    };

    if cancel_parts
        .as_ref()
        .is_some_and(|(f, _)| f.load(Ordering::Relaxed))
    {
        return Err("cancelled".into());
    }

    let out = strip_inline_fences(&content);
    if out.is_empty() {
        return Err("The model returned an empty response.".into());
    }
    Ok(out)
}

/// Cooperatively cancel an in-flight `ai_complete` / `ai_complete_stream` /
/// `ai_embed`.
#[tauri::command]
pub fn ai_cancel_request(request_id: String) {
    let id = request_id.trim();
    if id.is_empty() {
        return;
    }
    if let Ok(guard) = ai_request_cancels().lock() {
        if let Some(handle) = guard.get(id) {
            handle.flag.store(true, Ordering::Relaxed);
            handle.notify.notify_waiters();
        }
    }
}

/// Embed one or more texts. Prefers an OpenAI-compat credential that exposes
/// `/embeddings` (Gemini, OpenAI) when `provider_credential_id` is set;
/// otherwise an Ollama-compatible embed server. `resolve_embed_target` picks
/// the server and model (`ai_resolve_embed_model` reports the same name).
/// When `request_id` is set, `ai_cancel_request` aborts the in-flight HTTP call
/// via the shared cancel registry (same pattern as `ai_complete`).
#[tauri::command]
pub async fn ai_embed(
    texts: Vec<String>,
    model: Option<String>,
    base_url: Option<String>,
    provider_credential_id: Option<String>,
    request_id: Option<String>,
) -> Result<Vec<Vec<f32>>, String> {
    if texts.is_empty() {
        return Ok(Vec::new());
    }

    let cancel = request_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(register_ai_request_cancel);
    let cancel_parts = cancel.as_ref().map(clone_cancel_parts);

    let result = ai_embed_inner(texts, model, base_url, provider_credential_id, cancel_parts).await;

    if let Some(id) = request_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        take_ai_request_cancel(id);
    }
    result
}

/// The concrete model name `ai_embed` would use for these arguments. Callers
/// that store vectors resolve once, pass the name to every `ai_embed` call,
/// and record the same name, so a stored label is always the model that ran.
#[tauri::command]
pub async fn ai_resolve_embed_model(
    model: Option<String>,
    base_url: Option<String>,
    provider_credential_id: Option<String>,
) -> Result<String, String> {
    Ok(
        resolve_embed_target(model, base_url, provider_credential_id)
            .await?
            .model()
            .to_string(),
    )
}

/// Where one embedding request goes, with the model already resolved.
pub(crate) enum EmbedTarget {
    /// An OpenAI-compatible credential that serves `/embeddings`.
    Cloud {
        base_url: String,
        api_key: String,
        model: String,
    },
    /// An Ollama-compatible `/api/embed` server.
    Ollama {
        base_url: String,
        model: String,
        source: EmbedSource,
    },
}

/// Why an Ollama-compatible embed server and model were chosen.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum EmbedSource {
    /// The user set a model, a server, or both (arguments or settings).
    Configured,
    /// Nothing configured and tessl-embed listed `embeddinggemma-2-tessl`.
    Tessl,
    /// Nothing configured and tessl-embed was absent: first Ollama embed model.
    OllamaAuto,
}

impl EmbedTarget {
    pub(crate) fn model(&self) -> &str {
        match self {
            EmbedTarget::Cloud { model, .. } | EmbedTarget::Ollama { model, .. } => model,
        }
    }
}

fn non_blank(value: Option<String>) -> Option<String> {
    value
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// Model and server for an Ollama-compatible embed request, before any
/// network: explicit arguments win, then the synced `embedModel` /
/// `embedBaseUrl` settings, then the chat Ollama base. `None` model means
/// "auto-pick an installed embedding model".
fn ollama_embed_settings(
    model: Option<String>,
    base_url: Option<String>,
    config: &crate::semantic_layer::SemanticLayerConfig,
) -> (Option<String>, String) {
    let model = non_blank(model).or_else(|| non_blank(config.embed_model.clone()));
    let base = non_blank(base_url)
        .or_else(|| non_blank(config.embed_base_url.clone()))
        .or_else(|| non_blank(Some(config.ollama_base_url.clone())))
        .unwrap_or_else(|| "http://localhost:11434".to_string());
    (model, base)
}

/// The one place an embed request's server and model are decided; both
/// `ai_embed` and `ai_resolve_embed_model` go through it.
pub(crate) async fn resolve_embed_target(
    model: Option<String>,
    base_url: Option<String>,
    provider_credential_id: Option<String>,
) -> Result<EmbedTarget, String> {
    if let Some(cred_id) = non_blank(provider_credential_id) {
        if let Ok(Some(cred)) = crate::claude::stored_openai_compatible_credential(Some(&cred_id)) {
            if openai_compat::base_url_supports_embeddings(&cred.base_url) {
                let model = non_blank(model.clone()).unwrap_or_else(|| {
                    openai_compat::default_embedding_model(&cred.base_url).to_string()
                });
                return Ok(EmbedTarget::Cloud {
                    base_url: cred.base_url,
                    api_key: cred.api_key,
                    model: crate::career_db::canonical_embed_label(&model).to_string(),
                });
            }
        }
    }

    let config = crate::semantic_layer::current_config();
    let unconfigured = non_blank(model.clone()).is_none()
        && non_blank(base_url.clone()).is_none()
        && non_blank(config.embed_model.clone()).is_none()
        && non_blank(config.embed_base_url.clone()).is_none();

    // R3-6: Only read stored_active_embed_model when unconfigured!
    let active_model = if unconfigured {
        tokio::task::spawn_blocking(crate::career_db::stored_active_embed_model)
            .await
            .ok()
            .flatten()
            .map(|m| crate::career_db::canonical_embed_label(&m).to_string())
    } else {
        None
    };

    // tessl-embed only exists on macOS (Metal), so other targets never probe.
    let tessl_base = cfg!(target_os = "macos").then_some(ollama::TESSL_EMBED_BASE);
    resolve_ollama_embed_target(model, base_url, &config, tessl_base, active_model).await
}

/// The Ollama-compatible half of [`resolve_embed_target`]. `tessl_base` is the
/// tessl-embed server to prefer when the user configured no embed model or
/// server (`None` disables the preference); explicit values always win.
/// `active_model` is the career store's recorded embed model (`None` =
/// unknown or unset). When it is the tessl model and tessl is not answering,
/// this fails closed rather than falling back: embedding under another model
/// would flip the whole store (and mis-embed queries) because of an outage.
async fn resolve_ollama_embed_target(
    model: Option<String>,
    base_url: Option<String>,
    config: &crate::semantic_layer::SemanticLayerConfig,
    tessl_base: Option<&str>,
    active_model: Option<String>,
) -> Result<EmbedTarget, String> {
    let unconfigured = non_blank(model.clone()).is_none()
        && non_blank(base_url.clone()).is_none()
        && non_blank(config.embed_model.clone()).is_none()
        && non_blank(config.embed_base_url.clone()).is_none();

    if unconfigured {
        if let Some(ref active) = active_model {
            let active = crate::career_db::canonical_embed_label(active);
            if active == ollama::TESSL_EMBED_MODEL {
                if let Some(tessl) = tessl_base {
                    if ollama::tessl_embed_available(tessl).await {
                        return Ok(EmbedTarget::Ollama {
                            base_url: tessl.to_string(),
                            model: ollama::TESSL_EMBED_MODEL.to_string(),
                            source: EmbedSource::Tessl,
                        });
                    }
                    return Err(format!(
                        "[E_EMBED_SERVER_DOWN] career.db is on {} but tessl-embed at {} is not \
                         answering. Start it (EMBEDGEMMA2_SNAPSHOT=<dir> make -C <tessl>/go serve) \
                         or set embedModel explicitly to switch models.",
                        ollama::TESSL_EMBED_MODEL,
                        tessl
                    ));
                }
            }
        }

        // With no active model in the store, probe tessl-embed if on macOS.
        if let Some(tessl) = tessl_base {
            if ollama::tessl_embed_available(tessl).await {
                return Ok(EmbedTarget::Ollama {
                    base_url: tessl.to_string(),
                    model: ollama::TESSL_EMBED_MODEL.to_string(),
                    source: EmbedSource::Tessl,
                });
            }
        }
    }

    let source = if unconfigured {
        EmbedSource::OllamaAuto
    } else {
        EmbedSource::Configured
    };
    let (model, base) = ollama_embed_settings(model, base_url, config);
    let model = match model {
        Some(m) => crate::career_db::canonical_embed_label(&m).to_string(),
        None => match ollama::first_embedding_model(&base).await? {
            Some(m) => crate::career_db::canonical_embed_label(&m).to_string(),
            None => {
                return Err(format!(
                    "[E_NO_MODEL] No embedding model is installed at {}. Pull one, e.g. \
                     `ollama pull nomic-embed-text`, or run tessl-embed for \
                     embeddinggemma-2-tessl (macOS).",
                    ollama::native_base(&base)
                ));
            }
        },
    };
    Ok(EmbedTarget::Ollama {
        base_url: base,
        model,
        source,
    })
}

pub(crate) async fn embed_with_target(
    target: &EmbedTarget,
    texts: &[String],
) -> Result<Vec<Vec<f32>>, String> {
    embed_with_target_cancel(target, texts, None).await
}

pub(crate) async fn embed_with_target_cancel(
    target: &EmbedTarget,
    texts: &[String],
    cancel_parts: Option<(Arc<AtomicBool>, Arc<Notify>)>,
) -> Result<Vec<Vec<f32>>, String> {
    if texts.is_empty() {
        return Ok(Vec::new());
    }
    if cancel_parts
        .as_ref()
        .is_some_and(|(f, _)| f.load(Ordering::Relaxed))
    {
        return Err("cancelled".into());
    }

    let work = async {
        match target {
            EmbedTarget::Cloud {
                base_url,
                api_key,
                model,
            } => {
                let client =
                    openai_compat::embedding_client_for_credential(base_url, api_key, Some(model))
                        .ok_or_else(|| format!("{base_url} does not serve /embeddings"))?;
                client.embeddings(texts).await
            }
            EmbedTarget::Ollama {
                base_url,
                model,
                source,
            } => {
                if *source == EmbedSource::Tessl {
                    eprintln!("[embed] using tessl-embed ({model}) at {base_url}");
                }
                ollama::OllamaClient::new(base_url, model, None, None)
                    .embed(texts)
                    .await
            }
        }
    };

    let vectors = if let Some((_, notify)) = cancel_parts.as_ref() {
        tokio::select! {
            _ = notify.notified() => return Err("cancelled".into()),
            result = work => result?,
        }
    } else {
        work.await?
    };

    if cancel_parts
        .as_ref()
        .is_some_and(|(f, _)| f.load(Ordering::Relaxed))
    {
        return Err("cancelled".into());
    }

    Ok(vectors)
}

async fn ai_embed_inner(
    texts: Vec<String>,
    model: Option<String>,
    base_url: Option<String>,
    provider_credential_id: Option<String>,
    cancel_parts: Option<(Arc<AtomicBool>, Arc<Notify>)>,
) -> Result<Vec<Vec<f32>>, String> {
    if cancel_parts
        .as_ref()
        .is_some_and(|(f, _)| f.load(Ordering::Relaxed))
    {
        return Err("cancelled".into());
    }
    let target = resolve_embed_target(model, base_url, provider_credential_id).await?;
    embed_with_target_cancel(&target, &texts, cancel_parts).await
}

/// Streaming variant of `ai_complete`: text fragments are forwarded over the
/// `on_chunk` channel as they arrive. The OpenAI-compatible credential path and
/// CLI backends are non-streaming, so they send the whole reply as a single
/// chunk. Returns the fully-accumulated (fence-stripped) text.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn ai_complete_stream(
    prompt: String,
    system: Option<String>,
    model: Option<String>,
    base_url: Option<String>,
    num_ctx: Option<u32>,
    temperature: Option<f32>,
    provider_credential_id: Option<String>,
    on_chunk: tauri::ipc::Channel<String>,
    request_id: Option<String>,
) -> Result<String, String> {
    let user = prompt.trim();
    if user.is_empty() {
        return Err("Prompt is empty.".to_string());
    }

    let cancel = request_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(register_ai_request_cancel);
    let cancel_parts = cancel.as_ref().map(clone_cancel_parts);

    let result = ai_complete_stream_inner(
        user.to_string(),
        system,
        model,
        base_url,
        num_ctx,
        temperature,
        provider_credential_id,
        on_chunk,
        cancel_parts,
    )
    .await;

    if let Some(id) = request_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        take_ai_request_cancel(id);
    }
    result
}

#[allow(clippy::too_many_arguments)]
async fn ai_complete_stream_inner(
    user: String,
    system: Option<String>,
    model: Option<String>,
    base_url: Option<String>,
    num_ctx: Option<u32>,
    temperature: Option<f32>,
    provider_credential_id: Option<String>,
    on_chunk: tauri::ipc::Channel<String>,
    cancel_parts: Option<(Arc<AtomicBool>, Arc<Notify>)>,
) -> Result<String, String> {
    if cancel_parts
        .as_ref()
        .is_some_and(|(f, _)| f.load(Ordering::Relaxed))
    {
        return Err("cancelled".into());
    }

    let cred_id = provider_credential_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty());

    // CLI backends: one-shot then emit a single chunk (compatible with stream callers).
    if cred_id == Some(CLAUDE_CODE_PROVIDER_ID) || cred_id == Some(CURSOR_CLI_PROVIDER_ID) {
        let out = ai_complete_inner(
            user,
            system,
            model,
            base_url,
            num_ctx,
            temperature,
            provider_credential_id,
            None,
            cancel_parts,
        )
        .await?;
        let _ = on_chunk.send(out.clone());
        return Ok(out);
    }

    let system = crate::personalization::augment_system_prompt(system);
    let mut messages = Vec::new();
    if let Some(sys) = system.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        messages.push(json!({ "role": "system", "content": sys }));
    }
    messages.push(json!({ "role": "user", "content": user }));

    if let Some(cred_id) = cred_id {
        let mut credential = crate::claude::stored_openai_compatible_credential(Some(cred_id))?
            .ok_or_else(|| "No provider credential configured.".to_string())?;
        if let Some(m) = model.as_deref().map(str::trim).filter(|m| !m.is_empty()) {
            credential.model = m.to_string();
        }

        // Anthropic-native roots (DeepSeek / Qwen / Moonshot) must stay on the
        // one-shot Anthropic Messages path — OpenAiCompatClient hits the wrong URL.
        if crate::claude::uses_native_anthropic_route(&credential) {
            let work = crate::claude::complete_openai_compatible_chat(
                Some(cred_id),
                messages,
                model.as_deref(),
                temperature,
            );
            let content = if let Some((_, notify)) = cancel_parts.as_ref() {
                tokio::select! {
                    _ = notify.notified() => return Err("cancelled".into()),
                    result = work => result?,
                }
            } else {
                work.await?
            };
            let out = strip_inline_fences(&content);
            if out.is_empty() {
                return Err("The model returned an empty response.".into());
            }
            let _ = on_chunk.send(out.clone());
            return Ok(out);
        }

        let client = openai_compat::OpenAiCompatClient::new(
            &credential.base_url,
            &credential.model,
            &credential.api_key,
            num_ctx,
            temperature,
        );
        let cancel_flag = cancel_parts.as_ref().map(|(f, _)| Arc::clone(f));
        let messages_json = json!(messages);
        let empty_tools = json!([]);
        let work = client.chat(&messages_json, &empty_tools, |_, frag| {
            if cancel_flag
                .as_ref()
                .is_some_and(|f| f.load(Ordering::Relaxed))
            {
                return;
            }
            let _ = on_chunk.send(frag.to_string());
        });

        let turn = if let Some((_, notify)) = cancel_parts.as_ref() {
            tokio::select! {
                _ = notify.notified() => return Err("cancelled".into()),
                result = work => result?,
            }
        } else {
            work.await?
        };

        if cancel_parts
            .as_ref()
            .is_some_and(|(f, _)| f.load(Ordering::Relaxed))
        {
            return Err("cancelled".into());
        }

        if !turn.tool_calls.is_empty() {
            return Err("Expected text only, but the model returned tool calls.".into());
        }

        // Match complete_openai_compatible_chat: prefer content, fall back to
        // reasoning/thinking when the model returns an empty content field.
        let content = if turn.content.trim().is_empty() {
            turn.thinking
        } else {
            turn.content
        };
        let out = strip_inline_fences(&content);
        if out.is_empty() {
            return Err("The model returned an empty response.".into());
        }
        return Ok(out);
    }

    let base = base_url.unwrap_or_else(|| "http://localhost:11434".to_string());
    let model = match model {
        Some(m) if !m.trim().is_empty() => m,
        _ => match ollama::first_installed_model(&base).await {
            Ok(Some(m)) => m,
            Ok(None) => {
                return Err(format!(
                    "[E_NO_MODEL] No Ollama model is available at {}. Start Ollama and pull a chat model.",
                    ollama::native_base(&base)
                ));
            }
            Err(e) => return Err(e),
        },
    };

    let client = ollama::OllamaClient::new(&base, &model, num_ctx, temperature);
    let cancel_flag = cancel_parts.as_ref().map(|(f, _)| Arc::clone(f));
    let messages_json = json!(messages);
    let empty_tools = json!([]);
    let work = client.chat(&messages_json, &empty_tools, |_, frag| {
        if cancel_flag
            .as_ref()
            .is_some_and(|f| f.load(Ordering::Relaxed))
        {
            return;
        }
        let _ = on_chunk.send(frag.to_string());
    });

    let turn = if let Some((_, notify)) = cancel_parts.as_ref() {
        tokio::select! {
            _ = notify.notified() => return Err("cancelled".into()),
            result = work => result.map_err(|e| e.to_string())?,
        }
    } else {
        work.await.map_err(|e| e.to_string())?
    };

    if cancel_parts
        .as_ref()
        .is_some_and(|(f, _)| f.load(Ordering::Relaxed))
    {
        return Err("cancelled".into());
    }

    if !turn.tool_calls.is_empty() {
        return Err("Expected text only, but the model returned tool calls.".into());
    }

    let out = strip_inline_fences(&turn.content);
    if out.is_empty() {
        return Err("The model returned an empty response.".into());
    }
    Ok(out)
}

/// Generate a short caption / alt-text for an image using a local vision model
/// (Ollama only — the provider-credential path uses a different image format).
/// `image_base64` may be a bare base64 string or a `data:` URL.
#[tauri::command]
pub async fn ai_caption(
    image_base64: String,
    prompt: Option<String>,
    model: Option<String>,
    base_url: Option<String>,
    num_ctx: Option<u32>,
    temperature: Option<f32>,
) -> Result<String, String> {
    let raw = image_base64.trim();
    if raw.is_empty() {
        return Err("No image provided.".into());
    }
    // Accept either a bare base64 string or a data: URL (keep the part after the comma).
    let b64 = raw.rsplit(',').next().unwrap_or(raw).trim().to_string();
    // Captioning wants determinism, so default low; but honor an explicit user
    // temperature when provided rather than ignoring their setting.
    let caption_temp = temperature
        .filter(|&t| (0.0..=2.0).contains(&t))
        .unwrap_or(0.3);

    let base = base_url
        .clone()
        .unwrap_or_else(|| "http://localhost:11434".to_string());
    let mut resolved_model = match model.clone() {
        Some(m) if !m.trim().is_empty() => m,
        _ => match ollama::first_installed_model(&base).await {
            Ok(Some(m)) => m,
            Ok(None) => {
                return Err(format!(
                    "[E_NO_MODEL] No Ollama model is available at {}.",
                    ollama::native_base(&base)
                ));
            }
            Err(e) => return Err(e),
        },
    };

    // If the configured/default model definitely can't see images, try to fall
    // back to an installed vision-capable model rather than failing outright —
    // the chat model (used everywhere else) is often text-only. `None` (unknown
    // capability) proceeds and lets the request decide.
    let client = ollama::OllamaClient::new(&base, &resolved_model, num_ctx, Some(caption_temp));
    if client.supports_vision().await == Some(false) {
        match ollama::first_vision_model(&base).await {
            Ok(Some(vm)) => resolved_model = vm,
            Ok(None) => {
                return Err(format!(
                    "The model '{}' has no vision support and no vision-capable model is \
                     installed. Pull one, e.g. `ollama pull llava` (or llama3.2-vision, qwen2.5vl).",
                    resolved_model
                ));
            }
            Err(e) => return Err(e),
        }
    }

    let instruction = prompt
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(
            "Describe this image concisely for a figure caption: one sentence, no preamble.",
        );

    let messages = vec![json!({
        "role": "user",
        "content": instruction,
        "images": [b64],
    })];

    let content = complete_chat_messages(
        messages,
        Some(resolved_model),
        Some(base),
        num_ctx,
        Some(caption_temp),
        None,
        false,
    )
    .await?;

    let out = strip_inline_fences(&content);
    if out.trim().is_empty() {
        return Err("The model returned an empty caption.".into());
    }
    Ok(out.trim().to_string())
}

/// Cooperatively cancel a running native-agent turn for a tab.
#[tauri::command]
pub async fn stop_native_agent(window: WebviewWindow, tab_id: String) {
    manvi_turn::stop(window, tab_id).await;
}

/// List chat/embedding models installed in a local Ollama instance.
#[tauri::command]
pub async fn list_ollama_models(
    base_url: Option<String>,
) -> Result<Vec<ollama::OllamaModelInfo>, String> {
    ollama::list_models(base_url).await
}

/// Health check for a local Ollama instance.
#[tauri::command]
pub async fn ollama_status(base_url: Option<String>) -> ollama::OllamaStatus {
    ollama::server_status(base_url).await
}

/// List models currently resident in memory on the Ollama server (`/api/ps`).
#[tauri::command]
pub async fn ollama_ps(
    base_url: Option<String>,
) -> Result<Vec<ollama::OllamaRunningModel>, String> {
    ollama::running_models(base_url).await
}

/// Delete an installed Ollama model (`/api/delete`).
#[tauri::command]
pub async fn delete_ollama_model(base_url: Option<String>, model: String) -> Result<(), String> {
    ollama::delete_model(base_url, model).await
}

/// Copy an installed Ollama model to a new name (`/api/copy`).
#[tauri::command]
pub async fn copy_ollama_model(
    base_url: Option<String>,
    source: String,
    destination: String,
) -> Result<(), String> {
    ollama::copy_model(base_url, source, destination).await
}

/// Tool/vision capabilities for one installed Ollama model.
#[tauri::command]
pub async fn ollama_model_capabilities(
    base_url: Option<String>,
    model: String,
) -> Result<ollama::OllamaModelCapabilities, String> {
    ollama::model_capabilities(base_url, model).await
}

/// Download a model from the Ollama library (`/api/pull`), emitting progress events.
#[tauri::command]
pub async fn pull_ollama_model(
    window: WebviewWindow,
    base_url: Option<String>,
    model: String,
) -> Result<(), String> {
    ollama::pull_model(base_url, model, |progress| {
        let _ = window.emit("ollama-pull-progress", progress);
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn openai_probe_base_matches_the_chat_url_root_logic() {
        use super::openai_compat::probe_base;
        // Already chat-rooted: used as-is.
        assert_eq!(
            probe_base("https://api.groq.com/openai/v1"),
            "https://api.groq.com/openai/v1"
        );
        assert_eq!(
            probe_base("https://generativelanguage.googleapis.com/v1beta/openai"),
            "https://generativelanguage.googleapis.com/v1beta/openai"
        );
        // Bare host: /v1 appended, exactly as the chat URL builder would.
        assert_eq!(
            probe_base("http://127.0.0.1:8000"),
            "http://127.0.0.1:8000/v1"
        );
        assert_eq!(
            probe_base("http://localhost:1234/"),
            "http://localhost:1234/v1"
        );
    }

    #[tokio::test]
    async fn ai_embed_cancel_registry_aborts_before_http() {
        // Pre-cancelled requestId must short-circuit without hitting the network.
        let id = "embed-cancel-precheck";
        let handle = register_ai_request_cancel(id);
        ai_cancel_request(id.to_string());
        assert!(handle.flag.load(Ordering::Relaxed));

        let err = ai_embed_inner(
            vec!["hello".into()],
            None,
            Some("http://127.0.0.1:9".into()),
            None,
            Some(clone_cancel_parts(&handle)),
        )
        .await
        .unwrap_err();
        assert_eq!(err, "cancelled");
        take_ai_request_cancel(id);
    }

    /// Embed server/model precedence: explicit argument, then the synced
    /// embed settings, then the chat Ollama base (model: auto-pick).
    #[test]
    fn ollama_embed_settings_precedence() {
        use crate::semantic_layer::SemanticLayerConfig;
        let mut config = SemanticLayerConfig {
            ollama_base_url: "http://chat-ollama:11434".into(),
            ..SemanticLayerConfig::default()
        };

        // Nothing configured: auto-pick on the chat Ollama base.
        assert_eq!(
            ollama_embed_settings(None, None, &config),
            (None, "http://chat-ollama:11434".to_string())
        );

        // Settings apply when the caller passes nothing (MCP, proxy cache).
        config.embed_model = Some("embeddinggemma-2-tessl".into());
        config.embed_base_url = Some("http://127.0.0.1:11435".into());
        assert_eq!(
            ollama_embed_settings(None, None, &config),
            (
                Some("embeddinggemma-2-tessl".to_string()),
                "http://127.0.0.1:11435".to_string()
            )
        );

        // Explicit arguments beat settings; blank arguments do not count.
        assert_eq!(
            ollama_embed_settings(
                Some("nomic-embed-text".into()),
                Some("http://other:11434".into()),
                &config
            ),
            (
                Some("nomic-embed-text".to_string()),
                "http://other:11434".to_string()
            )
        );
        assert_eq!(
            ollama_embed_settings(Some("  ".into()), Some("".into()), &config),
            (
                Some("embeddinggemma-2-tessl".to_string()),
                "http://127.0.0.1:11435".to_string()
            )
        );
    }

    /// An explicit model is used verbatim: resolving it must not ask the
    /// server which embedding models it has (unreachable port here).
    #[tokio::test]
    async fn resolve_embed_target_uses_an_explicit_model_without_listing() {
        let target = resolve_embed_target(
            Some("embeddinggemma-2-tessl".into()),
            Some("http://127.0.0.1:9".into()),
            None,
        )
        .await
        .unwrap();
        assert_eq!(target.model(), "embeddinggemma-2-tessl");
        match target {
            EmbedTarget::Ollama { base_url, .. } => assert_eq!(base_url, "http://127.0.0.1:9"),
            EmbedTarget::Cloud { .. } => panic!("no credential was given"),
        }
    }

    /// A one-route fake `/api/tags` server. `body: None` accepts connections
    /// and never answers (a hung server).
    async fn fake_tags_server(body: Option<&'static str>) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((mut sock, _)) = listener.accept().await {
                let Some(body) = body else {
                    held.push(sock);
                    continue;
                };
                let mut buf = [0u8; 2048];
                let _ = sock.read(&mut buf).await;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });
        format!("http://{addr}")
    }

    fn ollama_target(target: EmbedTarget) -> (String, String, EmbedSource) {
        match target {
            EmbedTarget::Ollama {
                base_url,
                model,
                source,
            } => (base_url, model, source),
            EmbedTarget::Cloud { .. } => panic!("no credential was given"),
        }
    }

    /// With nothing configured and tessl-embed listing the untagged model
    /// (reported as `:latest`), tessl is chosen with the `:latest` stripped.
    #[tokio::test]
    async fn unconfigured_embed_prefers_tessl_when_it_lists_the_model() {
        let tessl = fake_tags_server(Some(
            r#"{"models":[{"name":"embeddinggemma-2-tessl:latest"},{"name":"embeddinggemma-2-tessl:query"}]}"#,
        ))
        .await;
        let config = crate::semantic_layer::SemanticLayerConfig::default();
        let target = resolve_ollama_embed_target(None, None, &config, Some(&tessl), None)
            .await
            .unwrap();
        assert_eq!(
            ollama_target(target),
            (
                tessl,
                "embeddinggemma-2-tessl".to_string(),
                EmbedSource::Tessl
            )
        );
    }

    /// The store is already on tessl and tessl is not answering: an
    /// unconfigured resolve fails closed instead of re-embedding under Ollama.
    #[tokio::test]
    async fn store_on_tessl_fails_closed_when_tessl_is_down() {
        let config = crate::semantic_layer::SemanticLayerConfig {
            ollama_base_url: "http://127.0.0.1:9".into(),
            ..Default::default()
        };
        let other =
            fake_tags_server(Some(r#"{"models":[{"name":"nomic-embed-text:latest"}]}"#)).await;
        let hung = fake_tags_server(None).await;
        for tessl in ["http://127.0.0.1:9".to_string(), other, hung] {
            let err = resolve_ollama_embed_target(
                None,
                None,
                &config,
                Some(&tessl),
                Some("embeddinggemma-2-tessl".into()),
            )
            .await
            .err()
            .expect("must not fall back");
            assert!(err.contains("E_EMBED_SERVER_DOWN"), "{tessl}: {err}");
            assert!(err.contains(&tessl), "{err}");
        }
    }

    /// Store on nomic, on another model, or with nothing recorded: the
    /// Ollama fallback is unchanged when tessl is down.
    #[tokio::test]
    async fn store_not_on_tessl_keeps_the_ollama_fallback() {
        let ollama =
            fake_tags_server(Some(r#"{"models":[{"name":"nomic-embed-text:latest"}]}"#)).await;
        let config = crate::semantic_layer::SemanticLayerConfig {
            ollama_base_url: ollama.clone(),
            ..Default::default()
        };
        for active in [
            Some("nomic-embed-text".to_string()),
            Some("other".to_string()),
            None,
        ] {
            let target = resolve_ollama_embed_target(
                None,
                None,
                &config,
                Some("http://127.0.0.1:9"),
                active,
            )
            .await
            .unwrap();
            assert_eq!(
                ollama_target(target),
                (
                    ollama.clone(),
                    "nomic-embed-text".to_string(),
                    EmbedSource::OllamaAuto
                )
            );
        }
    }

    /// A user who sets the model explicitly chooses the switch, even with the
    /// store on tessl and tessl down.
    #[tokio::test]
    async fn explicit_model_overrides_the_fail_closed_guard() {
        let config = crate::semantic_layer::SemanticLayerConfig::default();
        let target = resolve_ollama_embed_target(
            Some("nomic-embed-text".into()),
            None,
            &config,
            Some("http://127.0.0.1:9"),
            Some("embeddinggemma-2-tessl".into()),
        )
        .await
        .unwrap();
        let (_, model, source) = ollama_target(target);
        assert_eq!(
            (model.as_str(), source),
            ("nomic-embed-text", EmbedSource::Configured)
        );
    }

    /// tessl down, hung, or not listing the model falls back to the Ollama
    /// path (here: an unreachable Ollama, so the Ollama error surfaces
    /// instead of a tessl error) and never errors because of the probe.
    #[tokio::test]
    async fn unconfigured_embed_falls_back_when_tessl_is_absent() {
        let config = crate::semantic_layer::SemanticLayerConfig {
            ollama_base_url: "http://127.0.0.1:9".into(),
            ..Default::default()
        };
        let other =
            fake_tags_server(Some(r#"{"models":[{"name":"nomic-embed-text:latest"}]}"#)).await;
        let hung = fake_tags_server(None).await;
        for tessl in ["http://127.0.0.1:9".to_string(), other.clone(), hung] {
            let started = std::time::Instant::now();
            let err = resolve_ollama_embed_target(None, None, &config, Some(&tessl), None)
                .await
                .err()
                .expect("falls through to the unreachable Ollama");
            assert!(err.contains("E_OLLAMA_UNREACHABLE"), "{tessl}: {err}");
            assert!(started.elapsed() < std::time::Duration::from_secs(5));
        }
        // A server that lists a different model resolves through Ollama.
        let config = crate::semantic_layer::SemanticLayerConfig {
            ollama_base_url: other.clone(),
            ..Default::default()
        };
        let target = resolve_ollama_embed_target(None, None, &config, Some(&other), None)
            .await
            .unwrap();
        assert_eq!(
            ollama_target(target),
            (
                other,
                "nomic-embed-text".to_string(),
                EmbedSource::OllamaAuto
            )
        );
    }

    /// Any explicit model, server or synced setting disables the preference,
    /// even though tessl is up and lists the model.
    #[tokio::test]
    async fn explicit_embed_settings_beat_the_tessl_preference() {
        let tessl =
            fake_tags_server(Some(r#"{"models":[{"name":"embeddinggemma-2-tessl"}]}"#)).await;
        let base = crate::semantic_layer::SemanticLayerConfig::default();
        let (b, m, s) = ollama_target(
            resolve_ollama_embed_target(
                Some("nomic-embed-text".into()),
                None,
                &base,
                Some(&tessl),
                None,
            )
            .await
            .unwrap(),
        );
        assert_eq!(
            (m.as_str(), s),
            ("nomic-embed-text", EmbedSource::Configured)
        );
        assert_ne!(b, tessl);

        let with_url = crate::semantic_layer::SemanticLayerConfig {
            embed_base_url: Some("http://127.0.0.1:9".into()),
            embed_model: Some("custom-embed".into()),
            ..Default::default()
        };
        let (b, m, s) = ollama_target(
            resolve_ollama_embed_target(None, None, &with_url, Some(&tessl), None)
                .await
                .unwrap(),
        );
        assert_eq!(
            (b.as_str(), m.as_str(), s),
            (
                "http://127.0.0.1:9",
                "custom-embed",
                EmbedSource::Configured
            )
        );
    }

    #[tokio::test]
    async fn ai_embed_cancel_notify_aborts_in_flight() {
        // Mid-call cancel via Notify must win over a hanging future.
        let id = "embed-cancel-inflight";
        let handle = register_ai_request_cancel(id);
        let parts = clone_cancel_parts(&handle);
        let notify = Arc::clone(&handle.notify);
        let flag = Arc::clone(&handle.flag);

        let cancel_task = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            flag.store(true, Ordering::Relaxed);
            notify.notify_waiters();
        });

        let hang = async {
            tokio::time::sleep(std::time::Duration::from_secs(30)).await;
            Ok::<Vec<Vec<f32>>, String>(vec![])
        };

        let result = tokio::select! {
            _ = parts.1.notified() => Err("cancelled".to_string()),
            r = hang => r,
        };
        let _ = cancel_task.await;
        assert_eq!(result.unwrap_err(), "cancelled");
        take_ai_request_cancel(id);
    }

    #[test]
    fn strip_inline_fences_removes_wrappers() {
        assert_eq!(strip_inline_fences("hello"), "hello");
        assert_eq!(
            strip_inline_fences("```latex\n\\textbf{hi}\n```"),
            "\\textbf{hi}"
        );
    }

    #[test]
    fn inline_transform_instruction_maps_actions() {
        assert!(inline_transform_instruction("rephrase", None).contains("Rephrase"));
        assert!(inline_transform_instruction("expand", None).contains("Expand"));
        assert!(inline_transform_instruction("proofread", None).contains("Proofread"));
        assert_eq!(
            inline_transform_instruction("edit", Some("Make it shorter")),
            "Make it shorter"
        );
    }

    #[test]
    fn stream_heartbeat_message_shape() {
        let base = super::stream_heartbeat_message("tool", None);
        assert_eq!(base["type"], "system");
        assert_eq!(base["subtype"], "heartbeat");
        assert_eq!(base["phase"], "tool");
        assert!(base.get("detail").is_none());

        let with_detail = super::stream_heartbeat_message("tool", Some("Bash"));
        assert_eq!(with_detail["detail"], "Bash");
    }
}
