use super::*;

#[cfg(target_os = "windows")]
pub fn windows_legacy(mode: &str) -> Option<i32> {
    use std::os::windows::process::CommandExt;
    Command::new("powershell.exe")
        .creation_flags(0x08000000)
        .env("JUICE_CURRENT_EXE", std::env::current_exe().ok()?)
        .env("JUICE_LEGACY_MODE", mode)
        .args(["-NoProfile", "-NonInteractive", "-Command", include_str!("legacy-windows.ps1")])
        .status().ok()?.code()
}

#[tauri::command]
pub fn legacy_installed() -> bool {
    #[cfg(target_os = "windows")]
    if matches!(windows_legacy("migrate"), Some(10 | 11)) {
        return true;
    }
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    let Some(parent) = exe.parent() else {
        return false;
    };
    if cfg!(target_os = "macos") {
        parent.join("../../../Codex Status Floater.app").is_dir()
    } else {
        parent
            .join("../Codex Status Floater/codex-status-floater.exe")
            .is_file()
    }
}

fn clean(doc: &mut DocumentMut, registry: &StoredCodexRegistry) {
    for account in registry.accounts.iter().filter(|a| is_api_connection(a)) {
        let (Some(id), Some(url), Some(hint)) = (
            account.provider_id.as_deref(),
            account.base_url.as_deref(),
            account.key_hint.as_deref(),
        ) else {
            continue;
        };
        if !id.starts_with(API_PROVIDER_PREFIX)
            || url.is_empty()
            || doc.get("model_provider").and_then(Item::as_str) == Some(id)
            || doc
                .get("profiles")
                .and_then(Item::as_table_like)
                .is_some_and(|profiles| {
                    profiles
                        .iter()
                        .any(|(_, p)| p.get("model_provider").and_then(Item::as_str) == Some(id))
                })
        {
            continue;
        }
        let Some(provider) = doc
            .get_mut("model_providers")
            .and_then(|p| p.get_mut(id))
            .and_then(Item::as_table_like_mut)
        else {
            continue;
        };
        let Some(last) = hint
            .get(hint.len().saturating_sub(4)..)
            .filter(|s| s.len() == 4)
        else {
            continue;
        };
        if provider.get("base_url").and_then(Item::as_str) == Some(url)
            && provider
                .get("experimental_bearer_token")
                .and_then(Item::as_str)
                .is_some_and(|key| key.len() >= 8 && key.ends_with(last))
        {
            provider.remove("experimental_bearer_token");
        }
    }
}

// Check both files independently: the live config may already have been repaired.
pub(super) fn migrate(
    home: &Path,
    exe: &str,
    registry: &StoredCodexRegistry,
) -> Result<(), String> {
    let root = home.join("status-floater");
    let backup = root
        .join("migration-backups")
        .join(now_unix_millis().to_string());
    let mut changes = Vec::new();
    for path in [root.join("chatgpt-config.toml"), home.join("config.toml")] {
        if !path.try_exists().map_err(|_| "无法检查配置文件")? || path.is_symlink() {
            continue;
        }
        let raw = fs::read_to_string(&path).map_err(|_| "无法读取待迁移配置")?;
        let mut doc = raw
            .parse::<DocumentMut>()
            .map_err(|_| "配置格式错误，已停止迁移")?;
        let original = doc.to_string();
        clean(&mut doc, registry);
        let safe = doc.to_string();
        remove_legacy_bridge_override(&mut doc, &root.join("runtime-bridges"));
        mcp::migrate_command(&mut doc, exe);
        let next = doc.to_string();
        if next == original {
            continue;
        }
        next.parse::<DocumentMut>().map_err(|_| "迁移结果无效")?;
        write_private_file(
            &backup.join(path.file_name().ok_or("无效配置路径")?),
            safe.as_bytes(),
        )?;
        changes.push((path, raw, next));
    }
    for (index, (path, raw, next)) in changes.iter().enumerate() {
        let result = if fs::read_to_string(path).ok().as_ref() == Some(raw) {
            write_private_file(path, next.as_bytes())
        } else {
            Err("配置已被其他程序修改，请重试".into())
        };
        if let Err(error) = result {
            for (file, old, updated) in changes[..=index].iter().rev() {
                if fs::read_to_string(file).ok().as_ref() == Some(updated) {
                    write_private_file(file, old.as_bytes())?;
                }
            }
            return Err(error);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleanup_is_scoped_and_repeatable() {
        let registry = StoredCodexRegistry {
            accounts: vec![StoredCodexAccount {
                connection_kind: Some("api".into()),
                provider_id: Some("status_floater_api_old".into()),
                base_url: Some("https://example.org".into()),
                key_hint: Some("1234".into()),
                ..Default::default()
            }],
            ..Default::default()
        };
        let input = "[model_providers.status_floater_api_old]\nbase_url='https://example.org'\nexperimental_bearer_token='fixture1234'\n[model_providers.own]\nexperimental_bearer_token='custom1234'\n";
        for s in [
            format!("model_provider='status_floater_api_old'\n{input}"),
            input.replace("fixture1234", "fixture4321"),
            input.replace("example.org", "example.net"),
        ] {
            let mut doc = s.parse::<DocumentMut>().unwrap();
            clean(&mut doc, &registry);
            assert_eq!(doc.to_string(), s);
        }
        let home = std::env::temp_dir().join(format!("juice-migrate-{}", now_unix_millis()));
        let root = home.join("status-floater");
        fs::create_dir_all(&root).unwrap();
        let snapshot = root.join("chatgpt-config.toml");
        let exe = "/Applications/Juice.app/Contents/MacOS/codex-status-floater";
        fs::write(
            &snapshot,
            format!(
                "[mcp_servers.codex_status_floater]\ncommand='{}'\nargs=['--floater-mcp']\n",
                exe.replace("Juice", "Codex Status Floater")
            ),
        )
        .unwrap();
        fs::write(home.join("config.toml"), input).unwrap();
        for _ in 0..2 {
            migrate(&home, exe, &registry).unwrap();
        }
        assert!(fs::read_to_string(snapshot).unwrap().contains(exe));
        let backups = root.join("migration-backups");
        assert_eq!(fs::read_dir(&backups).unwrap().count(), 1);
        let dir = fs::read_dir(backups)
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        for path in [home.join("config.toml"), dir.join("config.toml")] {
            let data = fs::read_to_string(path).unwrap();
            assert!(!data.contains("fixture1234"));
            assert!(data.contains("custom1234"));
        }
        fs::remove_dir_all(home).unwrap();
    }
}
