use crate::anthropic_proxy::{start_openai_anthropic_proxy, OpenAiProxyCredential};
pub use crate::claude_process::{kill_process_for_window, ClaudeProcessState};
use crate::claude_process::{
    spawn_claude_process, stop_claude_process, ClaudeStopMode, SpawnProviderMetadata,
};
use serde_json::{json, Value};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{Emitter, WebviewWindow};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::Mutex;

#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

#[derive(Default, serde::Deserialize, serde::Serialize)]
#[serde(default)]
struct DevPrismAuthConfig {
    provider: Option<String>,
    anthropic_api_key: Option<String>,
    anthropic_base_url: Option<String>,
    openai_api_key: Option<String>,
    openai_base_url: Option<String>,
    openai_model: Option<String>,
    active_openai_credential_id: Option<String>,
    openai_credentials: Vec<StoredOpenAiCompatibleCredentialConfig>,
    #[serde(default)]
    cursor_api_key: Option<String>,
}

struct StoredClaudeCredential {
    api_key: String,
    base_url: Option<String>,
}

#[derive(Clone, Debug)]
pub(crate) struct StoredOpenAiCompatibleCredential {
    pub(crate) id: String,
    pub(crate) label: String,
    pub(crate) api_key: String,
    pub(crate) base_url: String,
    pub(crate) model: String,
    pub(crate) transformers: Vec<String>,
    pub(crate) model_transformers: HashMap<String, Vec<String>>,
}

#[derive(Clone, Debug, serde::Deserialize, serde::Serialize)]
struct StoredOpenAiCompatibleCredentialConfig {
    id: String,
    label: String,
    api_key: String,
    base_url: String,
    model: String,
    #[serde(default)]
    transformers: Vec<String>,
    #[serde(default)]
    model_transformers: HashMap<String, Vec<String>>,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct OpenAiCompatibleCredentialInfo {
    id: String,
    label: String,
    base_url: String,
    model: String,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct OpenAiCompatibleModelInfo {
    id: String,
    metadata: Value,
}

const PROVIDER_CLAUDE_CODE: &str = "claude-code";
const PROVIDER_OPENAI_COMPATIBLE: &str = "openai-compatible";
const MOONSHOT_OFFICIAL_ORIGIN: &str = "https://api.moonshot.ai";

/// Check if an environment variable should be explicitly passed to child processes.
///
/// NOTE: This is NOT a true whitelist 鈥?we do NOT call `env_clear()`, so the
/// child inherits the full parent environment.  This helper only identifies vars
/// that we *explicitly* re-set via `cmd.env()` to guarantee they are present
/// even when other per-key overrides are applied (e.g. prepending to PATH).
/// Uses case-insensitive comparison for Windows compatibility.
pub(crate) fn is_essential_env_var(key: &str) -> bool {
    let k = key.to_ascii_uppercase();
    // Cross-platform
    matches!(
        k.as_str(),
        "HOME" | "USER" | "SHELL" | "LANG"
        | "HOMEBREW_PREFIX" | "HOMEBREW_CELLAR"
        | "HTTP_PROXY" | "HTTPS_PROXY" | "NO_PROXY" | "ALL_PROXY"
        | "ANTHROPIC_API_KEY" | "ANTHROPIC_AUTH_TOKEN"
        | "ANTHROPIC_BASE_URL"
    ) || k.starts_with("LC_")
    // Windows-specific
    || matches!(
        k.as_str(),
        "USERPROFILE" | "APPDATA" | "LOCALAPPDATA"
        | "TEMP" | "TMP"
        | "SYSTEMROOT" | "SYSTEMDRIVE"
        | "COMPUTERNAME" | "USERNAME"
        | "PROGRAMFILES" | "PROGRAMFILES(X86)" | "COMMONPROGRAMFILES"
        | "PATHEXT" | "PSMODULEPATH" | "WINDIR"
    )
}

fn normalize_proxy_url_with_default(raw: &str, default_scheme: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    if trimmed.contains("://") {
        Some(trimmed.to_string())
    } else {
        Some(format!("{}://{}", default_scheme, trimmed))
    }
}

fn normalize_proxy_url(raw: &str) -> Option<String> {
    normalize_proxy_url_with_default(raw, "http")
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ProxyEnvVar {
    key: &'static str,
    value: String,
    source: String,
}

fn first_env_value(names: &[&str]) -> Option<(String, String)> {
    for name in names {
        let Ok(value) = std::env::var(name) else {
            continue;
        };
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            return Some(((*name).to_string(), trimmed.to_string()));
        }
    }

    None
}

fn explicit_proxy_env_vars() -> Vec<ProxyEnvVar> {
    let mut vars = Vec::new();
    let mut has_https_proxy = false;
    let mut has_all_proxy = false;
    let mut http_proxy = None;

    if let Some((source, raw)) = first_env_value(&["HTTPS_PROXY", "https_proxy"]) {
        if let Some(value) = normalize_proxy_url(&raw) {
            vars.push(ProxyEnvVar {
                key: "HTTPS_PROXY",
                value,
                source,
            });
            has_https_proxy = true;
        }
    }

    if let Some((source, raw)) = first_env_value(&["HTTP_PROXY", "http_proxy"]) {
        if let Some(value) = normalize_proxy_url(&raw) {
            http_proxy = Some((source.clone(), value.clone()));
            vars.push(ProxyEnvVar {
                key: "HTTP_PROXY",
                value,
                source,
            });
        }
    }

    if let Some((source, raw)) = first_env_value(&["ALL_PROXY", "all_proxy"]) {
        if let Some(value) = normalize_proxy_url(&raw) {
            vars.push(ProxyEnvVar {
                key: "ALL_PROXY",
                value,
                source,
            });
            has_all_proxy = true;
        }
    }

    if !has_https_proxy && !has_all_proxy {
        if let Some((source, value)) = http_proxy {
            vars.insert(
                0,
                ProxyEnvVar {
                    key: "HTTPS_PROXY",
                    value,
                    source: format!("{} (HTTPS fallback)", source),
                },
            );
        }
    }

    vars
}

#[cfg(target_os = "windows")]
fn windows_proxy_override_to_no_proxy_env(raw: &str) -> Option<String> {
    let entries = raw
        .split([';', ','])
        .filter_map(|part| {
            let trimmed = part.trim();
            if trimmed.is_empty() {
                return None;
            }

            if trimmed.eq_ignore_ascii_case("<local>") {
                return Some("localhost,127.0.0.1,::1".to_string());
            }

            if trimmed == "*" {
                return Some(trimmed.to_string());
            }

            if trimmed.contains('*') {
                return trimmed
                    .strip_prefix("*.")
                    .map(|domain| format!(".{}", domain.trim_start_matches('.')));
            }

            Some(trimmed.to_string())
        })
        .collect::<Vec<_>>();

    if entries.is_empty() {
        None
    } else {
        Some(entries.join(","))
    }
}

#[cfg(target_os = "windows")]
fn windows_system_no_proxy_env() -> Option<String> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let settings = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
        .ok()?;
    let raw = settings.get_value::<String, _>("ProxyOverride").ok()?;
    windows_proxy_override_to_no_proxy_env(&raw)
}

#[cfg(target_os = "windows")]
fn parse_windows_proxy_server_for_env(raw: &str) -> Vec<ProxyEnvVar> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }

    if !trimmed.contains('=') {
        let Some(value) = normalize_proxy_url(trimmed) else {
            return Vec::new();
        };
        return vec![
            ProxyEnvVar {
                key: "HTTPS_PROXY",
                value: value.clone(),
                source: "Windows system proxy".to_string(),
            },
            ProxyEnvVar {
                key: "HTTP_PROXY",
                value: value.clone(),
                source: "Windows system proxy".to_string(),
            },
            ProxyEnvVar {
                key: "ALL_PROXY",
                value,
                source: "Windows system proxy".to_string(),
            },
        ];
    }

    let mut vars = Vec::new();
    let mut has_https_proxy = false;
    let mut has_all_proxy = false;
    let mut http_proxy = None;

    for entry in trimmed.split(';') {
        let Some((scheme, value)) = entry.split_once('=') else {
            continue;
        };
        let scheme = scheme.trim();
        let (key, default_proxy_scheme) = match scheme.to_ascii_lowercase().as_str() {
            "http" => ("HTTP_PROXY", "http"),
            "https" => ("HTTPS_PROXY", "http"),
            "socks" | "socks5" => ("ALL_PROXY", "socks5"),
            "socks4" => ("ALL_PROXY", "socks4"),
            _ => continue,
        };
        let Some(value) = normalize_proxy_url_with_default(value, default_proxy_scheme) else {
            continue;
        };
        let source = format!("Windows system proxy ({})", scheme);

        if key == "HTTP_PROXY" {
            http_proxy = Some((source.clone(), value.clone()));
        } else if key == "HTTPS_PROXY" {
            has_https_proxy = true;
        } else if key == "ALL_PROXY" {
            has_all_proxy = true;
        }

        vars.push(ProxyEnvVar { key, value, source });
    }

    if !has_https_proxy && !has_all_proxy {
        if let Some((source, value)) = http_proxy {
            vars.insert(
                0,
                ProxyEnvVar {
                    key: "HTTPS_PROXY",
                    value,
                    source: format!("{} (HTTPS fallback)", source),
                },
            );
        }
    }

    vars
}

#[cfg(target_os = "windows")]
fn windows_system_proxy_env_vars() -> Vec<ProxyEnvVar> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let Ok(settings) = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
    else {
        return Vec::new();
    };

    let proxy_enabled = settings.get_value::<u32, _>("ProxyEnable").unwrap_or(0) != 0;
    if !proxy_enabled {
        return Vec::new();
    }

    settings
        .get_value::<String, _>("ProxyServer")
        .map(|raw| parse_windows_proxy_server_for_env(&raw))
        .unwrap_or_default()
}

#[cfg(not(target_os = "windows"))]
fn windows_system_proxy_env_vars() -> Vec<ProxyEnvVar> {
    Vec::new()
}

#[cfg(not(target_os = "windows"))]
fn windows_system_no_proxy_env() -> Option<String> {
    None
}

fn redacted_proxy_url(url: &str) -> String {
    let Ok(mut parsed) = reqwest::Url::parse(url) else {
        return "<invalid proxy URL>".to_string();
    };

    if !parsed.username().is_empty() {
        let _ = parsed.set_username("***");
        if parsed.password().is_some() {
            let _ = parsed.set_password(Some("***"));
        }
    }

    parsed.to_string()
}

pub(crate) fn apply_proxy_env_to_command(cmd: &mut Command, window: Option<&WebviewWindow>) {
    let mut vars = explicit_proxy_env_vars();
    let mut no_proxy = first_env_value(&["NO_PROXY", "no_proxy"]).map(|(_, value)| value);

    if vars.is_empty() {
        vars = windows_system_proxy_env_vars();
        if no_proxy.is_none() {
            no_proxy = windows_system_no_proxy_env();
        }
    }

    if vars.is_empty() {
        if let Some(window) = window {
            let _ = window.emit(
                "install-output",
                "Using system proxy settings when available",
            );
        }
        return;
    }

    for var in vars {
        if let Some(window) = window {
            let _ = window.emit(
                "install-output",
                format!(
                    "Using proxy from {}: {}",
                    var.source,
                    redacted_proxy_url(&var.value)
                ),
            );
        }
        cmd.env(var.key, var.value);
    }

    if let Some(no_proxy) = no_proxy {
        cmd.env("NO_PROXY", no_proxy);
    }
}

fn get_claude_prism_auth_path() -> Result<PathBuf, String> {
    let config_dir = dirs::config_dir()
        .or_else(dirs::home_dir)
        .ok_or("Could not find config directory")?;
    Ok(config_dir.join("DevPrism").join("anthropic-auth.json"))
}

/// Auth JSON is capped so a huge or hostile file cannot be loaded whole.
const MAX_AUTH_FILE_BYTES: u64 = 1024 * 1024;

fn read_claude_prism_auth_config() -> Result<DevPrismAuthConfig, String> {
    read_auth_config_file(&get_claude_prism_auth_path()?)
}

fn read_auth_config_file(path: &Path) -> Result<DevPrismAuthConfig, String> {
    if !path.exists() {
        return Ok(DevPrismAuthConfig::default());
    }

    let meta =
        std::fs::metadata(path).map_err(|e| format!("Failed to read auth settings: {}", e))?;
    if meta.len() > MAX_AUTH_FILE_BYTES {
        return Err(format!(
            "Failed to parse auth settings: file exceeds {} bytes",
            MAX_AUTH_FILE_BYTES
        ));
    }

    let content = std::fs::read_to_string(path)
        .map_err(|e| format!("Failed to read auth settings: {}", e))?;
    let content = content.trim_start_matches('\u{feff}');
    // serde_json accepts a JSON array as a positional struct when the type
    // implements Default. An array is not an auth file: `[]` must not become
    // "no key", and a positional array must not become a stored key.
    let value: Value = serde_json::from_str(content)
        .map_err(|e| format!("Failed to parse auth settings: {}", e))?;
    if !value.is_object() {
        return Err("Failed to parse auth settings: auth file must be a JSON object".to_string());
    }
    let config = serde_json::from_value(value)
        .map_err(|e| format!("Failed to parse auth settings: {}", e))?;
    restrict_auth_file_permissions(path)?;
    Ok(config)
}

fn restrict_auth_file_permissions(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("Failed to lock down auth settings permissions: {}", e))?;
    }
    #[cfg(windows)]
    {
        restrict_auth_file_to_owner_windows(path)?;
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = path;
    }
    Ok(())
}

/// Owner-only DACL. JSON in this file still holds secrets; this is not a keychain.
#[cfg(windows)]
fn restrict_auth_file_to_owner_windows(path: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;

    #[repr(C)]
    struct SidAndAttributes {
        sid: *mut core::ffi::c_void,
        attributes: u32,
    }
    #[repr(C)]
    struct TokenUser {
        user: SidAndAttributes,
    }
    #[repr(C)]
    struct TrusteeW {
        multiple_trustee: *mut u16,
        multiple_trustee_operation: u32,
        trustee_form: u32,
        trustee_type: u32,
        name: *mut u16,
    }
    #[repr(C)]
    struct ExplicitAccessW {
        permissions: u32,
        access_mode: u32,
        inheritance: u32,
        trustee: TrusteeW,
    }

    const TOKEN_QUERY: u32 = 0x0008;
    const TOKEN_USER: u32 = 1;
    const GENERIC_ALL: u32 = 0x1000_0000;
    const SET_ACCESS: u32 = 2;
    const TRUSTEE_IS_USER: u32 = 1;
    const SE_FILE_OBJECT: u32 = 1;
    const DACL_SECURITY_INFORMATION: u32 = 0x4;
    const PROTECTED_DACL_SECURITY_INFORMATION: u32 = 0x8000_0000;

    #[link(name = "advapi32")]
    extern "system" {
        fn OpenProcessToken(
            process: *mut core::ffi::c_void,
            access: u32,
            token: *mut *mut core::ffi::c_void,
        ) -> i32;
        fn GetTokenInformation(
            token: *mut core::ffi::c_void,
            class: u32,
            info: *mut core::ffi::c_void,
            length: u32,
            returned: *mut u32,
        ) -> i32;
        fn SetEntriesInAclW(
            count: u32,
            entries: *mut ExplicitAccessW,
            old: *mut core::ffi::c_void,
            new_acl: *mut *mut core::ffi::c_void,
        ) -> u32;
        fn SetNamedSecurityInfoW(
            name: *mut u16,
            object_type: u32,
            security_info: u32,
            owner: *mut core::ffi::c_void,
            group: *mut core::ffi::c_void,
            dacl: *mut core::ffi::c_void,
            sacl: *mut core::ffi::c_void,
        ) -> u32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcess() -> *mut core::ffi::c_void;
        fn CloseHandle(handle: *mut core::ffi::c_void) -> i32;
        fn LocalFree(memory: *mut core::ffi::c_void) -> *mut core::ffi::c_void;
        fn GetLastError() -> u32;
    }

    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    unsafe {
        let mut token: *mut core::ffi::c_void = core::ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err(format!(
                "Failed to lock down auth settings permissions: OpenProcessToken {}",
                GetLastError()
            ));
        }
        let mut needed = 0u32;
        let _ = GetTokenInformation(token, TOKEN_USER, core::ptr::null_mut(), 0, &mut needed);
        if needed < std::mem::size_of::<TokenUser>() as u32 || needed > 64 * 1024 {
            CloseHandle(token);
            return Err(
                "Failed to lock down auth settings permissions: token user unavailable".to_string(),
            );
        }
        // u64 alignment matches the SID pointer inside TOKEN_USER.
        let mut buf = vec![0u64; (needed as usize).div_ceil(std::mem::size_of::<u64>())];
        if GetTokenInformation(
            token,
            TOKEN_USER,
            buf.as_mut_ptr().cast(),
            needed,
            &mut needed,
        ) == 0
        {
            let err = GetLastError();
            CloseHandle(token);
            return Err(format!(
                "Failed to lock down auth settings permissions: GetTokenInformation {err}"
            ));
        }
        CloseHandle(token);
        let sid = buf.as_ptr().cast::<TokenUser>().read().user.sid;
        let mut entry = ExplicitAccessW {
            permissions: GENERIC_ALL,
            access_mode: SET_ACCESS,
            inheritance: 0,
            trustee: TrusteeW {
                multiple_trustee: core::ptr::null_mut(),
                multiple_trustee_operation: 0,
                trustee_form: 0,
                trustee_type: TRUSTEE_IS_USER,
                name: sid.cast(),
            },
        };
        let mut acl: *mut core::ffi::c_void = core::ptr::null_mut();
        let acl_status = SetEntriesInAclW(1, &mut entry, core::ptr::null_mut(), &mut acl);
        if acl_status != 0 || acl.is_null() {
            if !acl.is_null() {
                LocalFree(acl);
            }
            return Err(format!(
                "Failed to lock down auth settings permissions: SetEntriesInAcl {acl_status}"
            ));
        }
        let status = SetNamedSecurityInfoW(
            wide.as_ptr().cast_mut(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            core::ptr::null_mut(),
            core::ptr::null_mut(),
            acl,
            core::ptr::null_mut(),
        );
        LocalFree(acl);
        if status != 0 {
            return Err(format!(
                "Failed to lock down auth settings permissions: SetNamedSecurityInfo {status}"
            ));
        }
    }
    Ok(())
}

/// Serializes every auth-config read-modify-write sequence below. Without it,
/// two concurrent commands each read the same base config and whichever write
/// lands second silently discards the other's field updates.
///
/// `std::sync::Mutex`, not tokio's: every critical section is purely
/// synchronous (read → mutate → write, no `.await` inside) and one writer,
/// `persist_cursor_api_key`, is a sync fn whose async caller lives outside
/// this file — a tokio Mutex would need `.await` there or panic via
/// `blocking_lock`. Guards are never held across an await point.
static AUTH_CONFIG_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn lock_auth_config() -> std::sync::MutexGuard<'static, ()> {
    AUTH_CONFIG_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn read_claude_prism_auth_config_for_update() -> Result<DevPrismAuthConfig, String> {
    read_auth_config_file_for_update(&get_claude_prism_auth_path()?)
}

/// A corrupt auth file is reported to the caller. It is not renamed away and
/// replaced with an empty config — that silently discarded stored secrets.
fn read_auth_config_file_for_update(path: &Path) -> Result<DevPrismAuthConfig, String> {
    read_auth_config_file(path)
}

fn write_claude_prism_auth_config(config: &DevPrismAuthConfig) -> Result<(), String> {
    let path = get_claude_prism_auth_path()?;
    // JSON may still hold API keys and other secrets. F-13 keychain storage
    // was not chosen (no keychain crate). The temp file, fsync, and rename
    // only make the replace atomic and the permissions owner-only.
    // API key versus Claude CLI login (R1-6 / full A-10) was not chosen:
    // there is no CLI-login fallback and no Settings change in this path.
    let content = serde_json::to_string_pretty(config)
        .map_err(|e| format!("Failed to serialize auth settings: {}", e))?;
    atomic_write_private_file(&path, content.as_bytes())
}

/// Opens the sibling temp file used by [`atomic_write_private_file`].
///
/// The destination is not modified. Dropping the file before a write and
/// rename (a kill between open and write) leaves the previous file intact.
fn create_auth_temp_file(dest: &Path) -> Result<(std::fs::File, PathBuf), String> {
    if let Some(parent) = dest.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create auth settings dir: {}", e))?;
        }
    }
    let file_name = dest
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("anthropic-auth.json");
    let tmp_path = dest.with_file_name(format!(".{file_name}.{}.tmp", uuid::Uuid::new_v4()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        options.mode(0o600);
    }
    let file = options
        .open(&tmp_path)
        .map_err(|e| format!("Failed to create auth settings temp file: {}", e))?;
    if let Err(err) = restrict_auth_file_permissions(&tmp_path) {
        drop(file);
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err);
    }
    Ok((file, tmp_path))
}

fn atomic_write_private_file(path: &Path, content: &[u8]) -> Result<(), String> {
    let (mut file, tmp_path) = create_auth_temp_file(path)?;
    let write_result = (|| -> Result<(), String> {
        file.write_all(content)
            .map_err(|e| format!("Failed to write auth settings: {}", e))?;
        file.flush()
            .map_err(|e| format!("Failed to flush auth settings: {}", e))?;
        file.sync_all()
            .map_err(|e| format!("Failed to fsync auth settings: {}", e))?;
        drop(file);
        replace_auth_file(&tmp_path, path)?;
        restrict_auth_file_permissions(path)?;
        sync_auth_parent_dir(path)?;
        Ok(())
    })();
    if write_result.is_err() {
        let _ = std::fs::remove_file(&tmp_path);
    }
    write_result
}

fn replace_auth_file(tmp: &Path, dest: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        if dest.exists() {
            return replace_existing_file_windows(tmp, dest);
        }
    }
    std::fs::rename(tmp, dest).map_err(|e| format!("Failed to replace auth settings: {}", e))
}

#[cfg(windows)]
fn replace_existing_file_windows(tmp: &Path, dest: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;

    const REPLACEFILE_WRITE_THROUGH: u32 = 0x1;
    const REPLACEFILE_IGNORE_MERGE_ERRORS: u32 = 0x2;

    #[link(name = "kernel32")]
    extern "system" {
        fn ReplaceFileW(
            replaced: *const u16,
            replacement: *const u16,
            backup: *const u16,
            flags: u32,
            exclude: *mut core::ffi::c_void,
            reserved: *mut core::ffi::c_void,
        ) -> i32;
        fn GetLastError() -> u32;
    }

    let to_wide =
        |path: &Path| -> Vec<u16> { path.as_os_str().encode_wide().chain(Some(0)).collect() };
    let replaced = to_wide(dest);
    let replacement = to_wide(tmp);
    let status = unsafe {
        ReplaceFileW(
            replaced.as_ptr(),
            replacement.as_ptr(),
            core::ptr::null(),
            REPLACEFILE_WRITE_THROUGH | REPLACEFILE_IGNORE_MERGE_ERRORS,
            core::ptr::null_mut(),
            core::ptr::null_mut(),
        )
    };
    if status == 0 {
        let err = unsafe { GetLastError() };
        return Err(format!(
            "Failed to replace auth settings: ReplaceFile {err}"
        ));
    }
    Ok(())
}

fn sync_auth_parent_dir(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        let Some(parent) = path.parent() else {
            return Ok(());
        };
        if parent.as_os_str().is_empty() {
            return Ok(());
        }
        let dir = std::fs::File::open(parent)
            .map_err(|e| format!("Failed to open auth settings directory: {}", e))?;
        dir.sync_all()
            .map_err(|e| format!("Failed to fsync auth settings directory: {}", e))?;
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

fn normalize_api_key(value: &str) -> Result<String, String> {
    let clean = strip_nul(value).trim().to_string();
    if clean.is_empty() {
        return Err("API key is empty".to_string());
    }

    if clean.chars().any(char::is_whitespace) {
        return Err("API key cannot contain spaces or line breaks".to_string());
    }

    Ok(clean)
}

fn normalize_optional_api_key(value: &str) -> Result<String, String> {
    let clean = strip_nul(value).trim().to_string();
    if clean.chars().any(char::is_whitespace) {
        return Err("API key cannot contain spaces or line breaks".to_string());
    }

    Ok(clean)
}

fn normalize_base_url(value: Option<&str>) -> Result<Option<String>, String> {
    let Some(value) = value else {
        return Ok(None);
    };

    let clean = strip_nul(value).trim().trim_end_matches('/').to_string();
    if clean.is_empty() {
        return Ok(None);
    }

    if clean.chars().any(char::is_whitespace) {
        return Err("Base URL cannot contain spaces or line breaks".to_string());
    }

    if !(clean.starts_with("https://") || clean.starts_with("http://")) {
        return Err("Base URL must start with http:// or https://".to_string());
    }

    // Block the cloud instance-metadata endpoint (a classic SSRF/key-theft
    // target). Loopback and private LAN are intentionally allowed — self-hosted
    // LLM servers (Ollama, vLLM, LM Studio) legitimately live there.
    if let Ok(parsed) = reqwest::Url::parse(&clean) {
        if let Some(host) = parsed.host_str() {
            if is_blocked_metadata_host(host) {
                return Err(
                    "Base URL points at a cloud metadata endpoint, which is not allowed."
                        .to_string(),
                );
            }
        }
    }

    Ok(Some(clean))
}

/// Cloud instance-metadata endpoints, blocked as provider base URLs to avoid the
/// classic SSRF-to-metadata credential-theft vector. Loopback/private ranges are
/// deliberately allowed (local self-hosted LLM servers use them).
fn is_blocked_metadata_host(host: &str) -> bool {
    if let Ok(ip) = host.parse::<std::net::Ipv4Addr>() {
        let o = ip.octets();
        // 169.254.0.0/16 link-local (includes 169.254.169.254).
        return o[0] == 169 && o[1] == 254;
    }
    matches!(host, "metadata.google.internal" | "metadata")
}

fn ensure_secure_known_provider_base_url(base_url: &str) -> Result<(), String> {
    let Ok(parsed) = reqwest::Url::parse(base_url) else {
        return Ok(());
    };
    if parsed.scheme() != "http" {
        return Ok(());
    }
    let Some(host) = parsed.host_str() else {
        return Ok(());
    };

    let insecure_known_provider = matches!(
        host,
        "api.deepseek.com"
            | "dashscope.aliyuncs.com"
            | "dashscope-intl.aliyuncs.com"
            | "api.moonshot.cn"
            | "api.moonshot.ai"
    ) || crate::google_auth::is_vertex_ai_host(host);

    if insecure_known_provider {
        return Err(
            "Known cloud provider endpoints must use https:// to avoid sending API keys in plaintext."
                .to_string(),
        );
    }

    Ok(())
}

fn normalize_provider(value: Option<&str>) -> Result<String, String> {
    let provider = value.unwrap_or(PROVIDER_CLAUDE_CODE).trim();
    match provider {
        "" | PROVIDER_CLAUDE_CODE => Ok(PROVIDER_CLAUDE_CODE.to_string()),
        PROVIDER_OPENAI_COMPATIBLE => Ok(PROVIDER_OPENAI_COMPATIBLE.to_string()),
        other => Err(format!("Unsupported provider: {}", other)),
    }
}

fn normalize_model(value: Option<&str>) -> Result<Option<String>, String> {
    let Some(value) = value else {
        return Ok(None);
    };

    let clean = strip_nul(value).trim().to_string();
    if clean.is_empty() {
        return Ok(None);
    }

    if clean.chars().any(char::is_whitespace) {
        return Err("Model cannot contain spaces or line breaks".to_string());
    }

    Ok(Some(clean))
}

fn normalized_transformer_names(values: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    values
        .iter()
        .map(|value| strip_nul(value).trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .filter(|value| seen.insert(value.clone()))
        .collect()
}

fn normalized_model_transformers(
    values: &HashMap<String, Vec<String>>,
) -> HashMap<String, Vec<String>> {
    values
        .iter()
        .filter_map(|(model, transformers)| {
            let model = strip_nul(model).trim().to_string();
            if model.is_empty() {
                return None;
            }
            let transformers = normalized_transformer_names(transformers);
            if transformers.is_empty() {
                None
            } else {
                Some((model, transformers))
            }
        })
        .collect()
}

fn is_claude_model_selector(value: &str) -> bool {
    let model = value.trim().to_ascii_lowercase();
    if model.starts_with("claude") {
        return true;
    }

    matches!(model.as_str(), "sonnet" | "opus" | "haiku" | "opusplan")
}

fn normalize_provider_model_override(value: Option<&str>) -> Result<Option<String>, String> {
    let Some(model) = normalize_model(value)? else {
        return Ok(None);
    };

    if is_claude_model_selector(&model) {
        return Ok(None);
    }

    Ok(Some(model))
}

fn known_proxy_mismatch_error(provider: &str, base_url: Option<&str>) -> Option<String> {
    let lower = base_url?.to_ascii_lowercase();
    if lower.contains("/codex-proxy") {
        return Some(
            "ModelGate codex-proxy uses the OpenAI Responses API, not chat/completions or Claude Code. Use a chat/completions-compatible endpoint for OpenAI-compatible providers, or choose the ModelGate Claude proxy preset for Claude Code."
                .to_string(),
        );
    }

    if provider == PROVIDER_OPENAI_COMPATIBLE && lower.contains("/claude-proxy") {
        return Some(
            "This is a Claude-compatible proxy endpoint. Select Claude Code / Anthropic API and the ModelGate Claude preset instead of OpenAI-compatible API."
                .to_string(),
        );
    }

    None
}

/// Key and optional base URL for a Manvi Anthropic turn.
///
/// The auth-token field is not returned. Callers must not log the key.
pub(crate) struct ClaudeCredentialForManvi {
    pub api_key: String,
    pub base_url: Option<String>,
}

pub(crate) fn claude_credential_for_manvi() -> Option<ClaudeCredentialForManvi> {
    // Chat stays unwired: manvi_turn.rs is out of scope, so this Option cannot
    // report a parse error. That is why full A-10 is not met. A parse error is
    // not a configured key. API key versus Claude CLI login (R1-6) was not chosen.
    let Ok(Some(stored)) = stored_claude_credential() else {
        return None;
    };
    Some(ClaudeCredentialForManvi {
        api_key: stored.api_key,
        base_url: stored.base_url,
    })
}

/// `Ok(None)` is a readable file with no Claude key. A JSON parse or read
/// failure is `Err` and must not be treated as "no key".
fn stored_claude_credential() -> Result<Option<StoredClaudeCredential>, String> {
    stored_claude_credential_at(&get_claude_prism_auth_path()?)
}

fn stored_claude_credential_at(path: &Path) -> Result<Option<StoredClaudeCredential>, String> {
    let config = read_auth_config_file(path)?;
    Ok(stored_claude_credential_from_config(&config))
}

fn stored_claude_credential_from_config(
    config: &DevPrismAuthConfig,
) -> Option<StoredClaudeCredential> {
    let api_key = config
        .anthropic_api_key
        .as_deref()
        .and_then(|value| normalize_api_key(value).ok())?;
    let base_url = normalize_base_url(config.anthropic_base_url.as_deref()).ok()?;

    if base_url.is_none() && !api_key.starts_with("sk-ant-") {
        return None;
    }

    Some(StoredClaudeCredential { api_key, base_url })
}

fn stored_openai_compatible_credential_by_id(
    credential_id: Option<&str>,
) -> Result<Option<StoredOpenAiCompatibleCredential>, String> {
    let config = read_claude_prism_auth_config()?;
    openai_compatible_credential_by_id_from_config(&config, credential_id)
}

/// Look up a stored OpenAI-compatible credential by id (for native embeddings, etc.).
pub(crate) fn stored_openai_compatible_credential(
    credential_id: Option<&str>,
) -> Result<Option<StoredOpenAiCompatibleCredential>, String> {
    stored_openai_compatible_credential_by_id(credential_id)
}

/// Resolve an OpenAI-compat API key for native agent backends.
///
/// When `credential_id` is set, returns that credential's key with no base-URL
/// filter. When unset, optionally scans stored credentials whose `base_url`
/// contains `base_url_contains` (used by Groq setup status checks).
pub(crate) fn openai_credential_api_key(
    credential_id: Option<&str>,
    base_url_contains: &str,
) -> Option<String> {
    let explicit_id = credential_id.map(str::trim).filter(|id| !id.is_empty());
    if explicit_id.is_some() {
        if let Ok(Some(cred)) = stored_openai_compatible_credential_by_id(explicit_id) {
            return Some(cred.api_key);
        }
        return None;
    }
    if base_url_contains.is_empty() {
        return None;
    }
    if let Ok(config) = read_claude_prism_auth_config() {
        for cred in normalized_openai_compatible_credentials(&config) {
            if cred.base_url.contains(base_url_contains) {
                return Some(cred.api_key);
            }
        }
    }
    None
}

/// Read a persisted Cursor API key from secure auth storage.
pub(crate) fn stored_cursor_api_key() -> Option<String> {
    read_claude_prism_auth_config().ok().and_then(|config| {
        config
            .cursor_api_key
            .as_deref()
            .map(str::trim)
            .filter(|k| !k.is_empty())
            .map(str::to_string)
    })
}

/// Persist a Cursor API key to secure auth storage.
pub(crate) fn persist_cursor_api_key(api_key: &str) -> Result<(), String> {
    let api_key = normalize_optional_api_key(api_key)?;
    let _auth_guard = lock_auth_config();
    let mut config = read_claude_prism_auth_config_for_update()?;
    config.cursor_api_key = Some(api_key);
    write_claude_prism_auth_config(&config)
}

/// Persist a Groq API key into OpenAI-compatible credential storage.
pub(crate) async fn persist_groq_api_key(api_key: String) -> Result<(), String> {
    save_anthropic_api_key(
        api_key,
        Some("https://api.groq.com/openai/v1".to_string()),
        Some(PROVIDER_OPENAI_COMPATIBLE.to_string()),
        Some("llama-3.3-70b-versatile".to_string()),
        Some("Groq".to_string()),
        Some("groq-native".to_string()),
    )
    .await
}

fn normalized_openai_compatible_credentials(
    config: &DevPrismAuthConfig,
) -> Vec<StoredOpenAiCompatibleCredential> {
    let mut credentials = Vec::new();
    for credential in &config.openai_credentials {
        let Ok(api_key) = normalize_optional_api_key(&credential.api_key) else {
            continue;
        };
        let Some(base_url) = normalize_base_url(Some(credential.base_url.as_str()))
            .ok()
            .flatten()
        else {
            continue;
        };
        let Some(model) = normalize_model(Some(credential.model.as_str()))
            .ok()
            .flatten()
        else {
            continue;
        };
        let id = strip_nul(&credential.id).trim().to_string();
        if id.is_empty() {
            continue;
        }
        let label = strip_nul(&credential.label).trim().to_string();
        credentials.push(StoredOpenAiCompatibleCredential {
            id,
            label: if label.is_empty() {
                model.clone()
            } else {
                label
            },
            api_key,
            base_url,
            model,
            transformers: normalized_transformer_names(&credential.transformers),
            model_transformers: normalized_model_transformers(&credential.model_transformers),
        });
    }

    if credentials.is_empty() {
        if let (Some(api_key), Some(base_url), Some(model)) = (
            config
                .openai_api_key
                .as_deref()
                .and_then(|value| normalize_optional_api_key(value).ok()),
            normalize_base_url(config.openai_base_url.as_deref())
                .ok()
                .flatten(),
            normalize_model(config.openai_model.as_deref())
                .ok()
                .flatten(),
        ) {
            credentials.push(StoredOpenAiCompatibleCredential {
                id: "legacy-openai-compatible".to_string(),
                label: model.clone(),
                api_key,
                base_url,
                model,
                transformers: Vec::new(),
                model_transformers: HashMap::new(),
            });
        }
    }

    credentials
}

fn stored_openai_compatible_credential_from_config(
    config: &DevPrismAuthConfig,
    credential_id: Option<&str>,
) -> Option<StoredOpenAiCompatibleCredential> {
    let credentials = normalized_openai_compatible_credentials(config);
    if let Some(credential_id) = credential_id {
        if let Some(credential) = credentials
            .iter()
            .find(|credential| credential.id == credential_id)
            .cloned()
        {
            return Some(credential);
        }
    }

    let provider = normalize_provider(config.provider.as_deref()).ok()?;
    if provider != PROVIDER_OPENAI_COMPATIBLE {
        return None;
    }

    if let Some(active_id) = config.active_openai_credential_id.as_deref() {
        if let Some(credential) = credentials
            .iter()
            .find(|credential| credential.id == active_id)
            .cloned()
        {
            return Some(credential);
        }
    }

    credentials.into_iter().next()
}

fn openai_compatible_credential_by_id_from_config(
    config: &DevPrismAuthConfig,
    credential_id: Option<&str>,
) -> Result<Option<StoredOpenAiCompatibleCredential>, String> {
    let credential_id = credential_id
        .map(strip_nul)
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let Some(credential_id) = credential_id else {
        return Ok(None);
    };

    normalized_openai_compatible_credentials(config)
        .into_iter()
        .find(|credential| credential.id == credential_id)
        .map(Some)
        .ok_or_else(|| "Configured provider credential not found".to_string())
}

fn claude_credential_label() -> Result<Option<&'static str>, String> {
    if std::env::var("ANTHROPIC_API_KEY")
        .map(|value| !value.trim().is_empty())
        .unwrap_or(false)
    {
        if std::env::var("ANTHROPIC_BASE_URL")
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false)
        {
            return Ok(Some("External API key"));
        }
        return Ok(Some("Anthropic API key"));
    }

    if std::env::var("ANTHROPIC_AUTH_TOKEN")
        .map(|value| !value.trim().is_empty())
        .unwrap_or(false)
    {
        return Ok(Some("Anthropic auth token"));
    }

    match stored_claude_credential()? {
        Some(credential) => Ok(Some(if credential.base_url.is_some() {
            "External API key"
        } else {
            "Anthropic API key"
        })),
        None => Ok(None),
    }
}

fn claude_credential_env_values(
    credential: &StoredClaudeCredential,
) -> Vec<(&'static str, String)> {
    let mut values = vec![("ANTHROPIC_API_KEY", credential.api_key.clone())];
    if let Some(base_url) = &credential.base_url {
        values.push(("ANTHROPIC_BASE_URL", base_url.clone()));
        values.push(("ANTHROPIC_AUTH_TOKEN", credential.api_key.clone()));
    }
    values
}

#[tauri::command]
pub async fn save_anthropic_api_key(
    api_key: String,
    base_url: Option<String>,
    provider: Option<String>,
    model: Option<String>,
    credential_label: Option<String>,
    credential_id: Option<String>,
) -> Result<(), String> {
    let provider = normalize_provider(provider.as_deref())?;
    let api_key = if provider == PROVIDER_OPENAI_COMPATIBLE {
        normalize_optional_api_key(&api_key)?
    } else {
        normalize_api_key(&api_key)?
    };
    let base_url = normalize_base_url(base_url.as_deref())?;
    let model = normalize_model(model.as_deref())?;
    if let Some(message) = known_proxy_mismatch_error(&provider, base_url.as_deref()) {
        return Err(message);
    }

    // A corrupt auth file is returned to the caller. It is not reset.
    let _auth_guard = lock_auth_config();
    let mut config = read_claude_prism_auth_config_for_update()?;
    config.provider = Some(provider.clone());

    if provider == PROVIDER_OPENAI_COMPATIBLE {
        let base_url = base_url.ok_or("OpenAI-compatible provider requires a Base URL")?;
        ensure_secure_known_provider_base_url(&base_url)?;
        let model = model.ok_or("OpenAI-compatible provider requires a model")?;
        let label = credential_label
            .as_deref()
            .map(strip_nul)
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| model.clone());
        let credential_id = credential_id
            .as_deref()
            .map(strip_nul)
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .or_else(|| {
                config
                    .openai_credentials
                    .iter()
                    .find(|credential| {
                        credential.label == label
                            && credential.base_url == base_url
                            && credential.model == model
                    })
                    .map(|credential| credential.id.clone())
            })
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let (transformers, model_transformers) = config
            .openai_credentials
            .iter()
            .find(|item| item.id == credential_id)
            .map(|item| {
                (
                    normalized_transformer_names(&item.transformers),
                    normalized_model_transformers(&item.model_transformers),
                )
            })
            .unwrap_or_else(|| (Vec::new(), HashMap::new()));

        let credential = StoredOpenAiCompatibleCredentialConfig {
            id: credential_id.clone(),
            label,
            api_key: api_key.clone(),
            base_url: base_url.clone(),
            model: model.clone(),
            transformers,
            model_transformers,
        };

        if let Some(existing) = config
            .openai_credentials
            .iter_mut()
            .find(|item| item.id == credential_id)
        {
            *existing = credential;
        } else {
            config.openai_credentials.push(credential);
        }

        config.active_openai_credential_id = Some(credential_id);
        config.openai_api_key = Some(api_key);
        config.openai_base_url = Some(base_url);
        config.openai_model = Some(model);
        return write_claude_prism_auth_config(&config);
    }

    if base_url.is_none() && !api_key.starts_with("sk-ant-") {
        return Err(
            "This looks like an external provider key. Set the provider Base URL, or use an Anthropic key that starts with sk-ant-."
                .to_string(),
        );
    }

    config.anthropic_api_key = Some(api_key);
    config.anthropic_base_url = base_url;
    write_claude_prism_auth_config(&config)
}

#[tauri::command]
pub async fn verify_openai_compatible_api_key(
    api_key: String,
    base_url: String,
    model: String,
) -> Result<(), String> {
    let api_key = normalize_optional_api_key(&api_key)?;
    let base_url = normalize_base_url(Some(base_url.as_str()))?
        .ok_or("OpenAI-compatible provider requires a Base URL")?;
    ensure_secure_known_provider_base_url(&base_url)?;
    if let Some(message) =
        known_proxy_mismatch_error(PROVIDER_OPENAI_COMPATIBLE, Some(base_url.as_str()))
    {
        return Err(message);
    }
    let model = normalize_model(Some(model.as_str()))?
        .ok_or("OpenAI-compatible provider requires a model")?;
    let credential = StoredOpenAiCompatibleCredential {
        id: "verification".to_string(),
        label: model.clone(),
        api_key,
        base_url,
        model,
        transformers: Vec::new(),
        model_transformers: HashMap::new(),
    };

    verify_openai_compatible_credential(&credential).await
}

#[tauri::command]
pub async fn list_openai_compatible_models(
    api_key: String,
    base_url: String,
) -> Result<Vec<OpenAiCompatibleModelInfo>, String> {
    let api_key = normalize_optional_api_key(&api_key)?;
    let base_url = normalize_base_url(Some(base_url.as_str()))?
        .ok_or("OpenAI-compatible provider requires a Base URL")?;
    ensure_secure_known_provider_base_url(&base_url)?;
    if let Some(message) =
        known_proxy_mismatch_error(PROVIDER_OPENAI_COMPATIBLE, Some(base_url.as_str()))
    {
        return Err(message);
    }

    fetch_openai_compatible_models(&api_key, &base_url).await
}

#[tauri::command]
pub async fn list_openai_compatible_credential_models(
    credential_id: String,
) -> Result<Vec<OpenAiCompatibleModelInfo>, String> {
    let config = read_claude_prism_auth_config()?;
    let credential = normalized_openai_compatible_credentials(&config)
        .into_iter()
        .find(|credential| credential.id == credential_id)
        .ok_or("Configured provider credential not found")?;

    fetch_openai_compatible_models(&credential.api_key, &credential.base_url).await
}

fn vertex_openai_compat_models() -> Vec<OpenAiCompatibleModelInfo> {
    // Vertex OpenAI-compat does not expose a working /models list endpoint
    // (it returns Google's HTML 404). Offer common Gemini model ids instead.
    [
        "google/gemini-3.5-flash",
        "google/gemini-3-pro-preview",
        "google/gemini-2.5-flash",
        "google/gemini-2.5-pro",
        "google/gemini-2.0-flash-001",
        "google/gemini-2.0-flash-lite-001",
        "google/gemini-1.5-pro",
        "google/gemini-1.5-flash",
    ]
    .into_iter()
    .map(|id| OpenAiCompatibleModelInfo {
        id: id.to_string(),
        metadata: json!({ "id": id, "owned_by": "google", "source": "vertex-curated" }),
    })
    .collect()
}

fn normalize_openai_compatible_model_id(id: &str, base_url: &str) -> String {
    if base_url
        .to_ascii_lowercase()
        .contains("generativelanguage.googleapis.com")
    {
        id.strip_prefix("models/").unwrap_or(id).to_string()
    } else {
        id.to_string()
    }
}

async fn fetch_openai_compatible_models(
    api_key: &str,
    base_url: &str,
) -> Result<Vec<OpenAiCompatibleModelInfo>, String> {
    ensure_secure_known_provider_base_url(base_url)?;
    if crate::google_auth::is_vertex_openai_compat_base_url(base_url) {
        return Ok(vertex_openai_compat_models());
    }

    // A host that accepts the connection but never responds would otherwise spin
    // the "Fetch models" UI forever, so bound the request (all sibling requests
    // are already time-bounded).
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|err| format!("Failed to build HTTP client: {}", err))?;
    let url = openai_models_url(base_url);
    // Idempotent GET — retry transient connect errors / 429 / 5xx.
    let bearer_token = crate::google_auth::resolve_vertex_bearer_token(base_url, api_key).await?;
    let response = crate::retry::send_with_retry(3, || {
        with_bearer_auth(client.get(&url), bearer_token.as_deref())
    })
    .await
    .map_err(|err| format!("Failed to fetch provider models: {}", err))?;
    let status = response.status();
    let response_text = response
        .text()
        .await
        .map_err(|err| format!("Failed to read provider models response: {}", err))?;

    if !status.is_success() {
        return Err(openai_compatible_verification_error(
            status,
            &response_text,
            base_url,
            api_key,
        ));
    }

    let value: Value = serde_json::from_str(&response_text)
        .map_err(|err| format!("Provider returned invalid models JSON: {}", err))?;
    let mut models = value
        .get("data")
        .and_then(|value| value.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    item.get("id")
                        .and_then(|value| value.as_str())
                        .map(|id| OpenAiCompatibleModelInfo {
                            id: normalize_openai_compatible_model_id(id, base_url),
                            metadata: item.clone(),
                        })
                        .or_else(|| {
                            item.as_str().map(|id| OpenAiCompatibleModelInfo {
                                id: normalize_openai_compatible_model_id(id, base_url),
                                metadata: json!({ "id": id }),
                            })
                        })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let mut seen = HashSet::new();
    models.retain(|model| seen.insert(model.id.clone()));
    if models.is_empty() {
        return Err("Provider did not return any models.".to_string());
    }

    Ok(models)
}

#[tauri::command]
pub async fn clear_anthropic_api_key() -> Result<(), String> {
    // A corrupt auth file is returned to the caller. It is not reset.
    let _auth_guard = lock_auth_config();
    let mut config = read_claude_prism_auth_config_for_update()?;
    config.provider = Some(PROVIDER_CLAUDE_CODE.to_string());
    config.anthropic_api_key = None;
    config.anthropic_base_url = None;
    config.openai_api_key = None;
    config.openai_base_url = None;
    config.openai_model = None;
    config.active_openai_credential_id = None;
    config.openai_credentials.clear();
    write_claude_prism_auth_config(&config)
}

#[tauri::command]
pub async fn list_openai_compatible_credentials(
) -> Result<Vec<OpenAiCompatibleCredentialInfo>, String> {
    let config = read_claude_prism_auth_config()?;
    Ok(normalized_openai_compatible_credentials(&config)
        .into_iter()
        .map(|credential| OpenAiCompatibleCredentialInfo {
            id: credential.id,
            label: credential.label,
            base_url: credential.base_url,
            model: credential.model,
        })
        .collect())
}

#[tauri::command]
pub async fn delete_openai_compatible_credential(credential_id: String) -> Result<(), String> {
    let credential_id = strip_nul(&credential_id).trim().to_string();
    if credential_id.is_empty() {
        return Err("Provider credential id is empty".to_string());
    }

    let _auth_guard = lock_auth_config();
    let mut config = read_claude_prism_auth_config_for_update()?;
    if credential_id == "legacy-openai-compatible" && config.openai_credentials.is_empty() {
        if config.openai_api_key.is_none()
            && config.openai_base_url.is_none()
            && config.openai_model.is_none()
        {
            return Err("Configured provider credential not found".to_string());
        }
        config.openai_api_key = None;
        config.openai_base_url = None;
        config.openai_model = None;
        config.active_openai_credential_id = None;
        config.provider = Some(PROVIDER_CLAUDE_CODE.to_string());
        return write_claude_prism_auth_config(&config);
    }

    let before_len = config.openai_credentials.len();
    config
        .openai_credentials
        .retain(|credential| credential.id != credential_id);
    if config.openai_credentials.len() == before_len {
        return Err("Configured provider credential not found".to_string());
    }

    let current_provider_is_openai = normalize_provider(config.provider.as_deref())
        .map(|provider| provider == PROVIDER_OPENAI_COMPATIBLE)
        .unwrap_or(false);
    let active_id = config.active_openai_credential_id.as_deref();
    let active_was_deleted = active_id == Some(&credential_id);
    let active_is_missing = current_provider_is_openai
        && active_id
            .map(|id| {
                normalized_openai_compatible_credentials(&config)
                    .iter()
                    .all(|credential| credential.id != id)
            })
            .unwrap_or(true);
    let deleted_active = active_was_deleted || active_is_missing;

    if deleted_active {
        if let Some(next) = config.openai_credentials.first() {
            config.provider = Some(PROVIDER_OPENAI_COMPATIBLE.to_string());
            config.active_openai_credential_id = Some(next.id.clone());
            config.openai_api_key = Some(next.api_key.clone());
            config.openai_base_url = Some(next.base_url.clone());
            config.openai_model = Some(next.model.clone());
        } else {
            config.provider = Some(PROVIDER_CLAUDE_CODE.to_string());
            config.active_openai_credential_id = None;
            config.openai_api_key = None;
            config.openai_base_url = None;
            config.openai_model = None;
        }
    }

    write_claude_prism_auth_config(&config)
}

#[tauri::command]
pub async fn set_active_openai_compatible_credential(credential_id: String) -> Result<(), String> {
    let _auth_guard = lock_auth_config();
    let mut config = read_claude_prism_auth_config_for_update()?;
    let credential = normalized_openai_compatible_credentials(&config)
        .into_iter()
        .find(|credential| credential.id == credential_id)
        .ok_or("Configured provider credential not found")?;

    config.provider = Some(PROVIDER_OPENAI_COMPATIBLE.to_string());
    config.active_openai_credential_id = Some(credential.id);
    config.openai_api_key = Some(credential.api_key);
    config.openai_base_url = Some(credential.base_url);
    config.openai_model = Some(credential.model);
    write_claude_prism_auth_config(&config)
}

/// Windows CREATE_NO_WINDOW flag to prevent console windows from flashing
/// when spawning child processes (e.g. Claude CLI, cmd.exe, node.exe).
#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

/// On Windows, read User + System PATH from the registry and search for claude.
/// This catches cases where claude was installed after the GUI app launched,
/// since the process PATH is stale but the registry PATH is up to date.
/// Registry values may contain unexpanded variables like `%USERPROFILE%`,
/// so we expand them via `ExpandEnvironmentStringsW` before searching.
#[cfg(target_os = "windows")]
fn find_claude_in_registry_path() -> Option<String> {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    use winreg::RegKey;

    let mut dirs: Vec<String> = Vec::new();

    // User PATH
    if let Ok(env) = RegKey::predef(HKEY_CURRENT_USER).open_subkey("Environment") {
        if let Ok(user_path) = env.get_value::<String, _>("Path") {
            dirs.extend(
                user_path
                    .split(';')
                    .filter(|s| !s.is_empty())
                    .map(|s| expand_env_vars(s)),
            );
        }
    }

    // System PATH
    if let Ok(env) = RegKey::predef(HKEY_LOCAL_MACHINE)
        .open_subkey(r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment")
    {
        if let Ok(sys_path) = env.get_value::<String, _>("Path") {
            dirs.extend(
                sys_path
                    .split(';')
                    .filter(|s| !s.is_empty())
                    .map(|s| expand_env_vars(s)),
            );
        }
    }

    let candidates = ["claude.exe", "claude.cmd"];
    for dir in &dirs {
        for name in &candidates {
            let p = PathBuf::from(dir).join(name);
            if p.is_file() {
                return Some(p.to_string_lossy().to_string());
            }
        }
    }

    None
}

/// Expand Windows environment variables like `%USERPROFILE%` in a string.
#[cfg(target_os = "windows")]
fn expand_env_vars(s: &str) -> String {
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};

    let wide: Vec<u16> = OsString::from(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    // First call to get required buffer size
    let size = unsafe {
        windows_sys::Win32::System::Environment::ExpandEnvironmentStringsW(
            wide.as_ptr(),
            std::ptr::null_mut(),
            0,
        )
    };
    if size == 0 {
        return s.to_string();
    }

    let mut buf: Vec<u16> = vec![0u16; size as usize];
    let result = unsafe {
        windows_sys::Win32::System::Environment::ExpandEnvironmentStringsW(
            wide.as_ptr(),
            buf.as_mut_ptr(),
            size,
        )
    };
    if result == 0 {
        return s.to_string();
    }

    // Trim trailing null
    if let Some(pos) = buf.iter().position(|&c| c == 0) {
        buf.truncate(pos);
    }
    OsString::from_wide(&buf).to_string_lossy().to_string()
}

/// Discover the claude binary on the system.
/// Search order: ~/.local/bin 鈫?NVM_BIN 鈫?which 鈫?registry PATH (Windows) 鈫?/// login shell (Unix) 鈫?npm/nvm global 鈫?standard paths 鈫?user-specific paths.
/// Returns Err if not found.
fn find_claude_binary() -> Result<String, String> {
    // 1. Check the native installer's default location first
    //    (GUI apps often don't have ~/.local/bin in PATH)
    if let Some(home) = dirs::home_dir() {
        #[cfg(target_os = "windows")]
        let native_path = home.join(".local").join("bin").join("claude.exe");
        #[cfg(not(target_os = "windows"))]
        let native_path = home.join(".local").join("bin").join("claude");
        if native_path.exists() {
            return Ok(native_path.to_string_lossy().to_string());
        }
    }

    // 2. Check NVM_BIN environment variable (active NVM version).
    //    This is checked before `which` because GUI apps lack shell-sourced PATH,
    //    but NVM_BIN may still be set when launched from a terminal-aware context.
    #[cfg(not(target_os = "windows"))]
    if let Ok(nvm_bin) = std::env::var("NVM_BIN") {
        let claude_in_nvm = PathBuf::from(&nvm_bin).join("claude");
        if claude_in_nvm.exists() {
            return Ok(claude_in_nvm.to_string_lossy().to_string());
        }
    }

    // 2b. Check PNPM_HOME before PATH probing.
    //     GUI apps on macOS often miss shell-initialized PATH entries, but
    //     package-manager homes may still be available as environment vars.
    #[cfg(not(target_os = "windows"))]
    if let Some(path) = dirs::home_dir().and_then(|home| {
        unix_claude_candidate_paths(&home, std::env::var_os("PNPM_HOME"))
            .into_iter()
            .find(|path| path.exists())
    }) {
        return Ok(path.to_string_lossy().to_string());
    }

    // 3. Try to find claude on PATH
    if let Ok(path) = which::which("claude") {
        return Ok(path.to_string_lossy().to_string());
    }

    // 4. On macOS/Linux, ask a login shell for the real PATH and package-manager
    //    homes. GUI apps inherit a minimal PATH that misses ~/.nvm, homebrew,
    //    pnpm/npm custom prefixes, etc.
    #[cfg(not(target_os = "windows"))]
    {
        if let Some(path_str) = run_login_shell_command("command -v claude") {
            if PathBuf::from(&path_str).exists() {
                return Ok(path_str);
            }
        }

        if let Some(home) = dirs::home_dir() {
            for path in unix_shell_manager_candidate_paths(&home) {
                if path.exists() {
                    return Ok(path.to_string_lossy().to_string());
                }
            }
        }
    }

    // 5. On Windows, read the real PATH from the registry.
    //    GUI apps inherit the PATH from login time; if the user installed Claude
    //    after that, the registry PATH has it but the process PATH does not.
    #[cfg(target_os = "windows")]
    {
        if let Some(path) = find_claude_in_registry_path() {
            return Ok(path);
        }
    }

    // 6. Check NVM directories (Unix) or npm/nvm global (Windows)
    #[allow(unused_variables)]
    if let Some(home) = dirs::home_dir() {
        #[cfg(not(target_os = "windows"))]
        {
            let nvm_dir = home.join(".nvm").join("versions").join("node");
            if nvm_dir.exists() {
                if let Ok(entries) = std::fs::read_dir(&nvm_dir) {
                    let mut candidates: Vec<PathBuf> = entries
                        .filter_map(|e| e.ok())
                        .map(|e| e.path().join("bin").join("claude"))
                        .filter(|p| p.exists())
                        .collect();
                    // Sort by version (directory name) descending to prefer latest
                    candidates.sort();
                    candidates.reverse();
                    if let Some(path) = candidates.first() {
                        return Ok(path.to_string_lossy().to_string());
                    }
                }
            }
        }

        #[cfg(target_os = "windows")]
        {
            // Check common Windows Node.js locations
            if let Ok(appdata) = std::env::var("APPDATA") {
                let npm_global = PathBuf::from(&appdata).join("npm").join("claude.cmd");
                if npm_global.exists() {
                    return Ok(npm_global.to_string_lossy().to_string());
                }
            }
            // NVM for Windows
            if let Ok(nvm_home) = std::env::var("NVM_HOME") {
                // nvm symlink lives under NVM_SYMLINK (default: C:\Program Files\nodejs)
                if let Ok(nvm_symlink) = std::env::var("NVM_SYMLINK") {
                    let p = PathBuf::from(&nvm_symlink).join("claude.cmd");
                    if p.exists() {
                        return Ok(p.to_string_lossy().to_string());
                    }
                }
                // Also scan NVM_HOME/<version>
                if let Ok(entries) = std::fs::read_dir(&nvm_home) {
                    let mut candidates: Vec<PathBuf> = entries
                        .filter_map(|e| e.ok())
                        .map(|e| e.path().join("claude.cmd"))
                        .filter(|p| p.exists())
                        .collect();
                    candidates.sort();
                    candidates.reverse();
                    if let Some(path) = candidates.first() {
                        return Ok(path.to_string_lossy().to_string());
                    }
                }
            }
        }
    }

    // 7. Check standard paths (Unix only)
    #[cfg(not(target_os = "windows"))]
    {
        let standard_paths = [
            "/usr/local/bin/claude",
            "/opt/homebrew/bin/claude",
            "/usr/bin/claude",
            "/bin/claude",
        ];
        for path in &standard_paths {
            if PathBuf::from(path).exists() {
                return Ok(path.to_string());
            }
        }
    }

    // 8. Check user-specific paths
    if let Some(home) = dirs::home_dir() {
        #[cfg(not(target_os = "windows"))]
        let user_paths = unix_claude_candidate_paths(&home, std::env::var_os("PNPM_HOME"));
        #[cfg(target_os = "windows")]
        let user_paths = vec![
            home.join(".claude").join("local").join("claude.exe"),
            home.join("AppData")
                .join("Local")
                .join("Programs")
                .join("claude")
                .join("claude.exe"),
            // Volta
            home.join("AppData")
                .join("Local")
                .join("Volta")
                .join("bin")
                .join("claude.cmd"),
            // pnpm global
            home.join("AppData")
                .join("Local")
                .join("pnpm")
                .join("claude.cmd"),
            // Scoop
            home.join("scoop").join("shims").join("claude.cmd"),
            // Standard Node.js install
            PathBuf::from(r"C:\Program Files\nodejs\claude.cmd"),
        ];

        for path in &user_paths {
            if path.exists() {
                return Ok(path.to_string_lossy().to_string());
            }
        }
    }

    Err("Not found in any known location. Install from https://claude.ai".to_string())
}

#[cfg(any(test, not(target_os = "windows")))]
fn unix_claude_candidate_paths(
    home: &std::path::Path,
    pnpm_home: Option<std::ffi::OsString>,
) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Some(pnpm_home) = pnpm_home.filter(|value| !value.is_empty()) {
        paths.push(PathBuf::from(pnpm_home).join("claude"));
    }
    paths.extend([
        home.join("Library").join("pnpm").join("claude"),
        home.join(".local")
            .join("share")
            .join("pnpm")
            .join("claude"),
        home.join(".pnpm").join("claude"),
        home.join(".claude").join("local").join("claude"),
        home.join(".npm-global").join("bin").join("claude"),
        home.join(".yarn").join("bin").join("claude"),
        home.join(".bun").join("bin").join("claude"),
        home.join("bin").join("claude"),
    ]);
    paths
}

#[cfg(any(test, not(target_os = "windows")))]
fn unix_claude_path_from_bin_dir(bin_dir: impl Into<PathBuf>) -> PathBuf {
    bin_dir.into().join("claude")
}

#[cfg(any(test, not(target_os = "windows")))]
fn unix_claude_path_from_npm_prefix(prefix: impl Into<PathBuf>) -> PathBuf {
    prefix.into().join("bin").join("claude")
}

#[cfg(not(target_os = "windows"))]
fn run_login_shell_command(command: &str) -> Option<String> {
    let shell_env = std::env::var("SHELL").ok();
    let mut shells = Vec::new();
    if let Some(shell) = shell_env {
        shells.push(shell);
    }
    for fallback in ["/bin/zsh", "/bin/bash", "/bin/sh"] {
        if !shells.iter().any(|shell| shell == fallback) && PathBuf::from(fallback).exists() {
            shells.push(fallback.to_string());
        }
    }

    for shell in shells {
        // A login shell sources the user's profile; a broken profile can hang
        // forever. Bound it so a wedged shell costs seconds, not the runtime.
        let mut cmd = std::process::Command::new(&shell);
        cmd.args(["-l", "-c", command]);
        if let Ok(output) = crate::proc::run_with_timeout(cmd, std::time::Duration::from_secs(10)) {
            if output.status.success() {
                let value = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if !value.is_empty() && value != "undefined" && value != "null" {
                    return Some(value);
                }
            }
        }
    }

    None
}

#[cfg(not(target_os = "windows"))]
fn unix_shell_manager_candidate_paths(home: &std::path::Path) -> Vec<PathBuf> {
    let mut paths = Vec::new();

    if let Some(pnpm_bin) =
        run_login_shell_command("command -v pnpm >/dev/null 2>&1 && pnpm bin -g 2>/dev/null")
    {
        paths.push(unix_claude_path_from_bin_dir(pnpm_bin));
    }

    if let Some(npm_prefix) = run_login_shell_command(
        "command -v npm >/dev/null 2>&1 && npm config get prefix 2>/dev/null",
    ) {
        paths.push(unix_claude_path_from_npm_prefix(npm_prefix));
    }

    if let Some(yarn_bin) =
        run_login_shell_command("command -v yarn >/dev/null 2>&1 && yarn global bin 2>/dev/null")
    {
        paths.push(unix_claude_path_from_bin_dir(yarn_bin));
    }

    paths.extend(unix_known_pnpm_claude_paths(home));

    paths
}

#[cfg(any(test, not(target_os = "windows")))]
fn unix_known_pnpm_claude_paths(home: &std::path::Path) -> Vec<PathBuf> {
    vec![
        home.join("Library").join("pnpm").join("claude"),
        home.join("Library")
            .join("pnpm")
            .join("global")
            .join("bin")
            .join("claude"),
        home.join(".local")
            .join("share")
            .join("pnpm")
            .join("claude"),
        home.join(".local")
            .join("share")
            .join("pnpm")
            .join("global")
            .join("bin")
            .join("claude"),
        home.join(".pnpm").join("claude"),
        home.join(".pnpm").join("global").join("bin").join("claude"),
    ]
}

#[cfg(any(test, not(target_os = "windows")))]
fn unix_extra_tool_dirs(
    home: &std::path::Path,
    pnpm_home: Option<std::ffi::OsString>,
) -> Vec<PathBuf> {
    let mut dirs = vec![
        home.join(".local").join("bin"),
        home.join(".cargo").join("bin"),
        home.join(".bun").join("bin"),
        home.join("Library").join("pnpm"),
        home.join("Library").join("pnpm").join("global").join("bin"),
        home.join(".local").join("share").join("pnpm"),
        home.join(".local")
            .join("share")
            .join("pnpm")
            .join("global")
            .join("bin"),
        home.join(".pnpm"),
        home.join(".pnpm").join("global").join("bin"),
        "/opt/homebrew/bin".into(),
        "/opt/homebrew/sbin".into(),
        "/usr/local/bin".into(),
    ];
    if let Some(pnpm_home) = pnpm_home.filter(|value| !value.is_empty()) {
        dirs.insert(0, PathBuf::from(pnpm_home));
    }
    dirs
}

/// Strip ANSI escape sequences from CLI output before sending to the frontend.
/// Handles CSI sequences (e.g. colors, cursor), OSC sequences, and private mode
/// sequences like `\x1b[?2026h` emitted by modern CLIs.
fn strip_ansi(s: &str) -> Cow<'_, str> {
    if !s.contains('\x1b') {
        return Cow::Borrowed(s);
    }
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            match chars.peek() {
                // CSI: ESC [ ... (letter)
                Some('[') => {
                    chars.next();
                    // consume until final byte (ASCII letter or ~)
                    while let Some(&ch) = chars.peek() {
                        chars.next();
                        if ch.is_ascii_alphabetic() || ch == '~' {
                            break;
                        }
                    }
                }
                // OSC: ESC ] ... (ST or BEL)
                Some(']') => {
                    chars.next();
                    while let Some(&ch) = chars.peek() {
                        chars.next();
                        if ch == '\x07' {
                            break;
                        }
                        if ch == '\x1b' {
                            if chars.peek() == Some(&'\\') {
                                chars.next();
                            }
                            break;
                        }
                    }
                }
                // Two-character sequences: ESC ( , ESC ) , etc.
                Some(&ch) if ch.is_ascii_alphabetic() || ch == '(' || ch == ')' => {
                    chars.next();
                }
                _ => {}
            }
        } else {
            out.push(c);
        }
    }
    Cow::Owned(out)
}

/// Strip interior nul bytes that would cause Command::spawn() to fail.
/// This can happen when prompts contain clipboard artifacts or encoding issues.
/// Returns a borrowed reference when no nul bytes are present (zero-alloc fast path).
fn strip_nul(s: &str) -> Cow<'_, str> {
    if s.contains('\0') {
        eprintln!(
            "[claude-spawn] stripped {} nul byte(s) from input",
            s.matches('\0').count()
        );
        Cow::Owned(s.replace('\0', ""))
    } else {
        Cow::Borrowed(s)
    }
}

/// Environment variables needed by child processes on Linux desktops.
/// These are required for xdg-open, D-Bus, and display server communication.
#[cfg(target_os = "linux")]
const LINUX_DESKTOP_ENV_VARS: &[&str] = &[
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "DBUS_SESSION_BUS_ADDRESS",
    "XDG_RUNTIME_DIR",
    "XDG_DATA_DIRS",
    "XDG_CONFIG_DIRS",
    "XDG_CURRENT_DESKTOP",
    "XDG_SESSION_TYPE",
    "DESKTOP_SESSION",
];

/// Sanitize environment for a child process spawned from an AppImage.
///
/// AppImages modify LD_LIBRARY_PATH, PATH, and other variables to point to
/// bundled libraries. Child processes that need to use host system binaries
/// (e.g. xdg-open for browser launch, curl for downloads) will break if they
/// inherit these modified variables. AppImage stores the originals with an
/// `_ORIG` suffix (e.g. `LD_LIBRARY_PATH_ORIG`).
///
/// This function:
/// 1. Closes stdin to prevent interactive prompts from blocking
/// 2. Restores original environment variables when running inside an AppImage
/// 3. Passes through Linux desktop environment variables (DISPLAY, XDG_*, etc.)
#[cfg(target_os = "linux")]
fn sanitize_appimage_env(cmd: &mut tokio::process::Command) {
    cmd.stdin(std::process::Stdio::null());

    if std::env::var("APPIMAGE").is_ok() {
        // Restore original environment variables that AppImage overrides
        for key in &[
            "LD_LIBRARY_PATH",
            "PATH",
            "GDK_PIXBUF_MODULE_FILE",
            "PYTHONPATH",
            "PERLLIB",
            "GSETTINGS_SCHEMA_DIR",
        ] {
            let orig_key = format!("{}_ORIG", key);
            match std::env::var(&orig_key) {
                Ok(orig) => {
                    cmd.env(key, orig);
                }
                Err(_) => {
                    cmd.env_remove(key);
                }
            }
        }
        // Remove AppImage-specific variables that poison child processes
        cmd.env_remove("GDK_BACKEND");
        cmd.env_remove("GIO_MODULE_DIR");
        cmd.env_remove("GIO_EXTRA_MODULES");
    }

    // Pass through Linux desktop environment variables
    for key in LINUX_DESKTOP_ENV_VARS {
        if let Ok(value) = std::env::var(key) {
            cmd.env(key, value);
        }
    }
}

/// On Windows, resolve a `.cmd` wrapper to its underlying Node.js script
/// so we can run `node <script.js>` directly, avoiding cmd.exe escaping issues.
/// Returns (program, extra_prefix_args).
#[cfg(target_os = "windows")]
fn resolve_cmd_to_node(program: &str) -> (String, Vec<String>) {
    let lower = program.to_lowercase();
    if !lower.ends_with(".cmd") && !lower.ends_with(".bat") {
        return (program.to_string(), vec![]);
    }
    // Try to find the JS entry point next to the .cmd file
    // npm .cmd wrappers invoke: node "<dir>\node_modules\<pkg>\cli.js" %*
    let cmd_dir = std::path::Path::new(program)
        .parent()
        .unwrap_or(std::path::Path::new("."));
    let cli_js = cmd_dir
        .join("node_modules")
        .join("@anthropic-ai")
        .join("claude-code")
        .join("cli.js");
    if cli_js.exists() {
        // Find node.exe 鈥?prefer one next to the .cmd, then fall back to PATH
        let node = {
            let local_node = cmd_dir.join("node.exe");
            if local_node.exists() {
                local_node.to_string_lossy().to_string()
            } else {
                "node".to_string()
            }
        };
        return (node, vec![cli_js.to_string_lossy().to_string()]);
    }
    // Fallback: use cmd.exe /C (may have issues with special chars in args)
    (
        "cmd.exe".to_string(),
        vec!["/C".to_string(), program.to_string()],
    )
}

/// Create a std::process::Command that handles .cmd/.bat files on Windows.
fn new_sync_command(program: &str) -> std::process::Command {
    #[cfg(target_os = "windows")]
    {
        let (resolved, prefix) = resolve_cmd_to_node(program);
        let mut c = std::process::Command::new(&resolved);
        c.creation_flags(CREATE_NO_WINDOW);
        if !prefix.is_empty() {
            c.args(&prefix);
        }
        return c;
    }
    #[cfg(not(target_os = "windows"))]
    std::process::Command::new(program)
}

/// Run a CLI probe with a bounded deadline.
///
/// `claude --version` / `auth status` are usually fast, but a wedged install
/// (or an antivirus scan on Windows) can hang them indefinitely; the probe
/// must fail instead of pinning its thread forever. The error is shaped like
/// `std::process::Output`-based failures so call sites need no new handling.
fn run_bounded_probe(cmd: std::process::Command) -> std::io::Result<std::process::Output> {
    const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);
    crate::proc::run_with_timeout(cmd, PROBE_TIMEOUT)
        .map_err(|e| std::io::Error::other(e.to_message("claude")))
}

/// Create a tokio Command with appropriate environment variables.
fn create_command(
    program: &str,
    args: Vec<String>,
    cwd: &str,
    effort_level: Option<&str>,
) -> Result<Command, String> {
    let clean_program = strip_nul(program);
    let clean_args: Vec<Cow<str>> = args.iter().map(|a| strip_nul(a)).collect();
    let clean_cwd = strip_nul(cwd);

    #[cfg(target_os = "windows")]
    let mut cmd = {
        let (resolved, prefix) = resolve_cmd_to_node(clean_program.as_ref());
        let mut c = Command::new(&resolved);
        c.creation_flags(CREATE_NO_WINDOW);
        if !prefix.is_empty() {
            c.args(&prefix);
        }
        c.args(clean_args.iter().map(|a| a.as_ref()));
        c
    };
    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut c = Command::new(clean_program.as_ref());
        c.args(clean_args.iter().map(|a| a.as_ref()));
        c
    };
    cmd.current_dir(clean_cwd.as_ref());

    // Pipe stdout and stderr for streaming
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());

    // On Linux AppImage, restore original environment so child processes work correctly
    #[cfg(target_os = "linux")]
    sanitize_appimage_env(&mut cmd);

    // Remove all Claude Code internal env vars to prevent nested session detection
    // and other interference. Tauri inherits these when launched from a Claude Code session.
    cmd.env_remove("CLAUDECODE");
    cmd.env_remove("CLAUDE_AGENT_SDK_VERSION");
    for (key, _) in std::env::vars() {
        // Keep CLAUDE_CODE_GIT_BASH_PATH 鈥?Claude Code needs it on Windows to locate git-bash
        if key == "CLAUDE_CODE_GIT_BASH_PATH" {
            continue;
        }
        if key.starts_with("CLAUDE_CODE_") || key.starts_with("CLAUDE_AGENT_") {
            cmd.env_remove(&key);
        }
    }
    // Set effort level (default: low for fast responses)
    cmd.env("CLAUDE_CODE_EFFORT_LEVEL", effort_level.unwrap_or("low"));

    if let Some(credential) = stored_claude_credential()? {
        for (key, value) in claude_credential_env_values(&credential) {
            if std::env::var(key)
                .map(|value| value.trim().is_empty())
                .unwrap_or(true)
            {
                cmd.env(key, value);
            }
        }
    }

    // On Windows, ensure CLAUDE_CODE_GIT_BASH_PATH is set.
    // Claude Code requires git-bash to run on Windows.
    // Uses find_git_bash() which also validates user-specified paths.
    #[cfg(target_os = "windows")]
    {
        if let Some(bash_path) = find_git_bash() {
            cmd.env("CLAUDE_CODE_GIT_BASH_PATH", bash_path);
        }
    }

    // Build PATH: start with current PATH, prepend program dir and venv bin
    // Strip nul bytes from inherited PATH to prevent spawn failures
    let mut current_path = strip_nul(&std::env::var("PATH").unwrap_or_default()).into_owned();
    #[cfg(target_os = "windows")]
    let sep = ";";
    #[cfg(not(target_os = "windows"))]
    let sep = ":";

    // Add the program's parent directory to PATH if not already present
    if let Some(program_dir) = std::path::Path::new(program).parent() {
        let program_dir_str = program_dir.to_string_lossy();
        if !current_path.contains(program_dir_str.as_ref()) {
            current_path = format!("{}{}{}", program_dir_str, sep, current_path);
        }
    }

    // GUI apps (launched from Dock/Spotlight/Finder) inherit a minimal PATH
    // that lacks directories like /opt/homebrew/bin or ~/.local/bin.
    // MCP servers and other child processes that rely on tools installed there
    // (e.g. `uv`, `node`, `python`) would fail to start.
    // Prepend common tool directories so child processes can find them.
    // This mirrors the approach used by find_claude_binary() and extends it
    // to all child processes.  Fixes #87 and #90.
    #[cfg(not(target_os = "windows"))]
    if let Some(home) = dirs::home_dir() {
        let extra_dirs = unix_extra_tool_dirs(&home, std::env::var_os("PNPM_HOME"));
        // Also check NVM: if NVM_BIN is set, use it; otherwise scan ~/.nvm
        if let Ok(nvm_bin) = std::env::var("NVM_BIN") {
            let nvm_bin_path = std::path::PathBuf::from(&nvm_bin);
            if nvm_bin_path.exists() && !current_path.contains(&nvm_bin) {
                current_path = format!("{}{}{}", nvm_bin, sep, current_path);
            }
        } else {
            let nvm_dir = home.join(".nvm").join("versions").join("node");
            if nvm_dir.exists() {
                if let Ok(entries) = std::fs::read_dir(&nvm_dir) {
                    let mut candidates: Vec<std::path::PathBuf> = entries
                        .filter_map(|e| e.ok())
                        .map(|e| e.path().join("bin"))
                        .filter(|p| p.exists())
                        .collect();
                    candidates.sort();
                    candidates.reverse(); // prefer latest version
                    if let Some(nvm_bin_path) = candidates.first() {
                        let nvm_bin_str = nvm_bin_path.to_string_lossy();
                        if !current_path.contains(nvm_bin_str.as_ref()) {
                            current_path = format!("{}{}{}", nvm_bin_str, sep, current_path);
                        }
                    }
                }
            }
        }
        for dir in extra_dirs {
            let dir_str = dir.to_string_lossy().to_string();
            if dir.exists() && !current_path.contains(&dir_str) {
                current_path = format!("{}{}{}", dir_str, sep, current_path);
            }
        }
    }

    // Auto-detect project venv and inject VIRTUAL_ENV + PATH
    let venv_dir = std::path::Path::new(cwd).join(".venv");
    if venv_dir.exists() {
        cmd.env("VIRTUAL_ENV", &venv_dir);
        cmd.env("UV_PROJECT_ENVIRONMENT", &venv_dir);
        cmd.env("PYTHONNOUSERSITE", "1");
        cmd.env("PIP_REQUIRE_VIRTUALENV", "true");
        #[cfg(not(target_os = "windows"))]
        let venv_bin = venv_dir.join("bin");
        #[cfg(target_os = "windows")]
        let venv_bin = venv_dir.join("Scripts");
        current_path = format!("{}{}{}", venv_bin.to_string_lossy(), sep, current_path);
    }

    cmd.env("PATH", current_path);

    Ok(cmd)
}

fn clear_anthropic_provider_env(cmd: &mut Command) {
    for key in [
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_MODEL",
        "ANTHROPIC_SMALL_FAST_MODEL",
        "ANTHROPIC_DEFAULT_OPUS_MODEL",
        "ANTHROPIC_DEFAULT_SONNET_MODEL",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL",
        "ANTHROPIC_CUSTOM_HEADERS",
        "ANTHROPIC_BETA",
        "ANTHROPIC_VERSION",
    ] {
        cmd.env_remove(key);
    }
    for (key, _) in std::env::vars() {
        if key.to_ascii_uppercase().starts_with("ANTHROPIC_") {
            cmd.env_remove(key);
        }
    }
}

fn with_prompt_transport(mut args: Vec<String>, prompt: String) -> (Vec<String>, Option<String>) {
    args.push("-p".to_string());
    #[cfg(target_os = "windows")]
    {
        (args, Some(prompt))
    }
    #[cfg(not(target_os = "windows"))]
    {
        args.push(prompt);
        (args, None)
    }
}

// 鈹€鈹€鈹€ Setup / Status Commands 鈹€鈹€鈹€

#[derive(serde::Serialize)]
pub struct ClaudeStatus {
    pub installed: bool,
    pub authenticated: bool,
    pub binary_path: Option<String>,
    pub version: Option<String>,
    pub provider_kind: String,
    pub account_email: Option<String>,
    pub provider_model: Option<String>,
    pub provider_base_url: Option<String>,
    pub claude_provider_configured: bool,
    /// Windows only: true when Git for Windows (git-bash) is not found.
    /// Claude Code requires git-bash to function on Windows.
    pub missing_git: bool,
}

/// Find the path to git-bash on Windows.
/// Returns `Some(path)` if found, `None` otherwise.
/// Used by both `create_command` (to set the env var) and `check_claude_status` (to report status).
#[cfg(target_os = "windows")]
fn find_git_bash() -> Option<String> {
    // 1. User-specified override (only if the path actually exists)
    if let Ok(p) = std::env::var("CLAUDE_CODE_GIT_BASH_PATH") {
        if PathBuf::from(&p).is_file() {
            return Some(p);
        }
    }

    // 2. Common install locations
    let candidates = [
        r"C:\Program Files\Git\bin\bash.exe",
        r"C:\Program Files (x86)\Git\bin\bash.exe",
    ];
    for path in &candidates {
        if PathBuf::from(path).is_file() {
            return Some(path.to_string());
        }
    }

    // 3. git on PATH 鈫?derive bash.exe location
    if let Ok(git_path) = which::which("git") {
        // git.exe is typically at Git/cmd/git.exe 鈫?bash.exe at Git/bin/bash.exe
        if let Some(cmd_dir) = git_path.parent() {
            if let Some(git_root) = cmd_dir.parent() {
                let bash = git_root.join("bin").join("bash.exe");
                if bash.is_file() {
                    return Some(bash.to_string_lossy().to_string());
                }
            }
        }
    }

    // 4. bash directly on PATH
    if let Ok(bash_path) = which::which("bash") {
        return Some(bash_path.to_string_lossy().to_string());
    }

    None
}

#[tauri::command]
pub async fn check_claude_status() -> Result<ClaudeStatus, String> {
    // The probe spawns real subprocesses (binary lookup may consult login
    // shells, then `--version` and `auth status`). Keep that blocking work off
    // the async runtime workers so a slow CLI cannot stall other commands.
    tauri::async_runtime::spawn_blocking(check_claude_status_blocking)
        .await
        .map_err(|e| format!("Claude status task failed: {e}"))?
}

fn check_claude_status_blocking() -> Result<ClaudeStatus, String> {
    let auth_config = read_claude_prism_auth_config()?;
    let claude_provider_configured = stored_claude_credential_from_config(&auth_config).is_some()
        || std::env::var("ANTHROPIC_API_KEY")
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false)
        || std::env::var("ANTHROPIC_AUTH_TOKEN")
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false);
    let openai_credential = stored_openai_compatible_credential_from_config(&auth_config, None);
    let provider_kind = if openai_credential.is_some() {
        PROVIDER_OPENAI_COMPATIBLE
    } else {
        PROVIDER_CLAUDE_CODE
    };
    let provider_model = openai_credential
        .as_ref()
        .map(|credential| credential.model.clone());
    let provider_base_url = openai_credential
        .as_ref()
        .map(|credential| credential.base_url.clone());

    // On Windows, check for Git for Windows first 鈥?Claude Code requires it.
    #[cfg(target_os = "windows")]
    let missing_git = find_git_bash().is_none();
    #[cfg(not(target_os = "windows"))]
    let missing_git = false;

    // Try to find binary
    let binary_path = match find_claude_binary() {
        Ok(path) => path,
        Err(_) => {
            return Ok(ClaudeStatus {
                installed: false,
                authenticated: false,
                binary_path: None,
                version: None,
                provider_kind: provider_kind.to_string(),
                account_email: None,
                provider_model: provider_model.clone(),
                provider_base_url: provider_base_url.clone(),
                claude_provider_configured,
                missing_git,
            });
        }
    };

    // Verify binary actually works by running --version
    let mut version_probe = new_sync_command(&binary_path);
    version_probe.arg("--version");
    let version_output = run_bounded_probe(version_probe);

    let version = match version_output {
        Ok(output) if output.status.success() => {
            Some(String::from_utf8_lossy(&output.stdout).trim().to_string())
        }
        _ => {
            // Binary found but doesn't work 鈥?on Windows this is often because
            // Git for Windows is missing (Claude Code needs git-bash).
            return Ok(ClaudeStatus {
                installed: false,
                authenticated: false,
                binary_path: None,
                version: None,
                provider_kind: provider_kind.to_string(),
                account_email: None,
                provider_model: provider_model.clone(),
                provider_base_url: provider_base_url.clone(),
                claude_provider_configured,
                missing_git,
            });
        }
    };

    if openai_credential.is_some() {
        return Ok(ClaudeStatus {
            installed: true,
            authenticated: true,
            binary_path: Some(binary_path),
            version,
            provider_kind: PROVIDER_OPENAI_COMPATIBLE.to_string(),
            account_email: None,
            provider_model,
            provider_base_url,
            claude_provider_configured,
            missing_git,
        });
    }

    // Check auth status
    let mut auth_probe = new_sync_command(&binary_path);
    auth_probe.args(["auth", "status"]);
    let auth_output = run_bounded_probe(auth_probe);

    let (authenticated, account_email) = match auth_output {
        Ok(output) if output.status.success() => {
            let stdout = String::from_utf8_lossy(&output.stdout).to_string();
            // Parse for email 鈥?claude auth status outputs account info
            let email = stdout.lines().find(|line| line.contains('@')).map(|line| {
                // Extract email-like substring
                line.split_whitespace()
                    .find(|word| word.contains('@'))
                    .unwrap_or(line.trim())
                    .to_string()
            });
            (true, email)
        }
        _ => match claude_credential_label()? {
            Some(label) => (true, Some(label.to_string())),
            None => (false, None),
        },
    };

    Ok(ClaudeStatus {
        installed: true,
        authenticated,
        binary_path: Some(binary_path),
        version,
        provider_kind: PROVIDER_CLAUDE_CODE.to_string(),
        account_email,
        provider_model: None,
        provider_base_url: None,
        claude_provider_configured,
        missing_git,
    })
}

/// Return the list of directories the Claude Code installer needs.
#[cfg(not(target_os = "windows"))]
fn claude_required_dirs(home: &std::path::Path) -> Vec<PathBuf> {
    vec![
        home.join(".local").join("bin"),
        home.join(".local").join("share").join("claude"),
        home.join(".local").join("state").join("claude"),
        home.join(".claude"),
    ]
}

/// Try to create all required directories without elevation.
/// Returns Ok(true) if all succeeded, Ok(false) if any failed.
#[cfg(not(target_os = "windows"))]
fn try_create_dirs(dirs: &[PathBuf]) -> bool {
    dirs.iter().all(|dir| std::fs::create_dir_all(dir).is_ok())
}

/// Verify that all directories exist and are writable.
#[cfg(not(target_os = "windows"))]
fn verify_dirs_writable(dirs: &[PathBuf]) -> Result<(), String> {
    for dir in dirs {
        if !dir.exists() {
            return Err(format!(
                "Directory {} does not exist. \
                 Please run: sudo chown -R $(whoami) ~/.local",
                dir.display()
            ));
        }
        let test_file = dir.join(".prism_write_test");
        match std::fs::write(&test_file, "test") {
            Ok(_) => {
                let _ = std::fs::remove_file(&test_file);
            }
            Err(_) => {
                return Err(format!(
                    "Directory {} exists but is not writable. \
                     Please run: sudo chown -R $(whoami) ~/.local",
                    dir.display()
                ));
            }
        }
    }
    Ok(())
}

/// Single-quote a string for POSIX shell: wraps in `'…'`, spelling each `'`
/// as `'\''` so no embedded character can break out of the quoting.
#[cfg(not(target_os = "windows"))]
fn shell_quote_single(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Usernames acceptable to interpolate unquoted into a root-run script.
#[cfg(not(target_os = "windows"))]
fn is_valid_elevation_user(user: &str) -> bool {
    let mut chars = user.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() || c == '_' => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// Escape arbitrary text for inclusion inside an AppleScript double-quoted
/// literal (`do shell script "…"`), so osascript's own parser passes the
/// payload through to the shell unchanged.
#[cfg(not(target_os = "windows"))]
fn apple_script_quoted(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

/// Build the shell script for elevated directory creation + chown.
///
/// The script runs under `sudo`, so every interpolation must be inert: paths
/// are passed through `shell_quote_single` and `$USER` is validated against a
/// strict allowlist before it may appear bare. An apostrophe in a path or a
/// crafted USER used to be able to run arbitrary commands as root.
#[cfg(not(target_os = "windows"))]
fn build_elevation_script(
    dirs: &[PathBuf],
    user: &str,
    local_dir: &std::path::Path,
) -> Result<String, String> {
    if !is_valid_elevation_user(user) {
        return Err(format!(
            "Refusing elevated setup: invalid user name '{}'.",
            user
        ));
    }
    let dirs_list = dirs
        .iter()
        .map(|d| shell_quote_single(&d.to_string_lossy()))
        .collect::<Vec<_>>()
        .join(" ");
    Ok(format!(
        "mkdir -p {} && chown -R {} {}",
        dirs_list,
        user,
        shell_quote_single(&local_dir.to_string_lossy())
    ))
}

/// Ensure ~/.local/{bin,share/claude,state/claude} and ~/.claude exist and are writable.
/// If creation fails (e.g. ~/.local is owned by root), prompt for admin password via osascript.
#[cfg(not(target_os = "windows"))]
async fn ensure_local_dirs(window: &WebviewWindow) -> Result<(), String> {
    let home = dirs::home_dir().ok_or("Could not determine home directory")?;
    let required_dirs = claude_required_dirs(&home);

    // Try without elevation first
    if try_create_dirs(&required_dirs) {
        return Ok(());
    }

    // Need elevation — use osascript directly for reliability
    let user = std::env::var("USER").unwrap_or_default();
    let local_dir = home.join(".local");
    let script = build_elevation_script(&required_dirs, &user, &local_dir)?;

    let _ = window.emit(
        "install-output",
        "Requesting admin privileges to fix directory permissions...",
    );

    // The osascript prompt blocks until the user answers the password dialog;
    // that wait is unbounded by design but must not pin an async worker.
    let output = tauri::async_runtime::spawn_blocking(move || {
        std::process::Command::new("osascript")
            .args([
                "-e",
                &format!(
                    "do shell script {} with administrator privileges",
                    apple_script_quoted(&script)
                ),
            ])
            .output()
            .map_err(|e| format!("Failed to run osascript: {}", e))
    })
    .await
    .map_err(|e| format!("Elevation task failed: {e}"))??;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "Failed to fix directory permissions. Error: {}. \
             You can fix this manually by running: sudo chown -R $(whoami) ~/.local",
            stderr.trim()
        ));
    }

    // Verify directories are now writable
    verify_dirs_writable(&required_dirs)
}

#[tauri::command]
pub async fn install_claude_cli(window: WebviewWindow) -> Result<bool, String> {
    // Ensure directories that the Claude Code installer expects exist.
    // The installer fails with EACCES if ~/.local is owned by root
    // (e.g. created by pip or another tool).
    #[cfg(not(target_os = "windows"))]
    {
        ensure_local_dirs(&window).await?;
    }

    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut c = tokio::process::Command::new("bash");
        c.args(["-c", "curl -fsSL https://claude.ai/install.sh | bash"]);
        c
    };
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = tokio::process::Command::new("powershell");
        c.creation_flags(CREATE_NO_WINDOW);
        c.args([
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            "irm https://claude.ai/install.ps1 | iex",
        ]);
        c
    };
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());
    cmd.stdin(std::process::Stdio::null());

    // On Linux AppImage, restore original environment so curl/bash work correctly
    #[cfg(target_os = "linux")]
    sanitize_appimage_env(&mut cmd);

    // Inherit essential environment variables, ensuring ~/.local/bin is in PATH
    #[cfg(target_os = "windows")]
    let path_sep = ";";
    #[cfg(not(target_os = "windows"))]
    let path_sep = ":";
    for (key, value) in std::env::vars() {
        if key.eq_ignore_ascii_case("PATH") {
            // Prepend ~/.local/bin so the installer sees it in PATH
            if let Some(home) = dirs::home_dir() {
                let local_bin = home.join(".local").join("bin");
                let local_bin_str = local_bin.to_string_lossy();
                if !value.contains(local_bin_str.as_ref()) {
                    cmd.env("PATH", format!("{}{}{}", local_bin_str, path_sep, value));
                } else {
                    cmd.env("PATH", &value);
                }
            } else {
                cmd.env("PATH", &value);
            }
        } else if is_essential_env_var(&key) {
            cmd.env(&key, &value);
        }
    }
    apply_proxy_env_to_command(&mut cmd, Some(&window));

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to run installer: {}", e))?;

    let stdout = child.stdout.take().ok_or("Failed to capture stdout")?;
    let stderr = child.stderr.take().ok_or("Failed to capture stderr")?;

    let stdout_reader = BufReader::new(stdout);
    let stderr_reader = BufReader::new(stderr);

    // Stream stdout
    let win_stdout = window.clone();
    let stdout_task = tokio::spawn(async move {
        let mut lines = stdout_reader.lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let clean = strip_ansi(&line);
            let _ = win_stdout.emit("install-output", clean.as_ref());
        }
    });

    // Stream stderr
    let win_stderr = window.clone();
    let stderr_task = tokio::spawn(async move {
        let mut lines = stderr_reader.lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let clean = strip_ansi(&line);
            let _ = win_stderr.emit("install-error", clean.as_ref());
        }
    });

    // Wait for exit with a deadline, draining both readers INSIDE the timed
    // future: a killed installer leaves grandchildren holding the pipes, so
    // awaiting the readers after the timeout would block "install-complete"
    // forever. Same structure as login_claude below.
    let child = Arc::new(Mutex::new(child));
    let child_for_timeout = child.clone();
    let success = match tokio::time::timeout(std::time::Duration::from_secs(600), async move {
        let _ = stdout_task.await;
        let _ = stderr_task.await;
        child_for_timeout.lock().await.wait().await
    })
    .await
    {
        Ok(Ok(status)) => status.success(),
        Ok(Err(err)) => {
            let _ = window.emit(
                "install-error",
                format!("Claude Code installer failed to exit cleanly: {}", err),
            );
            false
        }
        Err(_) => {
            let _ = window.emit(
                "install-error",
                "Claude Code installer timed out after 10 minutes.",
            );
            let _ = child.lock().await.kill().await;
            false
        }
    };

    let _ = window.emit("install-complete", success);

    Ok(success)
}

#[tauri::command]
pub async fn login_claude(window: WebviewWindow) -> Result<(), String> {
    let binary_path = tauri::async_runtime::spawn_blocking(find_claude_binary)
        .await
        .map_err(|e| format!("Claude lookup task failed: {e}"))?
        .map_err(|e| format!("Claude CLI not found: {}", e))?;

    // Verify it actually exists (bounded, off the async workers)
    let version_check = {
        let binary_path = binary_path.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let mut probe = new_sync_command(&binary_path);
            probe.arg("--version");
            run_bounded_probe(probe)
        })
        .await
        .map_err(|e| format!("Claude probe task failed: {e}"))?
    };

    if !version_check.as_ref().is_ok_and(|o| o.status.success()) {
        return Err("Claude CLI is not properly installed".to_string());
    }

    #[cfg(target_os = "windows")]
    let mut cmd = {
        let (resolved, prefix) = resolve_cmd_to_node(&binary_path);
        let mut c = tokio::process::Command::new(&resolved);
        c.creation_flags(CREATE_NO_WINDOW);
        if !prefix.is_empty() {
            c.args(&prefix);
        }
        c.args(["auth", "login"]);
        c
    };
    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut c = tokio::process::Command::new(&binary_path);
        c.args(["auth", "login"]);
        c
    };
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());
    cmd.stdin(std::process::Stdio::null());

    // On Linux AppImage, restore original environment so xdg-open works
    #[cfg(target_os = "linux")]
    sanitize_appimage_env(&mut cmd);

    // Inherit essential environment variables
    for (key, value) in std::env::vars() {
        if key.eq_ignore_ascii_case("PATH") || is_essential_env_var(&key) {
            cmd.env(&key, &value);
        }
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to run auth login: {}", e))?;

    let stdout = child.stdout.take().ok_or("Failed to capture stdout")?;
    let stderr = child.stderr.take().ok_or("Failed to capture stderr")?;

    let stdout_reader = BufReader::new(stdout);
    let stderr_reader = BufReader::new(stderr);

    // Stream stdout
    let win_stdout = window.clone();
    let stdout_task = tokio::spawn(async move {
        let mut lines = stdout_reader.lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let clean = strip_ansi(&line);
            let _ = win_stdout.emit("login-output", clean.as_ref());
        }
    });

    // Stream stderr
    let win_stderr = window.clone();
    let stderr_task = tokio::spawn(async move {
        let mut lines = stderr_reader.lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let clean = strip_ansi(&line);
            let _ = win_stderr.emit("login-error", clean.as_ref());
        }
    });

    // Wait for completion with a timeout.
    // If the browser fails to open (e.g. no default browser, AppImage env issues),
    // the CLI can hang indefinitely waiting for auth callback.
    let win_complete = window;
    let child = Arc::new(Mutex::new(child));
    let child_for_timeout = child.clone();
    tokio::spawn(async move {
        let timeout_duration = tokio::time::Duration::from_secs(120);
        let wait_result = tokio::time::timeout(timeout_duration, async {
            let _ = stdout_task.await;
            let _ = stderr_task.await;
            child.lock().await.wait().await
        })
        .await;

        let success = match wait_result {
            Ok(Ok(status)) => status.success(),
            Ok(Err(_)) => false,
            Err(_) => {
                // Timeout 鈥?kill the stuck process
                let _ = child_for_timeout.lock().await.kill().await;
                false
            }
        };

        let _ = win_complete.emit("login-complete", success);
    });

    Ok(())
}

/// Common CLI flags shared across all Claude invocations.
///
/// `cwd` is the project directory; we append a compact, byte-bounded
/// PROJECT CONTEXT block (instruction/master files + project map + installed
/// skills) so the agent acts autonomously. `--append-system-prompt` is
/// single-valued, so the static rules and dynamic block are ONE string.
fn common_claude_args(cwd: &str) -> Vec<String> {
    let mut system_prompt = String::from(concat!(
        "You are an AI assistant integrated into a LaTeX document editor (Prism). ",
        "Follow these rules strictly:\n",
        "1. PLANNING FIRST: Before making changes, use TodoWrite to create a step-by-step plan. ",
        "Break large tasks into small, incremental steps (one section or one logical unit per step).\n",
        "2. INCREMENTAL EDITS: Use the Edit tool to make small, targeted changes, one step at a time. ",
        "NEVER write or rewrite an entire file at once. Always prefer editing existing content over replacing it wholesale.\n",
        "3. STEP BY STEP: After each edit, mark the todo item as completed, then proceed to the next step. ",
        "This lets the user review changes incrementally.\n",
        "4. PRESERVE EXISTING CONTENT: Always read the file first. Keep the existing preamble, packages, ",
        "and structure intact. Only add or modify what is needed for the current step.\n",
        "5. LaTeX BEST PRACTICES: Use proper sectioning (\\chapter, \\section, \\subsection), ",
        "citations (\\cite), cross-references (\\label, \\ref), and BibTeX for bibliographies.\n",
        "6. PROJECT CONTEXT & AUTONOMY: If a \"PROJECT CONTEXT\" section appears below, FIRST read the ",
        "listed instruction / master / profile files (open them with Read) and consult the project map ",
        "before writing; do not ask the user for details that are already in those files. If a DevCouncil ",
        "repo map (`.devcouncil/repo_map.json`) is listed, open it before broad exploration and prefer ",
        "its subsystems/entry points over guessing. If an installed skill in .claude/skills/ matches the ",
        "task, follow it. Then act independently: plan, make small incremental Edits, and keep going ",
        "until the task is complete.\n",
        "7. PYTHON: If a .venv/ exists in the project, it is already activated. ",
        "Use `uv pip install` to add packages and `python` to run scripts."
    ));
    system_prompt.push_str(&crate::project_context::build_project_context_prompt(
        std::path::Path::new(cwd),
    ));
    system_prompt.push_str(&crate::personalization::build_personalization_prompt());
    // `--dangerously-skip-permissions` is intentionally not passed (A-4).
    // Tool use for this shared agent argv is unchanged. The one-shot path
    // disables tools on its own. API key versus Claude CLI login was not chosen.
    vec![
        "--output-format".to_string(),
        "stream-json".to_string(),
        "--verbose".to_string(),
        "--append-system-prompt".to_string(),
        system_prompt,
    ]
}

/// Args for one-shot `claude -p` completion, before prompt transport.
///
/// `--tools ""` disables every built-in tool. Confirmed on Claude Code 2.1.316
/// `--help`: `--tools` "Use \"\" to disable all tools". No other no-tools flag
/// was added. This does not switch the call to the Messages API or `manvi
/// --chat-only`, and it does not add a CLI-login fallback.
fn claude_print_args(system: Option<&str>) -> Vec<String> {
    let mut args = vec![
        "-p".to_string(),
        "--output-format".to_string(),
        "json".to_string(),
        "--tools".to_string(),
        String::new(),
    ];
    if let Some(sys) = system.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--append-system-prompt".to_string());
        args.push(sys.to_string());
    }
    args
}

// 鈹€鈹€鈹€ Tauri Commands 鈹€鈹€鈹€

fn openai_chat_completions_url(base_url: &str) -> String {
    let clean = base_url.trim_end_matches('/');
    if clean.ends_with("/chat/completions") {
        clean.to_string()
    } else if openai_compatible_base_url_has_chat_root(clean) {
        format!("{}/chat/completions", clean)
    } else {
        format!("{}/v1/chat/completions", clean)
    }
}

fn with_bearer_auth(
    request: reqwest::RequestBuilder,
    bearer_token: Option<&str>,
) -> reqwest::RequestBuilder {
    match bearer_token {
        Some(token) => request.bearer_auth(token),
        None => request,
    }
}

async fn with_optional_bearer_auth(
    request: reqwest::RequestBuilder,
    base_url: &str,
    api_key: &str,
) -> Result<reqwest::RequestBuilder, String> {
    let bearer_token = crate::google_auth::resolve_vertex_bearer_token(base_url, api_key).await?;
    Ok(with_bearer_auth(request, bearer_token.as_deref()))
}

fn with_optional_anthropic_key(
    request: reqwest::RequestBuilder,
    api_key: &str,
) -> reqwest::RequestBuilder {
    if api_key.trim().is_empty() {
        request
    } else {
        request.header("x-api-key", api_key).bearer_auth(api_key)
    }
}

fn openai_models_url(base_url: &str) -> String {
    let clean = base_url.trim_end_matches('/');
    if let Some(origin) = deepseek_origin_for_anthropic_base_url(clean) {
        return format!("{}/models", origin);
    }
    if let Some(origin) = qwen_origin_for_anthropic_base_url(clean) {
        return format!("{}/compatible-mode/v1/models", origin);
    }
    if let Some(origin) = moonshot_origin_for_anthropic_base_url(clean) {
        return format!("{}/v1/models", origin);
    }
    if let Some(root) = clean.strip_suffix("/chat/completions") {
        return format!("{}/models", root.trim_end_matches('/'));
    }

    if openai_compatible_base_url_has_chat_root(clean) {
        format!("{}/models", clean)
    } else {
        format!("{}/v1/models", clean)
    }
}

fn openai_compatible_base_url_has_chat_root(base_url: &str) -> bool {
    let lower = base_url.to_ascii_lowercase();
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

    let segments = path.split('/').collect::<Vec<_>>();
    let last = segments.last().copied().unwrap_or_default();
    matches!(last, "v1" | "v2" | "v3" | "v4" | "beta" | "openai")
        || path.ends_with("/openai")
        // Vertex AI OpenAI-compatible root ends with /endpoints/openapi
        || path.ends_with("/endpoints/openapi")
        || path.ends_with("compatible-mode/v1")
}

fn openai_compatible_verification_body(model: &str) -> serde_json::Value {
    json!({
        "model": model,
        "messages": [{
            "role": "user",
            "content": "Reply with exactly: ok",
        }],
        "stream": false,
    })
}

fn anthropic_messages_url(base_url: &str) -> String {
    let clean = base_url.trim_end_matches('/');
    if clean.ends_with("/v1/messages") || clean.ends_with("/messages") {
        clean.to_string()
    } else if clean.ends_with("/v1") {
        format!("{}/messages", clean)
    } else {
        format!("{}/v1/messages", clean)
    }
}

fn anthropic_verification_body(model: &str) -> serde_json::Value {
    json!({
        "model": model,
        "max_tokens": 16,
        "messages": [{
            "role": "user",
            "content": "Reply with exactly: ok",
        }],
        "stream": false,
    })
}

fn anthropic_response_has_message_content(response: &Value) -> bool {
    response
        .get("content")
        .and_then(|value| value.as_array())
        .is_some_and(|content| {
            content.iter().any(|block| {
                block.get("text").and_then(|value| value.as_str()).is_some()
                    || block
                        .get("type")
                        .and_then(|value| value.as_str())
                        .is_some_and(|block_type| matches!(block_type, "tool_use" | "thinking"))
            })
        })
}

fn provider_error_excerpt(body: &str) -> String {
    let compact = body.split_whitespace().collect::<Vec<_>>().join(" ");
    if compact.chars().count() <= 500 {
        return compact;
    }
    let truncated: String = compact.chars().take(500).collect();
    format!("{}...", truncated)
}

fn openai_compatible_verification_error(
    status: reqwest::StatusCode,
    body: &str,
    base_url: &str,
    api_key: &str,
) -> String {
    let detail = provider_error_excerpt(body);
    let body_lower = body.to_lowercase();
    // Gemini and other providers often return HTTP 429 for billing exhaustion,
    // not only transient rate limits.
    let looks_like_billing = body_lower.contains("prepayment")
        || body_lower.contains("credits are depleted")
        || body_lower.contains("credits depleted")
        || body_lower.contains("insufficient credits")
        || body_lower.contains("billing")
        || (body_lower.contains("resource_exhausted")
            && (body_lower.contains("credit")
                || body_lower.contains("prepay")
                || body_lower.contains("billing")));
    let looks_like_html = body_lower.contains("<!doctype html") || body_lower.contains("<html");
    let hint = match status {
        reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN
            if crate::google_auth::is_vertex_openai_compat_base_url(base_url)
                && api_key.trim().starts_with("AIza") =>
        {
            "Vertex needs an OAuth access token, not an API key — use the Gemini (AI Studio) preset for API keys, or log in with gcloud."
        }
        reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN => {
            "Invalid provider API key or missing model access."
        }
        reqwest::StatusCode::NOT_FOUND if looks_like_html => {
            "Provider endpoint was not found (HTML 404). For Vertex AI use .../endpoints/openapi as the Base URL and a model id like google/gemini-2.5-flash — Vertex does not support Fetch Models via /models."
        }
        reqwest::StatusCode::NOT_FOUND => {
            "Provider endpoint or model was not found. Check the Base URL and model name."
        }
        reqwest::StatusCode::BAD_REQUEST | reqwest::StatusCode::UNPROCESSABLE_ENTITY => {
            "Provider rejected the request. Check the Base URL and model name."
        }
        reqwest::StatusCode::TOO_MANY_REQUESTS if looks_like_billing => {
            "Provider billing or prepaid credits are exhausted. Add credits in the provider console, then try again."
        }
        reqwest::StatusCode::TOO_MANY_REQUESTS => {
            "Provider rate limited the verification request. Try again later."
        }
        _ => "Provider verification failed.",
    };
    if detail.is_empty() {
        format!("{} (HTTP {})", hint, status)
    } else {
        format!("{} (HTTP {}: {})", hint, status, detail)
    }
}

async fn verify_openai_compatible_credential(
    credential: &StoredOpenAiCompatibleCredential,
) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|err| format!("Failed to create provider client: {}", err))?;

    if let Some(anthropic_base_url) = native_anthropic_base_url(credential) {
        return verify_native_anthropic_credential(&client, credential, &anthropic_base_url).await;
    }

    let request_body = openai_compatible_verification_body(&credential.model);
    let chat_url = openai_chat_completions_url(&credential.base_url);

    let request = client
        .post(&chat_url)
        .header("Content-Type", "application/json")
        .body(request_body.to_string());
    let response = with_optional_bearer_auth(request, &credential.base_url, &credential.api_key)
        .await?
        .send()
        .await
        .map_err(|err| format!("Provider verification request failed: {}", err))?;

    let status = response.status();
    let response_text = response
        .text()
        .await
        .map_err(|err| format!("Failed to read provider verification response: {}", err))?;

    if !status.is_success() {
        return Err(openai_compatible_verification_error(
            status,
            &response_text,
            &credential.base_url,
            &credential.api_key,
        ));
    }

    let response_json: serde_json::Value = serde_json::from_str(&response_text).map_err(|err| {
        format!(
            "Provider returned invalid JSON during verification: {}",
            err
        )
    })?;
    if response_json.pointer("/choices/0/message").is_none()
        && response_json.pointer("/choices/0/text").is_none()
    {
        return Err(
            "Provider verification succeeded but did not return an OpenAI-compatible chat response."
                .to_string(),
        );
    }

    Ok(())
}

async fn verify_native_anthropic_credential(
    client: &reqwest::Client,
    credential: &StoredOpenAiCompatibleCredential,
    anthropic_base_url: &str,
) -> Result<(), String> {
    let request_body = anthropic_verification_body(&credential.model);
    let request = client
        .post(anthropic_messages_url(anthropic_base_url))
        .header("Content-Type", "application/json")
        .header("anthropic-version", "2023-06-01")
        .body(request_body.to_string());
    let response = with_optional_anthropic_key(request, &credential.api_key)
        .send()
        .await
        .map_err(|err| format!("Provider verification request failed: {}", err))?;

    let status = response.status();
    let response_text = response
        .text()
        .await
        .map_err(|err| format!("Failed to read provider verification response: {}", err))?;

    if !status.is_success() {
        return Err(openai_compatible_verification_error(
            status,
            &response_text,
            anthropic_base_url,
            &credential.api_key,
        ));
    }

    let response_json: serde_json::Value = serde_json::from_str(&response_text).map_err(|err| {
        format!(
            "Provider returned invalid JSON during verification: {}",
            err
        )
    })?;
    if !anthropic_response_has_message_content(&response_json) {
        let detail = provider_error_excerpt(&response_text);
        return Err(
            format!(
                "Provider verification succeeded but did not return an Anthropic-compatible message response. Response: {}",
                detail
            ),
        );
    }

    Ok(())
}

async fn send_openai_compatible_no_tools_text_request(
    client: &reqwest::Client,
    credential: &StoredOpenAiCompatibleCredential,
    messages: &[serde_json::Value],
    temperature: Option<f32>,
    json_format: bool,
) -> Result<(String, String), String> {
    if let Some(anthropic_base_url) = native_anthropic_base_url(credential) {
        return send_native_anthropic_no_tools_text_request(
            client,
            credential,
            messages,
            &anthropic_base_url,
        )
        .await;
    }

    let request_body = {
        let mut body = json!({
            "model": credential.model.clone(),
            "messages": messages,
            "stream": false,
        });
        if let Some(temp) = temperature.filter(|t| (0.0..=2.0).contains(t)) {
            body["temperature"] = json!(temp);
        }
        if json_format {
            body["response_format"] = json!({ "type": "json_object" });
        }
        body
    };

    let mut request = client
        .post(openai_chat_completions_url(&credential.base_url))
        .header("Content-Type", "application/json")
        .body(request_body.to_string());
    if credential
        .base_url
        .to_ascii_lowercase()
        .contains("openrouter.ai")
    {
        request = request
            .header("HTTP-Referer", "https://github.com/bharathvbcr/DevPrism")
            .header("X-Title", "DevPrism");
    }
    let response = with_optional_bearer_auth(request, &credential.base_url, &credential.api_key)
        .await?
        .send()
        .await
        .map_err(|err| format!("Provider request failed: {}", err))?;

    let status = response.status();
    let response_text = response
        .text()
        .await
        .map_err(|err| format!("Failed to read provider response: {}", err))?;
    if !status.is_success() {
        return Err(format!(
            "Provider returned HTTP {}: {}",
            status, response_text
        ));
    }

    let response: serde_json::Value = serde_json::from_str(&response_text)
        .map_err(|err| format!("Provider returned invalid JSON: {}", err))?;
    let message = response.pointer("/choices/0/message");
    let content = message
        .and_then(|message| message.get("content"))
        .and_then(|value| value.as_str())
        .or_else(|| {
            response
                .pointer("/choices/0/text")
                .and_then(|value| value.as_str())
        })
        .unwrap_or_default()
        .to_string();
    let reasoning = message
        .and_then(|message| {
            message
                .get("reasoning_content")
                .or_else(|| message.get("reasoning"))
        })
        .and_then(|value| value.as_str())
        .unwrap_or_default()
        .to_string();

    Ok((content, reasoning))
}

/// One-shot chat completion for inline selection transforms (no tools).
pub async fn complete_openai_compatible_chat(
    credential_id: Option<&str>,
    messages: Vec<serde_json::Value>,
    model_override: Option<&str>,
    temperature: Option<f32>,
) -> Result<String, String> {
    complete_openai_compatible_chat_with_format(
        credential_id,
        messages,
        model_override,
        temperature,
        false,
    )
    .await
}

/// One-shot chat completion with optional JSON response format.
pub async fn complete_openai_compatible_chat_with_format(
    credential_id: Option<&str>,
    messages: Vec<serde_json::Value>,
    model_override: Option<&str>,
    temperature: Option<f32>,
    json_format: bool,
) -> Result<String, String> {
    let mut credential = stored_openai_compatible_credential_by_id(credential_id)?
        .ok_or_else(|| "No provider credential configured.".to_string())?;
    if let Some(model) = model_override.filter(|m| !m.trim().is_empty()) {
        credential.model = model.trim().to_string();
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(120))
        .build()
        .map_err(|err| format!("Failed to create provider client: {}", err))?;
    let (content, reasoning) = send_openai_compatible_no_tools_text_request(
        &client,
        &credential,
        &messages,
        temperature,
        json_format,
    )
    .await?;
    let text = if content.trim().is_empty() {
        reasoning
    } else {
        content
    };
    if text.trim().is_empty() {
        return Err("Provider returned an empty response.".to_string());
    }
    Ok(text)
}

/// Extract the final assistant text from Claude Code `--output-format json` stdout.
pub fn extract_claude_print_result(stdout: &str) -> Result<String, String> {
    let trimmed = stdout.trim();
    if trimmed.is_empty() {
        return Err("Claude Code returned an empty response.".into());
    }
    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
        if let Some(r) = v.get("result").and_then(|x| x.as_str()) {
            let out = r.trim();
            if !out.is_empty() {
                return Ok(out.to_string());
            }
        }
    }
    // NDJSON: prefer the last `type: result` line.
    for line in trimmed.lines().rev() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if let Ok(v) = serde_json::from_str::<Value>(line) {
            if v.get("type").and_then(|t| t.as_str()) == Some("result") {
                if let Some(r) = v.get("result").and_then(|x| x.as_str()) {
                    let out = r.trim();
                    if !out.is_empty() {
                        return Ok(out.to_string());
                    }
                }
            }
        }
    }
    Ok(trimmed.to_string())
}

/// Read a stream to end, refusing output that reaches `limit` bytes.
///
/// An exactly-at-limit read is treated as truncated (conservative): a real
/// response can never be proven complete at the cap.
async fn read_bounded_output<R>(reader: R, limit: u64, buf: &mut Vec<u8>) -> Result<(), String>
where
    R: tokio::io::AsyncRead + Unpin,
{
    use tokio::io::AsyncReadExt;
    let mut capped = reader.take(limit);
    capped
        .read_to_end(buf)
        .await
        .map_err(|e| format!("Failed to read Claude Code output: {e}"))?;
    if buf.len() as u64 >= limit {
        return Err(format!(
            "Claude Code output exceeded the {} MiB capture limit.",
            limit / (1024 * 1024)
        ));
    }
    Ok(())
}

/// One-shot Claude Code CLI print-mode completion (`claude -p --output-format json`).
///
/// Used by `ai_complete` when the selected chat provider is Claude Code.
/// `cancel_flag` / `cancel_notify` mirror the native-agent cancel registry so
/// mid-request Stop kills the child process.
pub async fn complete_claude_print(
    prompt: &str,
    system: Option<&str>,
    cancel_flag: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
    cancel_notify: Option<std::sync::Arc<tokio::sync::Notify>>,
) -> Result<String, String> {
    /// Hard ceiling for Claude Code `-p` (print) completions used by synthesis/assist.
    const PRINT_TIMEOUT_SECS: u64 = 300;
    /// Per-stream stdout capture cap, matching `proc::MAX_CAPTURED_OUTPUT`
    /// (that constant is private to `proc`, so the value is mirrored here).
    const MAX_PRINT_OUTPUT_BYTES: u64 = 64 * 1024 * 1024;

    let user = prompt.trim();
    if user.is_empty() {
        return Err("Prompt is empty.".into());
    }
    if cancel_flag
        .as_ref()
        .is_some_and(|f| f.load(std::sync::atomic::Ordering::Relaxed))
    {
        return Err("cancelled".into());
    }

    let claude_path = find_claude_binary()?;
    let cwd = std::env::temp_dir();
    let cwd_str = cwd.to_string_lossy().to_string();

    let args = claude_print_args(system);
    let (args, stdin_payload) = with_prompt_transport(args, user.to_string());

    let mut cmd = create_command(&claude_path, args, &cwd_str, None)?;
    if stdin_payload.is_some() {
        cmd.stdin(std::process::Stdio::piped());
    }
    cmd.kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn Claude Code: {e}"))?;

    finish_claude_print_child(
        &mut child,
        stdin_payload,
        std::time::Duration::from_secs(PRINT_TIMEOUT_SECS),
        cancel_flag.as_deref(),
        cancel_notify.as_deref(),
        MAX_PRINT_OUTPUT_BYTES,
    )
    .await
}

/// Writes the prompt, reads stdout, and waits, all inside one timeout/cancel
/// select. After stdout is already closed, `wait` stays on that same deadline
/// and cancel. A child that does not exit is killed, then waited, and the
/// timeout or cancelled error is returned. Descendants are signaled first so
/// a shell that only execs a redirection cannot leave `sleep` running. Stdin
/// write and shutdown errors propagate. A child that never reads stdin blocks
/// the write, and the select then times out and kills it.
#[cfg(unix)]
pub(crate) fn direct_child_pids(pid: i32) -> Vec<i32> {
    #[cfg(target_os = "macos")]
    {
        // `proc_listchildpids` writes `pid_t`s. A NULL buffer does not report
        // this parent's child count, so the buffer is a fixed cap.
        let mut buf = vec![0i32; 64];
        let reported = unsafe {
            extern "C" {
                fn proc_listchildpids(ppid: i32, buffer: *mut libc::c_void, buffersize: i32)
                    -> i32;
            }
            proc_listchildpids(
                pid,
                buf.as_mut_ptr().cast(),
                (buf.len() * std::mem::size_of::<i32>()) as i32,
            )
        };
        if reported <= 0 {
            return Vec::new();
        }
        let count = (reported as usize).min(buf.len());
        buf.truncate(count);
        buf.retain(|child| *child > 1);
        buf
    }
    #[cfg(not(target_os = "macos"))]
    {
        let mut children = Vec::new();
        let Ok(entries) = std::fs::read_dir("/proc") else {
            return children;
        };
        for entry in entries.flatten() {
            let Ok(child) = entry.file_name().to_string_lossy().parse::<i32>() else {
                continue;
            };
            if child <= 1 {
                continue;
            }
            let Ok(status) = std::fs::read_to_string(format!("/proc/{child}/status")) else {
                continue;
            };
            let is_child = status.lines().any(|line| {
                line.strip_prefix("PPid:")
                    .is_some_and(|rest| rest.trim() == pid.to_string())
            });
            if is_child {
                children.push(child);
            }
            if children.len() >= 64 {
                break;
            }
        }
        children
    }
}

#[cfg(unix)]
fn kill_spawned_descendants(pid: u32) {
    fn collect(pid: i32, depth: usize, out: &mut Vec<i32>) {
        if depth > 8 || out.len() >= 64 {
            return;
        }
        for child in direct_child_pids(pid) {
            collect(child, depth + 1, out);
            if out.len() >= 64 {
                return;
            }
            out.push(child);
        }
    }
    let mut descendants = Vec::new();
    collect(pid as i32, 0, &mut descendants);
    for child in descendants {
        unsafe {
            libc::kill(child, libc::SIGKILL);
        }
    }
}

/// Discards piped stderr so a full pipe cannot stall `wait` after stdout is done.
/// Drop aborts the task. Dropping the `JoinHandle` alone would detach it.
pub(crate) struct PrintStderrDrain {
    task: tokio::task::JoinHandle<()>,
}

impl Drop for PrintStderrDrain {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub(crate) fn start_print_stderr_drain(
    stderr: Option<tokio::process::ChildStderr>,
) -> Option<PrintStderrDrain> {
    let stderr = stderr?;
    let task = tokio::spawn(async move {
        use tokio::io::AsyncReadExt;
        let mut reader = tokio::io::BufReader::new(stderr);
        let mut chunk = [0u8; 8192];
        loop {
            match reader.read(&mut chunk).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
        }
    });
    Some(PrintStderrDrain { task })
}

pub(crate) async fn stop_print_child(child: &mut tokio::process::Child) {
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        kill_spawned_descendants(pid);
    }
    let _ = child.kill().await;
    let _ = child.wait().await;
}
async fn finish_claude_print_child(
    child: &mut tokio::process::Child,
    stdin_payload: Option<String>,
    timeout: std::time::Duration,
    cancel_flag: Option<&std::sync::atomic::AtomicBool>,
    cancel_notify: Option<&tokio::sync::Notify>,
    max_output: u64,
) -> Result<String, String> {
    use tokio::io::AsyncWriteExt;

    let mut stdin = child.stdin.take();
    let _stderr_drain = start_print_stderr_drain(child.stderr.take());
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Claude Code stdout missing".to_string())?;
    let reader = BufReader::new(stdout);

    let write_and_read = async move {
        let mut buf = Vec::new();
        if let Some(payload) = stdin_payload {
            let mut stdin = stdin
                .take()
                .ok_or_else(|| "Claude Code stdin missing".to_string())?;
            stdin
                .write_all(payload.as_bytes())
                .await
                .map_err(|e| format!("Failed to write Claude Code prompt: {e}"))?;
            stdin
                .shutdown()
                .await
                .map_err(|e| format!("Failed to close Claude Code prompt stream: {e}"))?;
        }
        read_bounded_output(reader, max_output, &mut buf).await?;
        Ok::<Vec<u8>, String>(buf)
    };

    let deadline = tokio::time::sleep(timeout);
    tokio::pin!(deadline);
    tokio::pin!(write_and_read);
    let cancelled = async {
        match cancel_notify {
            Some(notify) => notify.notified().await,
            None => std::future::pending::<()>().await,
        }
    };
    tokio::pin!(cancelled);

    let outcome = tokio::select! {
        _ = &mut cancelled => {
            stop_print_child(child).await;
            Err("cancelled".to_string())
        }
        _ = &mut deadline => {
            stop_print_child(child).await;
            Err(format!(
                "[E_CLI_TIMEOUT] Claude Code print mode timed out after {}s.",
                timeout.as_secs()
            ))
        }
        read = &mut write_and_read => {
            let buf = match read {
                Ok(buf) => buf,
                Err(err) => {
                    stop_print_child(child).await;
                    return Err(err);
                }
            };
            tokio::select! {
                _ = &mut cancelled => {
                    stop_print_child(child).await;
                    Err("cancelled".to_string())
                }
                _ = &mut deadline => {
                    stop_print_child(child).await;
                    Err(format!(
                        "[E_CLI_TIMEOUT] Claude Code print mode timed out after {}s.",
                        timeout.as_secs()
                    ))
                }
                status = child.wait() => {
                    let status = status
                        .map_err(|e| format!("Claude Code wait failed: {e}"))?;
                    if !status.success() {
                        let preview = String::from_utf8_lossy(&buf);
                        return Err(format!(
                            "Claude Code exited with status {status}. Output: {}",
                            preview.chars().take(400).collect::<String>()
                        ));
                    }
                    extract_claude_print_result(&String::from_utf8_lossy(&buf))
                }
            }
        }
    };

    if cancel_flag.is_some_and(|f| f.load(std::sync::atomic::Ordering::Relaxed)) {
        return Err("cancelled".into());
    }
    outcome
}

async fn send_native_anthropic_no_tools_text_request(
    client: &reqwest::Client,
    credential: &StoredOpenAiCompatibleCredential,
    messages: &[serde_json::Value],
    anthropic_base_url: &str,
) -> Result<(String, String), String> {
    let request_body = json!({
        "model": credential.model.clone(),
        "max_tokens": 128,
        "messages": messages,
        "stream": false,
    });

    let request = client
        .post(anthropic_messages_url(anthropic_base_url))
        .header("Content-Type", "application/json")
        .header("anthropic-version", "2023-06-01")
        .body(request_body.to_string());
    let response = with_optional_anthropic_key(request, &credential.api_key)
        .send()
        .await
        .map_err(|err| format!("Provider request failed: {}", err))?;

    let status = response.status();
    let response_text = response
        .text()
        .await
        .map_err(|err| format!("Failed to read provider response: {}", err))?;
    if !status.is_success() {
        return Err(format!(
            "Provider returned HTTP {}: {}",
            status, response_text
        ));
    }

    let response: serde_json::Value = serde_json::from_str(&response_text)
        .map_err(|err| format!("Provider returned invalid JSON: {}", err))?;
    let content = response
        .get("content")
        .and_then(|value| value.as_array())
        .map(|blocks| {
            blocks
                .iter()
                .filter_map(|block| block.get("text").and_then(|value| value.as_str()))
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default();
    let reasoning = response
        .get("content")
        .and_then(|value| value.as_array())
        .map(|blocks| {
            blocks
                .iter()
                .filter_map(|block| block.get("thinking").and_then(|value| value.as_str()))
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default();

    Ok((content, reasoning))
}

async fn execute_openai_compatible_via_claude_proxy(
    window: WebviewWindow,
    project_path: String,
    prompt: String,
    tab_id: String,
    args_prefix: Vec<String>,
    effort_level: Option<String>,
    credential: StoredOpenAiCompatibleCredential,
) -> Result<(), String> {
    let model_transformers = credential
        .model_transformers
        .get(&credential.model)
        .cloned()
        .unwrap_or_default();
    // Per-session secret so only THIS spawned CLI can use the loopback proxy.
    let proxy_auth_token = uuid::Uuid::new_v4().to_string();
    let proxy_url = start_openai_anthropic_proxy(OpenAiProxyCredential {
        api_key: credential.api_key.clone(),
        base_url: credential.base_url.clone(),
        model: credential.model.clone(),
        transformers: credential.transformers.clone(),
        model_transformers,
        auth_token: proxy_auth_token.clone(),
    })
    .await?;
    let claude_path = find_claude_binary()?;

    let (mut args, stdin_payload) = with_prompt_transport(args_prefix, prompt);
    args.push("--model".to_string());
    args.push("sonnet".to_string());
    args.extend(common_claude_args(&project_path));

    let mut cmd = create_command(&claude_path, args, &project_path, effort_level.as_deref())?;
    clear_anthropic_provider_env(&mut cmd);
    // The CLI presents this as `x-api-key`; the proxy checks it before forwarding
    // with the real provider key (which never leaves the proxy).
    cmd.env("ANTHROPIC_API_KEY", &proxy_auth_token);
    cmd.env("ANTHROPIC_BASE_URL", proxy_url);
    cmd.env_remove("CLAUDE_MODEL");

    spawn_claude_process(
        window,
        cmd,
        tab_id,
        stdin_payload,
        Some(SpawnProviderMetadata {
            provider: PROVIDER_OPENAI_COMPATIBLE,
            provider_credential_id: credential.id,
            model: credential.model,
        }),
    )
    .await
}

async fn execute_openai_compatible_provider(
    window: WebviewWindow,
    project_path: String,
    prompt: String,
    tab_id: String,
    args_prefix: Vec<String>,
    effort_level: Option<String>,
    credential: StoredOpenAiCompatibleCredential,
) -> Result<(), String> {
    ensure_secure_known_provider_base_url(&credential.base_url)?;

    if uses_native_anthropic_route(&credential) {
        return execute_openai_compatible_via_native_anthropic(
            window,
            project_path,
            prompt,
            tab_id,
            args_prefix,
            effort_level,
            credential,
        )
        .await;
    }

    execute_openai_compatible_via_claude_proxy(
        window,
        project_path,
        prompt,
        tab_id,
        args_prefix,
        effort_level,
        credential,
    )
    .await
}

async fn execute_openai_compatible_via_native_anthropic(
    window: WebviewWindow,
    project_path: String,
    prompt: String,
    tab_id: String,
    args_prefix: Vec<String>,
    effort_level: Option<String>,
    credential: StoredOpenAiCompatibleCredential,
) -> Result<(), String> {
    let anthropic_base_url = native_anthropic_base_url(&credential)
        .ok_or_else(|| "Provider does not expose a native Anthropic endpoint".to_string())?;
    let claude_path = find_claude_binary()?;

    let (mut args, stdin_payload) = with_prompt_transport(args_prefix, prompt);
    args.extend(common_claude_args(&project_path));

    let mut cmd = create_command(&claude_path, args, &project_path, effort_level.as_deref())?;
    apply_native_anthropic_provider_env(&mut cmd, &credential, &anthropic_base_url);

    spawn_claude_process(
        window,
        cmd,
        tab_id,
        stdin_payload,
        Some(SpawnProviderMetadata {
            provider: PROVIDER_OPENAI_COMPATIBLE,
            provider_credential_id: credential.id,
            model: credential.model,
        }),
    )
    .await
}

fn apply_native_anthropic_provider_env(
    cmd: &mut Command,
    credential: &StoredOpenAiCompatibleCredential,
    anthropic_base_url: &str,
) {
    clear_anthropic_provider_env(cmd);
    cmd.env("ANTHROPIC_BASE_URL", anthropic_base_url);
    cmd.env("ANTHROPIC_AUTH_TOKEN", credential.api_key.as_str());
    cmd.env("ANTHROPIC_MODEL", credential.model.as_str());
    cmd.env("ANTHROPIC_SMALL_FAST_MODEL", credential.model.as_str());
    cmd.env("ANTHROPIC_DEFAULT_OPUS_MODEL", credential.model.as_str());
    cmd.env("ANTHROPIC_DEFAULT_SONNET_MODEL", credential.model.as_str());
    cmd.env("ANTHROPIC_DEFAULT_HAIKU_MODEL", credential.model.as_str());
    cmd.env("CLAUDE_CODE_SUBAGENT_MODEL", credential.model.as_str());
    if native_anthropic_provider_kind(anthropic_base_url) == Some("moonshot") {
        cmd.env("ENABLE_TOOL_SEARCH", "false");
        cmd.env("CLAUDE_CODE_AUTO_COMPACT_WINDOW", "262144");
    }
    cmd.env_remove("CLAUDE_MODEL");
}

/// True when this credential talks Anthropic Messages API (DeepSeek / Qwen /
/// Moonshot Anthropic roots) rather than OpenAI `/chat/completions`.
pub(crate) fn uses_native_anthropic_route(credential: &StoredOpenAiCompatibleCredential) -> bool {
    native_anthropic_base_url(credential).is_some()
}

fn native_anthropic_base_url(credential: &StoredOpenAiCompatibleCredential) -> Option<String> {
    let origin = http_origin(&credential.base_url)?;
    let lower_origin = origin.to_ascii_lowercase();
    if lower_origin == "https://api.deepseek.com" {
        let lower = credential.base_url.to_ascii_lowercase();
        if let Some(index) = lower.find("/anthropic") {
            return Some(format!("{}{}", &credential.base_url[..index], "/anthropic"));
        }

        return Some(format!("{}/anthropic", origin));
    }

    if is_qwen_anthropic_origin(&lower_origin) {
        let lower = credential.base_url.to_ascii_lowercase();
        if let Some(index) = lower.find("/apps/anthropic") {
            return Some(format!(
                "{}{}",
                &credential.base_url[..index],
                "/apps/anthropic"
            ));
        }

        return Some(format!("{}/apps/anthropic", origin));
    }

    if is_moonshot_anthropic_origin(&lower_origin) {
        return Some(format!("{}/anthropic", MOONSHOT_OFFICIAL_ORIGIN));
    }

    None
}

fn native_anthropic_provider_kind(base_url: &str) -> Option<&'static str> {
    let origin = http_origin(base_url)?.to_ascii_lowercase();
    if origin == "https://api.deepseek.com" {
        return Some("deepseek");
    }
    if is_qwen_anthropic_origin(&origin) {
        return Some("qwen");
    }
    if is_moonshot_anthropic_origin(&origin) {
        return Some("moonshot");
    }
    None
}

fn deepseek_origin_for_anthropic_base_url(base_url: &str) -> Option<String> {
    let lower = base_url.to_ascii_lowercase();
    let origin = http_origin(base_url)?;
    if !origin.eq_ignore_ascii_case("https://api.deepseek.com") || !lower.contains("/anthropic") {
        return None;
    }
    Some(origin)
}

fn qwen_origin_for_anthropic_base_url(base_url: &str) -> Option<String> {
    let lower = base_url.to_ascii_lowercase();
    let origin = http_origin(base_url)?;
    if !is_qwen_anthropic_origin(&origin.to_ascii_lowercase()) {
        return None;
    }
    if lower.contains("/apps/anthropic") || lower.contains("/compatible-mode/") {
        return Some(origin);
    }
    None
}

fn moonshot_origin_for_anthropic_base_url(base_url: &str) -> Option<String> {
    let lower = base_url.to_ascii_lowercase();
    let origin = http_origin(base_url)?;
    if !is_moonshot_anthropic_origin(&origin.to_ascii_lowercase()) {
        return None;
    }
    if lower.contains("/anthropic") || lower.ends_with("/v1") {
        return Some(MOONSHOT_OFFICIAL_ORIGIN.to_string());
    }
    None
}

fn is_qwen_anthropic_origin(lower_origin: &str) -> bool {
    matches!(
        lower_origin,
        "https://dashscope.aliyuncs.com" | "https://dashscope-intl.aliyuncs.com"
    )
}

fn is_moonshot_anthropic_origin(lower_origin: &str) -> bool {
    matches!(
        lower_origin,
        "https://api.moonshot.cn" | "https://api.moonshot.ai"
    )
}

fn http_origin(value: &str) -> Option<String> {
    let value = value.trim().trim_end_matches('/');
    let scheme_end = value.find("://")?;
    let after_scheme = &value[scheme_end + 3..];
    let host_end = after_scheme.find('/').unwrap_or(after_scheme.len());
    if host_end == 0 {
        return None;
    }
    Some(value[..scheme_end + 3 + host_end].to_string())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn execute_claude_code(
    window: WebviewWindow,
    project_path: String,
    prompt: String,
    tab_id: String,
    model: Option<String>,
    effort_level: Option<String>,
    provider_credential_id: Option<String>,
    provider_model_override: Option<String>,
) -> Result<(), String> {
    // Semantic-layer cache/routing runs in the frontend (`sendPrompt`) before this
    // command is invoked. The Claude Code CLI process has no further hook point.
    if let Some(mut credential) =
        stored_openai_compatible_credential_by_id(provider_credential_id.as_deref())?
    {
        if let Some(model) = normalize_provider_model_override(provider_model_override.as_deref())?
        {
            credential.model = model;
        }
        return execute_openai_compatible_provider(
            window,
            project_path,
            prompt,
            tab_id,
            Vec::new(),
            effort_level,
            credential,
        )
        .await;
    }

    let claude_path = find_claude_binary()?;

    let (mut args, stdin_payload) = with_prompt_transport(Vec::new(), prompt);
    if let Some(m) = model {
        args.push("--model".to_string());
        args.push(m);
    }
    args.extend(common_claude_args(&project_path));

    let cmd = create_command(&claude_path, args, &project_path, effort_level.as_deref())?;
    spawn_claude_process(window, cmd, tab_id, stdin_payload, None).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn continue_claude_code(
    window: WebviewWindow,
    project_path: String,
    prompt: String,
    tab_id: String,
    model: Option<String>,
    effort_level: Option<String>,
    provider_credential_id: Option<String>,
    provider_model_override: Option<String>,
) -> Result<(), String> {
    if let Some(mut credential) =
        stored_openai_compatible_credential_by_id(provider_credential_id.as_deref())?
    {
        if let Some(model) = normalize_provider_model_override(provider_model_override.as_deref())?
        {
            credential.model = model;
        }
        return execute_openai_compatible_provider(
            window,
            project_path,
            prompt,
            tab_id,
            vec!["-c".to_string()],
            effort_level,
            credential,
        )
        .await;
    }

    let claude_path = find_claude_binary()?;

    let (mut args, stdin_payload) = with_prompt_transport(vec!["-c".to_string()], prompt);
    if let Some(m) = model {
        args.push("--model".to_string());
        args.push(m);
    }
    args.extend(common_claude_args(&project_path));

    let cmd = create_command(&claude_path, args, &project_path, effort_level.as_deref())?;
    spawn_claude_process(window, cmd, tab_id, stdin_payload, None).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn resume_claude_code(
    window: WebviewWindow,
    project_path: String,
    session_id: String,
    prompt: String,
    tab_id: String,
    model: Option<String>,
    effort_level: Option<String>,
    provider_credential_id: Option<String>,
    provider_model_override: Option<String>,
) -> Result<(), String> {
    if let Some(mut credential) =
        stored_openai_compatible_credential_by_id(provider_credential_id.as_deref())?
    {
        if let Some(model) = normalize_provider_model_override(provider_model_override.as_deref())?
        {
            credential.model = model;
        }
        return execute_openai_compatible_provider(
            window,
            project_path,
            prompt,
            tab_id,
            vec!["--resume".to_string(), session_id],
            effort_level,
            credential,
        )
        .await;
    }

    let claude_path = find_claude_binary()?;

    let (mut args, stdin_payload) =
        with_prompt_transport(vec!["--resume".to_string(), session_id], prompt);
    if let Some(m) = model {
        args.push("--model".to_string());
        args.push(m);
    }
    args.extend(common_claude_args(&project_path));

    let cmd = create_command(&claude_path, args, &project_path, effort_level.as_deref())?;
    spawn_claude_process(window, cmd, tab_id, stdin_payload, None).await
}

#[tauri::command]
pub async fn cancel_claude_execution(window: WebviewWindow, tab_id: String) -> Result<(), String> {
    stop_claude_process(window, tab_id, ClaudeStopMode::Terminate)
        .await
        .map(|_| ())
}

#[tauri::command]
pub async fn interrupt_claude_execution(
    window: WebviewWindow,
    tab_id: String,
) -> Result<bool, String> {
    stop_claude_process(window, tab_id, ClaudeStopMode::Interrupt).await
}

// 鈹€鈹€鈹€ Session Listing 鈹€鈹€鈹€

#[derive(serde::Serialize)]
pub struct ClaudeSessionInfo {
    pub session_id: String,
    pub title: String,
    pub last_modified: i64,
}

#[derive(serde::Deserialize, serde::Serialize)]
struct SessionTitleCache {
    title: String,
    source_modified: i64,
    generated_at: i64,
}

struct SessionCandidate {
    session_id: String,
    fallback_title: String,
    title: Option<String>,
    last_modified: i64,
}

/// Resolve the Claude Code sessions directory for a given project path.
/// Claude Code encodes paths by replacing all non-alphanumeric characters with '-'.
/// e.g. "/Users/dev/my_project" 鈫?"-Users-dev-my-project"
fn get_sessions_dir(project_path: &str) -> Result<PathBuf, String> {
    let home = dirs::home_dir().ok_or("Could not determine home directory")?;

    let encoded: String = project_path
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();

    eprintln!(
        "[session] project_path={} encoded={}",
        project_path, encoded
    );

    Ok(home.join(".claude").join("projects").join(&encoded))
}

fn unique_session_migration_target(target: &Path) -> PathBuf {
    if !target.exists() {
        return target.to_path_buf();
    }

    let parent = target.parent().unwrap_or_else(|| Path::new(""));
    let stem = target
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("session");
    let extension = target.extension().and_then(|value| value.to_str());

    for index in 1..1000 {
        let file_name = match extension {
            Some(ext) => format!("{}-migrated-{}.{}", stem, index, ext),
            None => format!("{}-migrated-{}", stem, index),
        };
        let candidate = parent.join(file_name);
        if !candidate.exists() {
            return candidate;
        }
    }

    parent.join(format!(
        "{}-migrated-{}",
        stem,
        chrono::Utc::now().timestamp()
    ))
}

fn move_session_entry(source: &Path, target: &Path) -> Result<(), String> {
    let target = unique_session_migration_target(target);
    match std::fs::rename(source, &target) {
        Ok(()) => Ok(()),
        Err(rename_err) => {
            if source.is_dir() {
                return Err(format!(
                    "Failed to move session directory {:?} to {:?}: {}",
                    source, target, rename_err
                ));
            }
            std::fs::copy(source, &target).map_err(|copy_err| {
                format!(
                    "Failed to copy session file {:?} to {:?}: {}",
                    source, target, copy_err
                )
            })?;
            std::fs::remove_file(source).map_err(|remove_err| {
                format!(
                    "Copied session file to {:?}, but failed to remove old file {:?}: {}",
                    target, source, remove_err
                )
            })?;
            Ok(())
        }
    }
}

#[tauri::command]
pub async fn migrate_project_sessions(
    old_project_path: String,
    new_project_path: String,
) -> Result<(), String> {
    let old_sessions_dir = get_sessions_dir(&old_project_path)?;
    let new_sessions_dir = get_sessions_dir(&new_project_path)?;

    if old_sessions_dir == new_sessions_dir || !old_sessions_dir.exists() {
        return Ok(());
    }

    if let Some(parent) = new_sessions_dir.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create Claude projects directory: {}", e))?;
    }

    if !new_sessions_dir.exists() {
        match std::fs::rename(&old_sessions_dir, &new_sessions_dir) {
            Ok(()) => return Ok(()),
            Err(err) => {
                eprintln!(
                    "[session] failed to rename sessions dir {:?} -> {:?}: {}. Falling back to merge.",
                    old_sessions_dir, new_sessions_dir, err
                );
            }
        }
    }

    std::fs::create_dir_all(&new_sessions_dir)
        .map_err(|e| format!("Failed to create migrated sessions directory: {}", e))?;

    let entries = std::fs::read_dir(&old_sessions_dir)
        .map_err(|e| format!("Failed to read old sessions directory: {}", e))?;
    for entry in entries.flatten() {
        let source = entry.path();
        let target = new_sessions_dir.join(entry.file_name());
        move_session_entry(&source, &target)?;
    }

    let _ = std::fs::remove_dir(&old_sessions_dir);
    Ok(())
}

fn truncate_session_title(text: &str, max_chars: usize) -> String {
    if text.chars().count() > max_chars {
        let truncated: String = text.chars().take(max_chars.saturating_sub(3)).collect();
        format!("{}...", truncated)
    } else {
        text.to_string()
    }
}

fn truncate_long_text(text: String, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text;
    }
    let mut truncated: String = text.chars().take(max_chars).collect();
    truncated.push_str("\n...[truncated]");
    truncated
}

fn session_title_cache_path(session_path: &Path) -> PathBuf {
    session_path.with_extension("title.json")
}

fn sanitize_model_session_title(title: &str) -> Option<String> {
    let title = title
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())?
        .trim_matches(|c| matches!(c, '"' | '\'' | '`'))
        .trim();
    let title = title
        .strip_prefix("Title:")
        .or_else(|| title.strip_prefix("title:"))
        .or_else(|| title.strip_prefix("鏍囬:"))
        .unwrap_or(title)
        .trim();
    let title = normalize_title_whitespace(title);
    let lower = title.to_lowercase();
    if title.is_empty()
        || lower == "new chat"
        || lower == "untitled"
        || lower == "untitled session"
        || lower == "conversation summary"
        || lower == "chat summary"
    {
        return None;
    }

    Some(truncate_session_title(&title, 72))
}

fn read_session_title_cache(session_path: &Path) -> Option<String> {
    let cache_path = session_title_cache_path(session_path);
    let content = std::fs::read_to_string(cache_path).ok()?;
    let cache = serde_json::from_str::<SessionTitleCache>(&content).ok()?;
    sanitize_model_session_title(&cache.title)
}

fn write_session_title_cache(
    session_path: &Path,
    source_modified: i64,
    title: &str,
) -> Result<(), String> {
    let cache_path = session_title_cache_path(session_path);
    let Some(title) = sanitize_model_session_title(title) else {
        return Ok(());
    };
    let cache = SessionTitleCache {
        title,
        source_modified,
        generated_at: chrono::Utc::now().timestamp(),
    };
    let content = serde_json::to_string_pretty(&cache)
        .map_err(|e| format!("Failed to serialize session title cache: {}", e))?;
    std::fs::write(cache_path, content)
        .map_err(|e| format!("Failed to write session title cache: {}", e))
}

fn normalize_title_whitespace(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn is_noise_title_line(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return true;
    }

    let lower = trimmed.to_lowercase();
    lower.starts_with("template:")
        || lower.starts_with("file:")
        || lower.starts_with("reference files")
        || lower == "what i want to create"
        || lower.starts_with("(extracted text")
        || lower.starts_with("attachments/")
        || lower.starts_with("the file currently contains")
        || (lower.starts_with("new ") && lower.contains(" project"))
}

fn extract_marked_request_body(text: &str) -> Option<String> {
    let lines: Vec<&str> = text.lines().collect();
    let marker_index = lines
        .iter()
        .position(|line| line.trim().eq_ignore_ascii_case("what i want to create"))?;

    let mut selected = Vec::new();
    for line in lines.iter().skip(marker_index + 1) {
        let trimmed = line.trim();
        if trimmed.eq_ignore_ascii_case("reference files") {
            break;
        }
        if is_noise_title_line(trimmed) {
            continue;
        }
        selected.push(trimmed);
        if selected.join(" ").chars().count() >= 120 {
            break;
        }
    }

    let body = normalize_title_whitespace(&selected.join(" "));
    if body.is_empty() {
        None
    } else {
        Some(body)
    }
}

fn first_meaningful_title_line(text: &str) -> Option<String> {
    text.lines()
        .map(str::trim)
        .find(|line| !is_noise_title_line(line))
        .map(normalize_title_whitespace)
        .filter(|line| !line.is_empty())
}

fn summarize_session_title(text: &str) -> Option<String> {
    let source = extract_marked_request_body(text).or_else(|| first_meaningful_title_line(text))?;
    let normalized = normalize_title_whitespace(&source);
    let lower = normalized.to_lowercase();

    let research_prefix = [
        "a research paper for ",
        "research paper for ",
        "a research paper on ",
        "research paper on ",
        "a research paper about ",
        "research paper about ",
    ]
    .into_iter()
    .find(|prefix| lower.starts_with(prefix));

    let summary = if let Some(prefix) = research_prefix {
        let topic = normalized[prefix.len()..].trim();
        if topic.is_empty() {
            "Research Paper".to_string()
        } else {
            format!("Research Paper: {}", truncate_session_title(topic, 56))
        }
    } else {
        truncate_session_title(&normalized, 80)
    };

    Some(summary)
}

/// Clean raw user message text into a summarized display title.
fn clean_user_message_title(text: &str) -> Option<String> {
    // Skip IDE context tags
    if text.starts_with("<ide_") || text.starts_with("<system-reminder>") {
        return None;
    }
    // Skip command tags
    if text.starts_with("<command-name>") || text.starts_with("<local-command-stdout>") {
        return None;
    }

    // Strip context prefix like "[Currently open file: ...]\n\n"
    let clean = if let Some(idx) = text.rfind("]\n\n") {
        &text[idx + 3..]
    } else {
        text
    };

    // Skip if still an IDE tag after stripping context
    if clean.starts_with("<ide_") {
        return None;
    }

    let clean = clean.trim();
    if clean.is_empty() {
        return None;
    }

    summarize_session_title(clean)
}

/// Extract the first valid user message from a JSONL session file.
/// Handles both string content (stored JSONL) and array content (streaming format).
fn extract_first_user_message(path: &PathBuf) -> (Option<String>, Option<String>) {
    let file = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(_) => return (None, None),
    };
    let reader = std::io::BufReader::new(file);
    use std::io::BufRead;

    for line in reader.lines() {
        let line = match line {
            Ok(l) => l,
            Err(_) => continue,
        };
        let msg = match serde_json::from_str::<serde_json::Value>(&line) {
            Ok(m) => m,
            Err(_) => continue,
        };

        if msg.get("type").and_then(|v| v.as_str()) != Some("user") {
            continue;
        }

        let content_val = msg.get("message").and_then(|m| m.get("content"));
        let content_val = match content_val {
            Some(v) => v,
            None => continue,
        };
        let timestamp = msg
            .get("timestamp")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());

        // Case 1: content is a plain string (Claude Code stored JSONL format)
        if let Some(text) = content_val.as_str() {
            if let Some(title) = clean_user_message_title(text) {
                return (Some(title), timestamp);
            }
            continue;
        }

        // Case 2: content is an array of blocks (streaming format)
        if let Some(blocks) = content_val.as_array() {
            for block in blocks {
                if block["type"] == "text" {
                    if let Some(text) = block["text"].as_str() {
                        if let Some(title) = clean_user_message_title(text) {
                            return (Some(title), timestamp);
                        }
                    }
                }
            }
        }
    }
    (None, None)
}

fn title_text_from_message_content(content: &serde_json::Value) -> Option<String> {
    if let Some(text) = content.as_str() {
        return Some(text.to_string());
    }

    let blocks = content.as_array()?;
    let mut parts = Vec::new();
    for block in blocks {
        if block.get("type").and_then(|v| v.as_str()) != Some("text") {
            continue;
        }
        if let Some(text) = block.get("text").and_then(|v| v.as_str()) {
            parts.push(text.trim());
        }
    }

    let text = normalize_title_whitespace(&parts.join("\n"));
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

fn session_excerpt_for_model_title(path: &Path) -> Option<String> {
    let file = std::fs::File::open(path).ok()?;
    let reader = std::io::BufReader::new(file);
    use std::io::BufRead;

    let mut lines = Vec::new();
    let mut total_chars = 0usize;
    for line in reader.lines().map_while(Result::ok) {
        let Ok(entry) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        let Some(kind) = entry.get("type").and_then(|v| v.as_str()) else {
            continue;
        };
        if kind != "user" && kind != "assistant" {
            continue;
        }
        let Some(content) = entry
            .get("message")
            .and_then(|m| m.get("content"))
            .or_else(|| entry.get("content"))
        else {
            continue;
        };
        let Some(mut text) = title_text_from_message_content(content) else {
            continue;
        };
        text = text.trim().to_string();
        if text.is_empty()
            || text.starts_with("<ide_")
            || text.starts_with("<system-reminder>")
            || text.starts_with("<command-name>")
            || text.starts_with("<local-command-stdout>")
        {
            continue;
        }

        let speaker = if kind == "user" { "User" } else { "Assistant" };
        let text = truncate_long_text(text, 1400);
        let entry = format!("{}: {}", speaker, text);
        total_chars += entry.chars().count();
        lines.push(entry);
        if lines.len() >= 8 || total_chars >= 6000 {
            break;
        }
    }

    let excerpt = lines.join("\n\n");
    if excerpt.trim().is_empty() {
        None
    } else {
        Some(excerpt)
    }
}

fn session_title_credential_from_config(
    config: &DevPrismAuthConfig,
) -> Option<StoredOpenAiCompatibleCredential> {
    let credentials = normalized_openai_compatible_credentials(config);
    if let Some(active_id) = config.active_openai_credential_id.as_deref() {
        if let Some(credential) = credentials
            .iter()
            .find(|credential| credential.id == active_id)
            .cloned()
        {
            return Some(credential);
        }
    }

    credentials.into_iter().next()
}

async fn generate_model_session_title(
    client: &reqwest::Client,
    credential: &StoredOpenAiCompatibleCredential,
    excerpt: &str,
) -> Result<Option<String>, String> {
    let messages = vec![
        json!({
            "role": "system",
            "content": "You generate concise chat history titles. Return only the title text, with no quotes, no markdown, and no explanation.",
        }),
        json!({
            "role": "user",
            "content": format!(
                "Summarize this chat as a short history title. Use the user's language when obvious. Prefer a task/topic summary over copying the first sentence. Keep it under 8 English words or 16 Chinese characters. Avoid generic titles like New Chat or Research Paper.\n\nConversation excerpt:\n{}",
                excerpt
            ),
        }),
    ];

    let (content, reasoning) =
        send_openai_compatible_no_tools_text_request(client, credential, &messages, None, false)
            .await?;
    let title = if content.trim().is_empty() {
        reasoning.trim()
    } else {
        content.trim()
    };

    Ok(sanitize_model_session_title(title))
}

#[tauri::command]
pub async fn list_claude_sessions(
    project_path: String,
    generate_titles: Option<bool>,
) -> Result<Vec<ClaudeSessionInfo>, String> {
    let _ = generate_titles;
    // Directory walk + JSONL parsing for uncached titles are blocking disk
    // work; keep them off the async runtime workers.
    tauri::async_runtime::spawn_blocking(move || list_claude_sessions_blocking(&project_path))
        .await
        .map_err(|e| format!("Session list task failed: {e}"))?
}

fn list_claude_sessions_blocking(project_path: &str) -> Result<Vec<ClaudeSessionInfo>, String> {
    let sessions_dir = get_sessions_dir(project_path)?;

    if !sessions_dir.exists() {
        return Ok(Vec::new());
    }

    let mut candidates = Vec::new();
    let entries = std::fs::read_dir(&sessions_dir)
        .map_err(|e| format!("Failed to read sessions directory: {}", e))?;

    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }

        let session_id = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string();

        if session_id.is_empty() {
            continue;
        }

        let metadata = std::fs::metadata(&path).ok();
        let modified = metadata
            .and_then(|m| m.modified().ok())
            .map(|t| {
                t.duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_secs() as i64
            })
            .unwrap_or(0);

        // Cached titles answer without opening the JSONL at all; the
        // line-by-line first-user-message scan is reserved for sessions that
        // were never AI-titled. On a long-running project this turns the
        // every-launch listing from O(all session bytes) into O(sessions).
        let title = read_session_title_cache(&path);
        let fallback_title = if title.is_some() {
            "Untitled session".to_string()
        } else {
            extract_first_user_message(&path)
                .0
                .unwrap_or_else(|| "Untitled session".to_string())
        };

        candidates.push(SessionCandidate {
            session_id,
            fallback_title,
            title,
            last_modified: modified,
        });
    }

    candidates.sort_by_key(|c| std::cmp::Reverse(c.last_modified));

    let mut sessions: Vec<ClaudeSessionInfo> = candidates
        .into_iter()
        .map(|candidate| ClaudeSessionInfo {
            session_id: candidate.session_id,
            title: candidate.title.unwrap_or(candidate.fallback_title),
            last_modified: candidate.last_modified,
        })
        .collect();

    sessions.sort_by_key(|s| std::cmp::Reverse(s.last_modified));

    Ok(sessions)
}

fn is_valid_session_id(session_id: &str) -> bool {
    !session_id.is_empty()
        && session_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

#[tauri::command]
pub async fn generate_claude_session_title(
    project_path: String,
    session_id: String,
) -> Result<Option<String>, String> {
    if !is_valid_session_id(&session_id) {
        return Err("Invalid session id".to_string());
    }

    let sessions_dir = get_sessions_dir(&project_path)?;
    let session_path = sessions_dir.join(format!("{}.jsonl", session_id));
    if !session_path.exists() {
        return Ok(None);
    }

    if let Some(title) = read_session_title_cache(&session_path) {
        return Ok(Some(title));
    }

    let modified = std::fs::metadata(&session_path)
        .ok()
        .and_then(|m| m.modified().ok())
        .map(|t| {
            t.duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs() as i64
        })
        .unwrap_or(0);

    let Some(excerpt) = session_excerpt_for_model_title(&session_path) else {
        return Ok(None);
    };
    let config = read_claude_prism_auth_config()?;
    let Some(credential) = session_title_credential_from_config(&config) else {
        return Ok(None);
    };
    let Ok(client) = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(8))
        .build()
    else {
        return Ok(None);
    };

    let Some(title) = generate_model_session_title(&client, &credential, &excerpt).await? else {
        return Ok(None);
    };

    write_session_title_cache(&session_path, modified, &title)?;
    Ok(Some(title))
}

/// Displayable session-entry filter.
///
/// The webview only renders `user`, `assistant` and `result` entries, plus the
/// `system`/`init` record it uses to infer the provider. Session JSONL files
/// also contain large tool-progress / stream records that were previously
/// shipped across IPC on every project open just so the frontend could discard
/// them; filtering here keeps multi-MB sessions off the bridge.
fn is_displayable_session_entry(entry: &serde_json::Value) -> bool {
    match entry.get("type").and_then(|t| t.as_str()) {
        Some("user") | Some("assistant") | Some("result") => true,
        Some("system") => entry.get("subtype").and_then(|s| s.as_str()) == Some("init"),
        _ => false,
    }
}

/// Load the full JSONL history for a specific session.
#[tauri::command]
pub async fn load_session_history(
    project_path: String,
    session_id: String,
) -> Result<Vec<serde_json::Value>, String> {
    if !is_valid_session_id(&session_id) {
        return Err("Invalid session id".to_string());
    }

    let sessions_dir = get_sessions_dir(&project_path)?;
    let session_path = sessions_dir.join(format!("{}.jsonl", session_id));

    if !session_path.exists() {
        return Err(format!("Session file not found: {}", session_id));
    }

    let messages = tauri::async_runtime::spawn_blocking(move || {
        let file = std::fs::File::open(&session_path)
            .map_err(|e| format!("Failed to open session file: {}", e))?;

        let reader = std::io::BufReader::new(file);
        use std::io::BufRead;
        let mut messages = Vec::new();

        for line in reader.lines().map_while(Result::ok) {
            if let Ok(json) = serde_json::from_str::<serde_json::Value>(&line) {
                if is_displayable_session_entry(&json) {
                    messages.push(json);
                }
            }
        }

        Ok::<_, String>(messages)
    })
    .await
    .map_err(|e| format!("Session load task failed: {}", e))??;

    Ok(messages)
}

#[cfg(test)]
mod session_history_tests {
    use super::is_displayable_session_entry;

    #[test]
    fn keeps_displayable_entries_and_the_init_record() {
        let entry = |v: &str| -> serde_json::Value { serde_json::from_str(v).unwrap() };

        assert!(is_displayable_session_entry(&entry(r#"{"type":"user"}"#)));
        assert!(is_displayable_session_entry(&entry(
            r#"{"type":"assistant"}"#
        )));
        assert!(is_displayable_session_entry(&entry(r#"{"type":"result"}"#)));
        assert!(is_displayable_session_entry(&entry(
            r#"{"type":"system","subtype":"init","model":"claude-x"}"#
        )));

        // Non-init system records (tool progress etc.) are dropped.
        assert!(!is_displayable_session_entry(&entry(
            r#"{"type":"system","subtype":"other"}"#
        )));
        // Unknown / absent types are dropped.
        assert!(!is_displayable_session_entry(&entry(
            r#"{"type":"progress"}"#
        )));
        assert!(!is_displayable_session_entry(&entry(r#"{}"#)));
        // Adversarial shapes: wrong-typed fields must not panic or match.
        assert!(!is_displayable_session_entry(&entry(r#"{"type":123}"#)));
        assert!(!is_displayable_session_entry(&entry(
            r#"{"type":"system"}"#
        )));
        assert!(!is_displayable_session_entry(&entry(
            r#"{"subtype":"init"}"#
        )));
        // A user entry carrying tool_result blocks stays displayable — the
        // frontend sanitizer handles those blocks itself.
        assert!(is_displayable_session_entry(&entry(
            r#"{"type":"user","message":{"content":[{"type":"tool_result","content":"big payload"}]}}"#
        )));
    }
}

// 鈹€鈹€鈹€ Shell Command Execution 鈹€鈹€鈹€

#[tauri::command]
pub async fn delete_claude_session(project_path: String, session_id: String) -> Result<(), String> {
    if !is_valid_session_id(&session_id) {
        return Err("Invalid session id".to_string());
    }

    let sessions_dir = get_sessions_dir(&project_path)?;
    let session_path = sessions_dir.join(format!("{}.jsonl", session_id));

    if !session_path.exists() {
        return Ok(());
    }

    let canonical_sessions_dir = sessions_dir
        .canonicalize()
        .map_err(|e| format!("Failed to resolve sessions directory: {}", e))?;
    let canonical_session_path = session_path
        .canonicalize()
        .map_err(|e| format!("Failed to resolve session file: {}", e))?;

    if !canonical_session_path.starts_with(&canonical_sessions_dir) {
        return Err("Refusing to delete session outside project history".to_string());
    }

    if canonical_session_path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
        return Err("Refusing to delete non-session file".to_string());
    }

    std::fs::remove_file(&canonical_session_path)
        .map_err(|e| format!("Failed to delete session: {}", e))?;
    let _ = std::fs::remove_file(session_title_cache_path(&canonical_session_path));

    Ok(())
}

#[derive(serde::Serialize)]
pub struct ShellCommandResult {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
}

const SHELL_STREAM_CAP: usize = 64 * 1024;
const SHELL_DEADLINE: std::time::Duration = std::time::Duration::from_secs(120);
const SHELL_TRUNCATION_MARKER: &str = "\n[output truncated]";

fn shell_stream_text(bytes: &[u8], truncated: bool) -> String {
    let mut text = String::from_utf8_lossy(bytes).into_owned();
    if text.len() > SHELL_STREAM_CAP {
        let mut end = SHELL_STREAM_CAP;
        while end > 0 && !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
    }
    if !truncated {
        return text;
    }
    while text.len() + SHELL_TRUNCATION_MARKER.len() > SHELL_STREAM_CAP && !text.is_empty() {
        text.pop();
    }
    if text.len() + SHELL_TRUNCATION_MARKER.len() <= SHELL_STREAM_CAP {
        text.push_str(SHELL_TRUNCATION_MARKER);
    }
    text
}

fn shell_timeout_message(deadline: std::time::Duration) -> String {
    let secs = deadline.as_secs();
    if secs > 0 {
        format!("Command timed out after {secs} seconds")
    } else {
        format!("Command timed out after {} ms", deadline.as_millis())
    }
}

/// Read `reader` to EOF, retaining at most `cap` bytes and discarding the rest.
/// Stopping at the cap would fill the pipe and deadlock the child.
async fn drain_capped(
    mut reader: impl tokio::io::AsyncRead + Unpin,
    cap: usize,
) -> (Vec<u8>, bool) {
    use tokio::io::AsyncReadExt;
    let mut kept = Vec::new();
    let mut buf = [0u8; 8192];
    let mut truncated = false;
    loop {
        let n = match reader.read(&mut buf).await {
            Ok(0) => break,
            Ok(n) => n,
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        if truncated {
            continue;
        }
        let room = cap.saturating_sub(kept.len());
        if n > room {
            if room > 0 {
                kept.extend_from_slice(&buf[..room]);
            }
            truncated = true;
        } else {
            kept.extend_from_slice(&buf[..n]);
        }
    }
    (kept, truncated)
}

/// Unix: the shell is started with `process_group(0)`, so its pid is the
/// process-group id. `kill(-pgid, SIGKILL)` reaches grandchildren. Never
/// signal pid 0 or 1, and never the test runner's own pid.
#[cfg(unix)]
struct ShellGroupGuard {
    pid: u32,
    armed: bool,
}

#[cfg(unix)]
impl ShellGroupGuard {
    fn kill_group(&self) {
        if self.pid <= 1 || self.pid == std::process::id() {
            return;
        }
        let _ = crate::native_agent::manvi_resume_bridge::send_signal_to_process_group(
            self.pid,
            libc::SIGKILL,
        );
    }
}

#[cfg(unix)]
impl Drop for ShellGroupGuard {
    fn drop(&mut self) {
        if self.armed {
            self.kill_group();
        }
    }
}

#[tauri::command]
pub async fn run_shell_command(command: String, cwd: String) -> Result<ShellCommandResult, String> {
    run_shell_command_with_deadline(command, cwd, SHELL_DEADLINE).await
}

async fn run_shell_command_with_deadline(
    command: String,
    cwd: String,
    deadline: std::time::Duration,
) -> Result<ShellCommandResult, String> {
    let command = strip_nul(&command).trim().to_string();
    if command.is_empty() {
        return Err("Command is empty".to_string());
    }

    let cwd = strip_nul(&cwd).trim().to_string();
    if cwd.is_empty() {
        return Err("Command working directory is empty".to_string());
    }
    let cwd = PathBuf::from(cwd);
    let cwd = cwd
        .canonicalize()
        .map_err(|e| format!("Failed to resolve command working directory: {}", e))?;
    if !cwd.is_dir() {
        return Err("Command working directory is not a directory".to_string());
    }
    let cwd = cwd.to_string_lossy().to_string();

    #[cfg(not(target_os = "windows"))]
    let (shell, args) = ("sh", vec!["-c".to_string(), command]);
    #[cfg(target_os = "windows")]
    let (shell, args) = ("cmd", vec!["/C".to_string(), command]);
    let mut cmd = create_command(shell, args, &cwd, None)?;
    cmd.kill_on_drop(true);
    cmd.stdin(std::process::Stdio::null());
    #[cfg(unix)]
    {
        // New process group: pgid == child pid. A deadline must signal the
        // group, not only the shell. Windows has no equivalent here.
        cmd.process_group(0);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn command: {}", e))?;
    let pid = child.id().unwrap_or(0);
    #[cfg(unix)]
    let mut group = ShellGroupGuard {
        pid,
        armed: pid > 1,
    };

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed to capture stdout".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Failed to capture stderr".to_string())?;
    let stdout_task = tokio::spawn(drain_capped(stdout, SHELL_STREAM_CAP));
    let stderr_task = tokio::spawn(drain_capped(stderr, SHELL_STREAM_CAP));

    let started = tokio::time::Instant::now();
    let wait_result = tokio::time::timeout_at(started + deadline, child.wait()).await;
    let status = match wait_result {
        Ok(Ok(status)) => status,
        Ok(Err(err)) => {
            stdout_task.abort();
            stderr_task.abort();
            return Err(format!("Failed to wait for command: {err}"));
        }
        Err(_) => {
            // Windows residual: only the direct child is killed. A job object
            // that would also kill grandchildren is not implemented, and this
            // path must not be described as a process-group kill.
            #[cfg(unix)]
            {
                group.kill_group();
                group.armed = false;
            }
            let _ = child.start_kill();
            let _ = tokio::time::timeout(std::time::Duration::from_secs(2), child.wait()).await;
            stdout_task.abort();
            stderr_task.abort();
            return Err(shell_timeout_message(deadline));
        }
    };

    let remaining = deadline.saturating_sub(started.elapsed());
    let streams = tokio::time::timeout(remaining, async {
        let stdout = stdout_task.await;
        let stderr = stderr_task.await;
        (stdout, stderr)
    })
    .await;
    let (stdout, stderr) = match streams {
        Ok((Ok(stdout), Ok(stderr))) => (stdout, stderr),
        _ => {
            // The reader tasks were moved into the timed future. Dropping that
            // future detaches them; killing the group closes the pipes.
            #[cfg(unix)]
            {
                group.kill_group();
                group.armed = false;
            }
            let _ = child.start_kill();
            return Err(shell_timeout_message(deadline));
        }
    };
    #[cfg(unix)]
    {
        group.armed = false;
    }

    Ok(ShellCommandResult {
        exit_code: status.code().unwrap_or(-1),
        stdout: shell_stream_text(&stdout.0, stdout.1),
        stderr: shell_stream_text(&stderr.0, stderr.1),
    })
}

// 鈹€鈹€鈹€ Claude Settings (fast mode, etc.) 鈹€鈹€鈹€

fn get_claude_settings_path() -> Result<std::path::PathBuf, String> {
    let home = dirs::home_dir().ok_or("Could not find home directory")?;
    Ok(home.join(".claude").join("settings.json"))
}

#[tauri::command]
pub async fn get_claude_fast_mode() -> Result<bool, String> {
    let path = get_claude_settings_path()?;
    if !path.exists() {
        return Ok(false);
    }
    let content =
        std::fs::read_to_string(&path).map_err(|e| format!("Failed to read settings: {}", e))?;
    let settings: serde_json::Value =
        serde_json::from_str(&content).unwrap_or(serde_json::json!({}));
    Ok(settings
        .get("fastMode")
        .and_then(|v| v.as_bool())
        .unwrap_or(false))
}

#[tauri::command]
pub async fn set_claude_fast_mode(enabled: bool) -> Result<(), String> {
    let path = get_claude_settings_path()?;

    // Ensure directory exists
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create settings dir: {}", e))?;
    }

    // Read existing settings or create new
    let mut settings: serde_json::Value = if path.exists() {
        let content = std::fs::read_to_string(&path)
            .map_err(|e| format!("Failed to read settings: {}", e))?;
        serde_json::from_str(&content).unwrap_or(serde_json::json!({}))
    } else {
        serde_json::json!({})
    };

    // Update fastMode
    if let Some(obj) = settings.as_object_mut() {
        if enabled {
            obj.insert("fastMode".to_string(), serde_json::json!(true));
        } else {
            obj.remove("fastMode");
        }
    }

    // Write back
    let content = serde_json::to_string_pretty(&settings)
        .map_err(|e| format!("Failed to serialize settings: {}", e))?;
    std::fs::write(&path, content).map_err(|e| format!("Failed to write settings: {}", e))?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_cloud_metadata_but_allows_local_hosts() {
        assert!(is_blocked_metadata_host("169.254.169.254"));
        assert!(is_blocked_metadata_host("169.254.0.1"));
        assert!(is_blocked_metadata_host("metadata.google.internal"));
        // Loopback and private LAN stay allowed (self-hosted LLM servers).
        assert!(!is_blocked_metadata_host("127.0.0.1"));
        assert!(!is_blocked_metadata_host("localhost"));
        assert!(!is_blocked_metadata_host("192.168.1.50"));
        assert!(!is_blocked_metadata_host("api.openai.com"));
    }

    /// The auth config is read-modify-written by several commands; the shared
    /// lock must actually exclude a second writer while one holds it.
    #[test]
    fn auth_config_update_lock_is_exclusive() {
        let guard = lock_auth_config();
        assert!(
            AUTH_CONFIG_LOCK.try_lock().is_err(),
            "a second writer must not acquire the auth config lock"
        );
        drop(guard);
        let reacquired = AUTH_CONFIG_LOCK.try_lock();
        assert!(reacquired.is_ok(), "lock must be reusable after release");
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn shell_quote_single_survives_embedded_quotes_and_metacharacters() {
        for payload in [
            "John's Thesis",
            "$(whoami)",
            "`id`",
            "a;b|c&d",
            "back\\slash",
        ] {
            let quoted = shell_quote_single(payload);
            if payload.contains('\'') {
                assert!(
                    quoted.contains("'\\''"),
                    "embedded quote must use the '\\'' escape: {quoted}"
                );
            }
            let output = std::process::Command::new("sh")
                .arg("-c")
                .arg(format!("printf %s {}", quoted))
                .output()
                .expect("sh");
            assert_eq!(
                String::from_utf8_lossy(&output.stdout),
                payload,
                "quoting must round-trip {payload:?}"
            );
        }
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn elevation_script_quotes_paths_and_rejects_bad_user_names() {
        let dirs = vec![PathBuf::from("/Users/bh/Library/John's Dir")];
        let local = PathBuf::from("/Users/bh/.local");

        let script = build_elevation_script(&dirs, "bharath_1-x", &local).expect("valid user");
        assert_eq!(
            script,
            format!(
                "mkdir -p {} && chown -R bharath_1-x {}",
                shell_quote_single("/Users/bh/Library/John's Dir"),
                shell_quote_single("/Users/bh/.local")
            ),
            "both the dir list and the home path must be shell-quoted"
        );

        for bad in ["", "root; rm -rf /", "-evil", "u ser", "üser", "user$(id)"] {
            let err = build_elevation_script(&dirs, bad, &local)
                .expect_err("invalid user names must be refused");
            assert!(err.contains("invalid user name"), "{bad}: {err}");
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn elevation_script_survives_applescript_embedding() {
        // The script text is embedded in an AppleScript double-quoted literal;
        // backslashes from the '\'' idiom must be doubled or osascript eats
        // them. Round-trip through osascript itself (no admin needed).
        let script = format!("printf %s {}", shell_quote_single("O'Brien"));
        let embedded = apple_script_quoted(&script);
        let output = std::process::Command::new("osascript")
            .arg("-e")
            .arg(format!("do shell script {}", embedded))
            .output()
            .expect("osascript");
        assert!(output.status.success(), "osascript rejected: {embedded}");
        assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "O'Brien");
    }

    #[tokio::test]
    async fn print_output_reader_rejects_streams_that_hit_the_cap() {
        let mut buf = Vec::new();
        read_bounded_output(std::io::Cursor::new(vec![b'a'; 128]), 64, &mut buf)
            .await
            .expect_err("output at the cap must be reported as truncated");

        buf.clear();
        read_bounded_output(std::io::Cursor::new(vec![b'b'; 10]), 64, &mut buf)
            .await
            .expect("under the cap must succeed");
        assert_eq!(buf.len(), 10);
    }

    #[test]
    fn normalize_base_url_rejects_metadata_endpoint() {
        assert!(normalize_base_url(Some("http://169.254.169.254/latest/meta-data")).is_err());
        assert!(normalize_base_url(Some("http://localhost:11434")).is_ok());
    }

    fn test_openai_compatible_auth_config() -> DevPrismAuthConfig {
        DevPrismAuthConfig {
            provider: Some(PROVIDER_OPENAI_COMPATIBLE.to_string()),
            active_openai_credential_id: Some("qwen".to_string()),
            openai_credentials: vec![
                StoredOpenAiCompatibleCredentialConfig {
                    id: "qwen".to_string(),
                    label: "Qwen".to_string(),
                    api_key: "sk-qwen".to_string(),
                    base_url: "https://dashscope.aliyuncs.com/apps/anthropic".to_string(),
                    model: "qwen3-coder-plus".to_string(),
                    transformers: vec!["enhancetool".to_string()],
                    model_transformers: HashMap::new(),
                },
                StoredOpenAiCompatibleCredentialConfig {
                    id: "deepseek".to_string(),
                    label: "DeepSeek".to_string(),
                    api_key: "sk-deepseek".to_string(),
                    base_url: "https://api.deepseek.com/anthropic".to_string(),
                    model: "deepseek-chat".to_string(),
                    transformers: vec!["deepseek".to_string()],
                    model_transformers: HashMap::from([(
                        "deepseek-chat".to_string(),
                        vec!["tooluse".to_string()],
                    )]),
                },
                StoredOpenAiCompatibleCredentialConfig {
                    id: "moonshot".to_string(),
                    label: "Moonshot / Kimi".to_string(),
                    api_key: "sk-moonshot".to_string(),
                    base_url: "https://api.moonshot.ai/anthropic".to_string(),
                    model: "kimi-k2.5".to_string(),
                    transformers: Vec::new(),
                    model_transformers: HashMap::new(),
                },
            ],
            ..Default::default()
        }
    }

    #[test]
    fn test_normalize_proxy_url_defaults_to_http() {
        assert_eq!(
            normalize_proxy_url("127.0.0.1:7890"),
            Some("http://127.0.0.1:7890".to_string())
        );
        assert_eq!(
            normalize_proxy_url("socks5://127.0.0.1:7891"),
            Some("socks5://127.0.0.1:7891".to_string())
        );
        assert_eq!(normalize_proxy_url("   "), None);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn test_parse_windows_proxy_server_single_proxy_for_installer_env() {
        let vars = parse_windows_proxy_server_for_env("127.0.0.1:7890");

        assert_eq!(
            vars,
            vec![
                ProxyEnvVar {
                    key: "HTTPS_PROXY",
                    value: "http://127.0.0.1:7890".to_string(),
                    source: "Windows system proxy".to_string(),
                },
                ProxyEnvVar {
                    key: "HTTP_PROXY",
                    value: "http://127.0.0.1:7890".to_string(),
                    source: "Windows system proxy".to_string(),
                },
                ProxyEnvVar {
                    key: "ALL_PROXY",
                    value: "http://127.0.0.1:7890".to_string(),
                    source: "Windows system proxy".to_string(),
                },
            ]
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn test_parse_windows_proxy_server_per_scheme_for_installer_env() {
        let vars = parse_windows_proxy_server_for_env(
            "http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892",
        );

        assert_eq!(
            vars,
            vec![
                ProxyEnvVar {
                    key: "HTTP_PROXY",
                    value: "http://127.0.0.1:7890".to_string(),
                    source: "Windows system proxy (http)".to_string(),
                },
                ProxyEnvVar {
                    key: "HTTPS_PROXY",
                    value: "http://127.0.0.1:7891".to_string(),
                    source: "Windows system proxy (https)".to_string(),
                },
                ProxyEnvVar {
                    key: "ALL_PROXY",
                    value: "socks5://127.0.0.1:7892".to_string(),
                    source: "Windows system proxy (socks)".to_string(),
                },
            ]
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn test_windows_proxy_override_to_no_proxy_env() {
        assert_eq!(
            windows_proxy_override_to_no_proxy_env("<local>;*.example.com;api.test"),
            Some("localhost,127.0.0.1,::1,.example.com,api.test".to_string())
        );
    }

    #[test]
    fn test_extract_claude_print_result_from_json_object() {
        let raw = r#"{"type":"result","result":"hello world","is_error":false}"#;
        assert_eq!(extract_claude_print_result(raw).unwrap(), "hello world");
    }

    #[test]
    fn test_extract_claude_print_result_from_ndjson() {
        let raw = "{\n\"type\":\"assistant\"}\n{\"type\":\"result\",\"result\":\"final answer\"}\n";
        assert_eq!(extract_claude_print_result(raw).unwrap(), "final answer");
    }

    #[test]
    fn test_provider_model_override_ignores_claude_model_selectors() {
        assert_eq!(
            normalize_provider_model_override(Some("claude-opus-4-7")).unwrap(),
            None
        );
        assert_eq!(
            normalize_provider_model_override(Some("opusplan")).unwrap(),
            None
        );
        assert_eq!(
            normalize_provider_model_override(Some("sonnet")).unwrap(),
            None
        );
    }

    #[test]
    fn test_provider_model_override_accepts_openai_compatible_models() {
        assert_eq!(
            normalize_provider_model_override(Some("qwen3-coder-plus")).unwrap(),
            Some("qwen3-coder-plus".to_string())
        );
        assert_eq!(
            normalize_provider_model_override(Some("deepseek-chat")).unwrap(),
            Some("deepseek-chat".to_string())
        );
    }

    // --- get_sessions_dir ---

    #[test]
    fn test_get_sessions_dir_encodes_path() {
        let result = get_sessions_dir("/Users/dev/my_project");
        assert!(result.is_ok());
        let path = result.unwrap();
        let dir_name = path.file_name().unwrap().to_str().unwrap();
        // All non-alphanumeric chars should be replaced with '-'
        assert_eq!(dir_name, "-Users-dev-my-project");
    }

    #[test]
    fn test_get_sessions_dir_alphanumeric_only() {
        let result = get_sessions_dir("abc123");
        assert!(result.is_ok());
        let path = result.unwrap();
        let dir_name = path.file_name().unwrap().to_str().unwrap();
        assert_eq!(dir_name, "abc123");
    }

    #[test]
    fn test_get_sessions_dir_special_chars() {
        let result = get_sessions_dir("/a/b c/d@e");
        assert!(result.is_ok());
        let path = result.unwrap();
        let dir_name = path.file_name().unwrap().to_str().unwrap();
        assert_eq!(dir_name, "-a-b-c-d-e");
    }

    #[test]
    fn test_session_id_validation_rejects_path_components() {
        assert!(is_valid_session_id("550e8400-e29b-41d4-a716-446655440000"));
        assert!(is_valid_session_id("session_123"));
        assert!(!is_valid_session_id(""));
        assert!(!is_valid_session_id("../other-project/session"));
        assert!(!is_valid_session_id("..\\other-project\\session"));
        assert!(!is_valid_session_id("session.jsonl"));
    }

    // --- clean_user_message_title ---

    #[test]
    fn test_clean_user_message_title_simple() {
        let result = clean_user_message_title("Hello Claude");
        assert_eq!(result, Some("Hello Claude".to_string()));
    }

    #[test]
    fn test_clean_user_message_title_skips_ide_tags() {
        assert_eq!(clean_user_message_title("<ide_something>data"), None);
        assert_eq!(clean_user_message_title("<system-reminder>stuff"), None);
    }

    #[test]
    fn test_clean_user_message_title_skips_command_tags() {
        assert_eq!(clean_user_message_title("<command-name>test"), None);
        assert_eq!(
            clean_user_message_title("<local-command-stdout>output"),
            None
        );
    }

    #[test]
    fn test_clean_user_message_title_strips_context_prefix() {
        let text = "[Currently open file: main.tex]\n\nFix the bibliography";
        let result = clean_user_message_title(text);
        assert_eq!(result, Some("Fix the bibliography".to_string()));
    }

    #[test]
    fn test_clean_user_message_title_summarizes_project_wizard_prompt() {
        let text = "New IEEE Conference Paper Project\nTemplate: IEEEtran\nFile: main.tex\nThe file currently contains only the LaTeX preamble.\nWhat I want to create\nA research paper for vllm acceleration on FastGraphVID and GraphSTM\nReference Files\nattachments/Very_Long_File_Name.pdf\n(extracted text:";
        let result = clean_user_message_title(text);
        assert_eq!(
            result,
            Some("Research Paper: vllm acceleration on FastGraphVID and GraphSTM".to_string())
        );
    }

    #[test]
    fn test_clean_user_message_title_truncates_at_80() {
        let long_text = "a".repeat(100);
        let result = clean_user_message_title(&long_text).unwrap();
        assert_eq!(result.len(), 80); // 77 chars + "..."
        assert!(result.ends_with("..."));
    }

    #[test]
    fn test_clean_user_message_title_empty() {
        assert_eq!(clean_user_message_title(""), None);
        assert_eq!(clean_user_message_title("   "), None);
    }

    #[test]
    fn test_clean_user_message_title_exactly_80_chars() {
        let text = "a".repeat(80);
        let result = clean_user_message_title(&text).unwrap();
        assert_eq!(result, text); // No truncation needed
    }

    // --- common_claude_args ---

    #[test]
    fn test_common_claude_args_has_required_flags() {
        // Use a non-existent dir so the dynamic project-context block is empty.
        let dir = std::env::temp_dir().join("devprism_args_test_ne_1");
        let args = common_claude_args(dir.to_str().unwrap());
        assert!(args.contains(&"--output-format".to_string()));
        assert!(args.contains(&"stream-json".to_string()));
        assert!(args.contains(&"--verbose".to_string()));
        assert!(!args.contains(&"--dangerously-skip-permissions".to_string()));
        assert!(args.contains(&"--append-system-prompt".to_string()));
    }

    #[test]
    fn test_one_shot_print_args_disable_tools_without_skipping_permissions() {
        let args = claude_print_args(Some("stay on the page"));
        assert!(!args
            .iter()
            .any(|arg| arg == "--dangerously-skip-permissions"));
        assert!(
            args.windows(2)
                .any(|pair| pair[0] == "--tools" && pair[1].is_empty()),
            "claude --help documents --tools \"\" as disabling all tools"
        );
        let (transported, _) = with_prompt_transport(args, "prompt".to_string());
        assert!(!transported
            .iter()
            .any(|arg| arg == "--dangerously-skip-permissions"));
        assert!(transported
            .windows(2)
            .any(|pair| pair[0] == "--tools" && pair[1].is_empty()));
    }

    #[test]
    fn test_common_claude_args_system_prompt_mentions_latex() {
        let dir = std::env::temp_dir().join("devprism_args_test_ne_2");
        let args = common_claude_args(dir.to_str().unwrap());
        let prompt_idx = args
            .iter()
            .position(|a| a == "--append-system-prompt")
            .unwrap();
        let prompt = &args[prompt_idx + 1];
        assert!(prompt.contains("LaTeX"));
    }

    #[test]
    fn test_with_prompt_transport_always_includes_print_flag() {
        let (args, stdin_payload) = with_prompt_transport(
            vec!["--resume".to_string(), "abc".to_string()],
            "hello 鏂囦欢".into(),
        );
        assert!(args.contains(&"-p".to_string()));
        #[cfg(target_os = "windows")]
        {
            assert_eq!(stdin_payload.as_deref(), Some("hello 鏂囦欢"));
            assert!(!args.contains(&"hello 鏂囦欢".to_string()));
        }
        #[cfg(not(target_os = "windows"))]
        {
            assert_eq!(stdin_payload, None);
            assert_eq!(args.last().map(String::as_str), Some("hello 鏂囦欢"));
        }
    }

    #[test]
    fn test_claude_external_proxy_sets_api_key_and_auth_token_envs() {
        let credential = StoredClaudeCredential {
            api_key: "sk-modelgate".to_string(),
            base_url: Some("https://mg.aid.pub/claude-proxy".to_string()),
        };
        let values = claude_credential_env_values(&credential);

        assert!(values.contains(&("ANTHROPIC_API_KEY", "sk-modelgate".to_string())));
        assert!(values.contains(&(
            "ANTHROPIC_BASE_URL",
            "https://mg.aid.pub/claude-proxy".to_string()
        )));
        assert!(values.contains(&("ANTHROPIC_AUTH_TOKEN", "sk-modelgate".to_string())));
    }

    #[test]
    fn test_claude_direct_anthropic_key_does_not_set_auth_token() {
        let credential = StoredClaudeCredential {
            api_key: "sk-ant-test".to_string(),
            base_url: None,
        };
        let values = claude_credential_env_values(&credential);

        assert!(values.contains(&("ANTHROPIC_API_KEY", "sk-ant-test".to_string())));
        assert!(!values.iter().any(|(key, _)| *key == "ANTHROPIC_AUTH_TOKEN"));
        assert!(!values.iter().any(|(key, _)| *key == "ANTHROPIC_BASE_URL"));
    }

    #[test]
    fn test_claude_credential_is_available_when_openai_provider_is_active() {
        let mut config = test_openai_compatible_auth_config();
        config.anthropic_api_key = Some("sk-modelgate".to_string());
        config.anthropic_base_url = Some("https://mg.aid.pub/claude-proxy".to_string());

        let credential = stored_claude_credential_from_config(&config).unwrap();

        assert_eq!(credential.api_key, "sk-modelgate");
        assert_eq!(
            credential.base_url.as_deref(),
            Some("https://mg.aid.pub/claude-proxy")
        );
    }

    #[test]
    fn test_known_proxy_mismatch_rejects_modelgate_codex_proxy() {
        let error = known_proxy_mismatch_error(
            PROVIDER_OPENAI_COMPATIBLE,
            Some("https://mg.aid.pub/codex-proxy"),
        )
        .unwrap();

        assert!(error.contains("codex-proxy"));
        assert!(error.contains("Responses API"));
        assert!(error.contains("chat/completions"));
    }

    #[test]
    fn test_known_proxy_mismatch_rejects_claude_proxy_as_openai_compatible() {
        let error = known_proxy_mismatch_error(
            PROVIDER_OPENAI_COMPATIBLE,
            Some("https://mg.aid.pub/claude-proxy"),
        )
        .unwrap();

        assert!(error.contains("Claude-compatible proxy"));
        assert!(error.contains("Claude Code / Anthropic API"));
    }

    #[test]
    fn test_known_proxy_mismatch_allows_claude_proxy_for_claude_provider() {
        assert!(known_proxy_mismatch_error(
            PROVIDER_CLAUDE_CODE,
            Some("https://mg.aid.pub/claude-proxy"),
        )
        .is_none());
    }

    #[test]
    fn test_provider_id_lookup_none_does_not_fallback_to_active_provider() {
        let config = test_openai_compatible_auth_config();
        let credential = openai_compatible_credential_by_id_from_config(&config, None).unwrap();

        assert!(credential.is_none());
    }

    #[test]
    fn test_provider_id_lookup_uses_explicit_provider() {
        let config = test_openai_compatible_auth_config();
        let credential = openai_compatible_credential_by_id_from_config(&config, Some("deepseek"))
            .unwrap()
            .unwrap();

        assert_eq!(credential.id, "deepseek");
        assert_eq!(credential.model, "deepseek-chat");
    }

    #[test]
    fn test_deepseek_official_root_uses_native_anthropic_route() {
        let config = test_openai_compatible_auth_config();
        let credential = openai_compatible_credential_by_id_from_config(&config, Some("deepseek"))
            .unwrap()
            .unwrap();

        assert!(uses_native_anthropic_route(&credential));
        assert_eq!(
            native_anthropic_base_url(&credential).as_deref(),
            Some("https://api.deepseek.com/anthropic")
        );
    }

    #[test]
    fn test_qwen_official_anthropic_endpoint_uses_native_route() {
        let config = test_openai_compatible_auth_config();
        let credential = openai_compatible_credential_by_id_from_config(&config, Some("qwen"))
            .unwrap()
            .unwrap();

        assert!(uses_native_anthropic_route(&credential));
        assert_eq!(
            native_anthropic_base_url(&credential).as_deref(),
            Some("https://dashscope.aliyuncs.com/apps/anthropic")
        );
    }

    #[test]
    fn test_moonshot_official_anthropic_endpoint_uses_native_route() {
        let config = test_openai_compatible_auth_config();
        let credential = openai_compatible_credential_by_id_from_config(&config, Some("moonshot"))
            .unwrap()
            .unwrap();

        assert!(uses_native_anthropic_route(&credential));
        assert_eq!(
            native_anthropic_base_url(&credential).as_deref(),
            Some("https://api.moonshot.ai/anthropic")
        );
    }

    #[test]
    fn test_native_anthropic_route_preserves_explicit_anthropic_path() {
        let credential = StoredOpenAiCompatibleCredential {
            id: "deepseek-anthropic".to_string(),
            label: "DeepSeek".to_string(),
            api_key: "sk-test".to_string(),
            base_url: "https://api.deepseek.com/anthropic/v1".to_string(),
            model: "deepseek-v4-pro".to_string(),
            transformers: Vec::new(),
            model_transformers: HashMap::new(),
        };

        assert_eq!(
            native_anthropic_base_url(&credential).as_deref(),
            Some("https://api.deepseek.com/anthropic")
        );
    }

    #[test]
    fn test_non_deepseek_anthropic_path_stays_on_proxy_route() {
        let credential = StoredOpenAiCompatibleCredential {
            id: "other-anthropic".to_string(),
            label: "Other".to_string(),
            api_key: "sk-test".to_string(),
            base_url: "https://router.example.com/anthropic".to_string(),
            model: "qwen3".to_string(),
            transformers: Vec::new(),
            model_transformers: HashMap::new(),
        };

        assert!(!uses_native_anthropic_route(&credential));
        assert_eq!(native_anthropic_base_url(&credential), None);
    }

    #[test]
    fn test_qwen_legacy_compatible_mode_uses_native_anthropic_route() {
        let credential = StoredOpenAiCompatibleCredential {
            id: "qwen-compatible".to_string(),
            label: "Qwen".to_string(),
            api_key: "sk-test".to_string(),
            base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1".to_string(),
            model: "qwen3-max-2026-01-23".to_string(),
            transformers: Vec::new(),
            model_transformers: HashMap::new(),
        };

        assert!(uses_native_anthropic_route(&credential));
        assert_eq!(
            native_anthropic_base_url(&credential).as_deref(),
            Some("https://dashscope.aliyuncs.com/apps/anthropic")
        );
    }

    #[test]
    fn test_moonshot_legacy_openai_mode_uses_native_anthropic_route() {
        let credential = StoredOpenAiCompatibleCredential {
            id: "moonshot-compatible".to_string(),
            label: "Moonshot / Kimi".to_string(),
            api_key: "sk-test".to_string(),
            base_url: "https://api.moonshot.ai/v1".to_string(),
            model: "kimi-k2.5".to_string(),
            transformers: Vec::new(),
            model_transformers: HashMap::new(),
        };

        assert!(uses_native_anthropic_route(&credential));
        assert_eq!(
            native_anthropic_base_url(&credential).as_deref(),
            Some("https://api.moonshot.ai/anthropic")
        );
    }

    #[test]
    fn test_moonshot_cn_urls_normalize_to_official_ai_route() {
        let credential = StoredOpenAiCompatibleCredential {
            id: "moonshot-compatible".to_string(),
            label: "Moonshot / Kimi".to_string(),
            api_key: "sk-test".to_string(),
            base_url: "https://api.moonshot.cn/v1".to_string(),
            model: "kimi-k2.5".to_string(),
            transformers: Vec::new(),
            model_transformers: HashMap::new(),
        };

        assert!(uses_native_anthropic_route(&credential));
        assert_eq!(
            native_anthropic_base_url(&credential).as_deref(),
            Some("https://api.moonshot.ai/anthropic")
        );
    }

    #[test]
    fn test_known_native_provider_routes_require_https() {
        for (base_url, model) in [
            ("http://api.deepseek.com/anthropic", "deepseek-chat"),
            ("http://dashscope.aliyuncs.com/apps/anthropic", "qwen3-max"),
            ("http://api.moonshot.ai/anthropic", "kimi-k2.5"),
        ] {
            let credential = StoredOpenAiCompatibleCredential {
                id: "insecure".to_string(),
                label: "Insecure".to_string(),
                api_key: "sk-test".to_string(),
                base_url: base_url.to_string(),
                model: model.to_string(),
                transformers: Vec::new(),
                model_transformers: HashMap::new(),
            };

            assert!(!uses_native_anthropic_route(&credential));
            assert!(ensure_secure_known_provider_base_url(base_url).is_err());
        }

        for insecure_vertex in [
            "http://aiplatform.googleapis.com/v1/projects/p/locations/global/endpoints/openapi",
            "http://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/endpoints/openapi",
        ] {
            assert!(ensure_secure_known_provider_base_url(insecure_vertex).is_err());
        }

        assert!(ensure_secure_known_provider_base_url(
            "https://aiplatform.googleapis.com/v1/projects/p/locations/global/endpoints/openapi"
        )
        .is_ok());
        assert!(ensure_secure_known_provider_base_url(
            "https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/endpoints/openapi"
        )
        .is_ok());
        assert!(ensure_secure_known_provider_base_url("http://localhost:11434/v1").is_ok());
        assert!(ensure_secure_known_provider_base_url(
            "http://127.0.0.1:40641/aiplatform.googleapis.com/endpoints/openapi"
        )
        .is_ok());
    }

    #[test]
    fn test_provider_id_lookup_rejects_missing_provider() {
        let config = test_openai_compatible_auth_config();
        let error =
            openai_compatible_credential_by_id_from_config(&config, Some("missing")).unwrap_err();

        assert!(error.contains("Configured provider credential not found"));
    }

    #[test]
    fn test_openai_chat_completions_url_preserves_full_endpoint() {
        assert_eq!(
            openai_chat_completions_url("https://open.bigmodel.cn/api/paas/v4/chat/completions"),
            "https://open.bigmodel.cn/api/paas/v4/chat/completions"
        );
    }

    #[test]
    fn test_openai_chat_completions_url_supports_common_provider_roots() {
        assert_eq!(
            openai_chat_completions_url("https://dashscope.aliyuncs.com/compatible-mode/v1"),
            "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions"
        );
        assert_eq!(
            openai_chat_completions_url("https://generativelanguage.googleapis.com/v1beta/openai/"),
            "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
        );
        assert_eq!(
            openai_chat_completions_url("https://open.bigmodel.cn/api/paas/v4"),
            "https://open.bigmodel.cn/api/paas/v4/chat/completions"
        );
        assert_eq!(
            openai_chat_completions_url("https://api.deepseek.com"),
            "https://api.deepseek.com/chat/completions"
        );
        assert_eq!(
            openai_chat_completions_url(
                "https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global/endpoints/openapi"
            ),
            "https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global/endpoints/openapi/chat/completions"
        );
        assert_eq!(
            openai_chat_completions_url(
                "https://us-central1-aiplatform.googleapis.com/v1/projects/my-proj/locations/us-central1/endpoints/openapi"
            ),
            "https://us-central1-aiplatform.googleapis.com/v1/projects/my-proj/locations/us-central1/endpoints/openapi/chat/completions"
        );
    }

    #[test]
    fn test_anthropic_messages_url_matches_deepseek_native_base() {
        assert_eq!(
            anthropic_messages_url("https://api.deepseek.com/anthropic"),
            "https://api.deepseek.com/anthropic/v1/messages"
        );
        assert_eq!(
            anthropic_messages_url("https://api.deepseek.com/anthropic/v1"),
            "https://api.deepseek.com/anthropic/v1/messages"
        );
    }

    #[test]
    fn test_anthropic_response_has_message_content_with_thinking_block() {
        let response = serde_json::json!({
            "content": [{
                "type": "thinking",
                "thinking": "We need to output ok."
            }]
        });

        assert!(anthropic_response_has_message_content(&response));
    }

    #[test]
    fn test_anthropic_response_has_message_content_with_empty_content() {
        let response = serde_json::json!({});

        assert!(!anthropic_response_has_message_content(&response));
    }

    #[test]
    fn test_openai_chat_completions_url_keeps_generic_openai_default() {
        assert_eq!(
            openai_chat_completions_url("https://api.openai.com"),
            "https://api.openai.com/v1/chat/completions"
        );
        assert_eq!(
            openai_chat_completions_url("https://openrouter.ai/api/v1"),
            "https://openrouter.ai/api/v1/chat/completions"
        );
    }

    #[test]
    fn test_openai_chat_completions_url_supports_ollama_roots() {
        assert_eq!(
            openai_chat_completions_url("http://localhost:11434"),
            "http://localhost:11434/v1/chat/completions"
        );
        assert_eq!(
            openai_chat_completions_url("http://localhost:11434/v1"),
            "http://localhost:11434/v1/chat/completions"
        );
    }

    #[test]
    fn test_openai_models_url_matches_provider_roots() {
        assert_eq!(
            openai_models_url("https://dashscope.aliyuncs.com/compatible-mode/v1"),
            "https://dashscope.aliyuncs.com/compatible-mode/v1/models"
        );
        assert_eq!(
            openai_models_url("https://dashscope.aliyuncs.com/apps/anthropic"),
            "https://dashscope.aliyuncs.com/compatible-mode/v1/models"
        );
        assert_eq!(
            openai_models_url("https://api.moonshot.cn/anthropic"),
            "https://api.moonshot.ai/v1/models"
        );
        assert_eq!(
            openai_models_url("https://api.moonshot.ai/anthropic"),
            "https://api.moonshot.ai/v1/models"
        );
        assert_eq!(
            openai_models_url("https://generativelanguage.googleapis.com/v1beta/openai/"),
            "https://generativelanguage.googleapis.com/v1beta/openai/models"
        );
        assert_eq!(
            openai_models_url("https://open.bigmodel.cn/api/paas/v4/chat/completions"),
            "https://open.bigmodel.cn/api/paas/v4/models"
        );
        assert_eq!(
            openai_models_url("https://api.openai.com"),
            "https://api.openai.com/v1/models"
        );
        assert_eq!(
            openai_models_url("https://api.deepseek.com/anthropic"),
            "https://api.deepseek.com/models"
        );
        assert_eq!(
            openai_models_url("http://localhost:11434"),
            "http://localhost:11434/v1/models"
        );
        assert_eq!(
            openai_models_url("http://localhost:11434/v1"),
            "http://localhost:11434/v1/models"
        );
        assert_eq!(
            openai_models_url(
                "https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global/endpoints/openapi"
            ),
            "https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global/endpoints/openapi/models"
        );
        assert!(crate::google_auth::is_vertex_openai_compat_base_url(
            "https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global/endpoints/openapi"
        ));
        let curated = vertex_openai_compat_models();
        assert!(curated.iter().any(|m| m.id == "google/gemini-2.5-flash"));
        assert!(curated.iter().any(|m| m.id == "google/gemini-3.5-flash"));
        assert!(curated
            .iter()
            .any(|m| m.id == "google/gemini-3-pro-preview"));
        assert_eq!(
            normalize_openai_compatible_model_id(
                "models/gemini-3.5-flash",
                "https://generativelanguage.googleapis.com/v1beta/openai"
            ),
            "gemini-3.5-flash"
        );
        assert_eq!(
            normalize_openai_compatible_model_id(
                "models/custom-model",
                "https://api.example.com/v1"
            ),
            "models/custom-model"
        );
    }

    #[test]
    fn test_openai_compatible_api_key_can_be_empty_for_local_providers() {
        assert!(normalize_api_key("").is_err());
        assert_eq!(normalize_optional_api_key("").unwrap(), "");
        assert_eq!(normalize_optional_api_key(" ollama ").unwrap(), "ollama");
        assert!(normalize_optional_api_key("bad key").is_err());
    }

    #[test]
    fn test_openai_compatible_verification_body_uses_chat_messages_without_tools() {
        let body = openai_compatible_verification_body("qwen3-coder-plus");

        assert_eq!(body["model"], "qwen3-coder-plus");
        assert_eq!(body["stream"], false);
        assert_eq!(body["messages"][0]["role"], "user");
        assert!(body.get("tools").is_none());
        assert!(body.get("functions").is_none());
    }

    #[test]
    fn test_openai_compatible_verification_error_is_actionable() {
        let unauthorized = openai_compatible_verification_error(
            reqwest::StatusCode::UNAUTHORIZED,
            r#"{ "error": { "message": "bad key" } }"#,
            "https://api.example.com/v1",
            "bad-key",
        );
        assert!(unauthorized.contains("Invalid provider API key"));
        assert!(unauthorized.contains("bad key"));

        let vertex_api_key = openai_compatible_verification_error(
            reqwest::StatusCode::UNAUTHORIZED,
            "unsupported credential",
            "https://aiplatform.googleapis.com/v1/projects/p/locations/global/endpoints/openapi",
            "AIza-example",
        );
        assert!(vertex_api_key.contains("Vertex needs an OAuth access token"));
        assert!(vertex_api_key.contains("Gemini (AI Studio)"));
        assert!(vertex_api_key.contains("gcloud"));

        let not_found = openai_compatible_verification_error(
            reqwest::StatusCode::NOT_FOUND,
            "no model",
            "https://api.example.com/v1",
            "key",
        );
        assert!(not_found.contains("Base URL and model name"));

        let rate_limited = openai_compatible_verification_error(
            reqwest::StatusCode::TOO_MANY_REQUESTS,
            "",
            "https://api.example.com/v1",
            "key",
        );
        assert!(rate_limited.contains("rate limited"));

        let billing_exhausted = openai_compatible_verification_error(
            reqwest::StatusCode::TOO_MANY_REQUESTS,
            r#"[{ "error": { "code": 429, "message": "Your prepayment credits are depleted. Please go to AI Studio at https://ai.studio/projects to manage your project and billing.", "status": "RESOURCE_EXHAUSTED" } } ]"#,
            "https://generativelanguage.googleapis.com/v1beta/openai",
            "AIza-example",
        );
        assert!(billing_exhausted.contains("billing or prepaid credits are exhausted"));
        assert!(!billing_exhausted.contains("rate limited"));
        assert!(billing_exhausted.contains("prepayment credits are depleted"));
    }

    // --- create_command ---

    #[test]
    fn test_create_command_sets_args_and_cwd() {
        let args = vec!["--version".to_string()];
        let cmd =
            create_command("/usr/bin/claude", args, "/tmp/project", None).expect("create command");
        // Command is created 鈥?we can verify via its Debug representation
        let debug_str = format!("{:?}", cmd);
        assert!(debug_str.contains("--version"));
    }

    #[test]
    fn test_create_command_default_effort_level() {
        let cmd = create_command("/usr/bin/claude", vec![], "/tmp", None).expect("create command");
        let debug_str = format!("{:?}", cmd);
        // The env setup is internal; just verify the command is created
        assert!(debug_str.contains("claude"));
    }

    #[test]
    fn test_create_command_custom_effort_level() {
        let cmd = create_command("/usr/bin/claude", vec![], "/tmp", Some("high"))
            .expect("create command");
        let debug_str = format!("{:?}", cmd);
        assert!(debug_str.contains("claude"));
    }

    // --- clean_user_message_title edge cases ---

    #[test]
    fn test_clean_user_message_title_context_with_nested_brackets() {
        let text = "[File: main.tex]\n[Selection: @main.tex:1:1-5:10]\n\nWrite an abstract";
        let result = clean_user_message_title(text);
        assert_eq!(result, Some("Write an abstract".to_string()));
    }

    #[test]
    fn test_clean_user_message_title_only_context_no_body() {
        // After stripping context prefix, if it becomes an IDE tag, returns None
        let text = "[context info]\n\n<ide_something>hidden";
        let result = clean_user_message_title(text);
        assert_eq!(result, None);
    }

    #[test]
    fn test_clean_user_message_title_only_whitespace_after_strip() {
        let text = "[context]\n\n   ";
        let result = clean_user_message_title(text);
        assert_eq!(result, None);
    }

    #[test]
    fn test_clean_user_message_title_multibyte_truncation() {
        let text = "a".repeat(100);
        let result = clean_user_message_title(&text).unwrap();
        assert!(result.ends_with("..."));
        // 77 chars + "..." = 80 display chars
        assert_eq!(result.chars().count(), 80);
    }

    // --- get_sessions_dir edge cases ---

    #[test]
    fn test_get_sessions_dir_windows_path_style() {
        let result = get_sessions_dir("C:\\Users\\dev\\project").unwrap();
        let dir_name = result.file_name().unwrap().to_str().unwrap();
        assert_eq!(dir_name, "C--Users-dev-project");
    }

    #[test]
    fn test_get_sessions_dir_dots_and_underscores() {
        let result = get_sessions_dir("/home/user/.my_project.v2").unwrap();
        let dir_name = result.file_name().unwrap().to_str().unwrap();
        // dots and underscores are non-alphanumeric 鈫?replaced with '-'
        assert_eq!(dir_name, "-home-user--my-project-v2");
    }

    // --- extract_first_user_message integration tests ---

    #[test]
    fn test_extract_first_user_message_string_content() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.jsonl");
        let line = r#"{"type":"user","timestamp":"2024-01-01T00:00:00Z","message":{"content":"Fix the bibliography"}}"#;
        std::fs::write(&path, line).unwrap();

        let pb = PathBuf::from(&path);
        let (title, ts) = extract_first_user_message(&pb);
        assert_eq!(title.unwrap(), "Fix the bibliography");
        assert_eq!(ts.unwrap(), "2024-01-01T00:00:00Z");
    }

    #[test]
    fn test_extract_first_user_message_block_array_content() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.jsonl");
        let line = r#"{"type":"user","timestamp":"2024-02-01T00:00:00Z","message":{"content":[{"type":"text","text":"Rewrite the abstract"}]}}"#;
        std::fs::write(&path, line).unwrap();

        let pb = PathBuf::from(&path);
        let (title, ts) = extract_first_user_message(&pb);
        assert_eq!(title.unwrap(), "Rewrite the abstract");
        assert_eq!(ts.unwrap(), "2024-02-01T00:00:00Z");
    }

    #[test]
    fn test_extract_first_user_message_empty_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("empty.jsonl");
        std::fs::write(&path, "").unwrap();

        let pb = PathBuf::from(&path);
        let (title, ts) = extract_first_user_message(&pb);
        assert!(title.is_none());
        assert!(ts.is_none());
    }

    #[test]
    fn test_extract_first_user_message_no_user_messages() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.jsonl");
        let lines = r#"{"type":"system","subtype":"init","session_id":"abc"}
{"type":"assistant","message":{"content":"Hello"}}"#;
        std::fs::write(&path, lines).unwrap();

        let pb = PathBuf::from(&path);
        let (title, ts) = extract_first_user_message(&pb);
        assert!(title.is_none());
        assert!(ts.is_none());
    }

    #[test]
    fn test_extract_first_user_message_nonexistent_path() {
        let pb = PathBuf::from("/tmp/nonexistent_session_file_12345.jsonl");
        let (title, ts) = extract_first_user_message(&pb);
        assert!(title.is_none());
        assert!(ts.is_none());
    }

    #[test]
    fn test_extract_first_user_message_skips_ide_tags() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.jsonl");
        // First user message is an IDE tag (should skip), second is real
        let lines = r#"{"type":"user","timestamp":"2024-01-01T00:00:00Z","message":{"content":"<ide_context>data"}}
{"type":"user","timestamp":"2024-01-02T00:00:00Z","message":{"content":"Add a new section"}}"#;
        std::fs::write(&path, lines).unwrap();

        let pb = PathBuf::from(&path);
        let (title, ts) = extract_first_user_message(&pb);
        assert_eq!(title.unwrap(), "Add a new section");
        assert_eq!(ts.unwrap(), "2024-01-02T00:00:00Z");
    }

    #[test]
    fn test_sanitize_model_session_title_strips_wrappers() {
        let title = sanitize_model_session_title("`Title: FastVID Paper Revision`\nignored")
            .expect("title should be accepted");
        assert_eq!(title, "FastVID Paper Revision");
    }

    #[test]
    fn test_session_title_cache_survives_session_modification() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.jsonl");
        std::fs::write(&path, "").unwrap();

        write_session_title_cache(&path, 10, "Aftershock Modeling").unwrap();
        assert_eq!(
            read_session_title_cache(&path).unwrap(),
            "Aftershock Modeling"
        );
        assert_eq!(
            read_session_title_cache(&path).unwrap(),
            "Aftershock Modeling"
        );
    }

    #[test]
    fn test_session_excerpt_for_model_title_collects_displayable_turns() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.jsonl");
        let lines = r#"{"type":"user","message":{"content":"<ide_context>skip"}}
{"type":"user","message":{"content":[{"type":"text","text":"Please rewrite the FlashVID related work"}]}}
{"type":"assistant","message":{"content":[{"type":"text","text":"I will compare FlashVID with FastVID."}]}}"#;
        std::fs::write(&path, lines).unwrap();

        let excerpt = session_excerpt_for_model_title(&path).expect("excerpt should exist");
        assert!(!excerpt.contains("<ide_context>"));
        assert!(excerpt.contains("User: Please rewrite"));
        assert!(excerpt.contains("Assistant: I will compare"));
    }

    // --- claude_required_dirs ---

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn test_claude_required_dirs_has_all_paths() {
        let home = PathBuf::from("/Users/test");
        let dirs = claude_required_dirs(&home);
        assert_eq!(dirs.len(), 4);
        assert!(dirs.contains(&home.join(".local").join("bin")));
        assert!(dirs.contains(&home.join(".local").join("share").join("claude")));
        assert!(dirs.contains(&home.join(".local").join("state").join("claude")));
        assert!(dirs.contains(&home.join(".claude")));
    }

    #[test]
    fn test_unix_claude_candidate_paths_include_pnpm_locations() {
        let home = PathBuf::from("/Users/test");
        let paths =
            unix_claude_candidate_paths(&home, Some(std::ffi::OsString::from("/custom/pnpm")));
        assert!(paths.contains(&PathBuf::from("/custom/pnpm").join("claude")));
        assert!(paths.contains(&home.join("Library").join("pnpm").join("claude")));
        assert!(paths.contains(
            &home
                .join(".local")
                .join("share")
                .join("pnpm")
                .join("claude")
        ));
        assert!(paths.contains(&home.join(".pnpm").join("claude")));
        assert!(paths.contains(&home.join(".claude").join("local").join("claude")));
    }

    #[test]
    fn test_unix_claude_path_from_bin_dir_appends_claude() {
        assert_eq!(
            unix_claude_path_from_bin_dir("/custom/bin"),
            PathBuf::from("/custom/bin").join("claude")
        );
    }

    #[test]
    fn test_unix_claude_path_from_npm_prefix_appends_bin_claude() {
        assert_eq!(
            unix_claude_path_from_npm_prefix("/custom/prefix"),
            PathBuf::from("/custom/prefix").join("bin").join("claude")
        );
    }

    #[test]
    fn test_unix_known_pnpm_claude_paths_include_known_layouts() {
        let home = PathBuf::from("/Users/test");
        let paths = unix_known_pnpm_claude_paths(&home);
        assert!(paths.contains(&home.join("Library").join("pnpm").join("claude")));
        assert!(paths.contains(
            &home
                .join("Library")
                .join("pnpm")
                .join("global")
                .join("bin")
                .join("claude")
        ));
        assert!(paths.contains(
            &home
                .join(".local")
                .join("share")
                .join("pnpm")
                .join("claude")
        ));
        assert!(paths.contains(
            &home
                .join(".local")
                .join("share")
                .join("pnpm")
                .join("global")
                .join("bin")
                .join("claude")
        ));
        assert!(paths.contains(&home.join(".pnpm").join("claude")));
        assert!(paths.contains(&home.join(".pnpm").join("global").join("bin").join("claude")));
    }

    #[test]
    fn test_unix_extra_tool_dirs_include_pnpm_dirs() {
        let home = PathBuf::from("/Users/test");
        let dirs = unix_extra_tool_dirs(&home, Some(std::ffi::OsString::from("/custom/pnpm")));
        assert_eq!(dirs.first(), Some(&PathBuf::from("/custom/pnpm")));
        assert!(dirs.contains(&home.join("Library").join("pnpm")));
        assert!(dirs.contains(&home.join("Library").join("pnpm").join("global").join("bin")));
        assert!(dirs.contains(&home.join(".local").join("share").join("pnpm")));
        assert!(dirs.contains(
            &home
                .join(".local")
                .join("share")
                .join("pnpm")
                .join("global")
                .join("bin")
        ));
        assert!(dirs.contains(&home.join(".pnpm")));
        assert!(dirs.contains(&home.join(".pnpm").join("global").join("bin")));
    }

    // --- try_create_dirs ---

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn test_try_create_dirs_succeeds_in_temp() {
        let tmp = tempfile::tempdir().unwrap();
        let dirs = vec![tmp.path().join("a").join("b"), tmp.path().join("c")];
        assert!(try_create_dirs(&dirs));
        assert!(dirs[0].exists());
        assert!(dirs[1].exists());
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn test_try_create_dirs_fails_for_invalid_path() {
        let dirs = vec![PathBuf::from("/nonexistent_root_path/test/dir")];
        assert!(!try_create_dirs(&dirs));
    }

    // --- verify_dirs_writable ---

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn test_verify_dirs_writable_success() {
        let tmp = tempfile::tempdir().unwrap();
        let dirs = vec![tmp.path().to_path_buf()];
        assert!(verify_dirs_writable(&dirs).is_ok());
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn test_verify_dirs_writable_nonexistent() {
        let dirs = vec![PathBuf::from("/tmp/nonexistent_dir_prism_test_12345")];
        let result = verify_dirs_writable(&dirs);
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("does not exist"));
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn test_verify_dirs_writable_cleans_up_test_file() {
        let tmp = tempfile::tempdir().unwrap();
        let dirs = vec![tmp.path().to_path_buf()];
        verify_dirs_writable(&dirs).unwrap();
        // The .prism_write_test file should be cleaned up
        assert!(!tmp.path().join(".prism_write_test").exists());
    }

    // --- build_elevation_script ---

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn test_build_elevation_script_format() {
        let dirs = vec![
            PathBuf::from("/Users/test/.local/bin"),
            PathBuf::from("/Users/test/.claude"),
        ];
        let script = build_elevation_script(
            &dirs,
            "testuser",
            std::path::Path::new("/Users/test/.local"),
        )
        .unwrap();
        assert!(script.contains("mkdir -p"));
        assert!(script.contains("'/Users/test/.local/bin'"));
        assert!(script.contains("'/Users/test/.claude'"));
        assert!(script.contains("chown -R testuser"));
        assert!(script.contains("'/Users/test/.local'"));
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn test_build_elevation_script_handles_spaces_in_path() {
        let dirs = vec![PathBuf::from("/Users/my user/.local/bin")];
        let script = build_elevation_script(
            &dirs,
            "myuser",
            std::path::Path::new("/Users/my user/.local"),
        )
        .unwrap();
        // Paths are single-quoted to handle spaces
        assert!(script.contains("'/Users/my user/.local/bin'"));
        assert!(script.contains("'/Users/my user/.local'"));
    }

    #[test]
    fn corrupt_auth_file_is_reported_and_not_reset() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("anthropic-auth.json");
        let garbage = b"{not-json";
        std::fs::write(&path, garbage).expect("seed corrupt file");

        let err = match read_auth_config_file(&path) {
            Err(err) => err,
            Ok(_) => panic!("parse error expected"),
        };
        assert!(
            err.to_ascii_lowercase().contains("parse"),
            "parse error must surface, got {err}"
        );
        assert_eq!(std::fs::read(&path).expect("read"), garbage);

        let update_err = match read_auth_config_file_for_update(&path) {
            Err(err) => err,
            Ok(_) => panic!("update must not reset a corrupt file"),
        };
        assert!(
            update_err.to_ascii_lowercase().contains("parse"),
            "update must report the parse error, got {update_err}"
        );
        assert_eq!(
            std::fs::read(&path).expect("previous bytes"),
            garbage,
            "a corrupt file must stay in place"
        );
    }

    #[test]
    fn auth_file_kill_between_open_and_write_keeps_previous() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("anthropic-auth.json");
        let previous = br#"{"anthropic_api_key":"test-key-not-a-secret","anthropic_base_url":"https://example.test/v1"}"#;
        atomic_write_private_file(&path, previous).expect("seed");

        let (file, tmp) = create_auth_temp_file(&path).expect("open temp");
        drop(file);
        assert_eq!(
            std::fs::read(&path).expect("destination"),
            previous,
            "killing after open and before write must not replace the previous file"
        );
        assert_ne!(tmp, path);
        let _ = std::fs::remove_file(&tmp);
    }

    #[test]
    fn atomic_auth_write_round_trips_and_is_owner_only() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("anthropic-auth.json");
        let body = br#"{"anthropic_api_key":"test-key-not-a-secret","anthropic_base_url":"https://example.test/v1"}"#;
        atomic_write_private_file(&path, body).expect("write");
        assert_eq!(std::fs::read(&path).expect("read"), body);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).expect("meta").permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        let cred = match stored_claude_credential_at(&path) {
            Ok(Some(cred)) => cred,
            Ok(None) => panic!("stored key missing"),
            Err(err) => panic!("auth file should parse: {err}"),
        };
        assert_eq!(cred.api_key, "test-key-not-a-secret");
    }

    #[test]
    fn stored_credential_parse_error_is_not_a_missing_key() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("anthropic-auth.json");
        std::fs::write(&path, b"{").expect("corrupt");
        let err = match stored_claude_credential_at(&path) {
            Err(err) => err,
            Ok(_) => panic!("parse error must not look like a missing key"),
        };
        assert!(err.to_ascii_lowercase().contains("parse"), "got {err}");

        std::fs::write(&path, b"{}").expect("empty object");
        match stored_claude_credential_at(&path) {
            Ok(None) => {}
            Ok(Some(_)) => panic!("empty config must not invent a key"),
            Err(err) => panic!("valid file must not be a parse error: {err}"),
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn print_child_that_never_reads_stdin_times_out() {
        let mut cmd = tokio::process::Command::new("sh");
        // Stdout is closed so a finished stdin write cannot look like success.
        // Stdin stays open and unread, so the prompt write blocks until timeout.
        cmd.args(["-c", "exec 1>&-; sleep 30"]);
        cmd.stdin(std::process::Stdio::piped());
        cmd.stdout(std::process::Stdio::piped());
        cmd.stderr(std::process::Stdio::null());
        cmd.kill_on_drop(true);
        let mut child = cmd.spawn().expect("sleep");
        let started = std::time::Instant::now();
        let err = finish_claude_print_child(
            &mut child,
            Some("x".repeat(8 * 1024 * 1024)),
            std::time::Duration::from_secs(2),
            None,
            None,
            1024 * 1024,
        )
        .await
        .expect_err("blocked stdin write must time out");
        assert!(err.contains("E_CLI_TIMEOUT"), "expected timeout, got {err}");
        assert!(started.elapsed() < std::time::Duration::from_secs(10));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn print_child_stdin_write_error_is_not_discarded() {
        let mut cmd = tokio::process::Command::new("sh");
        cmd.args(["-c", "exec 0<&-; sleep 30"]);
        cmd.stdin(std::process::Stdio::piped());
        cmd.stdout(std::process::Stdio::piped());
        cmd.stderr(std::process::Stdio::null());
        cmd.kill_on_drop(true);
        let mut child = cmd.spawn().expect("sh");
        let started = std::time::Instant::now();
        let err = finish_claude_print_child(
            &mut child,
            Some("x".repeat(8 * 1024 * 1024)),
            std::time::Duration::from_secs(5),
            None,
            None,
            1024 * 1024,
        )
        .await
        .expect_err("broken pipe");
        assert!(
            err.contains("Failed to write Claude Code prompt")
                || err.contains("Failed to close Claude Code prompt stream"),
            "stdin errors must propagate, got {err}"
        );
        assert!(
            !err.contains("E_CLI_TIMEOUT"),
            "a write failure must not be ignored until timeout: {err}"
        );
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn print_child_shutdown_lets_the_fake_child_finish() {
        let mut cmd = tokio::process::Command::new("sh");
        cmd.args([
            "-c",
            r#"cat >/dev/null; printf '%s' '{"result":"ok-from-fake"}'"#,
        ]);
        cmd.stdin(std::process::Stdio::piped());
        cmd.stdout(std::process::Stdio::piped());
        cmd.stderr(std::process::Stdio::null());
        cmd.kill_on_drop(true);
        let mut child = cmd.spawn().expect("sh");
        let text = finish_claude_print_child(
            &mut child,
            Some("prompt-from-test".to_string()),
            std::time::Duration::from_secs(5),
            None,
            None,
            1024 * 1024,
        )
        .await
        .expect("fake child result");
        assert_eq!(text, "ok-from-fake");
    }

    fn adv_cred_production_source() -> &'static str {
        include_str!("claude.rs")
            .split("#[cfg(test)]\nmod tests {")
            .next()
            .expect("production source precedes tests")
    }

    fn adv_cred_code_without_comments(line: &str) -> &str {
        line.split("//").next().unwrap_or(line)
    }

    /// Every Claude argv composition, including ones that do not go through
    /// `common_claude_args` alone. A later push of the permission-skip flag
    /// has to show up here or in the production source scan.
    fn adv_cred_every_claude_argv(cwd: &str) -> Vec<(&'static str, Vec<String>)> {
        let common = common_claude_args(cwd);
        let print = claude_print_args(Some("stay on the page"));
        let (print_transported, _) = with_prompt_transport(print, "prompt-body".to_string());
        let (mut execute, _) = with_prompt_transport(Vec::new(), "prompt-body".to_string());
        execute.push("--model".to_string());
        execute.push("sonnet".to_string());
        execute.extend(common.clone());
        let (mut continue_args, _) =
            with_prompt_transport(vec!["-c".to_string()], "prompt-body".to_string());
        continue_args.extend(common.clone());
        let (mut resume_args, _) = with_prompt_transport(
            vec!["--resume".to_string(), "session-id".to_string()],
            "prompt-body".to_string(),
        );
        resume_args.extend(common.clone());
        let (mut proxy_args, _) =
            with_prompt_transport(vec!["-c".to_string()], "prompt-body".to_string());
        proxy_args.push("--model".to_string());
        proxy_args.push("sonnet".to_string());
        proxy_args.extend(common.clone());
        vec![
            ("common_claude_args", common),
            ("complete_claude_print", print_transported),
            ("execute_claude_code", execute),
            ("continue_claude_code", continue_args),
            ("resume_claude_code", resume_args),
            ("execute_openai_compatible_via_claude_proxy", proxy_args),
        ]
    }

    #[test]
    fn adv_cred_no_argv_builder_passes_skip_permissions() {
        let cwd = std::env::temp_dir().join("devprism_adv_cred_args");
        let cwd = cwd.to_str().expect("utf8 temp");
        for (name, args) in adv_cred_every_claude_argv(cwd) {
            assert!(
                !args
                    .iter()
                    .any(|arg| arg == "--dangerously-skip-permissions"),
                "{name} still passes --dangerously-skip-permissions: {args:?}"
            );
        }
        let print = adv_cred_every_claude_argv(cwd)
            .into_iter()
            .find(|(name, _)| *name == "complete_claude_print")
            .expect("print argv")
            .1;
        assert!(
            print
                .windows(2)
                .any(|pair| pair[0] == "--tools" && pair[1].is_empty()),
            "print argv lost the empty --tools value: {print:?}"
        );
        for line in adv_cred_production_source().lines() {
            let code = adv_cred_code_without_comments(line);
            assert!(
                !code.contains("dangerously-skip-permissions"),
                "production argv builder still mentions the flag outside a comment: {line}"
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn adv_cred_print_empty_tools_survives_process_argv() {
        let dir = tempfile::tempdir().expect("tempdir");
        let script = dir.path().join("dump-argv.sh");
        let dump = dir.path().join("argv.bin");
        std::fs::write(
            &script,
            "#!/bin/sh\nprintf '%s\\0' \"$@\" > \"$DUMP_ARGV\"\n",
        )
        .expect("script");
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&script).expect("meta").permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&script, perms).expect("chmod");

        let (_, argv) = adv_cred_every_claude_argv(dir.path().to_str().expect("utf8"))
            .into_iter()
            .find(|(name, _)| *name == "complete_claude_print")
            .expect("print argv");
        let argv: Vec<String> = argv.iter().map(|arg| strip_nul(arg).into_owned()).collect();
        let mut cmd = tokio::process::Command::new(&script);
        cmd.args(&argv);
        cmd.env("DUMP_ARGV", &dump);
        cmd.current_dir(dir.path());
        let status = cmd.status().await.expect("dump argv");
        assert!(status.success(), "dump script failed");
        let bytes = std::fs::read(&dump).expect("argv dump");
        let mut slots: Vec<String> = bytes
            .split(|byte| *byte == 0)
            .map(|slot| String::from_utf8(slot.to_vec()).expect("argv utf8"))
            .collect();
        if slots.last().is_some_and(|slot| slot.is_empty()) {
            slots.pop();
        }
        assert!(
            slots
                .windows(2)
                .any(|pair| pair[0] == "--tools" && pair[1].is_empty()),
            "empty --tools value was stripped from the spawned argv: {slots:?}"
        );
        assert!(
            !slots
                .iter()
                .any(|arg| arg == "--dangerously-skip-permissions"),
            "spawned print argv contains the permission-skip flag: {slots:?}"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn adv_cred_unread_stdin_times_out_without_hanging() {
        let mut cmd = tokio::process::Command::new("sh");
        cmd.args(["-c", "exec 1>&-; sleep 3600"]);
        cmd.stdin(std::process::Stdio::piped());
        cmd.stdout(std::process::Stdio::piped());
        cmd.stderr(std::process::Stdio::null());
        cmd.kill_on_drop(true);
        let mut child = cmd.spawn().expect("sleep");
        let started = std::time::Instant::now();
        let bounded = tokio::time::timeout(
            std::time::Duration::from_secs(8),
            finish_claude_print_child(
                &mut child,
                Some("x".repeat(8 * 1024 * 1024)),
                std::time::Duration::from_secs(1),
                None,
                None,
                1024 * 1024,
            ),
        )
        .await;
        let err = match bounded {
            Ok(result) => result.expect_err("a child that never reads stdin must time out"),
            Err(_) => panic!("finish_claude_print_child hung past the outer bound"),
        };
        assert!(
            err.contains("E_CLI_TIMEOUT"),
            "expected a timeout error, got {err}"
        );
        assert!(started.elapsed() < std::time::Duration::from_secs(8));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn adv_cred_short_stdin_write_error_surfaces() {
        let mut cmd = tokio::process::Command::new("sh");
        // Read one byte, then close stdin. write_all must surface the short
        // write / broken pipe instead of waiting out the timeout.
        cmd.args([
            "-c",
            "dd ibs=1 count=1 of=/dev/null 2>/dev/null; exec 0<&-; sleep 3600",
        ]);
        cmd.stdin(std::process::Stdio::piped());
        cmd.stdout(std::process::Stdio::piped());
        cmd.stderr(std::process::Stdio::null());
        cmd.kill_on_drop(true);
        let mut child = cmd.spawn().expect("sh");
        let bounded = tokio::time::timeout(
            std::time::Duration::from_secs(8),
            finish_claude_print_child(
                &mut child,
                Some("y".repeat(256 * 1024)),
                std::time::Duration::from_secs(5),
                None,
                None,
                1024 * 1024,
            ),
        )
        .await;
        let err = match bounded {
            Ok(result) => result.expect_err("broken pipe must not look like success"),
            Err(_) => panic!("stdin write error was discarded and the wait hung"),
        };
        assert!(
            err.contains("Failed to write Claude Code prompt")
                || err.contains("Failed to close Claude Code prompt stream"),
            "stdin write error must surface, got {err}"
        );
        assert!(
            !err.contains("E_CLI_TIMEOUT"),
            "a short write must not be ignored until timeout: {err}"
        );
    }

    #[test]
    fn adv_cred_partial_write_dropped_before_rename_keeps_previous_bytes() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("anthropic-auth.json");
        let previous = br#"{"anthropic_api_key":"test-key-not-a-secret","anthropic_base_url":"https://example.test/v1"}"#;
        std::fs::write(&path, previous).expect("seed");

        let (mut file, tmp) = create_auth_temp_file(&path).expect("temp");
        file.write_all(br#"{"anthropic_api_key":"replacement""#)
            .expect("partial write");
        file.flush().expect("flush");
        drop(file);
        std::fs::remove_file(&tmp).expect("drop temp file before rename");

        let err = replace_auth_file(&tmp, &path).expect_err("missing temp must be an error");
        assert!(!err.is_empty(), "recovery error must be visible");
        assert_eq!(std::fs::read(&path).expect("dest"), previous);
        assert_ne!(std::fs::read(&path).expect("dest"), b"{}");
        assert_ne!(std::fs::read(&path).expect("dest"), b"");
    }

    #[test]
    fn adv_cred_corrupt_json_is_not_replaced_with_empty_valid_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("anthropic-auth.json");
        let garbage = b"{not-json test-key-not-a-secret";
        std::fs::write(&path, garbage).expect("seed");

        let err = match read_auth_config_file_for_update(&path) {
            Err(err) => err,
            Ok(_) => panic!("corrupt auth file recovery must be an error the caller can see"),
        };
        assert!(
            err.to_ascii_lowercase().contains("parse"),
            "expected a visible parse error, got {err}"
        );
        assert_eq!(std::fs::read(&path).expect("bytes"), garbage);
        assert!(
            serde_json::from_slice::<serde_json::Value>(&std::fs::read(&path).expect("bytes"))
                .is_err(),
            "corrupt file must not become valid JSON"
        );
    }

    #[test]
    fn adv_cred_parse_errors_are_not_reported_as_no_key() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("anthropic-auth.json");
        let cases: &[(&[u8], &str)] = &[
            (br"{", "truncated object"),
            (
                br#"{"anthropic_api_key":"sk-ant-test-key-not-a-secret""#,
                "truncated after key",
            ),
            (b"\"test-key-not-a-secret\"", "json string"),
            (b"null", "json null"),
            (b"1", "json number"),
            (b"[]", "json array"),
            (
                br#"["claude-code","sk-ant-test-key-not-a-secret"]"#,
                "json array in field order",
            ),
            (
                br#"{"anthropic_api_key":["test-key-not-a-secret"]}"#,
                "key is an array",
            ),
            (br#"{"anthropic_api_key":1}"#, "key is a number"),
            (
                b"{\"anthropic_api_key\":\"test-key-not-a-secret\xff\"}",
                "key is not valid utf-8",
            ),
        ];
        for (bytes, label) in cases {
            std::fs::write(&path, bytes).unwrap_or_else(|err| panic!("{label}: {err}"));
            match stored_claude_credential_at(&path) {
                Err(err) => {
                    assert!(
                        !err.to_ascii_lowercase().contains("no key"),
                        "{label} was worded as a missing key: {err}"
                    );
                    assert!(!err.is_empty(), "{label}");
                }
                Ok(None) => panic!("{label}: parse or read failure reported as no key"),
                Ok(Some(cred)) => panic!("{label}: invented key {}", cred.api_key),
            }
            assert_eq!(std::fs::read(&path).expect("unchanged"), *bytes, "{label}");
        }

        std::fs::write(
            &path,
            br#"{"anthropic_api_key":"sk-ant-test-key-not-a-secret"}"#,
        )
        .expect("valid");
        match stored_claude_credential_at(&path) {
            Ok(Some(cred)) => assert_eq!(cred.api_key, "sk-ant-test-key-not-a-secret"),
            Ok(None) => panic!("a real stored key must not be reported as no key"),
            Err(err) => panic!("valid auth file must parse: {err}"),
        }

        std::fs::write(&path, b"{}").expect("object with no key");
        match stored_claude_credential_at(&path) {
            Ok(None) => {}
            Ok(Some(cred)) => panic!("object with no key invented {}", cred.api_key),
            Err(err) => panic!("a valid object with no key may still be no key, got {err}"),
        }
    }

    #[test]
    fn adv_cred_windows_acl_source_is_owner_only() {
        let src = adv_cred_production_source();
        let start = src
            .find("fn restrict_auth_file_to_owner_windows")
            .expect("windows acl function");
        let rest = &src[start..];
        let end = rest
            .find("\n/// Serializes every auth-config")
            .expect("function end");
        let body = &rest[..end];
        let code_lines = body
            .lines()
            .filter(|line| {
                let trimmed = adv_cred_code_without_comments(line).trim();
                !trimmed.is_empty()
            })
            .count();
        assert!(code_lines > 20, "windows acl looks empty: {body}");
        assert!(body.contains("SetNamedSecurityInfoW"), "{body}");
        assert!(
            body.contains("SetEntriesInAclW(1,"),
            "acl must be a single entry"
        );
        assert!(body.contains("PROTECTED_DACL_SECURITY_INFORMATION"));
        assert!(body.contains("TOKEN_USER"));
        assert!(body.contains("TRUSTEE_IS_USER"));
        let lower = body.to_ascii_lowercase();
        assert!(!lower.contains("everyone"), "acl names Everyone");
        assert!(!body.contains("S-1-1-0"), "acl grants World");
        assert!(!lower.contains("builtin"), "acl names a builtin group");
    }

    #[cfg(windows)]
    #[test]
    fn adv_cred_windows_acl_compiles_against_a_temp_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("anthropic-auth.json");
        let body = br#"{"anthropic_api_key":"test-key-not-a-secret"}"#;
        std::fs::write(&path, body).expect("seed");
        restrict_auth_file_to_owner_windows(&path).expect("owner-only acl");
        assert_eq!(std::fs::read(&path).expect("unchanged"), body);
    }

    #[test]
    fn adv2_cred_non_object_auth_json_is_a_parse_error() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("anthropic-auth.json");
        let cases: &[(&[u8], &str)] = &[
            (b"[]", "empty array"),
            (b"[null]", "array of null"),
            (b"[{}]", "array of empty object"),
            (
                br#"["claude-code","test-key-not-a-secret"]"#,
                "positional string array",
            ),
            (
                br#"[{"anthropic_api_key":"test-key-not-a-secret"}]"#,
                "array wrapping the key object",
            ),
            (b"\"test-key-not-a-secret\"", "top-level string"),
            (b"1", "top-level number"),
            (b"0", "top-level zero"),
            (b"-2.5", "top-level negative number"),
            (b"{", "truncated object"),
            (b"\xef\xbb\xbf[]", "bom then empty array"),
        ];
        for (bytes, label) in cases {
            std::fs::write(&path, bytes).unwrap_or_else(|err| panic!("{label}: {err}"));
            match stored_claude_credential_at(&path) {
                Err(err) => {
                    let lower = err.to_ascii_lowercase();
                    assert!(
                        lower.contains("parse") || lower.contains("read"),
                        "{label}: expected a parse error, got {err}"
                    );
                    assert!(
                        !lower.contains("no key"),
                        "{label}: worded as a missing key: {err}"
                    );
                }
                Ok(None) => panic!("{label}: reported as no key"),
                Ok(Some(cred)) => panic!("{label}: stored key {}", cred.api_key),
            }
            assert_eq!(std::fs::read(&path).expect("unchanged"), *bytes, "{label}");
        }

        std::fs::write(&path, b"{}").expect("object with no key");
        match stored_claude_credential_at(&path) {
            Ok(None) => {}
            Ok(Some(cred)) => panic!("object with no key invented {}", cred.api_key),
            Err(err) => panic!("a valid object with no key may still be no key, got {err}"),
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn adv2_cred_small_unread_stdin_with_open_stdout_times_out() {
        let mut cmd = tokio::process::Command::new("sh");
        cmd.args(["-c", "sleep 3600"]);
        cmd.stdin(std::process::Stdio::piped());
        cmd.stdout(std::process::Stdio::piped());
        cmd.stderr(std::process::Stdio::null());
        cmd.kill_on_drop(true);
        let mut child = cmd.spawn().expect("sleep");
        let started = std::time::Instant::now();
        let bounded = tokio::time::timeout(
            std::time::Duration::from_secs(8),
            finish_claude_print_child(
                &mut child,
                Some("x".to_string()),
                std::time::Duration::from_secs(1),
                None,
                None,
                1024 * 1024,
            ),
        )
        .await;
        let err = match bounded {
            Ok(result) => result.expect_err("a child that never reads stdin must time out"),
            Err(_) => panic!("finish_claude_print_child hung past the outer bound"),
        };
        assert!(
            err.contains("E_CLI_TIMEOUT"),
            "expected a timeout error, got {err}"
        );
        assert!(started.elapsed() < std::time::Duration::from_secs(8));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn adv2_cred_small_unread_stdin_with_closed_stdout_times_out() {
        let mut cmd = tokio::process::Command::new("sh");
        cmd.args(["-c", "exec 1>&-; sleep 3600"]);
        cmd.stdin(std::process::Stdio::piped());
        cmd.stdout(std::process::Stdio::piped());
        cmd.stderr(std::process::Stdio::null());
        cmd.kill_on_drop(true);
        let mut child = cmd.spawn().expect("sleep");
        let started = std::time::Instant::now();
        let bounded = tokio::time::timeout(
            std::time::Duration::from_secs(8),
            finish_claude_print_child(
                &mut child,
                Some("x".to_string()),
                std::time::Duration::from_secs(1),
                None,
                None,
                1024 * 1024,
            ),
        )
        .await;
        let err = match bounded {
            Ok(result) => result.expect_err("a child that never reads stdin must time out"),
            Err(_) => panic!("finish_claude_print_child hung past the outer bound"),
        };
        assert!(
            err.contains("E_CLI_TIMEOUT"),
            "expected a timeout error, got {err}"
        );
        assert!(started.elapsed() < std::time::Duration::from_secs(8));
    }

    #[cfg(unix)]
    fn adv3_process_running(pid: i32) -> bool {
        if pid <= 1 {
            return false;
        }
        let output = std::process::Command::new("ps")
            .args(["-o", "stat=", "-p", &pid.to_string()])
            .output();
        match output {
            Ok(output) if output.status.success() => {
                let stat = String::from_utf8_lossy(&output.stdout);
                let stat = stat.trim();
                !stat.is_empty() && !stat.starts_with('Z')
            }
            _ => false,
        }
    }

    #[cfg(unix)]
    fn adv3_kill_pid(pid: i32) {
        if pid > 1 {
            unsafe {
                libc::kill(pid, libc::SIGKILL);
            }
        }
    }

    /// `ps` can still see a pid for a few milliseconds after it is reaped.
    #[cfg(unix)]
    async fn adv3_wait_until_stopped(pid: i32) -> bool {
        for _ in 0..15 {
            if !adv3_process_running(pid) {
                return true;
            }
            tokio::time::sleep(std::time::Duration::from_millis(40)).await;
        }
        !adv3_process_running(pid)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn adv3_cred_closed_stdout_exec_sleep_is_reaped_on_timeout() {
        let mut cmd = tokio::process::Command::new("sh");
        cmd.args(["-c", "exec 1>&-; sleep 3600"]);
        cmd.stdin(std::process::Stdio::piped());
        cmd.stdout(std::process::Stdio::piped());
        cmd.stderr(std::process::Stdio::null());
        cmd.kill_on_drop(true);
        let mut child = cmd.spawn().expect("sleep");
        let child_pid = child.id().expect("child pid") as i32;
        let started = std::time::Instant::now();
        let bounded = tokio::time::timeout(
            std::time::Duration::from_secs(8),
            finish_claude_print_child(
                &mut child,
                Some("x".to_string()),
                std::time::Duration::from_secs(1),
                None,
                None,
                1024 * 1024,
            ),
        )
        .await;
        let err = match bounded {
            Ok(result) => result.expect_err("closed stdout and a live sleep must time out"),
            Err(_) => {
                adv3_kill_pid(child_pid);
                panic!("finish_claude_print_child hung past the outer bound");
            }
        };
        let elapsed = started.elapsed();
        let gone = adv3_wait_until_stopped(child_pid).await;
        if !gone {
            adv3_kill_pid(child_pid);
        }
        assert!(
            err.contains("E_CLI_TIMEOUT"),
            "expected a timeout error, got {err}"
        );
        assert!(
            elapsed < std::time::Duration::from_secs(8),
            "timeout return took {elapsed:?}, not well under 8s"
        );
        assert!(
            gone,
            "exec sleep pid {child_pid} still running after timeout return"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn adv3_cred_shell_wait_leaves_no_sleep_grandchild() {
        let dir = tempfile::tempdir().expect("tempdir");
        let pid_path = dir.path().join("sleep.pid");
        let script = format!(
            "sleep 3600 >/dev/null & echo $! > '{}'; exec 1>&-; wait",
            pid_path.display()
        );
        let mut cmd = tokio::process::Command::new("sh");
        cmd.args(["-c", &script]);
        cmd.stdin(std::process::Stdio::piped());
        cmd.stdout(std::process::Stdio::piped());
        cmd.stderr(std::process::Stdio::null());
        cmd.kill_on_drop(true);
        let mut child = cmd.spawn().expect("shell");
        let shell_pid = child.id().expect("shell pid") as i32;
        let started = std::time::Instant::now();
        let finish = finish_claude_print_child(
            &mut child,
            Some("x".to_string()),
            std::time::Duration::from_secs(1),
            None,
            None,
            1024 * 1024,
        );
        tokio::pin!(finish);
        let mut sleep_pid = 0i32;
        let mut saw_two_live = false;
        let err = loop {
            tokio::select! {
                result = &mut finish => {
                    break result;
                }
                _ = tokio::time::sleep(std::time::Duration::from_millis(40)) => {
                    if sleep_pid == 0 {
                        if let Ok(text) = std::fs::read_to_string(&pid_path) {
                            sleep_pid = text.trim().parse::<i32>().unwrap_or(0);
                        }
                    }
                    if sleep_pid > 1
                        && sleep_pid != shell_pid
                        && adv3_process_running(sleep_pid)
                        && adv3_process_running(shell_pid)
                    {
                        saw_two_live = true;
                    }
                    if started.elapsed() >= std::time::Duration::from_secs(8) {
                        adv3_kill_pid(sleep_pid);
                        adv3_kill_pid(shell_pid);
                        panic!("finish_claude_print_child hung past the outer bound");
                    }
                }
            }
        };
        let err = err.expect_err("shell blocked in wait must time out");
        let elapsed = started.elapsed();
        if sleep_pid == 0 {
            if let Ok(text) = std::fs::read_to_string(&pid_path) {
                sleep_pid = text.trim().parse::<i32>().unwrap_or(0);
            }
        }
        let sleep_gone = adv3_wait_until_stopped(sleep_pid).await;
        if !sleep_gone {
            adv3_kill_pid(sleep_pid);
        }
        adv3_kill_pid(shell_pid);
        assert!(
            saw_two_live,
            "construction was not a live shell {shell_pid} plus a different sleep {sleep_pid}"
        );
        assert!(
            err.contains("E_CLI_TIMEOUT"),
            "expected a timeout error, got {err}"
        );
        assert!(
            elapsed < std::time::Duration::from_secs(8),
            "timeout return took {elapsed:?}, not well under 8s"
        );
        assert!(
            sleep_pid > 1 && sleep_pid != shell_pid,
            "sleep pid {sleep_pid} is not a different process from shell {shell_pid}"
        );
        assert!(
            sleep_gone,
            "sleep pid {sleep_pid} still running after the shell timed out"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn adv3_cred_fast_exit_after_one_byte_is_not_a_timeout() {
        let mut cmd = tokio::process::Command::new("sh");
        cmd.args([
            "-c",
            "read dummy; printf '%s' '{\"result\":\"ok-fast\"}'; exit 0",
        ]);
        cmd.stdin(std::process::Stdio::piped());
        cmd.stdout(std::process::Stdio::piped());
        cmd.stderr(std::process::Stdio::null());
        cmd.kill_on_drop(true);
        let mut child = cmd.spawn().expect("sh");
        let started = std::time::Instant::now();
        let bounded = tokio::time::timeout(
            std::time::Duration::from_secs(8),
            finish_claude_print_child(
                &mut child,
                Some("x".to_string()),
                std::time::Duration::from_secs(5),
                None,
                None,
                1024 * 1024,
            ),
        )
        .await;
        let elapsed = started.elapsed();
        let result = match bounded {
            Ok(result) => result,
            Err(_) => panic!("finish_claude_print_child hung past the outer bound"),
        };
        match &result {
            Ok(text) => assert_eq!(text, "ok-fast"),
            Err(err) => {
                assert!(
                    !err.contains("E_CLI_TIMEOUT"),
                    "a fast exit 0 was reported as a timeout after {elapsed:?}: {err}"
                );
                let parsed = extract_claude_print_result("{\"result\":\"ok-fast\"}");
                assert_eq!(
                    parsed.ok().as_deref(),
                    Some(err.as_str()),
                    "fast exit must be Ok or that extract error, got {err}"
                );
            }
        }
        assert!(
            elapsed < std::time::Duration::from_secs(5),
            "fast success took {elapsed:?}, not well under the 5s timeout"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn adv3_cred_cancel_during_wait_reaps_closed_stdout_sleep() {
        let mut cmd = tokio::process::Command::new("sh");
        cmd.args(["-c", "exec 1>&-; sleep 3600"]);
        cmd.stdin(std::process::Stdio::piped());
        cmd.stdout(std::process::Stdio::piped());
        cmd.stderr(std::process::Stdio::null());
        cmd.kill_on_drop(true);
        let mut child = cmd.spawn().expect("sleep");
        let child_pid = child.id().expect("child pid") as i32;
        let notify = std::sync::Arc::new(tokio::sync::Notify::new());
        let notify_later = std::sync::Arc::clone(&notify);
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            notify_later.notify_one();
        });
        let started = std::time::Instant::now();
        let bounded = tokio::time::timeout(
            std::time::Duration::from_secs(8),
            finish_claude_print_child(
                &mut child,
                Some("x".to_string()),
                std::time::Duration::from_secs(30),
                None,
                Some(notify.as_ref()),
                1024 * 1024,
            ),
        )
        .await;
        let err = match bounded {
            Ok(result) => result.expect_err("cancel during wait must not succeed"),
            Err(_) => {
                adv3_kill_pid(child_pid);
                panic!("finish_claude_print_child hung past the outer bound");
            }
        };
        let elapsed = started.elapsed();
        let gone = adv3_wait_until_stopped(child_pid).await;
        if !gone {
            adv3_kill_pid(child_pid);
        }
        assert_eq!(err, "cancelled", "cancel during wait returned {err}");
        assert!(
            elapsed < std::time::Duration::from_secs(8),
            "cancel took {elapsed:?}"
        );
        assert!(gone, "child pid {child_pid} still running after cancel");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn adv3_cred_closed_stdin_write_names_the_prompt_error() {
        let dir = tempfile::tempdir().expect("tempdir");
        let flag = dir.path().join("stdin-closed");
        // Close stdin, then signal. The write starts only after that signal,
        // so one byte cannot land in the pipe before the read end is gone.
        let script = format!("exec 0<&-; echo closed > '{}'; sleep 30", flag.display());
        let mut cmd = tokio::process::Command::new("sh");
        cmd.args(["-c", &script]);
        cmd.stdin(std::process::Stdio::piped());
        cmd.stdout(std::process::Stdio::piped());
        cmd.stderr(std::process::Stdio::null());
        cmd.kill_on_drop(true);
        let mut child = cmd.spawn().expect("sh");
        let child_pid = child.id().expect("child pid") as i32;
        let ready = std::time::Instant::now();
        loop {
            if flag.is_file() {
                break;
            }
            if ready.elapsed() >= std::time::Duration::from_secs(2) {
                adv3_kill_pid(child_pid);
                panic!("child never closed stdin");
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        let started = std::time::Instant::now();
        let bounded = tokio::time::timeout(
            std::time::Duration::from_secs(8),
            finish_claude_print_child(
                &mut child,
                Some("x".to_string()),
                std::time::Duration::from_secs(5),
                None,
                None,
                1024 * 1024,
            ),
        )
        .await;
        let err = match bounded {
            Ok(result) => result.expect_err("closed stdin must fail the write"),
            Err(_) => {
                adv3_kill_pid(child_pid);
                panic!("finish_claude_print_child hung past the outer bound");
            }
        };
        adv3_kill_pid(child_pid);
        assert!(
            err.contains("Failed to write Claude Code prompt"),
            "write failure must name the prompt write, got {err}"
        );
        assert!(
            !err.contains("E_CLI_TIMEOUT"),
            "a write failure must not become a timeout: {err}"
        );
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn adv3_cred_eight_mib_unread_stdin_times_out_inside_outer_bound() {
        let dir = tempfile::tempdir().expect("tempdir");
        let pid_path = dir.path().join("sleep.pid");
        let script = format!(
            "sleep 3600 >/dev/null & echo $! > '{}'; wait",
            pid_path.display()
        );
        let mut cmd = tokio::process::Command::new("sh");
        cmd.args(["-c", &script]);
        cmd.stdin(std::process::Stdio::piped());
        cmd.stdout(std::process::Stdio::piped());
        cmd.stderr(std::process::Stdio::null());
        cmd.kill_on_drop(true);
        let mut child = cmd.spawn().expect("shell");
        let shell_pid = child.id().expect("shell pid") as i32;
        let started = std::time::Instant::now();
        let bounded = tokio::time::timeout(
            std::time::Duration::from_secs(8),
            finish_claude_print_child(
                &mut child,
                Some("x".repeat(8 * 1024 * 1024)),
                std::time::Duration::from_secs(1),
                None,
                None,
                1024 * 1024,
            ),
        )
        .await;
        let err = match bounded {
            Ok(result) => result.expect_err("unread 8MiB stdin must time out"),
            Err(_) => {
                adv3_kill_pid(shell_pid);
                if let Ok(text) = std::fs::read_to_string(&pid_path) {
                    if let Ok(pid) = text.trim().parse::<i32>() {
                        adv3_kill_pid(pid);
                    }
                }
                panic!("finish_claude_print_child hung past the outer bound");
            }
        };
        let elapsed = started.elapsed();
        if let Ok(text) = std::fs::read_to_string(&pid_path) {
            if let Ok(pid) = text.trim().parse::<i32>() {
                if !adv3_wait_until_stopped(pid).await {
                    adv3_kill_pid(pid);
                }
            }
        }
        adv3_kill_pid(shell_pid);
        assert!(
            err.contains("E_CLI_TIMEOUT"),
            "expected a timeout error, got {err}"
        );
        assert!(
            elapsed < std::time::Duration::from_secs(8),
            "8MiB unread stdin took {elapsed:?}"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cred_claude_hello_not_lost_to_unread_stderr() {
        let mut cmd = tokio::process::Command::new("sh");
        cmd.args([
            "-c",
            "printf hello; exec 1>&-; dd if=/dev/zero bs=1024 count=1024 of=/dev/stderr status=none; exit 0",
        ]);
        cmd.stdout(std::process::Stdio::piped());
        cmd.stderr(std::process::Stdio::piped());
        cmd.stdin(std::process::Stdio::null());
        cmd.kill_on_drop(true);
        let mut child = cmd.spawn().expect("hello");
        let child_pid = child.id().expect("child pid") as i32;
        let started = std::time::Instant::now();
        let bounded = tokio::time::timeout(
            std::time::Duration::from_secs(8),
            finish_claude_print_child(
                &mut child,
                None,
                std::time::Duration::from_secs(2),
                None,
                None,
                1024 * 1024,
            ),
        )
        .await;
        let result = match bounded {
            Ok(result) => result,
            Err(_) => {
                adv3_kill_pid(child_pid);
                for pid in direct_child_pids(child_pid) {
                    adv3_kill_pid(pid);
                }
                panic!("finish_claude_print_child hung past the outer bound");
            }
        };
        if adv3_process_running(child_pid) {
            adv3_kill_pid(child_pid);
        }
        let text = result.expect("stdout already read must not become a timeout");
        assert_eq!(text, "hello");
        assert!(
            !text.contains("E_CLI_TIMEOUT"),
            "stderr backpressure became a timeout: {text}"
        );
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "hello plus a full stderr pipe took {:?}",
            started.elapsed()
        );
    }

    /// Stderr fills the pipe before any stdout byte. `read_to_end` cannot
    /// finish until the child is unblocked, so the drain has to run concurrently
    /// with the stdout read, not only after it.
    #[cfg(unix)]
    #[tokio::test]
    async fn cred_claude_hello_after_stderr_flood_while_stdout_open() {
        let mut cmd = tokio::process::Command::new("sh");
        cmd.args([
            "-c",
            "dd if=/dev/zero bs=1024 count=1024 >&2; printf hello; exec 1>&-; exit 0",
        ]);
        cmd.stdout(std::process::Stdio::piped());
        cmd.stderr(std::process::Stdio::piped());
        cmd.stdin(std::process::Stdio::null());
        cmd.kill_on_drop(true);
        let mut child = cmd.spawn().expect("hello");
        let child_pid = child.id().expect("child pid") as i32;
        let started = std::time::Instant::now();
        let bounded = tokio::time::timeout(
            std::time::Duration::from_secs(8),
            finish_claude_print_child(
                &mut child,
                None,
                std::time::Duration::from_secs(2),
                None,
                None,
                1024 * 1024,
            ),
        )
        .await;
        let result = match bounded {
            Ok(result) => result,
            Err(_) => {
                adv3_kill_pid(child_pid);
                for pid in direct_child_pids(child_pid) {
                    adv3_kill_pid(pid);
                }
                panic!("finish_claude_print_child hung past the outer bound");
            }
        };
        if adv3_process_running(child_pid) {
            adv3_kill_pid(child_pid);
        }
        let text = result.expect("stderr-first flood must not become a timeout");
        assert_eq!(text, "hello");
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "stderr-first hello took {:?}",
            started.elapsed()
        );
    }

    #[cfg(unix)]
    fn shell_pid_alive(pid: i32) -> bool {
        if pid <= 1 {
            return false;
        }
        let rc = unsafe { libc::kill(pid, 0) };
        if rc == 0 {
            return true;
        }
        std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    }

    /// A short deadline must kill the shell and the sleep it started in the
    /// same process group. Killing only the direct child leaves the sleep.
    #[cfg(unix)]
    #[tokio::test]
    async fn shell_timeout_kills_the_process_group_including_sleep() {
        let dir = tempfile::tempdir().unwrap();
        let shell_pid_path = dir.path().join("shell.pid");
        let sleep_pid_path = dir.path().join("sleep.pid");
        let script = format!(
            "echo $$ > {} ; sleep 60 & echo $! > {} ; wait",
            shell_quote_single(&shell_pid_path.to_string_lossy()),
            shell_quote_single(&sleep_pid_path.to_string_lossy())
        );
        let err = match run_shell_command_with_deadline(
            script,
            dir.path().to_string_lossy().to_string(),
            std::time::Duration::from_millis(1500),
        )
        .await
        {
            Err(err) => err,
            Ok(result) => panic!("the sleep must hit the deadline, exit {}", result.exit_code),
        };
        assert!(
            err.to_lowercase().contains("timed out"),
            "expected a timeout, got {err}"
        );

        let shell_pid: i32 = std::fs::read_to_string(&shell_pid_path)
            .expect("shell pid file")
            .trim()
            .parse()
            .expect("shell pid");
        let sleep_pid: i32 = std::fs::read_to_string(&sleep_pid_path)
            .expect("sleep pid file")
            .trim()
            .parse()
            .expect("sleep pid");
        assert!(shell_pid > 1 && sleep_pid > 1);
        assert_ne!(shell_pid as u32, std::process::id());
        assert_ne!(sleep_pid as u32, std::process::id());
        assert_ne!(shell_pid, sleep_pid);

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while std::time::Instant::now() < deadline
            && (shell_pid_alive(shell_pid) || shell_pid_alive(sleep_pid))
        {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert!(
            !shell_pid_alive(shell_pid),
            "shell {shell_pid} survived the deadline"
        );
        assert!(
            !shell_pid_alive(sleep_pid),
            "sleep descendant {sleep_pid} survived; the group was not killed"
        );
    }

    /// More than 64 KiB per stream must come back capped, and the child must
    /// still exit. A reader that stops at the cap without draining deadlocks
    /// on the full pipe; `wait_with_output` would also retain the whole buffer
    /// and then append a marker past 64 KiB.
    #[cfg(unix)]
    #[tokio::test]
    async fn shell_output_retains_at_most_64kib_per_stream_while_draining() {
        let dir = tempfile::tempdir().unwrap();
        let started = std::time::Instant::now();
        let result = run_shell_command_with_deadline(
            "head -c 8388608 /dev/zero; head -c 8388608 /dev/zero >&2".to_string(),
            dir.path().to_string_lossy().to_string(),
            std::time::Duration::from_secs(5),
        )
        .await
        .expect("draining past the cap must let the producer exit");
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "producer stalled, the pipe was not drained past the cap"
        );
        assert_eq!(result.exit_code, 0, "stderr={}", result.stderr);
        assert!(
            result.stdout.len() <= 64 * 1024,
            "stdout {}",
            result.stdout.len()
        );
        assert!(
            result.stderr.len() <= 64 * 1024,
            "stderr {}",
            result.stderr.len()
        );
        assert!(result.stdout.len() > 1024, "stdout was not retained");
        assert!(result.stderr.len() > 1024, "stderr was not retained");
        assert!(result
            .stdout
            .as_bytes()
            .iter()
            .take(64)
            .all(|byte| *byte == 0));
        assert!(result
            .stderr
            .as_bytes()
            .iter()
            .take(64)
            .all(|byte| *byte == 0));
    }

    /// Kills one recorded pid on drop. Never signals 0, 1, or this process.
    #[cfg(unix)]
    struct AdvKillPid(i32);

    #[cfg(unix)]
    impl Drop for AdvKillPid {
        fn drop(&mut self) {
            if self.0 > 1 && (self.0 as u32) != std::process::id() {
                unsafe {
                    libc::kill(self.0, libc::SIGKILL);
                }
            }
        }
    }

    #[cfg(unix)]
    fn adv_read_pid(path: &std::path::Path) -> i32 {
        let text = std::fs::read_to_string(path).unwrap_or_default();
        text.trim().parse().unwrap_or(0)
    }

    #[cfg(unix)]
    fn adv_read_trimmed(path: &std::path::Path) -> String {
        std::fs::read_to_string(path)
            .unwrap_or_default()
            .trim()
            .to_string()
    }

    /// A grandchild that stays in the shell's process group must die with it.
    /// A descendant that has already left the group is not this assertion.
    #[cfg(unix)]
    #[tokio::test]
    async fn adv_shell_timeout_kills_same_group_grandchild() {
        let dir = tempfile::tempdir().unwrap();
        let shell_pid_path = dir.path().join("shell.pid");
        let shell_pgid_path = dir.path().join("shell.pgid");
        let inner_pid_path = dir.path().join("inner.pid");
        let sleep_pid_path = dir.path().join("sleep.pid");
        let sleep_pgid_path = dir.path().join("sleep.pgid");
        let sleep_ppid_path = dir.path().join("sleep.ppid");
        // Temp paths have no quotes. The inner `sh -c` script is single-quoted
        // so the outer shell does not expand `$$` / `$!`; quoting the paths
        // again would close that script early.
        for path in [
            &shell_pid_path,
            &shell_pgid_path,
            &inner_pid_path,
            &sleep_pid_path,
            &sleep_pgid_path,
            &sleep_ppid_path,
        ] {
            let text = path.to_string_lossy();
            assert!(
                !text.contains(['\'', ' ', '\n']),
                "temp path is not safe to inline: {text}"
            );
        }
        let script = format!(
            "echo $$ > {shell_pid}; ps -o pgid= -p $$ > {shell_pgid}; \
             sh -c 'echo $$ > {inner_pid}; sleep 60 & echo $! > {sleep_pid}; \
             ps -o pgid= -p $! > {sleep_pgid}; ps -o ppid= -p $! > {sleep_ppid}; wait' & \
             wait",
            shell_pid = shell_pid_path.display(),
            shell_pgid = shell_pgid_path.display(),
            inner_pid = inner_pid_path.display(),
            sleep_pid = sleep_pid_path.display(),
            sleep_pgid = sleep_pgid_path.display(),
            sleep_ppid = sleep_ppid_path.display(),
        );
        let err = match run_shell_command_with_deadline(
            script,
            dir.path().to_string_lossy().to_string(),
            std::time::Duration::from_millis(2000),
        )
        .await
        {
            Err(err) => err,
            Ok(result) => panic!(
                "the inner wait must hit the deadline, exit {}",
                result.exit_code
            ),
        };
        assert!(
            err.to_lowercase().contains("timed out"),
            "expected a timeout, got {err}"
        );

        let shell_pid = adv_read_pid(&shell_pid_path);
        let inner_pid = adv_read_pid(&inner_pid_path);
        let sleep_pid = adv_read_pid(&sleep_pid_path);
        let _kill_sleep = AdvKillPid(sleep_pid);
        let _kill_inner = AdvKillPid(inner_pid);
        let _kill_shell = AdvKillPid(shell_pid);
        let shell_pgid = adv_read_trimmed(&shell_pgid_path);
        let sleep_pgid = adv_read_trimmed(&sleep_pgid_path);
        let sleep_ppid = adv_read_trimmed(&sleep_ppid_path);
        assert!(shell_pid > 1 && inner_pid > 1 && sleep_pid > 1);
        assert_ne!(shell_pid as u32, std::process::id());
        assert_ne!(sleep_pid, shell_pid);
        assert_eq!(
            sleep_ppid,
            inner_pid.to_string(),
            "sleep should be a grandchild (ppid=inner), not the outer shell"
        );
        assert_ne!(
            sleep_ppid,
            shell_pid.to_string(),
            "sleep was a direct child of the outer shell, not a grandchild"
        );

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while std::time::Instant::now() < deadline
            && (shell_pid_alive(shell_pid)
                || shell_pid_alive(inner_pid)
                || (shell_pgid == sleep_pgid && shell_pid_alive(sleep_pid)))
        {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert!(
            !shell_pid_alive(shell_pid),
            "outer shell {shell_pid} survived pgid {shell_pgid}"
        );
        assert!(
            !shell_pid_alive(inner_pid),
            "inner shell {inner_pid} survived pgid {shell_pgid}"
        );
        let same_group = shell_pgid == sleep_pgid;
        let sleep_alive = shell_pid_alive(sleep_pid);
        let _ = std::fs::create_dir_all("/tmp/wave4-results");
        let _ = std::fs::write(
            "/tmp/wave4-results/a16-grandchild.txt",
            format!(
                "shell={shell_pid} inner={inner_pid} sleep={sleep_pid} \
                 shell_pgid={shell_pgid} sleep_pgid={sleep_pgid} ppid={sleep_ppid} \
                 same_group={same_group} sleep_alive={sleep_alive}\n"
            ),
        );
        if same_group {
            assert!(
                !sleep_alive,
                "same-group grandchild sleep {sleep_pid} survived \
                 shell_pgid={shell_pgid} sleep_pgid={sleep_pgid} ppid={sleep_ppid}"
            );
        } else {
            eprintln!(
                "A-16 residual: grandchild left the group shell_pgid={shell_pgid} \
                 sleep_pgid={sleep_pgid} alive={sleep_alive}"
            );
        }
    }

    /// `setsid` leaves the shell's group. Survival is a residual, not a miss
    /// of the group kill. A sleeper that stayed in the group must still die.
    #[cfg(unix)]
    #[tokio::test]
    async fn adv_shell_setsid_escape_is_residual_same_group_must_die() {
        let dir = tempfile::tempdir().unwrap();
        let script_path = dir.path().join("leave.pl");
        std::fs::write(
            &script_path,
            "use POSIX qw(setsid);\n\
             my $rc = setsid();\n\
             open my $pf, '>', $ARGV[0] or die $!;\n\
             open my $gf, '>', $ARGV[1] or die $!;\n\
             select $pf; $| = 1; select $gf; $| = 1;\n\
             print $pf \"$$\\n\";\n\
             print $gf getpgrp() . \"\\n\";\n\
             open my $sf, '>', $ARGV[2] or die $!;\n\
             select $sf; $| = 1;\n\
             print $sf ($rc ? \"ok\\n\" : \"fail $!\\n\");\n\
             sleep 60;\n",
        )
        .unwrap();
        let shell_pid_path = dir.path().join("shell.pid");
        let shell_pgid_path = dir.path().join("shell.pgid");
        let sleep_pid_path = dir.path().join("sleep.pid");
        let sleep_pgid_path = dir.path().join("sleep.pgid");
        let status_path = dir.path().join("setsid.status");
        let command = format!(
            "echo $$ > {}; ps -o pgid= -p $$ > {}; perl {} {} {} {}",
            shell_quote_single(&shell_pid_path.to_string_lossy()),
            shell_quote_single(&shell_pgid_path.to_string_lossy()),
            shell_quote_single(&script_path.to_string_lossy()),
            shell_quote_single(&sleep_pid_path.to_string_lossy()),
            shell_quote_single(&sleep_pgid_path.to_string_lossy()),
            shell_quote_single(&status_path.to_string_lossy()),
        );
        let timed_out = match run_shell_command_with_deadline(
            command,
            dir.path().to_string_lossy().to_string(),
            std::time::Duration::from_millis(2000),
        )
        .await
        {
            Err(err) => {
                assert!(
                    err.to_lowercase().contains("timed out"),
                    "expected a timeout or a clean exit, got {err}"
                );
                true
            }
            Ok(result) => {
                assert_eq!(
                    result.exit_code, 0,
                    "setsid helper failed: {}",
                    result.stderr
                );
                false
            }
        };
        let sleep_pid = adv_read_pid(&sleep_pid_path);
        let _kill_sleep = AdvKillPid(sleep_pid);
        let shell_pid = adv_read_pid(&shell_pid_path);
        let shell_pgid = adv_read_trimmed(&shell_pgid_path);
        let sleep_pgid = adv_read_trimmed(&sleep_pgid_path);
        if sleep_pid > 1 && shell_pgid == sleep_pgid && !shell_pgid.is_empty() {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
            while shell_pid_alive(sleep_pid) && std::time::Instant::now() < deadline {
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
            assert!(
                !shell_pid_alive(sleep_pid),
                "setsid did not leave the group and sleep {sleep_pid} survived \
                 pgid {shell_pgid}"
            );
        }
        let alive = sleep_pid > 1 && shell_pid_alive(sleep_pid);
        let status = adv_read_trimmed(&status_path);
        eprintln!(
            "A-16 residual setsid: timed_out={timed_out} shell={shell_pid} \
             shell_pgid={shell_pgid} sleep={sleep_pid} sleep_pgid={sleep_pgid} \
             alive={alive} status={status}"
        );
        let _ = std::fs::create_dir_all("/tmp/wave4-results");
        let _ = std::fs::write(
            "/tmp/wave4-results/a16-setsid.txt",
            format!(
                "timed_out={timed_out} shell={shell_pid} shell_pgid={shell_pgid} \
                 sleep={sleep_pid} sleep_pgid={sleep_pgid} alive={alive} status={status}\n"
            ),
        );
    }

    /// A shell that has already exited 0 may leave a backgrounded sleep. That
    /// is not an A-16 timeout miss. Record it and reap the exact pid.
    #[cfg(unix)]
    #[tokio::test]
    async fn adv_shell_success_background_sleep_is_residual() {
        let dir = tempfile::tempdir().unwrap();
        let sleep_pid_path = dir.path().join("sleep.pid");
        let command = format!(
            "sleep 30 & echo $! > {}; echo ok",
            shell_quote_single(&sleep_pid_path.to_string_lossy())
        );
        let outcome = run_shell_command_with_deadline(
            command,
            dir.path().to_string_lossy().to_string(),
            std::time::Duration::from_secs(2),
        )
        .await;
        let sleep_pid = adv_read_pid(&sleep_pid_path);
        let _kill_sleep = AdvKillPid(sleep_pid);
        let (exited_ok, detail) = match &outcome {
            Ok(result) => (result.exit_code == 0, format!("exit {}", result.exit_code)),
            Err(err) => (false, err.clone()),
        };
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        let survived = sleep_pid > 1 && shell_pid_alive(sleep_pid);
        // bash-as-sh waits for background jobs, so this often times out and the
        // group kill reaps the sleep. That is the timeout path, not a break.
        // Survival is only the residual when the shell has already exited 0.
        let _ = std::fs::create_dir_all("/tmp/wave4-results");
        let _ = std::fs::write(
            "/tmp/wave4-results/a16-success-sleep.txt",
            format!("exited_ok={exited_ok} detail={detail} survived={survived} pid={sleep_pid}\n"),
        );
        if exited_ok {
            eprintln!(
                "A-16 residual success-path background sleep survived={survived} pid={sleep_pid}"
            );
        }
    }

    /// Both streams at once, past 64 KiB of non-UTF-8. The returned strings
    /// stay at or under 65536 bytes, the child exits, and a reader that stops
    /// at the cap without draining would hit the deadline.
    #[cfg(unix)]
    #[tokio::test]
    async fn adv_shell_non_utf8_both_streams_stay_within_64kib() {
        let dir = tempfile::tempdir().unwrap();
        let started = std::time::Instant::now();
        let command = "perl -e 'binmode STDOUT; binmode STDERR; my $c = \"\\xff\" x 4096; \
                       for (1..64) { print STDOUT $c; print STDERR $c; }'"
            .to_string();
        let result = run_shell_command_with_deadline(
            command,
            dir.path().to_string_lossy().to_string(),
            std::time::Duration::from_secs(8),
        )
        .await
        .expect("both streams must be drained past the cap or the child cannot exit");
        assert!(
            started.elapsed() < std::time::Duration::from_secs(8),
            "non-UTF-8 producer stalled after {:?}",
            started.elapsed()
        );
        assert_eq!(result.exit_code, 0, "stderr={}", result.stderr);
        assert!(
            result.stdout.len() <= 65536,
            "stdout string length {} exceeds 64 KiB",
            result.stdout.len()
        );
        assert!(
            result.stderr.len() <= 65536,
            "stderr string length {} exceeds 64 KiB",
            result.stderr.len()
        );
        assert!(
            result.stdout.len() > 1024,
            "stdout was not retained ({})",
            result.stdout.len()
        );
        assert!(
            result.stderr.len() > 1024,
            "stderr was not retained ({})",
            result.stderr.len()
        );
        assert!(
            result.stdout.contains('\u{FFFD}'),
            "lossy non-UTF-8 stdout should contain U+FFFD"
        );
        assert!(
            result.stderr.contains('\u{FFFD}'),
            "lossy non-UTF-8 stderr should contain U+FFFD"
        );
    }
}
