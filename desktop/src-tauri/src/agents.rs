//! Подключение агентов к базе: прописывает MCP-сервер в настройках Claude Code и Codex.
//!
//! Меняется только запись `second-brain`; остальное содержимое файлов сохраняется как есть.
//! Перед первой правкой рядом кладётся копия файла с окончанием `.second-brain-backup`.

use serde_json::{json, Value};
use std::fs;
use std::io;
use std::path::Path;

pub const MCP_URL: &str = "https://zfrtaexjofgxkzhqgrmz.supabase.co/functions/v1/mcp";
const SERVER: &str = "second-brain";

#[derive(Debug, PartialEq, Clone, Copy)]
pub enum Outcome {
    Connected,
    /// Программа на этом компьютере не установлена: настраивать нечего.
    NotInstalled,
    Failed,
}

fn backup_once(path: &Path) {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(".second-brain-backup");
    let backup = path.with_file_name(name);
    if path.exists() && !backup.exists() {
        let _ = fs::copy(path, backup);
    }
}

fn write_atomic(path: &Path, text: &str) -> io::Result<()> {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(".second-brain-tmp");
    let tmp = path.with_file_name(name);
    fs::write(&tmp, text)?;
    fs::rename(tmp, path)
}

/// Новый текст `~/.claude.json` с записью о сервере. `None`, если файл не разобрать:
/// чужой повреждённый файл лучше не трогать, чем перезаписать.
pub fn claude_config(existing: Option<&str>, token: &str) -> Option<String> {
    let mut root: Value = match existing {
        Some(text) if !text.trim().is_empty() => serde_json::from_str(text).ok()?,
        _ => json!({}),
    };
    let object = root.as_object_mut()?;
    let servers = object.entry("mcpServers").or_insert_with(|| json!({}));
    servers.as_object_mut()?.insert(
        SERVER.into(),
        json!({ "type": "http", "url": MCP_URL, "headers": { "Authorization": format!("Bearer {token}") } }),
    );
    serde_json::to_string_pretty(&root).ok()
}

/// Новый текст `~/.codex/config.toml` с записью о сервере; комментарии и порядок сохраняются.
pub fn codex_config(existing: &str, token: &str) -> Option<String> {
    let mut document = existing.parse::<toml_edit::DocumentMut>().ok()?;
    let servers = document.entry("mcp_servers").or_insert(toml_edit::Item::Table(toml_edit::Table::new()));
    let servers = servers.as_table_mut()?;
    servers.set_implicit(true);
    let mut server = toml_edit::Table::new();
    server["url"] = toml_edit::value(MCP_URL);
    let mut headers = toml_edit::InlineTable::new();
    headers.insert("Authorization", format!("Bearer {token}").into());
    server["http_headers"] = toml_edit::value(headers);
    servers.insert(SERVER, toml_edit::Item::Table(server));
    Some(document.to_string())
}

pub fn connect_claude(home: &Path, token: &str) -> Outcome {
    let file = home.join(".claude.json");
    // Claude Code создаёт и файл, и папку; если нет ни того ни другого, он не установлен.
    if !file.exists() && !home.join(".claude").exists() {
        return Outcome::NotInstalled;
    }
    let existing = fs::read_to_string(&file).ok();
    let Some(updated) = claude_config(existing.as_deref(), token) else { return Outcome::Failed };
    backup_once(&file);
    if write_atomic(&file, &updated).is_ok() { Outcome::Connected } else { Outcome::Failed }
}

pub fn connect_codex(home: &Path, token: &str) -> Outcome {
    let dir = home.join(".codex");
    if !dir.exists() {
        return Outcome::NotInstalled;
    }
    let file = dir.join("config.toml");
    let existing = fs::read_to_string(&file).unwrap_or_default();
    let Some(updated) = codex_config(&existing, token) else { return Outcome::Failed };
    backup_once(&file);
    if write_atomic(&file, &updated).is_ok() { Outcome::Connected } else { Outcome::Failed }
}

/// Убирает запись о сервере из обоих файлов при выходе из приложения.
pub fn disconnect(home: &Path) {
    let claude = home.join(".claude.json");
    if let Some(mut root) = fs::read_to_string(&claude).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok()) {
        let removed = root.get_mut("mcpServers").and_then(Value::as_object_mut).and_then(|servers| servers.remove(SERVER));
        if removed.is_some() {
            if let Ok(text) = serde_json::to_string_pretty(&root) {
                let _ = write_atomic(&claude, &text);
            }
        }
    }
    let codex = home.join(".codex").join("config.toml");
    if let Some(mut document) = fs::read_to_string(&codex).ok().and_then(|text| text.parse::<toml_edit::DocumentMut>().ok()) {
        let removed = document.get_mut("mcp_servers").and_then(|item| item.as_table_mut()).and_then(|servers| servers.remove(SERVER));
        if removed.is_some() {
            let _ = write_atomic(&codex, &document.to_string());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "sbr_test";

    #[test]
    fn claude_config_adds_the_server_and_keeps_everything_else() {
        let existing = r#"{"numStartups": 7, "mcpServers": {"other": {"type": "stdio", "command": "x"}}, "theme": "dark"}"#;
        let updated: Value = serde_json::from_str(&claude_config(Some(existing), TOKEN).unwrap()).unwrap();
        assert_eq!(updated["numStartups"], 7);
        assert_eq!(updated["theme"], "dark");
        assert_eq!(updated["mcpServers"]["other"]["command"], "x");
        assert_eq!(updated["mcpServers"]["second-brain"]["type"], "http");
        assert_eq!(updated["mcpServers"]["second-brain"]["url"], MCP_URL);
        assert_eq!(updated["mcpServers"]["second-brain"]["headers"]["Authorization"], "Bearer sbr_test");
        // Порядок чужих ключей не меняется.
        let keys: Vec<&String> = updated.as_object().unwrap().keys().collect();
        assert_eq!(keys, ["numStartups", "mcpServers", "theme"]);
    }

    #[test]
    fn claude_config_replaces_an_old_token_and_starts_from_nothing() {
        let first = claude_config(None, "sbr_old").unwrap();
        let second: Value = serde_json::from_str(&claude_config(Some(&first), "sbr_new").unwrap()).unwrap();
        assert_eq!(second["mcpServers"]["second-brain"]["headers"]["Authorization"], "Bearer sbr_new");
        assert_eq!(second["mcpServers"].as_object().unwrap().len(), 1);
    }

    #[test]
    fn a_broken_claude_file_is_left_alone() {
        assert_eq!(claude_config(Some("{ не json"), TOKEN), None);
        assert_eq!(claude_config(Some("[1, 2]"), TOKEN), None);
    }

    #[test]
    fn codex_config_adds_the_server_and_keeps_comments_and_other_servers() {
        let existing = "# мои настройки\nmodel = \"gpt\"\n\n[mcp_servers.node_repl]\ncommand = \"node\"\n\n[mcp_servers.node_repl.env]\nA = \"1\"\n";
        let updated = codex_config(existing, TOKEN).unwrap();
        assert!(updated.contains("# мои настройки"));
        assert!(updated.contains("[mcp_servers.node_repl]"));
        let parsed = updated.parse::<toml_edit::DocumentMut>().unwrap();
        assert_eq!(parsed["model"].as_str(), Some("gpt"));
        assert_eq!(parsed["mcp_servers"]["node_repl"]["env"]["A"].as_str(), Some("1"));
        assert_eq!(parsed["mcp_servers"]["second-brain"]["url"].as_str(), Some(MCP_URL));
        assert_eq!(parsed["mcp_servers"]["second-brain"]["http_headers"]["Authorization"].as_str(), Some("Bearer sbr_test"));
    }

    #[test]
    fn codex_config_works_on_an_empty_file_and_replaces_an_old_token() {
        let first = codex_config("", "sbr_old").unwrap();
        let second = codex_config(&first, "sbr_new").unwrap();
        assert!(second.contains("Bearer sbr_new") && !second.contains("sbr_old"));
        assert_eq!(second.matches("[mcp_servers.second-brain]").count(), 1);
    }

    #[test]
    fn connecting_writes_files_keeps_a_backup_and_disconnecting_removes_only_our_entry() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(connect_claude(home.path(), TOKEN), Outcome::NotInstalled);
        assert_eq!(connect_codex(home.path(), TOKEN), Outcome::NotInstalled);

        fs::write(home.path().join(".claude.json"), r#"{"mcpServers":{"other":{"command":"x"}}}"#).unwrap();
        fs::create_dir_all(home.path().join(".codex")).unwrap();
        fs::write(home.path().join(".codex").join("config.toml"), "model = \"gpt\"\n").unwrap();
        assert_eq!(connect_claude(home.path(), TOKEN), Outcome::Connected);
        assert_eq!(connect_codex(home.path(), TOKEN), Outcome::Connected);
        assert!(home.path().join(".claude.json.second-brain-backup").exists());
        assert!(fs::read_to_string(home.path().join(".codex").join("config.toml")).unwrap().contains("second-brain"));

        disconnect(home.path());
        let claude: Value = serde_json::from_str(&fs::read_to_string(home.path().join(".claude.json")).unwrap()).unwrap();
        assert!(claude["mcpServers"].get("second-brain").is_none());
        assert_eq!(claude["mcpServers"]["other"]["command"], "x");
        let codex = fs::read_to_string(home.path().join(".codex").join("config.toml")).unwrap();
        assert!(!codex.contains("second-brain") && codex.contains("model = \"gpt\""));
    }
}
