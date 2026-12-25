use super::*;
use serde_json::{json, Value};
use std::io::{BufRead, Write};

const NAME: &str = "codex_status_floater";
const FLAG: &str = "--floater-mcp";
const TOOLS: [(&str, &str); 6] = [
    ("list_accounts", "列出浮窗账号和本地 ID，不含邮箱或密钥"),
    ("get_current_account", "查询浮窗当前连接"),
    (
        "get_quotas",
        "查询浮窗最近读取的各账号剩余额度百分比及重置时间 Unix 秒，空值表示未知",
    ),
    ("recommend_account", "按五小时剩余额度推荐可用备选账号"),
    (
        "switch_account",
        "仅在用户明确要求切换且目标唯一时，用 list_accounts 返回的 id 和 confirmed=true 提交。歧义时先在聊天中询问。可能重启 Codex，不要自动重试。",
    ),
    (
        "switch_previous",
        "仅在用户明确要求切回上一个账号时传 confirmed=true。可能重启 Codex，不要自动重试。",
    ),
];

fn read_config(path: &Path) -> Result<DocumentMut, String> {
    let text = match fs::read_to_string(path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(_) => return Err("无法读取 Codex 配置".into()),
    };
    text.parse().map_err(|_| "配置格式错误，未修改".into())
}

pub(super) fn migrate_command(doc: &mut DocumentMut, exe: &str) {
    let legacy = exe.replace("/Juice.app/Contents/MacOS/", "/Codex Status Floater.app/Contents/MacOS/")
        .replace(r"\Juice\codex-status-floater.exe", r"\Codex Status Floater\codex-status-floater.exe");
    if legacy != exe {
        if let Some(entry) = doc.get_mut("mcp_servers").and_then(|t| t.get_mut(NAME)) {
            if entry.get("command").and_then(|v| v.as_str()) == Some(legacy.as_str())
                && entry.get("args").and_then(|v| v.as_array())
                    .is_some_and(|a| a.len() == 1 && a.get(0).and_then(|v| v.as_str()) == Some(FLAG))
            {
                entry["command"] = toml_edit::value(exe);
            }
        }
    }
}

fn edit(doc: &mut DocumentMut, enable: Option<bool>, exe: &str) -> Result<bool, String> {
    migrate_command(doc, exe);
    let existing = doc.get("mcp_servers").and_then(|t| t.get(NAME));
    if let Some(entry) = existing {
        if entry.get("command").and_then(|v| v.as_str()) != Some(exe)
            || !entry
                .get("args")
                .and_then(|v| v.as_array())
                .is_some_and(|a| a.len() == 1 && a.get(0).and_then(|v| v.as_str()) == Some(FLAG))
        {
            return Err("已有同名 MCP 配置，未覆盖".into());
        }
    }
    let Some(on) = enable else {
        return Ok(existing.is_some()
            && existing
                .and_then(|v| v.get("enabled"))
                .and_then(|v| v.as_bool())
                != Some(false));
    };
    if existing.is_none() && !on {
        return Ok(false);
    }
    let servers = doc
        .entry("mcp_servers")
        .or_insert(toml_edit::Item::Table(toml_edit::Table::new()))
        .as_table_mut()
        .ok_or("请检查 mcp_servers 配置")?;
    if on {
        if !servers.contains_key(NAME) {
            let mut entry = toml_edit::Table::new();
            entry["command"] = toml_edit::value(exe);
            let mut args = toml_edit::Array::new();
            args.push(FLAG);
            entry["args"] = toml_edit::value(args);
            servers.insert(NAME, toml_edit::Item::Table(entry));
        }
        servers[NAME]["enabled"] = toml_edit::value(true);
    } else {
        servers[NAME]["enabled"] = toml_edit::value(false);
    }
    Ok(on)
}

#[tauri::command]
pub fn mcp_startup() -> Result<bool, String> {
    configure(None, !cfg!(debug_assertions))
}

#[tauri::command]
pub fn mcp_config(enable: Option<bool>) -> Result<bool, String> {
    configure(enable, false)
}

fn configure(enable: Option<bool>, startup: bool) -> Result<bool, String> {
    let exe = std::env::current_exe().map_err(|_| "无法定位浮窗")?;
    let exe = exe.to_str().ok_or("应用路径无效")?;
    let path = codex_config_path()?;
    if startup {
        legacy::migrate(&codex_home()?, exe, &read_registry()?)?;
    }
    let mut doc = read_config(&path)?;
    let enable = if startup && doc.get("mcp_servers").and_then(|t| t.get(NAME)).is_none() {
        Some(true)
    } else {
        enable
    };
    let before = doc.to_string();
    let enabled = edit(&mut doc, enable, exe)?;
    if enable.is_some() || doc.to_string() != before {
        let snapshot = chatgpt_config_snapshot_path()?;
        let old = match fs::read(&snapshot) {
            Ok(data) => Some(data),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => return Err("无法读取配置快照，未修改".into()),
        };
        if old.is_some() {
            let mut base = read_config(&snapshot)?;
            edit(&mut base, enable, exe)?;
            write_private_file(&snapshot, base.to_string().as_bytes())?;
        }
        if let Err(e) = write_private_file(&path, doc.to_string().as_bytes()) {
            if let Some(bytes) = old {
                write_private_file(&snapshot, &bytes)?;
            }
            return Err(e);
        }
        let _ = fs::remove_file(floater_state_dir()?.join("mcp-request.json"));
        let _ = fs::remove_file(floater_state_dir()?.join("mcp-view.json"));
    }
    Ok(enabled)
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}
fn fresh(data: &Value) -> bool {
    data["at"]
        .as_i64()
        .is_some_and(|t| (0..=8).contains(&(now_unix_seconds() - t)))
}

#[tauri::command]
pub fn mcp_exchange(mut snapshot: Value) -> Result<Option<String>, String> {
    if !mcp_config(None)? {
        return Err("MCP 已关闭".into());
    }
    let dir = floater_state_dir()?;
    if !snapshot.is_object() {
        return Err("无效状态".into());
    }
    snapshot["at"] = json!(now_unix_seconds());
    write_json_file(&dir.join("mcp-view.json"), &snapshot)?;
    let path = dir.join("mcp-request.json");
    if let Some(req) = read_json(&path) {
        if fs::remove_file(path).is_ok()
            && fresh(&req)
            && req["from"] == snapshot["current"]
            && req["confirmed"] == true
            && snapshot["busy"] == false
        {
            if let Some(id) = req["id"].as_str() {
                return Ok(Some(id.to_string()));
            }
        }
    }
    Ok(None)
}

fn call(name: &str, args: &Value) -> Result<Value, String> {
    if !mcp_config(None)? {
        return Err("MCP 未启用".into());
    }
    let dir = floater_state_dir()?;
    let view = read_json(&dir.join("mcp-view.json"))
        .filter(fresh)
        .ok_or("请启动浮窗并等待账号加载")?;
    let rows = view["accounts"].as_array().ok_or("账号加载中")?;
    let find = |key: &Value| rows.iter().find(|r| r["id"] == *key);
    match name {
        "list_accounts" | "get_quotas" => Ok(view["accounts"].clone()),
        "get_current_account" => Ok(find(&view["current"]).cloned().unwrap_or(Value::Null)),
        "recommend_account" => Ok(find(&view["recommended"]).cloned().unwrap_or(Value::Null)),
        "switch_account" | "switch_previous" => {
            if args["confirmed"] != true || view["directSwitch"] != true {
                return Err("请在对话中明确确认切换目标，并确保浮窗已更新。".into());
            }
            let key = if name == "switch_previous" {
                &view["previous"]
            } else {
                &args["id"]
            };
            let row = find(key).ok_or("找不到目标账号，请重新查询")?;
            if view["busy"] != false || view["current"] == *key || row["invalid"] != false {
                return Err("浮窗忙、账号失效或已是当前账号".into());
            }
            let path = dir.join("mcp-request.json");
            if read_json(&path).is_some_and(|v| fresh(&v)) {
                return Err("已有请求待处理".into());
            }
            write_json_file(
                &path,
                &json!({"at":now_unix_seconds(),"id":key,"from":view["current"],"confirmed":true}),
            )?;
            Ok(json!(
                "请求已提交，无需操作浮窗。验证通过后按设置重启 Codex。尚未确认切换结果。"
            ))
        }
        _ => Err("未知工具".into()),
    }
}

fn dispatch(req: Value) -> Option<Value> {
    let id = req.get("id")?;
    let params = &req["params"];
    let result = match req["method"].as_str()? {
        "initialize" => {
            json!({"protocolVersion":match params["protocolVersion"].as_str(){Some(v @ ("2025-11-25"|"2025-06-18"|"2025-03-26"|"2024-11-05"))=>v,_=>"2025-06-18"},"capabilities":{"tools":{}},"serverInfo":{"name":NAME,"version":env!("CARGO_PKG_VERSION")}})
        }
        "ping" => json!({}),
        "tools/list" => {
            let tools = TOOLS.iter().map(|(name,desc)| {
                let switch = name.starts_with("switch_");
                let mut schema = json!({"type":"object","properties":{},"additionalProperties":false});
                if switch {
                    schema["properties"]["confirmed"]=json!({"type":"boolean","enum":[true],"description":"用户已在对话中明确要求此次切换"});
                    schema["required"]=json!(["confirmed"]);
                    if *name=="switch_account" {
                        schema["properties"]["id"]=json!({"type":"string"});
                        schema["required"]=json!(["confirmed","id"]);
                    }
                }
                json!({"name":name,"description":desc,"inputSchema":schema,"annotations":{"readOnlyHint":!switch,"destructiveHint":switch}})
            }).collect::<Vec<_>>();
            json!({"tools":tools})
        }
        "tools/call" => {
            let answer = call(
                params["name"].as_str().unwrap_or_default(),
                &params["arguments"],
            );
            json!({"isError":answer.is_err(),"content":[{"type":"text","text":match answer{Ok(v)=>v.to_string(),Err(e)=>e}}]})
        }
        _ => {
            return Some(
                json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not found"}}),
            )
        }
    };
    Some(json!({"jsonrpc":"2.0","id":id,"result":result}))
}

pub fn serve() {
    let mut out = std::io::stdout().lock();
    for line in std::io::stdin().lock().lines().map_while(Result::ok) {
        let response = match serde_json::from_str(&line) {
            Ok(req) => dispatch(req),
            Err(_) => Some(
                json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}),
            ),
        };
        if let Some(value) = response {
            if writeln!(out, "{value}").and_then(|_| out.flush()).is_err() {
                break;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn migrate_without_enabling() {
        let mut doc = DocumentMut::new();
        let exe = "/Applications/Juice.app/Contents/MacOS/codex-status-floater";
        let old = exe.replace("Juice", "Codex Status Floater");
        edit(&mut doc, Some(true), &old).unwrap();
        edit(&mut doc, Some(false), &old).unwrap();
        assert!(!edit(&mut doc, None, exe).unwrap());
        assert_eq!(doc["mcp_servers"][NAME]["command"].as_str(), Some(exe));
    }
    #[test]
    fn config_roundtrip() {
        let mut doc: DocumentMut = "[mcp_servers.other]\ncommand='other'".parse().unwrap();
        edit(&mut doc, Some(true), "test").unwrap();
        assert!(edit(&mut doc, None, "test").unwrap());
        assert!(edit(&mut doc, Some(false), "different").is_err());
        edit(&mut doc, Some(false), "test").unwrap();
        assert!(!edit(&mut doc, None, "test").unwrap());
        assert_eq!(doc["mcp_servers"][NAME]["enabled"].as_bool(), Some(false));
        assert_eq!(
            doc["mcp_servers"]["other"]["command"].as_str(),
            Some("other")
        );
    }
    #[test]
    fn tools() {
        assert_eq!(
            dispatch(json!({"id":1,"method":"tools/list"})).unwrap()["result"]["tools"]
                .as_array()
                .unwrap()
                .len(),
            6
        );
        assert!(dispatch(json!({"method":"notifications/initialized"})).is_none());
    }
}
