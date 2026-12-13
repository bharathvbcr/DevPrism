//! Shared OpenAI-compatible provider URL resolution helpers.
//!
//! Used by credential verification (`claude`), the local Anthropic-to-OpenAI
//! proxy (`anthropic_proxy`), and the native agent (`native_agent::openai_compat`)
//! so all backend surfaces resolve `/chat/completions`, `/models`,
//! `/embeddings`, and capability probe roots identically.

/// True when `base_url` already includes a chat-API root (`/v1`–`/v4`, `/beta`,
/// `/openai`, DeepSeek origin, Vertex AI `/endpoints/openapi`, DashScope
/// `compatible-mode/v1`, etc.) so endpoint builders should append directly
/// rather than inserting `/v1`.
pub(crate) fn has_chat_root(base_url: &str) -> bool {
    let clean = base_url.trim().trim_end_matches('/');
    let lower = clean.to_ascii_lowercase();
    if lower == "https://api.deepseek.com" {
        return true;
    }

    let path = lower
        .split_once("://")
        .and_then(|(_, rest)| rest.split_once('/').map(|(_, path)| path))
        .unwrap_or("")
        .trim_matches('/');
    if path.is_empty() {
        return false;
    }

    let last = path.rsplit('/').next().unwrap_or_default();
    matches!(last, "v1" | "v2" | "v3" | "v4" | "beta" | "openai")
        // Vertex AI OpenAI-compatible root ends with /endpoints/openapi
        || path.ends_with("/endpoints/openapi")
        || path.ends_with("compatible-mode/v1")
}

/// Resolve the `/chat/completions` endpoint URL for an OpenAI-compatible base URL.
pub(crate) fn chat_completions_url(base_url: &str) -> String {
    let clean = base_url.trim().trim_end_matches('/');
    if clean.ends_with("/chat/completions") {
        clean.to_string()
    } else if has_chat_root(clean) {
        format!("{clean}/chat/completions")
    } else {
        format!("{clean}/v1/chat/completions")
    }
}

/// Resolve the `/models` endpoint URL for an OpenAI-compatible base URL.
pub(crate) fn models_url(base_url: &str) -> String {
    let clean = base_url.trim().trim_end_matches('/');
    if let Some(root) = clean.strip_suffix("/chat/completions") {
        return format!("{}/models", root.trim_end_matches('/'));
    }
    if has_chat_root(clean) {
        format!("{clean}/models")
    } else {
        format!("{clean}/v1/models")
    }
}

/// The OpenAI-compatible API root for this base URL — what a capability probe
/// should be pointed at, since `/models` lives there.
///
/// Mirrors `chat_completions_url`'s root logic: a base that already ends in a
/// chat-API root is used as-is; anything else gets `/v1` appended, exactly as
/// the chat URL builder would.
pub fn probe_base(base_url: &str) -> String {
    let clean = base_url.trim().trim_end_matches('/');
    if has_chat_root(clean) {
        clean.to_string()
    } else {
        format!("{clean}/v1")
    }
}

/// Resolve the `/embeddings` endpoint URL for an OpenAI-compatible base URL.
pub(crate) fn embeddings_url(base_url: &str) -> String {
    let clean = base_url.trim().trim_end_matches('/');
    if clean.ends_with("/embeddings") {
        clean.to_string()
    } else if let Some(root) = clean.strip_suffix("/chat/completions") {
        format!("{}/embeddings", root.trim_end_matches('/'))
    } else if has_chat_root(clean) {
        format!("{clean}/embeddings")
    } else {
        format!("{clean}/v1/embeddings")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn has_chat_root_recognizes_supported_provider_patterns() {
        assert!(has_chat_root("https://api.deepseek.com"));
        assert!(has_chat_root("https://api.deepseek.com/"));
        assert!(has_chat_root("  https://api.deepseek.com/  "));
        assert!(has_chat_root("https://api.groq.com/openai"));
        assert!(has_chat_root("https://api.groq.com/openai/"));
        assert!(has_chat_root("https://api.groq.com/openai/v1"));
        assert!(has_chat_root(
            "https://generativelanguage.googleapis.com/v1beta/openai/"
        ));
        assert!(has_chat_root(
            "https://dashscope.aliyuncs.com/compatible-mode/v1"
        ));
        assert!(has_chat_root("https://open.bigmodel.cn/api/paas/v4"));
        assert!(has_chat_root("https://example.com/v2"));
        assert!(has_chat_root("https://example.com/v3"));
        assert!(has_chat_root("https://example.com/beta"));
        assert!(has_chat_root(
            "https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global/endpoints/openapi"
        ));
        assert!(has_chat_root("http://localhost:11434/v1"));

        assert!(!has_chat_root("https://api.openai.com"));
        assert!(!has_chat_root("https://api.openai.com/"));
        assert!(!has_chat_root("http://localhost:11434"));
        assert!(!has_chat_root("http://127.0.0.1:8000"));
        assert!(!has_chat_root("https://example.com/api"));
    }

    #[test]
    fn chat_completions_url_preserves_full_endpoint() {
        assert_eq!(
            chat_completions_url("https://open.bigmodel.cn/api/paas/v4/chat/completions"),
            "https://open.bigmodel.cn/api/paas/v4/chat/completions"
        );
        assert_eq!(
            chat_completions_url("  https://open.bigmodel.cn/api/paas/v4/chat/completions/  "),
            "https://open.bigmodel.cn/api/paas/v4/chat/completions"
        );
    }

    #[test]
    fn chat_completions_url_supports_common_provider_roots() {
        // Single-segment /openai root (e.g. Groq) and multi-segment /v1beta/openai (Gemini)
        assert_eq!(
            chat_completions_url("https://api.groq.com/openai"),
            "https://api.groq.com/openai/chat/completions"
        );
        assert_eq!(
            chat_completions_url("https://api.groq.com/openai/"),
            "https://api.groq.com/openai/chat/completions"
        );
        assert_eq!(
            chat_completions_url("https://api.groq.com/openai/v1"),
            "https://api.groq.com/openai/v1/chat/completions"
        );
        assert_eq!(
            chat_completions_url("https://generativelanguage.googleapis.com/v1beta/openai/"),
            "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
        );
        // DashScope, Zhipu/BigModel, DeepSeek, Vertex AI, OpenRouter
        assert_eq!(
            chat_completions_url("https://dashscope.aliyuncs.com/compatible-mode/v1"),
            "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions"
        );
        assert_eq!(
            chat_completions_url("https://open.bigmodel.cn/api/paas/v4"),
            "https://open.bigmodel.cn/api/paas/v4/chat/completions"
        );
        assert_eq!(
            chat_completions_url("https://api.deepseek.com"),
            "https://api.deepseek.com/chat/completions"
        );
        assert_eq!(
            chat_completions_url("https://api.deepseek.com/"),
            "https://api.deepseek.com/chat/completions"
        );
        assert_eq!(
            chat_completions_url(
                "https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global/endpoints/openapi"
            ),
            "https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global/endpoints/openapi/chat/completions"
        );
        assert_eq!(
            chat_completions_url(
                "https://us-central1-aiplatform.googleapis.com/v1/projects/my-proj/locations/us-central1/endpoints/openapi"
            ),
            "https://us-central1-aiplatform.googleapis.com/v1/projects/my-proj/locations/us-central1/endpoints/openapi/chat/completions"
        );
        assert_eq!(
            chat_completions_url("https://openrouter.ai/api/v1"),
            "https://openrouter.ai/api/v1/chat/completions"
        );
    }

    #[test]
    fn chat_completions_url_handles_generic_ollama_trailing_slashes_and_whitespace() {
        assert_eq!(
            chat_completions_url("https://api.openai.com"),
            "https://api.openai.com/v1/chat/completions"
        );
        assert_eq!(
            chat_completions_url("  https://api.openai.com/  "),
            "https://api.openai.com/v1/chat/completions"
        );
        assert_eq!(
            chat_completions_url("http://localhost:11434"),
            "http://localhost:11434/v1/chat/completions"
        );
        assert_eq!(
            chat_completions_url("http://localhost:11434/"),
            "http://localhost:11434/v1/chat/completions"
        );
        assert_eq!(
            chat_completions_url("http://localhost:11434/v1"),
            "http://localhost:11434/v1/chat/completions"
        );
        assert_eq!(
            chat_completions_url("  https://api.groq.com/openai/  "),
            "https://api.groq.com/openai/chat/completions"
        );
    }

    #[test]
    fn models_url_matches_chat_root() {
        assert_eq!(
            models_url("https://api.groq.com/openai"),
            "https://api.groq.com/openai/models"
        );
        assert_eq!(
            models_url("https://generativelanguage.googleapis.com/v1beta/openai"),
            "https://generativelanguage.googleapis.com/v1beta/openai/models"
        );
        assert_eq!(
            models_url("https://openrouter.ai/api/v1"),
            "https://openrouter.ai/api/v1/models"
        );
        assert_eq!(
            models_url("https://dashscope.aliyuncs.com/compatible-mode/v1"),
            "https://dashscope.aliyuncs.com/compatible-mode/v1/models"
        );
        assert_eq!(
            models_url("https://api.deepseek.com"),
            "https://api.deepseek.com/models"
        );
        assert_eq!(
            models_url(
                "https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global/endpoints/openapi"
            ),
            "https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global/endpoints/openapi/models"
        );
        assert_eq!(
            models_url("https://open.bigmodel.cn/api/paas/v4/chat/completions"),
            "https://open.bigmodel.cn/api/paas/v4/models"
        );
        assert_eq!(
            models_url("  https://api.openai.com/  "),
            "https://api.openai.com/v1/models"
        );
        assert_eq!(
            models_url("http://localhost:11434"),
            "http://localhost:11434/v1/models"
        );
        assert_eq!(
            models_url("http://localhost:11434/v1"),
            "http://localhost:11434/v1/models"
        );
    }

    #[test]
    fn probe_base_matches_chat_root() {
        assert_eq!(
            probe_base("https://api.groq.com/openai"),
            "https://api.groq.com/openai"
        );
        assert_eq!(
            probe_base("https://api.groq.com/openai/v1"),
            "https://api.groq.com/openai/v1"
        );
        assert_eq!(
            probe_base("https://generativelanguage.googleapis.com/v1beta/openai/"),
            "https://generativelanguage.googleapis.com/v1beta/openai"
        );
        assert_eq!(
            probe_base("https://api.deepseek.com/"),
            "https://api.deepseek.com"
        );
        assert_eq!(
            probe_base("  http://localhost:11434/  "),
            "http://localhost:11434/v1"
        );
    }

    #[test]
    fn embeddings_url_matches_chat_root() {
        assert_eq!(
            embeddings_url("https://api.groq.com/openai"),
            "https://api.groq.com/openai/embeddings"
        );
        assert_eq!(
            embeddings_url("https://generativelanguage.googleapis.com/v1beta/openai"),
            "https://generativelanguage.googleapis.com/v1beta/openai/embeddings"
        );
        assert_eq!(
            embeddings_url("https://api.openai.com"),
            "https://api.openai.com/v1/embeddings"
        );
        assert_eq!(
            embeddings_url("  https://api.openai.com/v1/embeddings/  "),
            "https://api.openai.com/v1/embeddings"
        );
        assert_eq!(
            embeddings_url("https://open.bigmodel.cn/api/paas/v4/chat/completions"),
            "https://open.bigmodel.cn/api/paas/v4/embeddings"
        );
    }
}
