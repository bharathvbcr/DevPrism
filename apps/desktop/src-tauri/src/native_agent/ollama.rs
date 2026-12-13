//! Minimal direct Ollama `/api/chat` client (native tool-calling), with no
//! external CLI and no Anthropic proxy. Uses manual serde_json because the
//! project's `reqwest` is built without the `json` feature.

use serde_json::{json, Value};

/// Context window requested from Ollama when nothing better is known.
///
/// It overrides Ollama's own small default (often 2048) so the system prompt,
/// project context, history and tool schemas are not truncated. It is a floor
/// chosen to make the harness work on any model, *not* a description of any
/// particular one — see `resolve_context_window` in this module's parent, which
/// asks the server for the model's real window and only falls back here.
pub const DEFAULT_CONTEXT_WINDOW: u32 = 8192;

/// Overall per-request budget. Generous because a cold start can spend minutes
/// loading a large model into VRAM before the first token; user-driven Stop is
/// the responsive escape hatch, so this only guards a truly hung server.
const REQUEST_TIMEOUT_SECS: u64 = 600;
/// Max gap between streamed tokens before we treat the runner as wedged. A hung
/// runner that stops emitting without closing the socket would otherwise hang the
/// turn for the full REQUEST_TIMEOUT_SECS with no error.
const STREAM_IDLE_TIMEOUT_SECS: u64 = 90;
/// Connect must be quick — if Ollama isn't listening we want a fast, clear error
/// rather than waiting out the whole request budget.
const CONNECT_TIMEOUT_SECS: u64 = 15;

/// Largest partial line held while waiting for a newline.
///
/// The NDJSON framing loop drains `buf` only when it finds `\n`. A server that
/// streams bytes without ever emitting one grows it without bound, and neither
/// existing guard catches it: the idle timeout does not fire because data *is*
/// arriving, and `REQUEST_TIMEOUT_SECS` is a time budget, not a size one.
const MAX_PENDING_LINE_BYTES: usize = 1024 * 1024;

/// Largest accumulated assistant text (content + thinking) per turn.
const MAX_STREAM_ACCUMULATION_BYTES: usize = 8 * 1024 * 1024;

/// Upper bound on distinct tool calls assembled from one streamed turn.
///
/// `index` arrives verbatim from the provider on the OpenAI-compatible path and
/// is used as a `Vec` grow target; the Ollama path appends one entry per stream
/// line. Unbounded, a hostile or looping server grows the Vec until the
/// allocator gives up — and Rust *aborts* on allocation failure, so the whole
/// app dies rather than raising a catchable error. Well above any real tool
/// count; shared by both adapters.
pub(crate) const MAX_TOOL_CALLS_PER_TURN: usize = 64;

/// Output-token ceiling per turn, mirroring the OpenAI-compat path's
/// `max_tokens`. Without it a looping model generates until the request budget
/// expires.
const MAX_PREDICT_TOKENS: u32 = 4096;

/// Cap on an error-response body read into memory.
///
/// The error paths did `resp.text().await` and *then* took a 300-character
/// snippet — so the full body was buffered first. reqwest applies no default
/// response size limit, which makes a multi-gigabyte error body an OOM before
/// the truncation ever runs.
const MAX_ERROR_BODY_BYTES: usize = 8 * 1024;

/// Cap on a SUCCESS response body read into memory.
///
/// Model listings, `/api/show` payloads and embed results are consumed as JSON,
/// so they cannot be snippet-truncated like error bodies — but they still need
/// a bound: `.text()` buffers without limit before any parsing runs. Generous;
/// a real payload is orders of magnitude smaller.
const MAX_SUCCESS_BODY_BYTES: usize = 16 * 1024 * 1024;

/// Read at most `max` bytes of a response body.
///
/// Returns whatever arrived; a truncated read is strictly better than an
/// unbounded buffer against a misbehaving server.
pub(crate) async fn read_body_capped(mut resp: reqwest::Response, max: usize) -> String {
    let mut out: Vec<u8> = Vec::new();
    while out.len() < max {
        match resp.chunk().await {
            Ok(Some(chunk)) => out.extend_from_slice(&chunk),
            Ok(None) | Err(_) => break,
        }
    }
    out.truncate(max);
    String::from_utf8_lossy(&out).to_string()
}

/// Read at most [`MAX_ERROR_BODY_BYTES`] of a response body.
///
/// An error body is diagnostic text, so capping it loses nothing that matters.
pub(crate) async fn read_error_body(resp: reqwest::Response) -> String {
    read_body_capped(resp, MAX_ERROR_BODY_BYTES).await
}

/// Read a success body (a JSON payload we will parse) capped at
/// [`MAX_SUCCESS_BODY_BYTES`].
pub(crate) async fn read_success_body(resp: reqwest::Response) -> String {
    read_body_capped(resp, MAX_SUCCESS_BODY_BYTES).await
}

fn build_client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(REQUEST_TIMEOUT_SECS))
        .connect_timeout(std::time::Duration::from_secs(CONNECT_TIMEOUT_SECS))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

/// Local models often emit tool names lowercased ("read"), padded, or
/// OpenAI-namespaced ("functions.Read"). Map them back to our canonical
/// PascalCase names so dispatch and the UI's file-change detection still work.
pub(crate) fn canonicalize_tool_name(raw: &str) -> String {
    let base = raw.trim().rsplit('.').next().unwrap_or("").trim();
    match base.to_lowercase().as_str() {
        "read" => "Read".to_string(),
        "write" => "Write".to_string(),
        "edit" => "Edit".to_string(),
        "ls" => "LS".to_string(),
        "grep" => "Grep".to_string(),
        "glob" => "Glob".to_string(),
        "bash" => "Bash".to_string(),
        _ => base.to_string(),
    }
}

#[derive(Default)]
pub struct ToolCall {
    pub name: String,
    pub args: Value,
    /// Id the provider assigned to this call (`tool_calls[].id` on an
    /// OpenAI-compatible response). Echoed back verbatim instead of a locally
    /// minted id: Gemini 3 binds per-call reasoning state to it. `None` for
    /// Ollama, which issues no ids.
    pub provider_id: Option<String>,
    /// Opaque per-call provider metadata that must be returned unmodified on the
    /// next request. Gemini 3 ships its thought signature here as
    /// `{"google":{"thought_signature":"…"}}`; dropping it makes the *next*
    /// request fail with HTTP 400 "function call … is missing a
    /// thought_signature". Never interpreted — only carried and echoed.
    pub extra_content: Option<Value>,
}

/// Kind of streamed text fragment from Ollama (`message.thinking` vs `message.content`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StreamDeltaKind {
    Thinking,
    Text,
}

/// Fold one parsed streaming line from Ollama's `/api/chat` (stream mode) into
/// the accumulating turn: append any content fragment (forwarding it to
/// `on_delta` for live UI streaming), collect any tool calls, and on the final
/// `done` line record the prompt/eval token counts. Returns Err only for an
/// explicit error envelope embedded in the stream.
#[allow(clippy::too_many_arguments)]
fn accumulate_stream_line<F: FnMut(StreamDeltaKind, &str)>(
    v: &Value,
    content: &mut String,
    thinking: &mut String,
    tool_calls: &mut Vec<ToolCall>,
    prompt_tokens: &mut u64,
    eval_tokens: &mut u64,
    done_reason: &mut String,
    on_delta: &mut F,
) -> Result<(), String> {
    if let Some(err) = v.get("error").and_then(|e| e.as_str()) {
        return Err(format!("Ollama error: {}", err));
    }
    if let Some(msg) = v.get("message") {
        if let Some(frag) = msg.get("thinking").and_then(|c| c.as_str()) {
            if !frag.is_empty() {
                thinking.push_str(frag);
                on_delta(StreamDeltaKind::Thinking, frag);
            }
        }
        if let Some(frag) = msg.get("content").and_then(|c| c.as_str()) {
            if !frag.is_empty() {
                content.push_str(frag);
                on_delta(StreamDeltaKind::Text, frag);
            }
        }
        if let Some(arr) = msg.get("tool_calls").and_then(|t| t.as_array()) {
            for call in arr {
                // Bound before growing: see MAX_TOOL_CALLS_PER_TURN. Dropping
                // further entries mirrors the OpenAI-compat adapter's handling
                // of a wild index — the turn stays usable with the calls
                // collected so far rather than aborting the process.
                if tool_calls.len() >= MAX_TOOL_CALLS_PER_TURN {
                    continue;
                }
                if let Some(func) = call.get("function") {
                    let name = canonicalize_tool_name(
                        func.get("name").and_then(|n| n.as_str()).unwrap_or(""),
                    );
                    // Ollama returns an object; OpenAI-compatible returns a JSON string.
                    let args = match func.get("arguments") {
                        Some(Value::String(s)) => {
                            serde_json::from_str(s).unwrap_or_else(|_| json!({}))
                        }
                        Some(other) => other.clone(),
                        None => json!({}),
                    };
                    if !name.is_empty() {
                        tool_calls.push(ToolCall {
                            name,
                            args,
                            ..Default::default()
                        });
                    }
                }
            }
        }
    }
    if v.get("done").and_then(|d| d.as_bool()).unwrap_or(false) {
        if let Some(n) = v.get("prompt_eval_count").and_then(|n| n.as_u64()) {
            *prompt_tokens = n;
        }
        if let Some(n) = v.get("eval_count").and_then(|n| n.as_u64()) {
            *eval_tokens = n;
        }
        // Why generation stopped. "length" means the output cap was hit, which
        // is the case that must never be treated as a finished answer: a tool
        // call cut off mid-arguments is a different request, not a shorter one.
        if let Some(r) = v.get("done_reason").and_then(|r| r.as_str()) {
            *done_reason = r.to_string();
        }
    }
    Ok(())
}

pub struct ChatTurn {
    /// Ollama's `done_reason` for the final line: "stop", "length", "load", …
    /// Empty when the server did not report one.
    #[allow(dead_code)]
    pub done_reason: String,
    pub content: String,
    pub thinking: String,
    pub tool_calls: Vec<ToolCall>,
    /// Prompt (input) tokens for this request, per Ollama's `prompt_eval_count`.
    #[allow(dead_code)]
    pub prompt_tokens: u64,
    /// Generated (output) tokens for this request, per Ollama's `eval_count`.
    #[allow(dead_code)]
    pub eval_tokens: u64,
}

pub struct OllamaClient {
    base: String,
    model: String,
    client: reqwest::Client,
    num_ctx: u32,
    temperature: f32,
    /// How long Ollama keeps the model resident between requests (Ollama
    /// `keep_alive`, e.g. "10m", "1h", "0" to unload immediately). Keeping the
    /// model warm avoids a multi-second reload on every tool round.
    keep_alive: String,
    /// Optional response format passed through to Ollama (`"json"` to force a
    /// strict JSON object). `None` leaves the request unconstrained.
    format: Option<Value>,
    /// Reasoning / thinking parameter for `/api/chat` (`true` or `low`/`medium`/`high`).
    think: Option<Value>,
}

/// Default `keep_alive` when the caller doesn't override it.
const DEFAULT_KEEP_ALIVE: &str = "10m";

/// Map UI effort level + model name to Ollama's `think` request field.
/// GPT-OSS requires `"low"` / `"medium"` / `"high"` — boolean `true` is ignored.
#[allow(dead_code)]
fn think_param_for_model(model: &str, effort: &str) -> Value {
    if model.to_lowercase().contains("gpt-oss") {
        let level = match effort {
            "low" | "medium" | "high" => effort,
            _ => "medium",
        };
        json!(level)
    } else {
        json!(true)
    }
}

/// Normalize a user-supplied keep_alive to a value Ollama accepts: a duration
/// string ("10m", "1h", "30s"), a bare number of seconds, or "0"/"-1". Falls
/// back to the default for blank/garbage input so a bad setting can't wedge chat.
pub(crate) fn normalize_keep_alive(raw: Option<&str>) -> String {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => s.to_string(),
        None => DEFAULT_KEEP_ALIVE.to_string(),
    }
}

/// Normalize a user-entered base URL (which may be the OpenAI-compatible
/// `.../v1`) to the Ollama native root used by `/api/chat` and `/api/tags`.
pub fn native_base(base_url: &str) -> String {
    let mut b = base_url.trim().trim_end_matches('/').to_string();
    if b.to_lowercase().ends_with("/v1") {
        b.truncate(b.len() - 3);
    }
    let b = b.trim_end_matches('/').to_string();
    if b.is_empty() {
        "http://localhost:11434".to_string()
    } else {
        b
    }
}

/// Name fragments of embedding-only models, which reject `/api/chat`.
const EMBED_MARKERS: &[&str] = &[
    "embed",
    "bge",
    "nomic-embed",
    "all-minilm",
    "mxbai",
    "snowflake-arctic-embed",
    "paraphrase",
    "gte-",
    "e5-",
];

/// True if a model name looks like an embedding-only model (no chat endpoint).
fn looks_like_embedding(name: &str) -> bool {
    let l = name.to_lowercase();
    EMBED_MARKERS.iter().any(|m| l.contains(m))
}

/// Query the Ollama server and return installed model metadata from `/api/tags`.
///
/// Transport / HTTP failures return `[E_OLLAMA_UNREACHABLE]` so callers can
/// distinguish "Ollama is down" from "Ollama is up but has no models".
async fn installed_models(base_url: &str) -> Result<Vec<(String, Option<u64>)>, String> {
    let root = native_base(base_url);
    let url = format!("{root}/api/tags");
    let client = build_client();
    let res = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("[E_OLLAMA_UNREACHABLE] Could not reach Ollama at {root}: {e}"))?;
    if !res.status().is_success() {
        return Err(format!(
            "[E_OLLAMA_UNREACHABLE] Could not reach Ollama at {root}: HTTP {}",
            res.status()
        ));
    }
    let text = read_success_body(res).await;
    let v: Value = serde_json::from_str(&text).map_err(|e| {
        format!("[E_OLLAMA_UNREACHABLE] Invalid response from Ollama at {root}: {e}")
    })?;
    Ok(v.get("models")
        .and_then(|m| m.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|it| {
                    let name = it
                        .get("name")
                        .and_then(|n| n.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())?;
                    let size = it.get("size").and_then(|s| s.as_u64());
                    Some((name.to_string(), size))
                })
                .collect()
        })
        .unwrap_or_default())
}

async fn installed_model_names(base_url: &str) -> Result<Vec<String>, String> {
    Ok(installed_models(base_url)
        .await?
        .into_iter()
        .map(|(name, _)| name)
        .collect())
}

/// Pick a likely chat-capable installed model.
/// `/api/tags` exposes no capability metadata, so we use a name heuristic: skip
/// obvious embedding models (they reject `/api/chat`). Returns `Ok(None)` when
/// Ollama is reachable but only embedding models (or none) are installed.
/// Transport failures return `[E_OLLAMA_UNREACHABLE]`.
pub async fn first_installed_model(base_url: &str) -> Result<Option<String>, String> {
    let names = installed_model_names(base_url).await?;
    // Prefer a non-embedding model; fall back to the first installed model only
    // if every installed model looks like an embedding model (better to try and
    // surface a clear tool/chat error than to silently report "no model").
    Ok(names
        .iter()
        .find(|n| !looks_like_embedding(n.as_str()))
        .or_else(|| names.first())
        .cloned())
}

/// Pick an installed embedding-only model (the kind that serves `/api/embed`).
/// Returns `Ok(None)` when no embedding model is installed; transport failures
/// return `[E_OLLAMA_UNREACHABLE]`.
pub async fn first_embedding_model(base_url: &str) -> Result<Option<String>, String> {
    Ok(installed_model_names(base_url)
        .await?
        .into_iter()
        .find(|n| looks_like_embedding(n.as_str()))
        .map(|n| crate::career_db::canonical_embed_label(&n).to_string()))
}

/// Where tessl's `tessl-embed` server listens (Ollama-compatible `/api/embed`).
pub(crate) const TESSL_EMBED_BASE: &str = "http://127.0.0.1:11435";
/// The untagged tessl EmbeddingGemma 2 name, used for stored vectors AND
/// queries. Never share a label with Ollama's own `embeddinggemma-2`, a
/// different build whose vectors only agree to ~0.98 cosine.
pub(crate) const TESSL_EMBED_MODEL: &str = "embeddinggemma-2-tessl";
const TESSL_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(300);
const TESSL_PROBE_TTL: std::time::Duration = std::time::Duration::from_secs(30);

fn tessl_probe_cache(
) -> &'static std::sync::Mutex<std::collections::HashMap<String, (std::time::Instant, bool)>> {
    static CACHE: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, (std::time::Instant, bool)>>,
    > = std::sync::OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// True if the server at `base` lists the tessl EmbeddingGemma 2 model.
///
/// Bounded (300 ms) and cached for 30 s per base so a search-as-you-type loop
/// does not probe per keystroke. Any failure (down, slow, bad JSON) is
/// "not available": the caller falls back to Ollama rather than erroring.
pub(crate) async fn tessl_embed_available(base: &str) -> bool {
    if let Ok(cache) = tessl_probe_cache().lock() {
        if let Some((at, found)) = cache.get(base) {
            if at.elapsed() < TESSL_PROBE_TTL {
                return *found;
            }
        }
    }
    let found = probe_tessl_embed(base).await;
    if let Ok(mut cache) = tessl_probe_cache().lock() {
        cache.insert(base.to_string(), (std::time::Instant::now(), found));
    }
    found
}

async fn probe_tessl_embed(base: &str) -> bool {
    let Ok(client) = reqwest::Client::builder()
        .timeout(TESSL_PROBE_TIMEOUT)
        .connect_timeout(TESSL_PROBE_TIMEOUT)
        .build()
    else {
        return false;
    };
    let url = format!("{}/api/tags", native_base(base));
    let Ok(res) = client.get(&url).send().await else {
        return false;
    };
    if !res.status().is_success() {
        return false;
    }
    let text = read_success_body(res).await;
    let Ok(v) = serde_json::from_str::<Value>(&text) else {
        return false;
    };
    v.get("models")
        .and_then(|m| m.as_array())
        .is_some_and(|items| {
            items.iter().any(|it| {
                it.get("name")
                    .and_then(|n| n.as_str())
                    .map(crate::career_db::canonical_embed_label)
                    == Some(TESSL_EMBED_MODEL)
            })
        })
}

/// Name fragments of vision-capable models, used to pick a captioning model when
/// the configured chat model can't see images.
const VISION_MARKERS: &[&str] = &[
    "llava",
    "vision",
    "bakllava",
    "moondream",
    "minicpm-v",
    "qwen2-vl",
    "qwen2.5vl",
    "qwen2.5-vl",
];

/// Pick an installed vision-capable model by name heuristic, or `Ok(None)`.
pub async fn first_vision_model(base_url: &str) -> Result<Option<String>, String> {
    Ok(installed_model_names(base_url)
        .await?
        .into_iter()
        .find(|n| {
            let l = n.to_lowercase();
            VISION_MARKERS.iter().any(|m| l.contains(m))
        }))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OllamaModelInfo {
    pub name: String,
    pub chat_capable: bool,
    pub size_bytes: Option<u64>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OllamaStatus {
    pub connected: bool,
    pub base_url: String,
    pub version: Option<String>,
    pub total_models: u32,
    pub chat_models: u32,
    pub embedding_models: u32,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OllamaModelCapabilities {
    pub tools: Option<bool>,
    pub vision: Option<bool>,
    /// Maximum context window the model supports (from `/api/show` model_info).
    /// `None` when the API is unreachable or the field is missing.
    pub context_length: Option<u64>,
}

/// Lightweight health check for a local Ollama instance.
pub async fn server_status(base_url: Option<String>) -> OllamaStatus {
    let base = base_url.unwrap_or_else(|| "http://localhost:11434".to_string());
    let root = native_base(&base);

    let version_url = format!("{root}/api/version");
    let client = build_client();
    let version_resp = client.get(&version_url).send().await;
    let (connected, version) = match version_resp {
        Ok(res) if res.status().is_success() => {
            let text = read_success_body(res).await;
            let version = serde_json::from_str::<Value>(&text).ok().and_then(|v| {
                v.get("version")
                    .and_then(|s| s.as_str())
                    .map(str::to_string)
            });
            (true, version)
        }
        _ => (false, None),
    };

    let models = if connected {
        installed_models(&base).await.unwrap_or_default()
    } else {
        Vec::new()
    };
    let chat_models = models
        .iter()
        .filter(|(name, _)| !looks_like_embedding(name))
        .count() as u32;
    let embedding_models = models.len() as u32 - chat_models;

    OllamaStatus {
        connected,
        base_url: root,
        version,
        total_models: models.len() as u32,
        chat_models,
        embedding_models,
    }
}

/// List models reported by a running Ollama server (`/api/tags`).
pub async fn list_models(base_url: Option<String>) -> Result<Vec<OllamaModelInfo>, String> {
    let base = base_url.unwrap_or_else(|| "http://localhost:11434".to_string());
    let root = native_base(&base);
    let models = installed_models(&base).await?;
    if models.is_empty() {
        return Err(format!(
            "[E_NO_MODEL] No Ollama model is available at {root}. Start Ollama and run `ollama pull llama3` (or another model)."
        ));
    }
    Ok(models
        .into_iter()
        .map(|(name, size_bytes)| OllamaModelInfo {
            chat_capable: !looks_like_embedding(&name),
            name,
            size_bytes,
        })
        .collect())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OllamaRunningModel {
    pub name: String,
    pub size_bytes: Option<u64>,
    /// VRAM portion (`size_vram`), so the UI can show how much is on the GPU.
    pub size_vram_bytes: Option<u64>,
}

/// List models currently loaded in memory (`/api/ps`), so the app can show what
/// is resident instead of telling the user to run `ollama ps` in a terminal.
pub async fn running_models(base_url: Option<String>) -> Result<Vec<OllamaRunningModel>, String> {
    let base = base_url.unwrap_or_else(|| "http://localhost:11434".to_string());
    let root = native_base(&base);
    let url = format!("{root}/api/ps");
    let client = build_client();
    let res = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("[E_OLLAMA_UNREACHABLE] Could not reach Ollama at {root}: {e}"))?;
    if !res.status().is_success() {
        return Err(format!(
            "Ollama returned HTTP {} for /api/ps.",
            res.status()
        ));
    }
    let text = read_success_body(res).await;
    let v: Value = serde_json::from_str(&text).map_err(|e| format!("Bad /api/ps response: {e}"))?;
    Ok(v.get("models")
        .and_then(|m| m.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|it| {
                    let name = it
                        .get("name")
                        .or_else(|| it.get("model"))
                        .and_then(|n| n.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())?;
                    Some(OllamaRunningModel {
                        name: name.to_string(),
                        size_bytes: it.get("size").and_then(|s| s.as_u64()),
                        size_vram_bytes: it.get("size_vram").and_then(|s| s.as_u64()),
                    })
                })
                .collect()
        })
        .unwrap_or_default())
}

/// Delete an installed model from the Ollama server (`DELETE /api/delete`). Sends
/// both `model` (current API) and `name` (older API) keys so it works across
/// Ollama versions. Returns Ok(()) on success.
pub async fn delete_model(base_url: Option<String>, model: String) -> Result<(), String> {
    let base = base_url.unwrap_or_else(|| "http://localhost:11434".to_string());
    let root = native_base(&base);
    let name = model.trim();
    if name.is_empty() {
        return Err("Model name is required.".into());
    }
    let url = format!("{root}/api/delete");
    let body = json!({ "model": name, "name": name });
    let client = build_client();
    let res = client
        .delete(&url)
        .header("content-type", "application/json")
        .body(serde_json::to_string(&body).map_err(|e| e.to_string())?)
        .send()
        .await
        .map_err(|e| format!("[E_OLLAMA_UNREACHABLE] Could not reach Ollama at {root}: {e}"))?;
    if res.status().is_success() {
        return Ok(());
    }
    let status = res.status();
    if status.as_u16() == 404 {
        return Err(format!(
            "Model '{name}' is not installed (nothing to delete)."
        ));
    }
    // The error body is diagnostic only: read it capped instead of buffering
    // the whole response before truncating to a snippet.
    let snippet: String = read_error_body(res).await.chars().take(300).collect();
    Err(format!(
        "Ollama returned HTTP {status} for /api/delete: {snippet}"
    ))
}

/// Copy an installed model to a new name (`POST /api/copy`), e.g. to fork a model
/// before customizing it. Returns Ok(()) on success.
pub async fn copy_model(
    base_url: Option<String>,
    source: String,
    destination: String,
) -> Result<(), String> {
    let base = base_url.unwrap_or_else(|| "http://localhost:11434".to_string());
    let root = native_base(&base);
    let (source, destination) = (source.trim(), destination.trim());
    if source.is_empty() || destination.is_empty() {
        return Err("Both a source and a destination model name are required.".into());
    }
    let url = format!("{root}/api/copy");
    let body = json!({ "source": source, "destination": destination });
    let client = build_client();
    let res = client
        .post(&url)
        .header("content-type", "application/json")
        .body(serde_json::to_string(&body).map_err(|e| e.to_string())?)
        .send()
        .await
        .map_err(|e| format!("[E_OLLAMA_UNREACHABLE] Could not reach Ollama at {root}: {e}"))?;
    if res.status().is_success() {
        return Ok(());
    }
    let status = res.status();
    if status.as_u16() == 404 {
        return Err(format!("Source model '{source}' is not installed."));
    }
    let snippet: String = read_error_body(res).await.chars().take(300).collect();
    Err(format!(
        "Ollama returned HTTP {status} for /api/copy: {snippet}"
    ))
}

/// Query `/api/show` capabilities for a single installed model.
pub async fn model_capabilities(
    base_url: Option<String>,
    model: String,
) -> Result<OllamaModelCapabilities, String> {
    let base = base_url.unwrap_or_else(|| "http://localhost:11434".to_string());
    let client = OllamaClient::new(&base, model.trim(), None, None);
    // One /api/show round-trip for everything (capabilities + model_info),
    // instead of a request per capability.
    let show = client.show().await;
    let caps = show
        .as_ref()
        .and_then(|v| v.get("capabilities"))
        .and_then(|c| c.as_array());
    let has = |cap: &str| caps.map(|arr| arr.iter().any(|c| c.as_str() == Some(cap)));
    // model_info keys are arch-prefixed (e.g. "llama.context_length").
    let context_length = show
        .as_ref()
        .and_then(|v| v.get("model_info"))
        .and_then(|mi| mi.as_object())
        .and_then(|mi| {
            mi.iter()
                .find(|(k, _)| k.ends_with(".context_length"))
                .and_then(|(_, v)| v.as_u64())
        });
    Ok(OllamaModelCapabilities {
        tools: has("tools"),
        vision: has("vision"),
        context_length,
    })
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OllamaPullProgress {
    pub model: String,
    pub status: String,
    pub percent: Option<f32>,
    pub completed: Option<u64>,
    pub total: Option<u64>,
    pub done: bool,
    pub error: Option<String>,
}

/// Pull (download) a model via Ollama `/api/pull`, streaming progress callbacks.
pub async fn pull_model<F: FnMut(OllamaPullProgress)>(
    base_url: Option<String>,
    model: String,
    mut on_progress: F,
) -> Result<(), String> {
    let base = base_url.unwrap_or_else(|| "http://localhost:11434".to_string());
    let root = native_base(&base);
    let name = model.trim();
    if name.is_empty() {
        return Err("Model name is required.".into());
    }

    let url = format!("{root}/api/pull");
    let body = json!({ "name": name, "stream": true });
    let client = build_client();
    let mut resp = client
        .post(&url)
        .header("content-type", "application/json")
        .body(serde_json::to_string(&body).map_err(|e| e.to_string())?)
        .send()
        .await
        .map_err(|e| format!("[E_OLLAMA_UNREACHABLE] Could not reach Ollama at {root}: {e}"))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let text = read_error_body(resp).await;
        let snippet: String = text.chars().take(300).collect();
        return Err(format!("Ollama returned HTTP {}: {}", status, snippet));
    }

    let mut emit = |status: &str,
                    completed: Option<u64>,
                    total: Option<u64>,
                    done: bool,
                    error: Option<String>| {
        let percent = match (completed, total) {
            (Some(c), Some(t)) if t > 0 => Some((c as f32 / t as f32) * 100.0),
            _ => None,
        };
        on_progress(OllamaPullProgress {
            model: name.to_string(),
            status: status.to_string(),
            percent,
            completed,
            total,
            done,
            error,
        });
    };

    emit("Starting download…", None, None, false, None);

    let mut buf: Vec<u8> = Vec::new();
    let mut last_status = String::new();
    let mut saw_success = false;

    loop {
        let chunk = match resp.chunk().await {
            Ok(Some(c)) => c,
            Ok(None) => break,
            Err(e) => {
                let msg = format!("Ollama pull stream error: {e}");
                emit(&last_status, None, None, true, Some(msg.clone()));
                return Err(msg);
            }
        };
        buf.extend_from_slice(&chunk);
        // Same guard as chat(): the loop drains `buf` only on newlines, so a
        // server streaming without them grows it without bound while data
        // keeps arriving (the idle timeout never fires).
        if buf.len() > MAX_PENDING_LINE_BYTES {
            let msg = format!(
                "Ollama pull stream error: {} bytes arrived without a line terminator, exceeding the {MAX_PENDING_LINE_BYTES}-byte limit",
                buf.len()
            );
            emit(&last_status, None, None, true, Some(msg.clone()));
            return Err(msg);
        }
        while let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = buf.drain(..=pos).collect();
            let trimmed = String::from_utf8_lossy(&line).trim().to_string();
            if trimmed.is_empty() {
                continue;
            }
            let v: Value = match serde_json::from_str(&trimmed) {
                Ok(v) => v,
                Err(_) => continue,
            };
            if let Some(err) = v.get("error").and_then(|e| e.as_str()) {
                let msg = format!("Ollama error: {err}");
                emit(&last_status, None, None, true, Some(msg.clone()));
                return Err(msg);
            }
            let status = v
                .get("status")
                .and_then(|s| s.as_str())
                .unwrap_or("downloading");
            last_status = status.to_string();
            let completed = v.get("completed").and_then(|c| c.as_u64());
            let total = v.get("total").and_then(|t| t.as_u64());
            if status == "success" {
                saw_success = true;
                emit(status, completed, total, true, None);
            } else {
                emit(status, completed, total, false, None);
            }
        }
    }

    let tail = String::from_utf8_lossy(&buf).trim().to_string();
    if !tail.is_empty() {
        if let Ok(v) = serde_json::from_str::<Value>(&tail) {
            if let Some(err) = v.get("error").and_then(|e| e.as_str()) {
                let msg = format!("Ollama error: {err}");
                emit(&last_status, None, None, true, Some(msg.clone()));
                return Err(msg);
            }
            let status = v
                .get("status")
                .and_then(|s| s.as_str())
                .unwrap_or("downloading");
            if status == "success" {
                saw_success = true;
                emit(status, None, None, true, None);
            }
        }
    }

    if !saw_success {
        emit("success", None, None, true, None);
    }
    Ok(())
}

impl OllamaClient {
    pub fn new(
        base_url: &str,
        model: &str,
        num_ctx: Option<u32>,
        temperature: Option<f32>,
    ) -> Self {
        Self {
            base: native_base(base_url),
            model: model.to_string(),
            client: build_client(),
            num_ctx: num_ctx
                .filter(|&n| (512..=131072).contains(&n))
                .unwrap_or(DEFAULT_CONTEXT_WINDOW),
            temperature: temperature
                .filter(|&t| (0.0..=2.0).contains(&t))
                .unwrap_or(0.4),
            keep_alive: DEFAULT_KEEP_ALIVE.to_string(),
            format: None,
            think: None,
        }
    }

    /// Force the model to return a strict JSON object (Ollama `format: "json"`).
    /// Used by one-shot calls whose callers parse the reply as JSON.
    pub fn with_json_format(mut self) -> Self {
        self.format = Some(json!("json"));
        self
    }

    /// Override how long Ollama keeps the model loaded between requests.
    #[allow(dead_code)]
    pub fn with_keep_alive(mut self, keep_alive: Option<&str>) -> Self {
        self.keep_alive = normalize_keep_alive(keep_alive);
        self
    }

    /// Set the `think` parameter from the UI effort level (`low`/`medium`/`high`).
    #[allow(dead_code)]
    pub fn with_think(mut self, effort: Option<&str>) -> Self {
        self.think = Some(think_param_for_model(
            &self.model,
            effort.unwrap_or("medium"),
        ));
        self
    }

    /// The effective context window (after clamp/default), so the caller can
    /// budget the in-turn message list against it.
    #[allow(dead_code)]
    pub fn num_ctx(&self) -> u32 {
        self.num_ctx
    }

    /// Best-effort check of whether the selected model advertises a capability
    /// (e.g. `tools`, `vision`), via `/api/show`'s `capabilities`. Returns
    /// `Some(false)` only when the server explicitly lists capabilities without
    /// it; `None` when the info is unavailable (older Ollama), so the caller acts
    /// only on a definite `false` and otherwise lets the request decide.
    async fn capability(&self, cap: &str) -> Option<bool> {
        let v = self.show().await?;
        let caps = v.get("capabilities").and_then(|c| c.as_array())?;
        Some(caps.iter().any(|c| c.as_str() == Some(cap)))
    }

    /// Fetch the raw `/api/show` payload for the selected model. `None` when
    /// the server is unreachable, errors, or returns unparseable JSON.
    pub async fn show(&self) -> Option<Value> {
        let url = format!("{}/api/show", self.base);
        let body = json!({ "model": self.model });
        let resp = self
            .client
            .post(&url)
            .header("content-type", "application/json")
            .body(serde_json::to_string(&body).ok()?)
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let text = read_success_body(resp).await;
        serde_json::from_str(&text).ok()
    }

    /// Whether the model advertises tool-calling (the agent requires it).
    pub async fn supports_tools(&self) -> Option<bool> {
        self.capability("tools").await
    }

    /// Whether the model advertises image/vision input.
    pub async fn supports_vision(&self) -> Option<bool> {
        self.capability("vision").await
    }

    /// Whether the model advertises separated reasoning / thinking output.
    #[allow(dead_code)]
    pub async fn supports_thinking(&self) -> Option<bool> {
        self.capability("thinking").await
    }

    /// One streaming chat round. `messages` is a JSON array; `tools` is a JSON
    /// array of OpenAI-style function schemas (sent only if non-empty). Text
    /// fragments are forwarded to `on_delta` as they arrive (so the caller can
    /// stream them to the UI); the fully-accumulated turn is returned at the end.
    pub async fn chat<F: FnMut(StreamDeltaKind, &str)>(
        &self,
        messages: &Value,
        tools: &Value,
        mut on_delta: F,
    ) -> Result<ChatTurn, String> {
        let started = std::time::Instant::now();
        let url = format!("{}/api/chat", self.base);
        let mut body = json!({
            "model": self.model,
            "messages": messages,
            "stream": true,
            // Ollama defaults /api/chat to a small context window (often 2048),
            // which would silently truncate our system prompt + project context +
            // history + tool schemas. Request a larger window and a low
            // temperature for more deterministic tool use / editing.
            "options": {
                "num_ctx": self.num_ctx,
                "temperature": self.temperature,
                // Bound the generation. The OpenAI-compat path has always sent
                // `max_tokens`; this path sent nothing, so a model that fell
                // into a repetition loop streamed into memory — and into the UI,
                // one event per fragment — for the full 600s request budget.
                "num_predict": MAX_PREDICT_TOKENS,
            },
            // Keep the model resident between rounds so it isn't reloaded each turn.
            "keep_alive": self.keep_alive,
        });
        if let Some(think) = &self.think {
            body["think"] = think.clone();
        }
        if tools.as_array().map(|a| !a.is_empty()).unwrap_or(false) {
            body["tools"] = tools.clone();
        }
        if let Some(fmt) = &self.format {
            body["format"] = fmt.clone();
        }

        // Retry a transient connect reset (common while Ollama swaps a model in/
        // out of VRAM) before we start consuming the stream.
        let body_str = serde_json::to_string(&body).map_err(|e| e.to_string())?;
        let mut resp = crate::retry::send_with_retry(3, || {
            self.client
                .post(&url)
                .header("content-type", "application/json")
                .body(body_str.clone())
        })
        .await
        .map_err(|e| {
            format!(
                "[E_OLLAMA_UNREACHABLE] Could not reach Ollama at {}: {}",
                self.base, e
            )
        })?;

        let status = resp.status();
        if !status.is_success() {
            // On an error status the body is a single JSON object, not a stream.
            let text = read_error_body(resp).await;
            let snippet: String = text.chars().take(300).collect();
            // Surface the common "model doesn't support tools" case clearly.
            let lower = snippet.to_lowercase();
            if status.as_u16() == 400
                && (lower.contains("support tools")
                    || lower.contains("tool call")
                    || lower.contains("tool-call")
                    || lower.contains("tools are not supported"))
            {
                return Err(format!(
                    "[E_NO_TOOLS] The model '{}' does not support tool-calling. Pick a tool-capable model \
                     (e.g. llama3.1, qwen2.5, mistral-nemo) in Settings. [{}]",
                    self.model, snippet
                ));
            }
            return Err(format!("Ollama returned HTTP {}: {}", status, snippet));
        }

        let mut content = String::new();
        let mut thinking = String::new();
        let mut tool_calls: Vec<ToolCall> = Vec::new();
        let mut prompt_tokens = 0u64;
        let mut eval_tokens = 0u64;
        let mut done_reason = String::new();
        let mut buf: Vec<u8> = Vec::new();
        let mut saw_line = false;

        // Ollama streams newline-delimited JSON objects. Buffer raw bytes and
        // parse each complete line as it arrives (splitting on '\n', an ASCII
        // byte, never bisects a multibyte UTF-8 sequence). `chunk()` needs no
        // `StreamExt`/`futures` dependency, so this stays a thin reqwest call.
        loop {
            let chunk = match tokio::time::timeout(
                std::time::Duration::from_secs(STREAM_IDLE_TIMEOUT_SECS),
                resp.chunk(),
            )
            .await
            {
                Ok(Ok(Some(c))) => c,
                Ok(Ok(None)) => break,
                Ok(Err(e)) => return Err(format!("Ollama stream error: {}", e)),
                Err(_) => {
                    return Err(format!(
                        "[E_OLLAMA_STALLED] Ollama stopped emitting tokens for {}s — the runner may \
                         have wedged or run out of memory. Check `ollama ps` and the server logs.",
                        STREAM_IDLE_TIMEOUT_SECS
                    ));
                }
            };
            buf.extend_from_slice(&chunk);
            if buf.len() > MAX_PENDING_LINE_BYTES {
                return Err(format!(
                    "Ollama stream error: {} bytes arrived without a line terminator, exceeding the {MAX_PENDING_LINE_BYTES}-byte limit",
                    buf.len()
                ));
            }
            if content.len() + thinking.len() > MAX_STREAM_ACCUMULATION_BYTES {
                return Err(format!(
                    "Ollama stream error: response exceeded the {MAX_STREAM_ACCUMULATION_BYTES}-byte accumulation limit"
                ));
            }
            while let Some(pos) = buf.iter().position(|&b| b == b'\n') {
                let line: Vec<u8> = buf.drain(..=pos).collect();
                let line_str = String::from_utf8_lossy(&line);
                let trimmed = line_str.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let v: Value = match serde_json::from_str(trimmed) {
                    Ok(v) => v,
                    // Skip a single malformed line rather than abort the whole turn.
                    Err(_) => continue,
                };
                saw_line = true;
                accumulate_stream_line(
                    &v,
                    &mut content,
                    &mut thinking,
                    &mut tool_calls,
                    &mut prompt_tokens,
                    &mut eval_tokens,
                    &mut done_reason,
                    &mut on_delta,
                )?;
            }
        }

        // Flush a trailing object that arrived without a terminating newline.
        let tail = String::from_utf8_lossy(&buf);
        let tail = tail.trim();
        if !tail.is_empty() {
            if let Ok(v) = serde_json::from_str::<Value>(tail) {
                saw_line = true;
                accumulate_stream_line(
                    &v,
                    &mut content,
                    &mut thinking,
                    &mut tool_calls,
                    &mut prompt_tokens,
                    &mut eval_tokens,
                    &mut done_reason,
                    &mut on_delta,
                )?;
            }
        }

        if !saw_line {
            eprintln!(
                "[ollama] chat empty response: model={} num_ctx={} total_ms={}",
                self.model,
                self.num_ctx,
                started.elapsed().as_millis()
            );
            return Err(
                "[E_OLLAMA_EMPTY] Ollama returned an empty response (the model may have failed \
                 to load — check `ollama ps` / the server logs for an out-of-memory or runner \
                 error)."
                    .to_string(),
            );
        }

        eprintln!(
            "[ollama] chat done: model={} num_ctx={} prompt_tokens={prompt_tokens} \
             eval_tokens={eval_tokens} tool_calls={} total_ms={}",
            self.model,
            self.num_ctx,
            tool_calls.len(),
            started.elapsed().as_millis()
        );
        Ok(ChatTurn {
            done_reason,
            content,
            thinking,
            tool_calls,
            prompt_tokens,
            eval_tokens,
        })
    }

    /// Embed one or more texts via Ollama `/api/embed`. Returns one float vector
    /// per input, in order. Non-streaming.
    pub async fn embed(&self, inputs: &[String]) -> Result<Vec<Vec<f32>>, String> {
        let url = format!("{}/api/embed", self.base);
        let body = json!({ "model": self.model, "input": inputs });
        let resp = self
            .client
            .post(&url)
            .header("content-type", "application/json")
            .body(serde_json::to_string(&body).map_err(|e| e.to_string())?)
            .send()
            .await
            .map_err(|e| {
                format!(
                    "[E_OLLAMA_UNREACHABLE] Could not reach Ollama at {}: {}",
                    self.base, e
                )
            })?;

        let status = resp.status();
        // One capped read serves both branches: error bodies only need a
        // snippet, and the embed payload is bounded before it is parsed.
        let text = read_success_body(resp).await;
        if !status.is_success() {
            let snippet: String = text.chars().take(300).collect();
            return Err(format!(
                "Ollama embed returned HTTP {}: {}",
                status, snippet
            ));
        }

        let v: Value =
            serde_json::from_str(&text).map_err(|e| format!("Bad embed response: {}", e))?;
        let arr = v
            .get("embeddings")
            .and_then(|e| e.as_array())
            .ok_or_else(|| "Embed response missing 'embeddings'.".to_string())?;

        let mut out = Vec::with_capacity(arr.len());
        for emb in arr {
            let nums = emb
                .as_array()
                .ok_or_else(|| "Malformed embedding vector.".to_string())?;
            out.push(
                nums.iter()
                    .filter_map(|n| n.as_f64().map(|f| f as f32))
                    .collect(),
            );
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonicalizes_tool_names() {
        assert_eq!(canonicalize_tool_name(" read "), "Read");
        assert_eq!(canonicalize_tool_name("functions.read"), "Read");
        assert_eq!(canonicalize_tool_name("WRITE"), "Write");
        assert_eq!(canonicalize_tool_name("Edit"), "Edit");
        assert_eq!(canonicalize_tool_name("unknown_tool"), "unknown_tool");
    }

    #[test]
    fn detects_embedding_models() {
        assert!(looks_like_embedding("nomic-embed-text:latest"));
        assert!(looks_like_embedding("mxbai-embed-large"));
        assert!(looks_like_embedding("bge-m3"));
        assert!(!looks_like_embedding("llama3.1:8b"));
        assert!(!looks_like_embedding("qwen2.5-coder:7b"));
    }

    #[test]
    fn accumulates_streamed_turn() {
        // A typical Ollama stream: two text fragments, then a final `done` line
        // carrying a tool call and the token counts.
        let lines = [
            json!({ "message": { "role": "assistant", "content": "Hel" }, "done": false }),
            json!({ "message": { "role": "assistant", "content": "lo" }, "done": false }),
            json!({
                "message": {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [{ "function": { "name": "read", "arguments": { "file_path": "a.tex" } } }]
                },
                "done": true,
                "prompt_eval_count": 123,
                "eval_count": 7
            }),
        ];

        let mut content = String::new();
        let mut thinking = String::new();
        let mut tool_calls = Vec::new();
        let (mut pt, mut et) = (0u64, 0u64);
        let mut streamed = String::new();
        for v in &lines {
            accumulate_stream_line(
                v,
                &mut content,
                &mut thinking,
                &mut tool_calls,
                &mut pt,
                &mut et,
                &mut String::new(),
                &mut |kind, frag: &str| {
                    if kind == StreamDeltaKind::Text {
                        streamed.push_str(frag);
                    }
                },
            )
            .unwrap();
        }

        assert_eq!(content, "Hello");
        assert_eq!(thinking, "");
        assert_eq!(streamed, "Hello"); // on_delta saw every text fragment, in order
        assert_eq!(tool_calls.len(), 1);
        assert_eq!(tool_calls[0].name, "Read"); // canonicalized from "read"
        assert_eq!(pt, 123);
        assert_eq!(et, 7);
    }

    #[test]
    fn accumulates_streamed_thinking() {
        let lines = [
            json!({ "message": { "role": "assistant", "thinking": "Let me " }, "done": false }),
            json!({ "message": { "role": "assistant", "thinking": "reason." }, "done": false }),
            json!({ "message": { "role": "assistant", "content": "Answer" }, "done": true }),
        ];

        let mut content = String::new();
        let mut thinking = String::new();
        let mut tool_calls = Vec::new();
        let (mut pt, mut et) = (0u64, 0u64);
        let mut thinking_streamed = String::new();
        let mut text_streamed = String::new();
        for v in &lines {
            accumulate_stream_line(
                v,
                &mut content,
                &mut thinking,
                &mut tool_calls,
                &mut pt,
                &mut et,
                &mut String::new(),
                &mut |kind, frag: &str| match kind {
                    StreamDeltaKind::Thinking => thinking_streamed.push_str(frag),
                    StreamDeltaKind::Text => text_streamed.push_str(frag),
                },
            )
            .unwrap();
        }

        assert_eq!(thinking, "Let me reason.");
        assert_eq!(thinking_streamed, "Let me reason.");
        assert_eq!(content, "Answer");
        assert_eq!(text_streamed, "Answer");
    }

    #[test]
    fn stream_error_envelope_surfaces() {
        let mut content = String::new();
        let mut thinking = String::new();
        let mut tool_calls = Vec::new();
        let (mut pt, mut et) = (0u64, 0u64);
        let err = accumulate_stream_line(
            &json!({ "error": "model runner crashed" }),
            &mut content,
            &mut thinking,
            &mut tool_calls,
            &mut pt,
            &mut et,
            &mut String::new(),
            &mut |_: StreamDeltaKind, _: &str| {},
        );
        assert!(err.is_err());
        assert!(err.unwrap_err().contains("model runner crashed"));
    }

    #[test]
    fn normalizes_keep_alive_values() {
        assert_eq!(normalize_keep_alive(Some("1h")), "1h");
        assert_eq!(normalize_keep_alive(Some("  30s ")), "30s");
        assert_eq!(normalize_keep_alive(Some("0")), "0");
        // Blank / absent fall back to the default so a bad setting can't wedge chat.
        assert_eq!(normalize_keep_alive(Some("   ")), DEFAULT_KEEP_ALIVE);
        assert_eq!(normalize_keep_alive(None), DEFAULT_KEEP_ALIVE);
    }

    #[test]
    fn keep_alive_builder_overrides_default() {
        let c = OllamaClient::new("http://localhost:11434", "m", None, None);
        assert_eq!(c.keep_alive, DEFAULT_KEEP_ALIVE);
        let c = c.with_keep_alive(Some("1h"));
        assert_eq!(c.keep_alive, "1h");
    }

    #[test]
    fn normalizes_base_url() {
        assert_eq!(
            native_base("http://localhost:11434/v1"),
            "http://localhost:11434"
        );
        assert_eq!(
            native_base("http://localhost:11434/v1/"),
            "http://localhost:11434"
        );
        assert_eq!(
            native_base("http://localhost:11434/"),
            "http://localhost:11434"
        );
        assert_eq!(native_base(""), "http://localhost:11434");
        assert_eq!(native_base("http://host:1/v1"), "http://host:1");
    }

    /// A body larger than the cap is truncated at the cap, not buffered whole —
    /// served by a raw TCP listener so no HTTP mocking dependency is needed.
    #[tokio::test]
    async fn read_body_capped_truncates_oversized_bodies() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            use std::io::{Read, Write};
            // Drain the request head before responding, or the client can see
            // its own half-written request collide with the early response.
            let _ = stream.read(&mut [0u8; 4096]);
            let body = vec![b'a'; 10_000];
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(head.as_bytes());
            let _ = stream.write_all(&body);
            let _ = stream.flush();
        });
        let resp = reqwest::get(format!("http://{addr}/")).await.unwrap();
        let text = read_body_capped(resp, 1_000).await;

        assert_eq!(text.len(), 1_000);
        assert!(text.chars().all(|c| c == 'a'));
        server.join().unwrap();
    }

    #[test]
    fn think_param_uses_levels_for_gpt_oss() {
        assert_eq!(think_param_for_model("gpt-oss:20b", "low"), json!("low"));
        assert_eq!(think_param_for_model("gpt-oss:20b", "high"), json!("high"));
        assert_eq!(
            think_param_for_model("gpt-oss:20b", "bogus"),
            json!("medium")
        );
    }

    #[test]
    fn think_param_uses_boolean_for_other_models() {
        assert_eq!(think_param_for_model("qwen3:8b", "low"), json!(true));
        assert_eq!(think_param_for_model("llama3.1", "high"), json!(true));
    }

    /// The number of tool calls accumulated per turn is capped (mirroring
    /// MAX_TOOL_CALLS_PER_TURN on the OpenAI-compat path): a stream that emits
    /// more entries than the cap has the extras dropped, not buffered forever.
    #[test]
    fn tool_call_count_is_capped_per_turn() {
        let mut content = String::new();
        let mut thinking = String::new();
        let mut tool_calls: Vec<ToolCall> = Vec::new();
        let (mut pt, mut et) = (0u64, 0u64);
        let mut done_reason = String::new();
        let mut on_delta = |_: StreamDeltaKind, _: &str| {};

        // Mirrors MAX_TOOL_CALLS_PER_TURN = 64 on the OpenAI-compat path.
        for i in 0..84 {
            accumulate_stream_line(
                &json!({
                    "message": {
                        "role": "assistant",
                        "content": "",
                        "tool_calls": [{
                            "function": { "name": format!("tool_{}", i), "arguments": {} }
                        }]
                    },
                    "done": false
                }),
                &mut content,
                &mut thinking,
                &mut tool_calls,
                &mut pt,
                &mut et,
                &mut done_reason,
                &mut on_delta,
            )
            .unwrap();
        }

        assert_eq!(
            tool_calls.len(),
            64,
            "tool calls past the cap must be dropped, not accumulated"
        );
        // The retained entries are the first ones, in order.
        assert_eq!(tool_calls[0].name, "tool_0");
        assert_eq!(tool_calls[63].name, "tool_63");
    }
}
