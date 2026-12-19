use super::{
    account_auth_path, active_auth_path, is_api_connection, limited_json, now_unix_seconds,
    read_auth_file, read_registry, reset_credits_auth, reset_credits_headers, StoredCodexAccount,
};
use serde::Serialize;
use serde_json::Value;
use std::time::Duration;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QuotaWindow {
    used_percent: f64,
    window_duration_mins: Option<u64>,
    resets_at: Option<i64>,
}

fn parse_windows(body: &Value, now: i64) -> Result<Vec<QuotaWindow>, String> {
    let limits = &body["rate_limit"];
    let windows: Vec<_> = ["primary_window", "secondary_window"]
        .iter()
        .filter_map(|key| {
            let item = &limits[*key];
            let used_percent = item["used_percent"].as_f64()?;
            if !(0.0..=100.0).contains(&used_percent) {
                return None;
            }
            let resets_at = item["reset_at"]
                .as_i64()
                .filter(|v| *v > 0)
                .or_else(|| {
                    now.checked_add(item["reset_after_seconds"].as_i64().filter(|v| *v >= 0)?)
                })
                .filter(|v| *v < 253_402_300_800);
            Some(QuotaWindow {
                used_percent,
                window_duration_mins: item["limit_window_seconds"]
                    .as_u64()
                    .filter(|v| *v > 0 && *v % 60 == 0)
                    .map(|v| v / 60),
                resets_at,
            })
        })
        .collect();
    if windows.is_empty() {
        return Err("暂未提供额度数据".into());
    }
    Ok(windows)
}

fn quota_headers(
    account: &StoredCodexAccount,
    snapshot: &Value,
) -> Result<reqwest::header::HeaderMap, String> {
    let auth = reset_credits_auth(snapshot).map_err(|_| "请重新登录此账号")?;
    if is_api_connection(account)
        || auth.account_id.as_deref().is_none_or(str::is_empty)
        || auth.account_id != account.chatgpt_account_id
    {
        return Err("账号快照不匹配，请重新登录".into());
    }
    reset_credits_headers(&auth)
}

// Only use the saved access token. Never rotate a refresh token or swap the active auth file.
#[tauri::command]
pub(crate) async fn read_saved_account_quota(
    account_key: String,
    direct: bool,
) -> Result<Vec<QuotaWindow>, String> {
    let registry = read_registry().map_err(|_| "账号列表读取失败")?;
    let account = registry
        .accounts
        .iter()
        .find(|a| a.account_key == account_key && !is_api_connection(a))
        .ok_or("此连接不支持订阅额度")?;
    let path = if registry.active_account_key.as_ref() == Some(&account_key) {
        active_auth_path()
    } else {
        account_auth_path(&account_key)
    }
    .map_err(|_| "账号快照不可用")?;
    let snapshot = read_auth_file(&path).map_err(|_| "账号快照不可用，请重新登录")?;
    let headers = quota_headers(account, &snapshot)?;
    let mut builder = reqwest::Client::builder();
    if direct {
        builder = builder.no_proxy();
    }
    let response = builder
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(12))
        .user_agent("CodexStatusFloater/0.1")
        .build()
        .map_err(|_| "额度查询初始化失败")?
        .get("https://chatgpt.com/backend-api/wham/usage")
        .headers(headers)
        .send()
        .await
        .map_err(|_| "额度服务连接失败")?;
    match response.status().as_u16() {
        200..=299 => {
            let body = limited_json(response)
                .await
                .map_err(|_| "额度数据读取失败")?;
            parse_windows(&body, now_unix_seconds())
        }
        401 => Err("quota_auth_expired".into()),
        403 => Err("暂无额度查询权限".into()),
        429 => Err("请求频繁，稍后重试".into()),
        _ => Err("额度服务暂不可用".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn maps_actual_windows_and_both_reset_formats() {
        let data = json!({"rate_limit":{
            "primary_window":{"used_percent":0,"limit_window_seconds":18000,"reset_at":500},
            "secondary_window":{"used_percent":100,"limit_window_seconds":604800,"reset_after_seconds":120}
        }});
        let result = parse_windows(&data, 400).unwrap();
        assert_eq!(result.len(), 2);
        assert_eq!(result[0].window_duration_mins, Some(300));
        assert_eq!(result[0].resets_at, Some(500));
        assert_eq!(result[1].window_duration_mins, Some(10080));
        assert_eq!(result[1].resets_at, Some(520));
    }

    #[test]
    fn never_invents_a_missing_window_or_reset() {
        let data = json!({"rate_limit":{"secondary_window":{"used_percent":25.5,"limit_window_seconds":604800}}});
        let result = parse_windows(&data, 400).unwrap();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].window_duration_mins, Some(10080));
        assert_eq!(result[0].resets_at, None);
        assert!(parse_windows(
            &json!({"rate_limit":{"primary_window":{"used_percent":-1}}}),
            400
        )
        .is_err());
    }

    #[test]
    fn checks_snapshot_identity_before_sending() {
        let mut account = StoredCodexAccount {
            chatgpt_account_id: Some("one".into()),
            ..Default::default()
        };
        let snapshot = json!({"tokens":{"account_id":"one","access_token":"fixture"}});
        assert!(quota_headers(&account, &snapshot).is_ok());
        account.connection_kind = Some("api".into());
        assert!(quota_headers(&account, &snapshot).is_err());
        account.connection_kind = None;
        account.chatgpt_account_id = Some("two".into());
        assert!(quota_headers(&account, &snapshot).is_err());
    }
}
