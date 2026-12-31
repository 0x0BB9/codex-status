use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, AUTHORIZATION};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
#[cfg(target_os = "macos")]
use std::time::Instant;
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    process::Command,
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
#[cfg(target_os = "windows")]
use tauri::PhysicalPosition;
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, Runtime, WebviewWindow, WindowEvent,
};
use tauri_plugin_global_shortcut::ShortcutState;
use toml_edit::{value, DocumentMut, Item, Table};
#[cfg(test)]
mod history_bridge;
mod account_quota;
mod mcp;
mod legacy;

const MAIN_WINDOW_LABEL: &str = "main";
#[cfg(target_os = "macos")]
const CODEX_DESKTOP_BUNDLE_ID: &str = "com.openai.codex";
#[cfg(target_os = "macos")]
const CODEX_DESKTOP_PROCESS_NAMES: [&str; 2] = ["ChatGPT", "Codex"];
const TRAY_MENU_TOGGLE: &str = "toggle-window";
const TRAY_MENU_QUIT: &str = "quit";
const RESET_CREDITS_URL: &str = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
const API_PROVIDER_PREFIX: &str = "status_floater_api_";
const MAX_AUTH_BYTES: u64 = 256 * 1024;
const MAX_QUOTA_RESPONSE_BYTES: u64 = 1024 * 1024;
#[cfg(target_os = "windows")]
const GLOBAL_SHORTCUT: &str = "Ctrl+Alt+Space";
#[cfg(not(target_os = "windows"))]
const GLOBAL_SHORTCUT: &str = "Alt+Space";

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
struct StoredCodexAccount {
    account_key: String,
    chatgpt_account_id: Option<String>,
    chatgpt_user_id: Option<String>,
    email: Option<String>,
    alias: Option<String>,
    account_name: Option<String>,
    plan: Option<String>,
    auth_mode: Option<String>,
    created_at: Option<i64>,
    last_used_at: Option<i64>,
    invalid_at: Option<i64>,
    invalid_reason: Option<String>,
    connection_kind: Option<String>,
    provider_id: Option<String>,
    base_url: Option<String>,
    model: Option<String>,
    workspace_name: Option<String>,
    workspace_id: Option<String>,
    key_hint: Option<String>,
    secret_id: Option<String>,
    #[serde(flatten)]
    extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
struct StoredCodexRegistry {
    schema_version: Option<u32>,
    active_account_key: Option<String>,
    active_account_activated_at_ms: Option<i64>,
    auto_switch: Option<Value>,
    api: Option<Value>,
    #[serde(default)]
    accounts: Vec<StoredCodexAccount>,
    #[serde(flatten)]
    extra: Map<String, Value>,
}

#[derive(Debug, Deserialize)]
struct SaveCurrentAccountParams {
    alias: Option<String>,
}

#[derive(Debug, Serialize)]
struct AccountSwitchResult {
    backup_path: Option<String>,
    registry: StoredCodexRegistry,
}

#[derive(Debug, Serialize)]
struct AuthStorageConfigResult {
    backup_path: Option<String>,
    changed: bool,
    config_path: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct ResetCreditsSnapshot {
    available_count: Option<u64>,
    expires_at: Vec<String>,
    updated_at_ms: i64,
}

struct ResetCreditsAuth {
    access_token: String,
    account_id: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ThreadBoardMetadata {
    pinned: bool,
    note: Option<String>,
    project: Option<String>,
    priority: Option<String>,
    stage: Option<String>,
    updated_at_ms: Option<i64>,
}

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ThreadBoardState {
    schema_version: u32,
    #[serde(default)]
    threads: BTreeMap<String, ThreadBoardMetadata>,
}

fn now_unix_seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0)
}

fn now_unix_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn codex_home() -> Result<PathBuf, String> {
    if let Ok(custom_home) = std::env::var("CODEX_HOME") {
        if !custom_home.trim().is_empty() {
            let path = PathBuf::from(custom_home);
            if path.exists() {
                return Ok(path);
            }
        }
    }

    #[cfg(target_os = "windows")]
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .map_err(|_| "Unable to resolve Windows user profile directory.".to_string())?;

    #[cfg(not(target_os = "windows"))]
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .map_err(|_| "Unable to resolve home directory.".to_string())?;

    Ok(PathBuf::from(home).join(".codex"))
}

fn accounts_dir() -> Result<PathBuf, String> {
    Ok(codex_home()?.join("accounts"))
}

fn registry_path() -> Result<PathBuf, String> {
    Ok(accounts_dir()?.join("registry.json"))
}

fn active_auth_path() -> Result<PathBuf, String> {
    Ok(codex_home()?.join("auth.json"))
}

fn codex_config_path() -> Result<PathBuf, String> {
    Ok(codex_home()?.join("config.toml"))
}

fn floater_state_dir() -> Result<PathBuf, String> {
    Ok(codex_home()?.join("status-floater"))
}

fn thread_board_path() -> Result<PathBuf, String> {
    Ok(floater_state_dir()?.join("thread-board.json"))
}

fn validate_history_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > 128 || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return Err("任务 ID 格式无效。".to_string());
    }
    Ok(())
}

#[tauri::command]
fn export_thread_history(thread_id: String, content: String) -> Result<String, String> {
    validate_history_id(&thread_id)?;
    serde_json::from_str::<Value>(&content).map_err(|_| "导出内容不是有效 JSON。".to_string())?;
    let path = floater_state_dir()?
        .join("history-exports")
        .join(format!("{thread_id}-{}.json", now_unix_millis()));
    write_private_file(&path, content.as_bytes())?;
    Ok(path.display().to_string())
}

#[derive(Deserialize, Serialize)]
struct HistoryBackupEntry {
    id: String,
    path: Option<String>,
    provider: String,
    archived: bool,
}

#[derive(Serialize)]
struct HistoryBackupResult {
    protected: Vec<String>,
    variants: std::collections::HashMap<String,String>,
    retained: usize,
    directory: String,
    copied: usize,
    skipped: Vec<String>,
    newly_unreadable: usize,
}

fn history_source_path(home: &Path, path: &Path) -> Result<PathBuf, String> {
    let source = fs::canonicalize(path).map_err(|_| "聊天文件不存在或无法读取。".to_string())?;
    let allowed = ["sessions", "archived_sessions"]
        .iter()
        .any(|name| fs::canonicalize(home.join(name)).is_ok_and(|root| source.starts_with(root)));
    if !allowed || source.extension().and_then(|s| s.to_str()) != Some("jsonl") || !source.is_file()
    {
        return Err(
            "聊天备份仅支持 Codex sessions / archived_sessions 内的 JSONL 文件。".to_string(),
        );
    }
    Ok(source)
}

// Normal rollouts append. If metadata changed, compare the ordered message bodies instead.
fn history_preserved(before: &[u8], after: &[u8]) -> bool {
    if after.starts_with(before) { return true; }
    fn messages(bytes: &[u8]) -> Option<Vec<Value>> {
        let mut out = Vec::new();
        for line in bytes.split(|b| *b == b'\n').filter(|l| !l.is_empty()) {
            let row: Value = serde_json::from_slice(line).ok()?;
            let item = &row["payload"];
            match item["type"].as_str() {
                Some("message") => out.push(serde_json::json!([item["role"], item["content"]])),
                Some("user_message" | "agent_message") => out.push(serde_json::json!([item["type"], item["message"]])),
                _ => {}
            }
        }
        Some(out)
    }
    match (messages(before), messages(after)) {
        (Some(old), Some(new)) if !old.is_empty() => new.starts_with(&old),
        _ => false,
    }
}

#[cfg(test)]
#[test]
fn check_history_bodies() {
    let message = |s: &str| format!("{}\n", serde_json::json!({"payload":{"type":"message","role":"user","content":s}}));
    let old = message("A") + &message("B") + &message("C");
    assert!(history_preserved(old.as_bytes(), (old.clone() + &message("D")).as_bytes()));
    assert!(!history_preserved(old.as_bytes(), (message("A") + &message("C")).as_bytes()));
    assert!(!history_preserved(old.as_bytes(), old.replace("\"C\"", "\"D\"").as_bytes()));
}

#[tauri::command]
async fn verify_thread_content(entries: Vec<HistoryBackupEntry>, variants: std::collections::HashMap<String,String>) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let home = codex_home()?;
        let mut changed = 0;
        for entry in entries {
            validate_history_id(&entry.id)?;
            let suffix = variants.get(&entry.id).map(String::as_str).unwrap_or("latest");
            validate_history_id(suffix)?;
            let backup = home.join("status-floater/history-backups").join(format!("{}.{suffix}.jsonl", entry.id));
            let path = entry.path.as_deref().and_then(|p| history_source_path(&home, Path::new(p)).ok());
            let intact = path.and_then(|p| fs::read(p).ok()).is_some_and(|current| {
                fs::read(backup).is_ok_and(|old| history_preserved(&old, &current))
            });
            if !intact { changed += 1; }
        }
        Ok::<usize, String>(changed)
    }).await.map_err(|e| e.to_string())?
}

fn backup_thread_history_at_home(
    home: &Path,
    entries: &[HistoryBackupEntry],
) -> Result<HistoryBackupResult, String> {
    let directory = home.join("status-floater/history-backups");
    let mut protected = Vec::new();
    let mut variants = std::collections::HashMap::new();
    let mut retained = 0;
    let mut copied = 0;
    let mut skipped = Vec::new();
    for entry in entries {
        validate_history_id(&entry.id)?;
        let Some(path) = entry.path.as_deref() else {
            skipped.push(entry.id.clone());
            continue;
        };
        // An old index may outlive its rollout; keep the index and back up the remaining files.
        let content = match history_source_path(home, Path::new(path)).and_then(|source| {
            fs::read(source).map_err(|error| format!("读取聊天备份失败：{error}"))
        }) {
            Ok(content) => content,
            Err(_) => {
                skipped.push(entry.id.clone());
                continue;
            }
        };
        let initial = directory.join(format!("{}.initial.jsonl", entry.id));
        if !initial.exists() {
            write_private_file(&initial, &content)?;
        }
        let latest = directory.join(format!("{}.latest.jsonl", entry.id));
        let previous = match fs::read(&latest) {
            Ok(bytes) => Some(bytes),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(format!("读取已有聊天备份失败：{e}")),
        };
        protected.push(entry.id.clone());
        if previous.as_ref().is_some_and(|old| content.len() < old.len() || !history_preserved(old, &content)) {
            // Keep divergent rollouts separate without overwriting the longer baseline.
            let suffix = format!("branch-{}", stable_hash(&String::from_utf8_lossy(&content)));
            let path = directory.join(format!("{}.{suffix}.jsonl", entry.id));
            if !path.exists() {
                write_private_file(&path, &content)?;
            } else if fs::read(&path).ok().as_deref() != Some(content.as_slice()) {
                return Err("备份分支冲突，已停止切换。".into());
            }
            variants.insert(entry.id.clone(), suffix);
            retained += 1;
            continue;
        }
        if previous.as_deref() != Some(content.as_slice()) {
            write_private_file(&latest, &content)?;
        }
        copied += 1;
    }
    let previous: std::collections::HashSet<String> = fs::read(directory.join("last-skipped.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    let newly_unreadable = skipped.iter().filter(|id| {
        !previous.contains(*id) && directory.join(format!("{id}.latest.jsonl")).is_file()
    }).count();
    write_json_file(&directory.join("last-switch.json"), &entries)?;
    write_json_file(&directory.join("last-skipped.json"), &skipped)?;
    Ok(HistoryBackupResult {
        protected,
        variants,
        retained,
        directory: directory.display().to_string(),
        copied,
        skipped,
        newly_unreadable,
    })
}

#[tauri::command]
async fn backup_thread_history(
    entries: Vec<HistoryBackupEntry>,
) -> Result<HistoryBackupResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        backup_thread_history_at_home(&codex_home()?, &entries)
    })
    .await
    .map_err(|error| format!("聊天备份任务失败：{error}"))?
}

fn chatgpt_config_snapshot_path() -> Result<PathBuf, String> {
    Ok(floater_state_dir()?.join("chatgpt-config.toml"))
}

fn connection_backups_dir() -> Result<PathBuf, String> {
    Ok(floater_state_dir()?.join("connection-backups"))
}

fn read_registry() -> Result<StoredCodexRegistry, String> {
    let path = registry_path()?;
    if !path.exists() {
        return Ok(StoredCodexRegistry {
            schema_version: Some(4),
            ..StoredCodexRegistry::default()
        });
    }

    if let Some(parent) = path.parent() {
        ensure_private_directory(parent)?;
    }
    harden_private_file(&path)?;
    let content = fs::read_to_string(&path)
        .map_err(|error| format!("Unable to read {}: {error}", path.display()))?;

    serde_json::from_str(&content)
        .map_err(|error| format!("Unable to parse {}: {error}", path.display()))
}

fn ensure_private_directory(path: &Path) -> Result<(), String> {
    fs::create_dir_all(path)
        .map_err(|error| format!("Unable to create {}: {error}", path.display()))?;

    #[cfg(unix)]
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))
        .map_err(|error| format!("Unable to secure {}: {error}", path.display()))?;

    Ok(())
}

fn harden_private_file(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))
        .map_err(|error| format!("Unable to secure {}: {error}", path.display()))?;

    Ok(())
}

fn replace_json_file(tmp_path: &Path, path: &Path) -> Result<(), String> {
    // Windows cannot rename over an existing destination with std::fs::rename.
    #[cfg(target_os = "windows")]
    if path.exists() {
        fs::remove_file(path)
            .map_err(|error| format!("Unable to replace {}: {error}", path.display()))?;
    }

    fs::rename(tmp_path, path)
        .map_err(|error| format!("Unable to replace {}: {error}", path.display()))
}

fn write_private_file(path: &Path, content: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        ensure_private_directory(parent)?;
    }

    let filename = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| format!("Invalid file path: {}", path.display()))?;
    let tmp_path = path.with_file_name(format!(".{filename}.{}.tmp", now_unix_millis()));

    fs::write(&tmp_path, content)
        .map_err(|error| format!("Unable to write {}: {error}", tmp_path.display()))?;
    harden_private_file(&tmp_path)?;
    replace_json_file(&tmp_path, path)?;
    harden_private_file(path)
}

fn write_json_file<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let content = serde_json::to_vec_pretty(value)
        .map_err(|error| format!("Unable to serialize {}: {error}", path.display()))?;
    write_private_file(path, &content)
}

fn read_auth_file(path: &Path) -> Result<Value, String> {
    harden_private_file(path)?;
    let metadata = fs::metadata(path)
        .map_err(|error| format!("Unable to inspect {}: {error}", path.display()))?;
    if !metadata.is_file() || metadata.len() > MAX_AUTH_BYTES {
        return Err("Codex auth file is unavailable or unexpectedly large.".to_string());
    }
    let content = fs::read_to_string(path)
        .map_err(|error| format!("Unable to read {}: {error}", path.display()))?;

    serde_json::from_str(&content)
        .map_err(|error| format!("Unable to parse {}: {error}", path.display()))
}

fn base64url_encode(input: &str) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let bytes = input.as_bytes();
    let mut output = String::new();
    let mut index = 0;

    while index < bytes.len() {
        let b0 = bytes[index];
        let b1 = bytes.get(index + 1).copied();
        let b2 = bytes.get(index + 2).copied();

        output.push(ALPHABET[(b0 >> 2) as usize] as char);
        output.push(ALPHABET[(((b0 & 0b0000_0011) << 4) | b1.unwrap_or(0) >> 4) as usize] as char);

        if let Some(b1) = b1 {
            output.push(
                ALPHABET[(((b1 & 0b0000_1111) << 2) | b2.unwrap_or(0) >> 6) as usize] as char,
            );
        }

        if let Some(b2) = b2 {
            output.push(ALPHABET[(b2 & 0b0011_1111) as usize] as char);
        }

        index += 3;
    }

    output
}

fn base64url_decode(input: &str) -> Result<Vec<u8>, String> {
    let mut output = Vec::new();
    let mut buffer = 0u32;
    let mut bits = 0u8;

    for byte in input.bytes().filter(|byte| *byte != b'=') {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => return Err("Invalid base64url character.".to_string()),
        } as u32;

        buffer = (buffer << 6) | value;
        bits += 6;

        if bits >= 8 {
            bits -= 8;
            output.push(((buffer >> bits) & 0xff) as u8);
        }
    }

    Ok(output)
}

fn account_auth_path(account_key: &str) -> Result<PathBuf, String> {
    Ok(accounts_dir()?.join(format!("{}.auth.json", base64url_encode(account_key))))
}

fn jwt_payload(token: Option<&str>) -> Option<Value> {
    let token = token?;
    let payload = token.split('.').nth(1)?;
    let decoded = base64url_decode(payload).ok()?;
    serde_json::from_slice(&decoded).ok()
}

fn value_string<'a>(value: &'a Value, path: &[&str]) -> Option<&'a str> {
    let mut current = value;
    for segment in path {
        current = current.get(segment)?;
    }

    current.as_str()
}

fn pick_string<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|key| value.get(*key)?.as_str())
}

fn reset_credits_auth(auth: &Value) -> Result<ResetCreditsAuth, String> {
    let tokens = auth.get("tokens").unwrap_or(auth);
    let access_token = pick_string(tokens, &["access_token", "accessToken"])
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "请先登录 ChatGPT/Codex 账号。".to_string())?
        .to_string();
    let account_id = pick_string(tokens, &["account_id", "accountId"])
        .map(str::to_string)
        .or_else(|| {
            jwt_payload(Some(&access_token)).and_then(|payload| {
                pick_string(
                    &payload,
                    &[
                        "https://api.openai.com/auth.chatgpt_account_id",
                        "chatgpt_account_id",
                    ],
                )
                .map(str::to_string)
            })
        });

    Ok(ResetCreditsAuth {
        access_token,
        account_id,
    })
}

fn reset_credits_headers(auth: &ResetCreditsAuth) -> Result<HeaderMap, String> {
    let mut headers = HeaderMap::new();
    let mut bearer = HeaderValue::from_str(&format!("Bearer {}", auth.access_token))
        .map_err(|_| "Codex 登录信息无效。".to_string())?;
    bearer.set_sensitive(true);
    headers.insert(AUTHORIZATION, bearer);
    headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
    headers.insert("originator", HeaderValue::from_static("Codex Desktop"));
    headers.insert("OAI-Product-Sku", HeaderValue::from_static("CODEX"));

    if let Some(account_id) = &auth.account_id {
        let mut value =
            HeaderValue::from_str(account_id).map_err(|_| "Codex 账号标识无效。".to_string())?;
        value.set_sensitive(true);
        headers.insert("ChatGPT-Account-Id", value);
    }

    Ok(headers)
}

fn unsigned_integer(value: &Value, keys: &[&str]) -> Option<u64> {
    keys.iter().find_map(|key| {
        let value = value.get(*key)?;
        value
            .as_u64()
            .or_else(|| value.as_i64().and_then(|item| u64::try_from(item).ok()))
    })
}

fn reset_credit_expiration(value: &Value) -> Option<String> {
    for key in [
        "expires_at",
        "expiresAt",
        "expiration_time",
        "expirationTime",
        "expires",
    ] {
        let Some(item) = value.get(key) else {
            continue;
        };
        if let Some(text) = item.as_str() {
            return Some(text.to_string());
        }
        if let Some(seconds) = item.as_i64() {
            return Some(seconds.to_string());
        }
        if let Some(seconds) = item.as_u64() {
            return Some(seconds.to_string());
        }
    }

    None
}

fn collect_reset_credit_expirations(value: &Value) -> Vec<String> {
    fn visit(value: &Value, output: &mut Vec<String>) {
        match value {
            Value::Array(items) => {
                for item in items {
                    visit(item, output);
                }
            }
            Value::Object(map) => {
                if let Some(expiration) = reset_credit_expiration(value) {
                    output.push(expiration);
                }
                for key in [
                    "credits",
                    "reset_credits",
                    "resetCredits",
                    "available",
                    "items",
                    "grants",
                ] {
                    if let Some(child) = map.get(key) {
                        visit(child, output);
                    }
                }
            }
            _ => {}
        }
    }

    let mut expirations = Vec::new();
    visit(value, &mut expirations);
    expirations.sort();
    expirations.dedup();
    expirations
}

fn parse_reset_credits(value: &Value) -> ResetCreditsSnapshot {
    let nested = value
        .get("rate_limit_reset_credits")
        .or_else(|| value.get("rateLimitResetCredits"));
    let available_count = unsigned_integer(
        value,
        &[
            "available_count",
            "availableCount",
            "remaining",
            "count",
            "quantity",
        ],
    )
    .or_else(|| {
        nested.and_then(|value| {
            unsigned_integer(
                value,
                &[
                    "available_count",
                    "availableCount",
                    "remaining",
                    "count",
                    "quantity",
                ],
            )
        })
    });

    ResetCreditsSnapshot {
        available_count,
        expires_at: collect_reset_credit_expirations(nested.unwrap_or(value)),
        updated_at_ms: now_unix_millis(),
    }
}

async fn limited_json(mut response: reqwest::Response) -> Result<Value, String> {
    if response
        .content_length()
        .is_some_and(|length| length > MAX_QUOTA_RESPONSE_BYTES)
    {
        return Err("重置次数响应过大。".to_string());
    }

    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "读取重置次数响应失败。".to_string())?
    {
        if bytes.len().saturating_add(chunk.len()) as u64 > MAX_QUOTA_RESPONSE_BYTES {
            return Err("重置次数响应过大。".to_string());
        }
        bytes.extend_from_slice(&chunk);
    }

    serde_json::from_slice(&bytes).map_err(|_| "重置次数响应格式已变化。".to_string())
}

#[tauri::command]
fn show_quota_popup(app: AppHandle, remaining: f64, reset: i64, preview: bool) -> Result<(), String> {
    if !remaining.is_finite() || !(0.0..=100.0).contains(&remaining) {
        return Err("额度无效".into());
    }
    let url = format!("index.html?quota={remaining}&reset={reset}&preview={preview}");
    if let Some(window) = app.get_webview_window("quota-popup") {
        return window.eval(format!("location.replace('{url}')")).map_err(|e| e.to_string());
    }
    tauri::WebviewWindowBuilder::new(&app, "quota-popup", tauri::WebviewUrl::App(url.into()))
        .title("Juice 额度提醒").inner_size(506., 284.).center().decorations(false)
        .resizable(false).always_on_top(true).focused(false).skip_taskbar(true)
        .build().map(|_| ()).map_err(|e| e.to_string())
}

#[tauri::command]
fn app_update_installable() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let path = std::env::current_exe()
            .ok()
            .ok_or_else(|| "无法确定当前应用路径。".to_string())?;
        let path = path.to_str().ok_or_else(|| "当前应用路径无效。".to_string())?;
        if !path.starts_with("/Applications/") {
            return Err("当前应用不是从 /Applications 启动。请先把 Juice.app 移入应用程序后重新打开。".into());
        }
        let dir = std::path::Path::new("/Applications");
        if std::fs::metadata(dir).is_err() {
            return Err("无法访问 /Applications。".into());
        }
        return Ok(());
    }
    #[cfg(not(target_os = "macos"))]
    Ok(())
}

#[tauri::command]
fn notify_quota(app: AppHandle, title: String, body: String) -> Result<(), String> {
    use tauri_plugin_notification::NotificationExt;
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|_| "无法发送系统通知".to_string())
}

#[tauri::command]
async fn read_codex_reset_credits() -> Result<ResetCreditsSnapshot, String> {
    let auth_path = active_auth_path()?;
    let auth_value = read_auth_file(&auth_path).map_err(|_| "请先登录 ChatGPT/Codex 账号。")?;
    let auth = reset_credits_auth(&auth_value)?;
    let headers = reset_credits_headers(&auth)?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("CodexStatusFloater/0.1")
        .build()
        .map_err(|_| "无法初始化重置次数请求。".to_string())?;
    let response = client
        .get(RESET_CREDITS_URL)
        .headers(headers)
        .send()
        .await
        .map_err(|_| "暂时无法连接额度服务。".to_string())?;

    let snapshot = match response.status().as_u16() {
        200..=299 => parse_reset_credits(&limited_json(response).await?),
        401 | 403 => return Err("Codex 登录已失效，请重新登录。".to_string()),
        429 => return Err("额度服务请求频繁，稍后会自动重试。".to_string()),
        _ => return Err("额度服务暂时不可用。".to_string()),
    };

    Ok(snapshot)
}

fn stable_hash(input: &str) -> String {
    let mut hash = 0xcbf29ce484222325u64;
    for byte in input.as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }

    format!("{hash:016x}")
}

fn is_api_connection(account: &StoredCodexAccount) -> bool {
    account.connection_kind.as_deref() == Some("api") || account.account_key.starts_with("api-key::") || account.account_key.starts_with("api-profile::")
}

fn active_account_is_api(registry: &StoredCodexRegistry) -> bool {
    registry
        .active_account_key
        .as_deref()
        .and_then(|active_key| {
            registry
                .accounts
                .iter()
                .find(|account| account.account_key == active_key)
        })
        .is_some_and(is_api_connection)
}

fn config_selects_api_connection(
    content: Option<&[u8]>,
    registry: &StoredCodexRegistry,
) -> Option<bool> {
    let content = content?;
    let document = String::from_utf8_lossy(content)
        .parse::<DocumentMut>()
        .ok()?;
    let provider_id = document.get("model_provider").and_then(Item::as_str);
    Some(provider_id.is_some_and(|provider_id| {
        provider_id.starts_with(API_PROVIDER_PREFIX)
            || registry.accounts.iter().any(|account| {
                is_api_connection(account) && account.provider_id.as_deref() == Some(provider_id)
            })
    }))
}

fn remove_legacy_bridge_override(document: &mut DocumentMut, root: &Path) -> bool {
    let Some(env) = document
        .get_mut("mcp_servers")
        .and_then(|item| item.get_mut("node_repl"))
        .and_then(|item| item.get_mut("env"))
        .and_then(Item::as_table_like_mut)
    else {
        return false;
    };
    let Some(path) = env
        .get("CODEX_CLI_PATH")
        .and_then(Item::as_str)
        .map(Path::new)
    else {
        return false;
    };
    let Some(dir) = path.parent() else {
        return false;
    };
    let owned = dir.parent() == Some(root)
        && dir
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|s| s.len() == 16 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        && matches!(
            path.file_name().and_then(|s| s.to_str()),
            Some("codex-history-bridge" | "codex-history-bridge.exe")
        );
    if owned {
        env.remove("CODEX_CLI_PATH");
    }
    owned
}

fn retain_saved_provider_definitions(
    content: &str,
    registry: &StoredCodexRegistry,
) -> Result<String, String> {
    let mut document = content
        .parse::<DocumentMut>()
        .map_err(|error| format!("Invalid Codex config TOML: {error}"))?;
    remove_legacy_bridge_override(&mut document, &floater_state_dir()?.join("runtime-bridges"));
    for account in registry
        .accounts
        .iter()
        .filter(|account| is_api_connection(account))
    {
        let Some(provider_id) = account
            .provider_id
            .as_deref()
            .filter(|id| id.starts_with(API_PROVIDER_PREFIX))
        else {
            continue;
        };
        let Some(base_url) = account.base_url.as_deref() else {
            continue;
        };
        if !document.contains_key("model_providers") {
            document["model_providers"] = Item::Table(Table::new());
        }
        let providers = document["model_providers"]
            .as_table_mut()
            .ok_or("model_providers 不是有效表。")?;
        if !providers.contains_key(provider_id) {
            let mut provider = Table::new();
            provider["name"] = value(account.alias.as_deref().unwrap_or("Saved API connection"));
            provider["base_url"] = value(base_url);
            provider["wire_api"] = value("responses");
            provider["requires_openai_auth"] = value(false);
            providers.insert(provider_id, Item::Table(provider));
        }
    }
    Ok(document.to_string())
}

fn redact_api_provider_secrets(existing_content: &str) -> Result<String, String> {
    if existing_content.trim().is_empty() {
        return Ok(String::new());
    }

    let mut document = existing_content
        .parse::<DocumentMut>()
        .map_err(|error| format!("Invalid Codex config TOML: {error}"))?;
    if let Some(providers) = document
        .get_mut("model_providers")
        .and_then(Item::as_table_mut)
    {
        for (_, provider) in providers.iter_mut() {
            if let Some(provider) = provider.as_table_mut() {
                provider.remove("experimental_bearer_token");
            }
        }
    }

    Ok(document.to_string())
}

fn restore_file(path: &Path, content: Option<&[u8]>) -> Result<(), String> {
    match content {
        Some(content) => write_private_file(path, content),
        None if path.exists() => fs::remove_file(path)
            .map_err(|error| format!("Unable to remove {}: {error}", path.display())),
        None => Ok(()),
    }
}

fn backup_connection_state(skip_auth: bool) -> Result<PathBuf, String> {
    let backup_root = connection_backups_dir()?.join(format!("switch-{}", now_unix_millis()));
    ensure_private_directory(&backup_root)?;

    for (source, filename) in [
        (codex_config_path()?, "config.toml"),
        (registry_path()?, "registry.json"),
    ] {
        if source.exists() {
            let mut content = fs::read(&source)
                .map_err(|error| format!("Unable to read {}: {error}", source.display()))?;
            if filename == "config.toml" {
                content =
                    redact_api_provider_secrets(&String::from_utf8_lossy(&content))?.into_bytes();
            }
            write_private_file(&backup_root.join(filename), &content)?;
        }
    }

    let auth_path = active_auth_path()?;
    if !skip_auth && auth_path.exists() {
        let content = fs::read(&auth_path)
            .map_err(|error| format!("Unable to read {}: {error}", auth_path.display()))?;
        write_private_file(&backup_root.join("auth.json"), &content)?;
    }

    Ok(backup_root)
}

fn derive_account_from_auth(
    auth: &Value,
    registry: &StoredCodexRegistry,
    alias: Option<String>,
) -> Result<StoredCodexAccount, String> {
    let now = now_unix_seconds();
    require_chatgpt_auth(auth)?;
    let auth_mode = "chatgpt".to_string();
    let account_id = value_string(auth, &["tokens", "account_id"]).map(str::to_string);
    let id_payload = jwt_payload(value_string(auth, &["tokens", "id_token"]));
    let email = id_payload
        .as_ref()
        .and_then(|payload| payload.get("email"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let account_name = id_payload
        .as_ref()
        .and_then(|payload| payload.get("name"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let jwt_user_id = id_payload
        .as_ref()
        .and_then(|payload| payload.get("sub"))
        .and_then(Value::as_str)
        .map(str::to_string);

    let existing = account_id.as_ref().and_then(|id| {
        registry
            .accounts
            .iter()
            .find(|account| !is_api_connection(account)
                && account.chatgpt_account_id.as_deref() == Some(id.as_str())
                && !matches!((&account.chatgpt_user_id, &jwt_user_id), (Some(a),Some(b)) if a != b))
            .cloned()
    });

    let account_key = existing
        .as_ref()
        .map(|account| account.account_key.clone())
        .or_else(|| {
            account_id
                .as_ref()
                .map(|id| format!("{}::{id}", jwt_user_id.as_deref().unwrap_or("local")))
        })
        .ok_or_else(|| "未找到 ChatGPT 账号标识。".to_string())?;

    let mut account = existing.unwrap_or_else(|| StoredCodexAccount {
        account_key,
        created_at: Some(now),
        ..StoredCodexAccount::default()
    });

    account.chatgpt_account_id = account_id.or(account.chatgpt_account_id);
    account.chatgpt_user_id = jwt_user_id.or(account.chatgpt_user_id);
    account.email = email.or(account.email);
    account.account_name = account_name.or(account.account_name);
    account.auth_mode = Some(auth_mode);
    account.connection_kind = Some("chatgpt".to_string());
    account.last_used_at = Some(now);

    if let Some(alias) = alias
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        account.alias = Some(alias);
    }

    Ok(account)
}

fn upsert_account(registry: &mut StoredCodexRegistry, account: StoredCodexAccount) {
    if let Some(existing) = registry
        .accounts
        .iter_mut()
        .find(|existing| existing.account_key == account.account_key)
    {
        *existing = account;
    } else {
        registry.accounts.push(account);
    }
}

fn write_registry(registry: &StoredCodexRegistry) -> Result<(), String> {
    write_json_file(&registry_path()?, registry)
}

#[cfg(target_os = "windows")]
fn position_windows_floating_window<R: Runtime>(window: &WebviewWindow<R>) {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    let (Some(monitor), Ok(size)) = (monitor, window.outer_size()) else {
        return;
    };
    let work_area = monitor.work_area();
    let margin = (12.0 * monitor.scale_factor()).round().max(12.0) as i32;
    let available_x = work_area.size.width.saturating_sub(size.width) as i32;
    let position = PhysicalPosition::new(
        work_area
            .position
            .x
            .saturating_add((available_x - margin).max(0)),
        work_area.position.y.saturating_add(margin),
    );

    let _ = window.set_position(position);
}

fn configure_main_window<R: Runtime>(window: &WebviewWindow<R>, position_window: bool) {
    let _ = window.set_always_on_top(true);

    #[cfg(not(target_os = "windows"))]
    let _ = position_window;

    #[cfg(target_os = "windows")]
    {
        let _ = window.set_skip_taskbar(true);
        if position_window {
            position_windows_floating_window(window);
        }
    }
}

fn show_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        configure_main_window(&window, false);
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn toggle_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        if window.is_visible().unwrap_or(false) {
            let _ = window.hide();
        } else {
            show_main_window(app);
        }
    }
}

fn setup_tray<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let toggle = MenuItem::with_id(
        app,
        TRAY_MENU_TOGGLE,
        "显示/隐藏浮窗",
        true,
        Some(GLOBAL_SHORTCUT),
    )?;
    let quit = MenuItem::with_id(app, TRAY_MENU_QUIT, "退出", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(app, &[&toggle, &separator, &quit])?;

    let mut tray = TrayIconBuilder::with_id("codex-status-floater")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip("Juice浮窗")
        .on_menu_event(|app, event| {
            if event.id() == TRAY_MENU_TOGGLE {
                toggle_main_window(app);
            } else if event.id() == TRAY_MENU_QUIT {
                app.exit(0);
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button,
                button_state,
                ..
            } = event
            {
                if button == MouseButton::Left && button_state == MouseButtonState::Up {
                    toggle_main_window(tray.app_handle());
                }
            }
        });

    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }

    tray.build(app)?;
    Ok(())
}

fn normalize_optional_string(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn normalize_optional_enum(value: Option<String>) -> Option<String> {
    normalize_optional_string(value).filter(|value| value != "none")
}

fn normalize_thread_board_metadata(mut metadata: ThreadBoardMetadata) -> ThreadBoardMetadata {
    metadata.note = normalize_optional_string(metadata.note);
    metadata.project = normalize_optional_string(metadata.project);
    metadata.priority = normalize_optional_enum(metadata.priority);
    metadata.stage = normalize_optional_enum(metadata.stage);
    metadata.updated_at_ms = Some(now_unix_millis());
    metadata
}

fn is_empty_thread_board_metadata(metadata: &ThreadBoardMetadata) -> bool {
    !metadata.pinned
        && metadata.note.is_none()
        && metadata.project.is_none()
        && metadata.priority.is_none()
        && metadata.stage.is_none()
}

fn read_thread_board_state() -> Result<ThreadBoardState, String> {
    let path = thread_board_path()?;
    if !path.exists() {
        return Ok(ThreadBoardState {
            schema_version: 1,
            threads: BTreeMap::new(),
        });
    }

    let content = fs::read_to_string(&path)
        .map_err(|error| format!("Unable to read {}: {error}", path.display()))?;

    serde_json::from_str(&content)
        .map_err(|error| format!("Unable to parse {}: {error}", path.display()))
}

fn write_thread_board_state(state: &ThreadBoardState) -> Result<(), String> {
    write_json_file(&thread_board_path()?, state)
}

#[tauri::command]
fn list_local_codex_accounts() -> Result<StoredCodexRegistry, String> {
    read_registry()
}

#[tauri::command]
fn reconcile_external_login(email: String, previous: Option<String>) -> Result<Option<StoredCodexRegistry>, String> {
    let mut registry = read_registry()?;
    if registry.active_account_key != previous {
        return Ok(Some(registry));
    }
    if active_account_is_api(&registry) {
        return Ok(None);
    }
    let auth = read_auth_file(&active_auth_path()?)?;
    let Some(payload) = jwt_payload(value_string(&auth, &["tokens", "id_token"])) else {
        return Ok(None);
    };
    if email.is_empty() || !payload["email"].as_str().is_some_and(|e| e.eq_ignore_ascii_case(&email)) {
        return Ok(None);
    }
    let account = derive_account_from_auth(&auth, &registry, None)?;
    let key = account.account_key.clone();
    if previous.as_ref() == Some(&key) || !registry.accounts.iter().any(|saved| {
        !is_api_connection(saved) && saved.account_key == key &&
        saved.chatgpt_account_id == account.chatgpt_account_id &&
        saved.email.as_deref().is_some_and(|e| e.eq_ignore_ascii_case(&email)) &&
        saved.chatgpt_user_id.as_ref().is_none_or(|id| payload["sub"].as_str() == Some(id.as_str()))
    }) {
        return Ok(None);
    }
    write_json_file(&account_auth_path(&key)?, &auth)?;
    upsert_account(&mut registry, account);
    set_account_invalid_state(&mut registry, &key, None)?;
    registry.active_account_key = Some(key);
    registry.active_account_activated_at_ms = Some(now_unix_millis());
    write_registry(&registry)?;
    Ok(Some(registry))
}

fn set_account_invalid_state(
    registry: &mut StoredCodexRegistry,
    account_key: &str,
    reason: Option<&str>,
) -> Result<(), String> {
    let account = registry
        .accounts
        .iter_mut()
        .find(|account| account.account_key == account_key)
        .ok_or_else(|| "Account is not saved in the local registry.".to_string())?;

    if let Some(reason) = reason {
        account.invalid_at = Some(now_unix_seconds());
        account.invalid_reason = Some(reason.trim().chars().take(240).collect());
    } else {
        account.invalid_at = None;
        account.invalid_reason = None;
    }
    registry.schema_version = Some(registry.schema_version.unwrap_or(4).max(4));
    Ok(())
}

#[tauri::command]
fn mark_local_codex_account_invalid(
    account_key: String,
    reason: String,
) -> Result<StoredCodexRegistry, String> {
    let mut registry = read_registry()?;
    set_account_invalid_state(&mut registry, &account_key, Some(&reason))?;
    write_registry(&registry)?;

    Ok(registry)
}

#[tauri::command]
fn clear_local_codex_account_invalid(account_key: String) -> Result<StoredCodexRegistry, String> {
    let mut registry = read_registry()?;
    set_account_invalid_state(&mut registry, &account_key, None)?;
    write_registry(&registry)?;

    Ok(registry)
}

fn remove_inactive_account(
    registry: &mut StoredCodexRegistry,
    account_key: &str,
) -> Result<(), String> {
    if registry.active_account_key.as_deref() == Some(account_key) {
        return Err("The active account cannot be deleted.".to_string());
    }

    let account_index = registry
        .accounts
        .iter()
        .position(|account| account.account_key == account_key)
        .ok_or_else(|| "Account is not saved in the local registry.".to_string())?;
    registry.accounts.remove(account_index);
    registry.schema_version = Some(registry.schema_version.unwrap_or(4).max(4));
    Ok(())
}

#[tauri::command]
fn delete_local_codex_account(account_key: String) -> Result<StoredCodexRegistry, String> {
    let mut registry = read_registry()?;
    let previous_registry = registry.clone();
    let removed_account = registry
        .accounts
        .iter()
        .find(|account| account.account_key == account_key)
        .cloned()
        .ok_or_else(|| "Account is not saved in the local registry.".to_string())?;
    if is_api_connection(&removed_account) { return Err("旧 API 档案已停用。".into()); }
    remove_inactive_account(&mut registry, &account_key)?;
    write_registry(&registry)?;
    let account_path = account_auth_path(&account_key)?;
    if account_path.exists() {
        if let Err(error) = fs::remove_file(&account_path) {
            let rollback_error = write_registry(&previous_registry).err();
            return Err(match rollback_error {
                Some(rollback_error) => format!(
                    "Unable to delete {}: {error}; registry rollback also failed: {rollback_error}",
                    account_path.display()
                ),
                None => format!("Unable to delete {}: {error}", account_path.display()),
            });
        }
    }

    Ok(registry)
}

fn configure_file_auth_credentials_store(existing_content: &str) -> Result<(String, bool), String> {
    let mut document = if existing_content.trim().is_empty() {
        DocumentMut::new()
    } else {
        existing_content
            .parse::<DocumentMut>()
            .map_err(|error| format!("Invalid Codex config TOML: {error}"))?
    };

    if document
        .get("cli_auth_credentials_store")
        .and_then(|item| item.as_str())
        == Some("file")
    {
        return Ok((existing_content.to_string(), false));
    }

    document["cli_auth_credentials_store"] = value("file");
    Ok((document.to_string(), true))
}

#[tauri::command]
fn ensure_file_auth_credentials_store() -> Result<AuthStorageConfigResult, String> {
    let config_path = codex_config_path()?;
    let existing_content = if config_path.exists() {
        fs::read_to_string(&config_path)
            .map_err(|error| format!("Unable to read {}: {error}", config_path.display()))?
    } else {
        String::new()
    };
    let (updated_content, changed) = configure_file_auth_credentials_store(&existing_content)
        .map_err(|error| format!("Unable to update {}: {error}", config_path.display()))?;

    if !changed {
        return Ok(AuthStorageConfigResult {
            backup_path: None,
            changed: false,
            config_path: config_path.display().to_string(),
        });
    }

    let backup_path = if config_path.exists() && !existing_content.is_empty() {
        let backup_path = config_path.with_file_name("config.toml.bak.status-floater");
        if !backup_path.exists() {
            write_private_file(&backup_path, existing_content.as_bytes())?;
        }
        Some(backup_path)
    } else {
        None
    };

    write_private_file(&config_path, updated_content.as_bytes())?;

    Ok(AuthStorageConfigResult {
        backup_path: backup_path.map(|path| path.display().to_string()),
        changed: true,
        config_path: config_path.display().to_string(),
    })
}

#[tauri::command]
fn save_current_codex_account(
    params: Option<SaveCurrentAccountParams>,
) -> Result<StoredCodexRegistry, String> {
    let mut registry = read_registry()?;
    registry.schema_version = Some(registry.schema_version.unwrap_or(4).max(4));

    let auth_path = active_auth_path()?;
    let auth = read_auth_file(&auth_path)?;
    let account =
        derive_account_from_auth(&auth, &registry, params.and_then(|params| params.alias))?;
    let account_key = account.account_key.clone();
    let account_path = account_auth_path(&account_key)?;

    write_json_file(&account_path, &auth)?;
    upsert_account(&mut registry, account);
    registry.active_account_key = Some(account_key);
    registry.active_account_activated_at_ms = Some(now_unix_millis());
    write_registry(&registry)?;

    Ok(registry)
}

fn sync_active_account_snapshot(registry: &mut StoredCodexRegistry) -> Result<(), String> {
    let Some(active_account_key) = registry.active_account_key.clone() else {
        return Ok(());
    };
    if registry
        .accounts
        .iter()
        .find(|account| account.account_key == active_account_key)
        .is_some_and(is_api_connection)
    {
        return Ok(());
    }
    let auth_path = active_auth_path()?;
    if !auth_path.exists() {
        return Ok(());
    }

    let auth = read_auth_file(&auth_path)?;
    let Ok(account) = derive_account_from_auth(&auth, registry, None) else {
        return Ok(());
    };

    if account.account_key != active_account_key
        || !registry
            .accounts
            .iter()
            .any(|saved| saved.account_key == active_account_key)
    {
        return Ok(());
    }

    write_json_file(&account_auth_path(&active_account_key)?, &auth)?;
    upsert_account(registry, account);
    Ok(())
}

const MAX_APP_ERROR_LOG_BYTES: usize = 64 * 1024;

fn format_app_error_entry(scope: &str, message: &str, timestamp_ms: i64) -> String {
    let scope = scope.trim().chars().take(80).collect::<String>();
    let scope = if scope.is_empty() {
        "unknown".to_string()
    } else {
        scope
    };
    let message = message.trim().chars().take(8000).collect::<String>();
    format!(
        "{timestamp_ms}\t[{scope}]\t{}\n",
        message.replace('\n', " | ")
    )
}

/// 前端渲染失败时把原因写到本机日志，便于事后排查空白窗口。
#[tauri::command]
fn log_app_error(scope: String, message: String) -> Result<(), String> {
    let entry = format_app_error_entry(&scope, &message, now_unix_millis());
    if entry.trim().is_empty() {
        return Ok(());
    }
    let path = floater_state_dir()?.join("app-errors.log");
    let mut content = fs::read(&path).unwrap_or_default();
    if content.len() > MAX_APP_ERROR_LOG_BYTES {
        let cut = content.len() - MAX_APP_ERROR_LOG_BYTES;
        let start = content[cut..]
            .iter()
            .position(|byte| *byte == b'\n')
            .map(|offset| cut + offset + 1)
            .unwrap_or(cut);
        content = content.split_off(start);
    }
    content.extend_from_slice(entry.as_bytes());
    write_private_file(&path, &content)
}

#[tauri::command]
fn export_diagnostic_log() -> Result<String, String> {
    let source = floater_state_dir()?.join("app-errors.log");
    let content = fs::read(&source).unwrap_or_default();
    let directory = std::env::var_os("HOME")
        .map(std::path::PathBuf::from)
        .map(|home| home.join("Downloads"))
        .filter(|path| path.is_dir())
        .unwrap_or_else(std::env::temp_dir);
    fs::create_dir_all(&directory).map_err(|e| format!("无法创建导出目录：{e}"))?;
    let path = directory.join(format!("Juice-diagnostic-{}.log", now_unix_millis()));
    write_private_file(&path, &content)?;
    Ok(path.display().to_string())
}

#[cfg(test)]
#[test]
fn juice_switch_roundtrip() {
    let dir = std::env::temp_dir().join(format!("juice-roundtrip-{}",std::process::id()));
    if std::env::var_os("JUICE_FIXTURE_PID").is_none() {
        fs::create_dir(&dir).unwrap();
        let result = Command::new(std::env::current_exe().unwrap())
            .args(["--exact","juice_switch_roundtrip"])
            .env("CODEX_HOME",&dir).env("JUICE_FIXTURE_PID",std::process::id().to_string())
            .output().unwrap();
        fs::remove_dir_all(&dir).unwrap();
        assert!(result.status.success() && String::from_utf8_lossy(&result.stdout).contains("1 passed"), "{}",String::from_utf8_lossy(&result.stdout));
        return;
    }
    let pid = std::env::var("JUICE_FIXTURE_PID").unwrap().parse::<u32>().unwrap();
    let home = std::env::temp_dir().join(format!("juice-roundtrip-{pid}"));
    assert_eq!(codex_home().unwrap(),home);
    let config = "model = 'gpt-test'\nmodel_reasoning_effort = 'medium'\n";
    fs::write(home.join("config.toml"),config).unwrap();
    let chat = home.join("sessions/test.jsonl");
    fs::create_dir(home.join("sessions")).unwrap();
    fs::write(&chat,b"fixture").unwrap();
    for id in ["a","b"] {
        let payload = base64url_encode(&serde_json::json!({"email":format!("{id}@example.org")}).to_string());
        let auth = serde_json::json!({"tokens":{"account_id":id,"access_token":"fixture","id_token":format!("x.{payload}.x")}});
        write_json_file(&active_auth_path().unwrap(),&auth).unwrap();
        save_current_codex_account(None).unwrap();
    }
    let previous = Some("local::b".to_string());
    let external = read_auth_file(&account_auth_path("local::a").unwrap()).unwrap();
    write_json_file(&active_auth_path().unwrap(), &external).unwrap();
    assert!(reconcile_external_login("b@example.org".into(), previous.clone()).unwrap().is_none());
    assert_eq!(read_registry().unwrap().active_account_key, previous);
    let synced = reconcile_external_login("a@example.org".into(), previous).unwrap().unwrap();
    assert_eq!(synced.active_account_key.as_deref(), Some("local::a"));
    assert_eq!(read_auth_file(&active_auth_path().unwrap()).unwrap(), external);
    for id in ["b","a","b","a"] {
        let key = format!("local::{id}");
        switch_local_codex_account(key.clone()).unwrap();
        assert_eq!(read_auth_file(&active_auth_path().unwrap()).unwrap()["tokens"]["account_id"],id);
        assert_eq!(read_registry().unwrap().active_account_key,Some(key));
        assert_eq!(fs::read_to_string(home.join("config.toml")).unwrap(),config);
        assert_eq!(fs::read(&chat).unwrap(),b"fixture");
    }
    let mut registry = read_registry().unwrap();
    let legacy = "api-profile::old".to_string();
    registry.accounts.push(StoredCodexAccount {
        account_key: legacy.clone(),
        connection_kind: Some("api".into()),
        ..Default::default()
    });
    registry.active_account_key = Some(legacy.clone());
    write_registry(&registry).unwrap();
    write_private_file(&chatgpt_config_snapshot_path().unwrap(),config.as_bytes()).unwrap();
    fs::write(home.join("config.toml"),"model_provider = 'status_floater_api_old'").unwrap();
    assert!(switch_local_codex_account(legacy.clone()).is_err());
    switch_local_codex_account("local::b".into()).unwrap();
    assert!(fs::read_to_string(home.join("config.toml")).unwrap().contains("gpt-test"));
    assert!(read_registry().unwrap().accounts.iter().any(|a| a.account_key == legacy));
    assert_eq!(fs::read(&chat).unwrap(), b"fixture");
}

fn require_chatgpt_auth(auth: &Value) -> Result<(), String> {
    if auth.get("OPENAI_API_KEY").and_then(Value::as_str).is_some_and(|s| !s.is_empty())
        || !value_string(auth, &["tokens","access_token"]).is_some_and(|s| !s.is_empty()) {
        return Err("仅支持 ChatGPT 账号，请使用浏览器登录。".into());
    }
    Ok(())
}

#[tauri::command]
fn switch_local_codex_account(account_key: String) -> Result<AccountSwitchResult, String> {
    let mut registry = read_registry()?;
    let previous_registry = registry.clone();
    let account_index = registry
        .accounts
        .iter()
        .position(|account| account.account_key == account_key)
        .ok_or_else(|| "Account is not saved in the local registry.".to_string())?;
    let target_account = registry.accounts[account_index].clone();
    if is_api_connection(&target_account) { return Err("第三方 API 连接已停用。".into()); }
    let registry_current_is_api = active_account_is_api(&registry);
    sync_active_account_snapshot(&mut registry)?;

    let auth_path = active_auth_path()?;
    let config_path = codex_config_path()?;
    let read_optional = |path: &Path| match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    };
    let previous_auth = read_optional(&auth_path)?;
    let previous_config = read_optional(&config_path)?;
    // config.toml is the runtime source of truth. The registry may already point
    // at ChatGPT when a previous switch stopped after only part of the state changed.
    let current_is_api = config_selects_api_connection(previous_config.as_deref(), &registry)
        .unwrap_or(registry_current_is_api);
    let next_auth = fs::read(account_auth_path(&account_key)?)
        .map_err(|_| "目标账号认证快照不存在，请重新登录。".to_string())?;
    let auth: Value = serde_json::from_slice(&next_auth).map_err(|_| "账号快照格式错误")?;
    if derive_account_from_auth(&auth, &registry, None)?.account_key != account_key {
        return Err("目标账号与认证快照不一致，未修改当前账号。".into());
    }
    let backup_path = backup_connection_state(current_is_api)?;
    // Only migrate a legacy API configuration; ordinary switches leave model settings intact.
    let migration = if current_is_api {
        let original = fs::read_to_string(chatgpt_config_snapshot_path()?)
            .map_err(|_| "找不到原 ChatGPT 配置，已停止切换。".to_string())?;
        let restored = retain_saved_provider_definitions(&original, &registry)?;
        let (config, _) = configure_file_auth_credentials_store(&restored)?;
        Some(config)
    } else { None };
    let config = migration.as_deref().map(str::as_bytes).or(previous_config.as_deref()).unwrap_or_default();
    let doc = std::str::from_utf8(config).map_err(|_| "配置编码错误")?.parse::<DocumentMut>().map_err(|_| "配置格式错误")?;
    if doc.get("model_provider").and_then(Item::as_str).is_some_and(|p| p != "openai") {
        return Err("请先将 Codex 配置恢复为官方 OpenAI 服务商。".into());
    }
    registry.active_account_key = Some(account_key);
    registry.active_account_activated_at_ms = Some(now_unix_millis());
    registry.accounts[account_index].last_used_at = Some(now_unix_seconds());
    let result = (|| {
        if let Some(config) = &migration { write_private_file(&config_path, config.as_bytes())?; }
        write_private_file(&auth_path, &next_auth)?;
        write_registry(&registry)
    })();
    if let Err(error) = result {
        let mut errors = vec![error];
        if migration.is_some() {
            if let Err(e) = restore_file(&config_path, previous_config.as_deref()) { errors.push(e); }
        }
        if let Err(e) = restore_file(&auth_path, previous_auth.as_deref()) { errors.push(e); }
        if let Err(e) = write_registry(&previous_registry) { errors.push(e); }
        return Err(errors.join("；"));
    }

    Ok(AccountSwitchResult {
        backup_path: Some(backup_path.display().to_string()),
        registry,
    })
}

#[tauri::command]
fn restart_codex_desktop_client() -> Result<(), String> {
    restart_codex_desktop_client_for_platform()
}

#[cfg(target_os = "macos")]
fn macos_app_bundle_from_executable(executable: &Path) -> Option<PathBuf> {
    executable
        .ancestors()
        .find(|path| path.extension().and_then(|extension| extension.to_str()) == Some("app"))
        .map(Path::to_path_buf)
}

#[cfg(target_os = "macos")]
fn running_macos_codex_app_path() -> Option<PathBuf> {
    for process_name in CODEX_DESKTOP_PROCESS_NAMES {
        let Ok(pgrep_output) = Command::new("pgrep").args(["-x", process_name]).output() else {
            continue;
        };

        for pid in String::from_utf8_lossy(&pgrep_output.stdout).lines() {
            let Ok(ps_output) = Command::new("ps")
                .args(["-p", pid.trim(), "-o", "comm="])
                .output()
            else {
                continue;
            };

            let executable = PathBuf::from(String::from_utf8_lossy(&ps_output.stdout).trim());
            if let Some(app_path) = macos_app_bundle_from_executable(&executable) {
                if app_path.is_dir() {
                    return Some(app_path);
                }
            }
        }
    }

    None
}

#[cfg(target_os = "macos")]
fn installed_macos_codex_app_path() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(home) = std::env::var("HOME") {
        candidates.push(PathBuf::from(&home).join("Applications/Codex.app"));
        candidates.push(PathBuf::from(home).join("Applications/ChatGPT.app"));
    }
    candidates.push(PathBuf::from("/Applications/Codex.app"));
    candidates.push(PathBuf::from("/Applications/ChatGPT.app"));

    candidates.into_iter().find(|path| path.is_dir())
}

#[cfg(target_os = "macos")]
fn macos_codex_desktop_running() -> Option<bool> {
    let mut probe_available = false;

    for process_name in CODEX_DESKTOP_PROCESS_NAMES {
        if let Ok(output) = Command::new("pgrep").args(["-x", process_name]).output() {
            if !matches!(output.status.code(), Some(0 | 1)) { return None; }
            probe_available = true;
            if output.status.success() {
                return Some(true);
            }
        }
    }

    probe_available.then_some(false)
}

#[cfg(target_os = "macos")]
fn wait_for_macos_codex_desktop_state(expected_running: bool, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;

    loop {
        match macos_codex_desktop_running() {
            Some(running) if running == expected_running => return true,
            None => return false,
            _ => {}
        }

        if Instant::now() >= deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(250));
    }
}

#[cfg(target_os = "macos")]
fn close_macos_desktop(automatic: bool) -> Result<bool,String> {
    if !macos_codex_desktop_running().ok_or("无法确认客户端状态，已停止切换。")? {
        return Ok(false);
    }
    if !automatic { return Err("请先完全退出 Codex 再切换账号。".into()); }
    let status = Command::new("osascript").arg("-e")
        .arg(format!(r#"tell application id "{CODEX_DESKTOP_BUNDLE_ID}" to quit"#))
        .status().map_err(|e| e.to_string())?;
    if !status.success() || !wait_for_macos_codex_desktop_state(false, Duration::from_secs(20)) {
        return Err("客户端尚未退出，请保存工作并手动退出。".into());
    }
    Ok(true)
}

#[tauri::command]
async fn close_desktop_for_switch(automatic: bool) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        { close_macos_desktop(automatic) }
        #[cfg(target_os = "windows")]
        { windows_desktop(if automatic { "close" } else { "check" }) }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        { Err::<bool,String>("不支持此平台".into()) }
    }).await.map_err(|e| e.to_string())?
}

#[cfg(target_os = "macos")]
fn restart_codex_desktop_client_for_platform() -> Result<(), String> {
    let app_path = running_macos_codex_app_path().or_else(installed_macos_codex_app_path);
    close_macos_desktop(true)?;

    let mut open_command = Command::new("open");
    open_command.arg("-n");
    let launch_target = if let Some(path) = &app_path {
        open_command.arg(path);
        path.display().to_string()
    } else {
        open_command.args(["-b", CODEX_DESKTOP_BUNDLE_ID]);
        format!("bundle id {CODEX_DESKTOP_BUNDLE_ID}")
    };

    let open_output = open_command
        .output()
        .map_err(|error| format!("Unable to open Codex desktop client: {error}"))?;

    if !open_output.status.success() {
        let stderr = String::from_utf8_lossy(&open_output.stderr)
            .trim()
            .to_string();
        return Err(format!(
            "Unable to open Codex desktop client from {launch_target}: {stderr}"
        ));
    }

    if !wait_for_macos_codex_desktop_state(true, Duration::from_secs(15)) {
        return Err(format!(
            "macOS accepted the launch request for {launch_target}, but the Codex desktop process did not start."
        ));
    }

    Ok(())
}

#[cfg(target_os = "windows")]
fn restart_codex_desktop_client_for_platform() -> Result<(), String> {
    windows_desktop("restart").map(|_| ())
}

#[cfg(target_os = "windows")]
fn windows_desktop(mode: &str) -> Result<bool, String> {
    let mut command = Command::new("powershell.exe");
    let status = command.env("JUICE_MODE", mode)
        .args(["-NoLogo","-NoProfile","-NonInteractive","-Command",include_str!("desktop.ps1")])
        .status().map_err(|e| e.to_string())?;
    match status.code() {
        Some(0) => {},
        Some(10) if mode == "close" => return Ok(true),
        Some(42) => return Err("Windows Codex 客户端仍在运行，未能安全退出。请从托盘退出 Codex 后重试切换；为保护聊天记录，Juice 不会强制结束进程。".into()),
        Some(43) => return Err("无法确认官方客户端路径，请检查 Windows 安装或手动退出。".into()),
        _ => return Err("Windows 客户端操作失败，请检查客户端是否运行。".into()),
    }
    Ok(false)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn restart_codex_desktop_client_for_platform() -> Result<(), String> {
    Err(
        "Restarting the Codex desktop client is currently supported on macOS and Windows."
            .to_string(),
    )
}

#[tauri::command]
fn list_thread_board_metadata() -> Result<ThreadBoardState, String> {
    read_thread_board_state()
}

#[tauri::command]
fn set_thread_board_metadata(
    thread_id: String,
    metadata: ThreadBoardMetadata,
) -> Result<ThreadBoardState, String> {
    let mut state = read_thread_board_state()?;
    state.schema_version = 1;
    let metadata = normalize_thread_board_metadata(metadata);

    if is_empty_thread_board_metadata(&metadata) {
        state.threads.remove(&thread_id);
    } else {
        state.threads.insert(thread_id, metadata);
    }

    write_thread_board_state(&state)?;
    Ok(state)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--floater-mcp")) {
        mcp::serve();
        return;
    }
    #[cfg(target_os = "windows")]
    if legacy::windows_legacy("check") == Some(10) {
        // The original instance owns the shared app lock. Never stop it mid-switch.
        #[link(name = "user32")]
        unsafe extern "system" {
            fn MessageBoxW(hwnd: usize, text: *const u16, title: *const u16, flags: u32) -> i32;
        }
        let message: Vec<u16> = "旧版 Codex Status Floater 正在运行。请从托盘退出旧版，再打开 Juice。\0".encode_utf16().collect();
        let title: Vec<u16> = "Juice\0".encode_utf16().collect();
        unsafe { MessageBoxW(0, message.as_ptr(), title.as_ptr(), 0x30); }
        return;
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            show_main_window(app);
        }))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_shortcut(GLOBAL_SHORTCUT)
                .expect("failed to configure global shortcut")
                .with_handler(|app, _shortcut, event| {
                    if event.state == ShortcutState::Pressed {
                        toggle_main_window(app);
                    }
                })
                .build(),
        )
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            setup_tray(app.handle())?;
            if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                configure_main_window(&window, true);
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == MAIN_WINDOW_LABEL {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            list_local_codex_accounts,
            reconcile_external_login,
            legacy::legacy_installed,
            mark_local_codex_account_invalid,
            clear_local_codex_account_invalid,
            delete_local_codex_account,
            ensure_file_auth_credentials_store,
            save_current_codex_account,
            switch_local_codex_account,
            restart_codex_desktop_client,
            close_desktop_for_switch,
            read_codex_reset_credits,
            notify_quota,
            show_quota_popup,
            app_update_installable,
            mcp::mcp_config,
            mcp::mcp_startup,
            mcp::mcp_exchange,
            account_quota::read_saved_account_quota,
            list_thread_board_metadata,
            log_app_error,
            export_diagnostic_log,
            export_thread_history,
            backup_thread_history,
            verify_thread_content,
            set_thread_board_metadata
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    #[test]
    fn missing_old_rollouts_do_not_block_other_backups() {
        use super::{backup_thread_history_at_home, HistoryBackupEntry};
        use std::fs;
        let home = std::env::temp_dir().join(format!(
            "floater-partial-backup-test-{}-{}",
            std::process::id(),
            super::now_unix_millis()
        ));
        fs::create_dir_all(home.join("sessions")).unwrap();
        let source = home.join("sessions/present.jsonl");
        fs::write(&source, "{\"message\":\"first\"}\n").unwrap();
        let entries = vec![
            HistoryBackupEntry {
                id: "missing-old".into(),
                path: Some(
                    home.join("archived_sessions/missing.jsonl")
                        .display()
                        .to_string(),
                ),
                provider: "test".into(),
                archived: true,
            },
            HistoryBackupEntry {
                id: "present".into(),
                path: Some(source.display().to_string()),
                provider: "test".into(),
                archived: false,
            },
        ];
        let result = backup_thread_history_at_home(&home, &entries).unwrap();
        assert_eq!(result.copied, 1);
        assert_eq!(result.skipped, vec!["missing-old"]);
        assert_eq!(result.newly_unreadable, 0);
        let directory = home.join("status-floater/history-backups");
        assert!(directory.join("last-switch.json").exists());
        assert!(directory.join("last-skipped.json").exists());
        let first = fs::read(directory.join("present.initial.jsonl")).unwrap();
        let mut longer = first.clone();
        longer.extend_from_slice(b"{\"message\":\"new\"}\n");
        fs::write(&source, &longer).unwrap();
        backup_thread_history_at_home(&home, &entries).unwrap();
        assert_eq!(
            fs::read(directory.join("present.initial.jsonl")).unwrap(),
            first
        );
        assert_ne!(
            fs::read(directory.join("present.latest.jsonl")).unwrap(),
            first
        );
        fs::write(&source, &first).unwrap();
        let shortened = backup_thread_history_at_home(&home, &entries).unwrap();
        assert_eq!(shortened.retained, 1);
        assert_eq!(shortened.protected, vec!["present"]);
        let suffix = &shortened.variants["present"];
        assert_eq!(fs::read(directory.join(format!("present.{suffix}.jsonl"))).unwrap(), first);
        let repeated = backup_thread_history_at_home(&home, &entries).unwrap();
        assert_eq!(shortened.variants, repeated.variants);
        assert_eq!(fs::read(directory.join("present.latest.jsonl")).unwrap(), longer);
        fs::remove_file(home.join("sessions/present.jsonl")).unwrap();
        for expected in [1, 0] {
            let result = backup_thread_history_at_home(&home, &entries).unwrap();
            assert_eq!(result.newly_unreadable, expected);
        }
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn removes_only_managed_node_bridge_paths() {
        let root = std::path::Path::new("/local/runtime-bridges");
        for (dir, name, owned) in [
            ("0123456789abcdef", "codex-history-bridge", true),
            ("0123456789abcdef", "codex-history-bridge.exe", true),
            ("custom", "codex-history-bridge", false),
            ("0123456789abcdef", "codex", false),
        ] {
            let text = format!("[mcp_servers.node_repl.env]\nCODEX_CLI_PATH = '/local/runtime-bridges/{dir}/{name}'\nOTHER = 'keep'\n");
            let mut doc = text.parse::<toml_edit::DocumentMut>().unwrap();
            assert_eq!(super::remove_legacy_bridge_override(&mut doc, root), owned);
            assert!(!super::remove_legacy_bridge_override(&mut doc, root));
            assert_eq!(doc.to_string().contains("CODEX_CLI_PATH"), !owned);
            assert!(doc.to_string().contains("OTHER = 'keep'"));
        }
    }

    #[test]
    fn history_paths_reject_credentials_and_traversal() {
        use super::{history_source_path, validate_history_id};
        use std::fs;
        let home = std::env::temp_dir().join(format!(
            "floater-history-test-{}-{}",
            std::process::id(),
            super::now_unix_millis()
        ));
        fs::create_dir_all(home.join("sessions")).unwrap();
        fs::create_dir_all(home.join("archived_sessions")).unwrap();
        fs::write(home.join("sessions/test.jsonl"), "{}\n").unwrap();
        fs::write(home.join("archived_sessions/test.jsonl"), "{}\n").unwrap();
        fs::write(home.join("auth.json"), "{}").unwrap();
        fs::write(home.join("outside.jsonl"), "{}\n").unwrap();
        assert!(history_source_path(&home, &home.join("sessions/test.jsonl")).is_ok());
        assert!(history_source_path(&home, &home.join("archived_sessions/test.jsonl")).is_ok());
        assert!(history_source_path(&home, &home.join("auth.json")).is_err());
        assert!(history_source_path(&home, &home.join("sessions/../outside.jsonl")).is_err());
        assert!(validate_history_id("../auth").is_err());
        assert!(validate_history_id("task-123").is_ok());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(
                home.join("outside.jsonl"),
                home.join("sessions/link.jsonl"),
            )
            .unwrap();
            assert!(history_source_path(&home, &home.join("sessions/link.jsonl")).is_err());
        }
        fs::remove_dir_all(home).unwrap();
    }

    #[cfg(target_os = "macos")]
    use super::macos_app_bundle_from_executable;
    use super::{
        active_account_is_api, config_selects_api_connection,
        configure_file_auth_credentials_store, parse_reset_credits,
        remove_inactive_account, reset_credits_auth, set_account_invalid_state,
        StoredCodexAccount, StoredCodexRegistry,
    };
    use std::path::Path;
    #[cfg(target_os = "macos")]
    use std::path::PathBuf;

    #[test]
    fn adds_file_auth_store_without_removing_existing_config() {
        let existing = "# keep this comment\nmodel = \"gpt-5\"\n";
        let (updated, changed) =
            configure_file_auth_credentials_store(existing).expect("config should update");

        assert!(changed);
        assert!(updated.contains("# keep this comment"));
        assert!(updated.contains("model = \"gpt-5\""));
        assert!(updated.contains("cli_auth_credentials_store = \"file\""));
    }

    #[test]
    fn leaves_file_auth_store_unchanged() {
        let existing = "cli_auth_credentials_store = \"file\"\nmodel = \"gpt-5\"\n";
        let (updated, changed) =
            configure_file_auth_credentials_store(existing).expect("config should parse");

        assert!(!changed);
        assert_eq!(updated, existing);
    }

    #[test]
    fn replaces_non_file_auth_store() {
        let existing = "cli_auth_credentials_store = \"keyring\"\n";
        let (updated, changed) =
            configure_file_auth_credentials_store(existing).expect("config should update");

        assert!(changed);
        assert_eq!(updated, "cli_auth_credentials_store = \"file\"\n");
    }

    #[test]
    fn only_official_sessions_can_switch() {
        assert!(super::require_chatgpt_auth(&serde_json::json!({"OPENAI_API_KEY":null,"tokens":{"access_token":"fixture"}})).is_ok());
        assert!(super::require_chatgpt_auth(&serde_json::json!({"OPENAI_API_KEY":"fixture"})).is_err());
        assert!(super::require_chatgpt_auth(&serde_json::json!({})).is_err());
    }
    #[test]
    fn restores_old_provider_definitions_without_changing_current_model_or_copying_keys() {
        let registry = StoredCodexRegistry {
            accounts: vec![StoredCodexAccount {
                account_key: "api-profile::fixture".into(),
                connection_kind: Some("api".into()),
                provider_id: Some("status_floater_api_fixture".into()),
                base_url: Some("https://example.com/v1".into()),
                ..StoredCodexAccount::default()
            }],
            ..StoredCodexRegistry::default()
        };
        let original = "model = \"gpt-5\"\n[model_providers.other]\nname = \"Existing\"\n";
        let updated = super::retain_saved_provider_definitions(original, &registry).unwrap();
        let document = updated.parse::<toml_edit::DocumentMut>().unwrap();
        assert_eq!(document["model"].as_str(), Some("gpt-5"));
        assert!(!document.contains_key("model_provider"));
        assert_eq!(
            document["model_providers"]["other"]["name"].as_str(),
            Some("Existing")
        );
        assert_eq!(
            document["model_providers"]["status_floater_api_fixture"]["wire_api"].as_str(),
            Some("responses")
        );
        assert!(!updated.contains("experimental_bearer_token"));
        assert_eq!(
            super::retain_saved_provider_definitions(&updated, &registry).unwrap(),
            updated
        );
    }

    #[test]
    fn parses_reset_credit_count_and_unique_expirations() {
        let value = serde_json::json!({
            "available_count": 2,
            "credits": [
                { "expires_at": "2026-08-20T00:00:00Z" },
                { "expirationTime": 1787270400 },
                { "expires_at": "2026-08-20T00:00:00Z" }
            ]
        });
        let snapshot = parse_reset_credits(&value);

        assert_eq!(snapshot.available_count, Some(2));
        assert_eq!(
            snapshot.expires_at,
            vec!["1787270400".to_string(), "2026-08-20T00:00:00Z".to_string()]
        );
    }

    #[test]
    fn reads_reset_credit_auth_without_persisting_it() {
        let auth = serde_json::json!({
            "tokens": {
                "access_token": "header.payload.signature",
                "account_id": "account-123"
            }
        });
        let parsed = reset_credits_auth(&auth).expect("auth should parse");

        assert_eq!(parsed.access_token, "header.payload.signature");
        assert_eq!(parsed.account_id.as_deref(), Some("account-123"));
    }

    #[test]
    fn removes_only_inactive_saved_accounts() {
        let mut registry = StoredCodexRegistry {
            active_account_key: Some("active".to_string()),
            accounts: vec![
                StoredCodexAccount {
                    account_key: "active".to_string(),
                    ..StoredCodexAccount::default()
                },
                StoredCodexAccount {
                    account_key: "inactive".to_string(),
                    ..StoredCodexAccount::default()
                },
            ],
            ..StoredCodexRegistry::default()
        };

        assert!(remove_inactive_account(&mut registry, "active").is_err());
        remove_inactive_account(&mut registry, "inactive")
            .expect("inactive account should be removed");
        assert_eq!(registry.accounts.len(), 1);
        assert_eq!(registry.accounts[0].account_key, "active");
        assert_eq!(registry.schema_version, Some(4));
    }

    #[test]
    fn marks_and_clears_invalid_account_state() {
        let mut registry = StoredCodexRegistry {
            accounts: vec![StoredCodexAccount {
                account_key: "target".to_string(),
                ..StoredCodexAccount::default()
            }],
            ..StoredCodexRegistry::default()
        };

        set_account_invalid_state(&mut registry, "target", Some("  token expired  "))
            .expect("account should be marked invalid");
        assert!(registry.accounts[0].invalid_at.is_some());
        assert_eq!(
            registry.accounts[0].invalid_reason.as_deref(),
            Some("token expired")
        );

        set_account_invalid_state(&mut registry, "target", None)
            .expect("invalid state should clear");
        assert_eq!(registry.accounts[0].invalid_at, None);
        assert_eq!(registry.accounts[0].invalid_reason, None);
    }

    #[test]
    fn runtime_config_wins_when_registry_and_provider_route_disagree() {
        let registry = StoredCodexRegistry {
            active_account_key: Some("chatgpt".to_string()),
            accounts: vec![
                StoredCodexAccount {
                    account_key: "chatgpt".to_string(),
                    connection_kind: Some("chatgpt".to_string()),
                    ..StoredCodexAccount::default()
                },
                StoredCodexAccount {
                    account_key: "api".to_string(),
                    connection_kind: Some("api".to_string()),
                    provider_id: Some("status_floater_api_fixture".to_string()),
                    ..StoredCodexAccount::default()
                },
            ],
            ..StoredCodexRegistry::default()
        };

        assert!(!active_account_is_api(&registry));
        assert_eq!(
            config_selects_api_connection(
                Some(b"model = \"deepseek\"\nmodel_provider = \"status_floater_api_fixture\"\n"),
                &registry,
            ),
            Some(true),
        );
        assert_eq!(
            config_selects_api_connection(Some(b"model = \"gpt-6.1-sol\"\n"), &registry),
            Some(false),
        );
        assert_eq!(
            config_selects_api_connection(Some(b"not valid toml ="), &registry),
            None,
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn resolves_macos_app_bundle_from_executable() {
        let executable = Path::new("/Applications/ChatGPT.app/Contents/MacOS/ChatGPT");
        assert_eq!(
            macos_app_bundle_from_executable(executable),
            Some(PathBuf::from("/Applications/ChatGPT.app"))
        );
    }
}
