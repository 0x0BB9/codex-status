use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use toml_edit::{value, DocumentMut};

pub(super) fn apply(config: &[u8], path: &Path) -> Option<Vec<u8>> {
    // Read a bounded tail only. Never replay or mutate chat content.
    let mut file = std::fs::File::open(path).ok()?;
    let end = file.metadata().ok()?.len();
    let start = end.saturating_sub(8 * 1024 * 1024);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = Vec::new();
    file.take(end - start).read_to_end(&mut bytes).ok()?;
    if start > 0 {
        let first = bytes.iter().position(|b| *b == b'\n')?;
        return merge(config, &bytes[first + 1..]);
    }
    merge(config, &bytes)
}

fn merge(config: &[u8], bytes: &[u8]) -> Option<Vec<u8>> {
    let mut doc = std::str::from_utf8(config)
        .ok()?
        .parse::<DocumentMut>()
        .ok()?;
    if doc.contains_key("profile")
        || doc
            .get("model_provider")
            .is_some_and(|p| p.as_str() != Some("openai"))
    {
        return None;
    }
    for line in bytes.rsplit(|b| *b == b'\n') {
        if !line.windows(14).any(|s| s == br#""turn_context""#) {
            continue;
        }
        let event: serde_json::Value = serde_json::from_slice(line).ok()?;
        if event["type"] != "turn_context" {
            continue;
        }
        let turn = &event["payload"];
        let model = turn["model"].as_str()?;
        let effort = turn["effort"].as_str()?;
        if !model.starts_with("gpt-")
            || model.len() > 100
            || !model
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b))
            || !matches!(
                effort,
                "none" | "minimal" | "low" | "medium" | "high" | "xhigh"
            )
        {
            return None;
        }
        doc["model"] = value(model);
        doc["model_reasoning_effort"] = value(effort);
        return Some(doc.to_string().into_bytes());
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    const TURN: &[u8] = br#"{"type":"turn_context","payload":{"model":"gpt-test","effort":"high"}}
{"type":"turn_context","payload":{"model":"gpt-new","effort":"low"}}
{"type":"event_msg","payload":{}}"#;

    #[test]
    fn latest_turn_overrides_only_defaults() {
        let updated = merge(
            b"model='gpt-old'\nmodel_reasoning_effort='xhigh'\n[profiles.work]\nmodel='custom'",
            TURN,
        )
        .unwrap();
        let doc = std::str::from_utf8(&updated)
            .unwrap()
            .parse::<DocumentMut>()
            .unwrap();
        assert_eq!(doc["model"].as_str(), Some("gpt-new"));
        assert_eq!(doc["model_reasoning_effort"].as_str(), Some("low"));
        assert_eq!(doc["profiles"]["work"]["model"].as_str(), Some("custom"));
    }

    #[test]
    fn no_override_for_custom_or_missing_data() {
        assert!(merge(b"model_provider='other'", TURN).is_none());
        assert!(merge(
            b"",
            br#"{"type":"turn_context","payload":{"model":"gpt-test"}}"#
        )
        .is_none());
        assert!(merge(
            b"",
            br#"{"type":"turn_context","payload":{"model":"deepseek","effort":"high"}}"#
        )
        .is_none());
    }
}
