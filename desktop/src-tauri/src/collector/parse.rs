//! Разбор файлов сессий Claude Code и Codex и подготовка записи к отправке.
//! Повторяет поведение `collector/second-brain-collector.mjs`.

use super::mask::mask_secrets;
use super::project::project_of;
use regex::Regex;
use serde_json::Value;
use std::fs::File;
use std::io::{self, BufRead, BufReader};
use std::path::Path;
use std::sync::OnceLock;

/// Сервер принимает до 400 000 символов; запас оставлен на шапку записи.
const MAX_CONTENT: usize = 380_000;
const MAX_MESSAGE: usize = 8_000;
const MAX_TOOL_LINE: usize = 300;
const HEAD_KEPT: usize = 80_000;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Source {
    ClaudeCode,
    Codex,
}

impl Source {
    pub fn id(self) -> &'static str {
        match self {
            Source::ClaudeCode => "claude_code",
            Source::Codex => "codex",
        }
    }
    fn label(self) -> &'static str {
        match self {
            Source::ClaudeCode => "Claude Code",
            Source::Codex => "Codex",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Role {
    User,
    Assistant,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Block {
    pub role: Role,
    pub text: String,
}

#[derive(Debug)]
pub struct Session {
    pub source: Source,
    pub id: Option<String>,
    pub cwd: Option<String>,
    pub branch: Option<String>,
    pub title: Option<String>,
    pub first: Option<String>,
    pub last: Option<String>,
    pub blocks: Vec<Block>,
    pub user_turns: usize,
}

impl Session {
    fn new(source: Source) -> Self {
        Session { source, id: None, cwd: None, branch: None, title: None, first: None, last: None, blocks: Vec::new(), user_turns: 0 }
    }

    fn touch(&mut self, timestamp: Option<&str>) {
        let Some(ts) = timestamp.filter(|t| !t.is_empty()) else { return };
        if self.first.as_deref().is_none_or(|first| ts < first) {
            self.first = Some(ts.to_string());
        }
        if self.last.as_deref().is_none_or(|last| ts > last) {
            self.last = Some(ts.to_string());
        }
    }

    fn add(&mut self, role: Role, text: &str) {
        let value = text.trim();
        if value.is_empty() {
            return;
        }
        match self.blocks.last_mut() {
            Some(previous) if previous.role == role => {
                previous.text.push('\n');
                previous.text.push_str(value);
            }
            _ => self.blocks.push(Block { role, text: value.to_string() }),
        }
        if role == Role::User {
            self.user_turns += 1;
        }
    }
}

fn clip(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let head: String = text.chars().take(max).collect();
    format!("{head} …[обрезано]")
}

fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn clean_user_text(text: &str) -> String {
    static REMINDER: OnceLock<Regex> = OnceLock::new();
    static TAG: OnceLock<Regex> = OnceLock::new();
    const CODEX_REQUEST: &str = "## My request for Codex:";
    let reminder = REMINDER.get_or_init(|| Regex::new(r"<system-reminder>[\s\S]*?</system-reminder>").unwrap());
    let mut value = reminder.replace_all(text, "").trim().to_string();
    // Codex из редактора кладёт перед запросом список открытых файлов; сам запрос идёт после этой строки.
    if let Some(position) = value.rfind(CODEX_REQUEST) {
        value = value[position + CODEX_REQUEST.len()..].trim().to_string();
    }
    // Служебные вставки клиента (<environment_context>, <recommended_plugins> и подобные), а не слова человека.
    if TAG.get_or_init(|| Regex::new(r"(?i)^<[a-z][a-z0-9_-]*>").unwrap()).is_match(&value) {
        return String::new();
    }
    value
}

pub fn brief_input(input: &Value) -> String {
    match input {
        Value::Null => String::new(),
        Value::String(text) => one_line(text),
        other => {
            for key in ["command", "file_path", "path", "pattern", "query", "url", "description", "prompt", "skill"] {
                if let Some(text) = other.get(key).and_then(Value::as_str).filter(|t| !t.is_empty()) {
                    return one_line(text);
                }
            }
            one_line(&other.to_string())
        }
    }
}

/// Читает файл построчно. Строки с повреждённой кодировкой не роняют разбор.
fn for_each_line(path: &Path, mut handle: impl FnMut(&str)) -> io::Result<()> {
    let reader = BufReader::new(File::open(path)?);
    for line in reader.split(b'\n') {
        let bytes = line?;
        handle(String::from_utf8_lossy(&bytes).trim_end_matches('\r'));
    }
    Ok(())
}

fn file_stem(path: &Path) -> Option<String> {
    path.file_stem().map(|stem| stem.to_string_lossy().into_owned())
}

pub fn parse_claude(path: &Path) -> io::Result<Session> {
    let mut session = Session::new(Source::ClaudeCode);
    let mut ai_title: Option<String> = None;
    let mut custom_title: Option<String> = None;

    for_each_line(path, |line| {
        // Большая часть файла — служебные записи; разбираем только нужные типы.
        let wanted = ["\"type\":\"user\"", "\"type\":\"assistant\"", "\"type\":\"ai-title\"", "\"type\":\"custom-title\""];
        if !wanted.iter().any(|marker| line.contains(marker)) {
            return;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else { return };
        let text_of = |key: &str| entry.get(key).and_then(Value::as_str).filter(|t| !t.is_empty());
        let kind = entry.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            "ai-title" => ai_title = text_of("aiTitle").map(str::to_string).or(ai_title.take()),
            "custom-title" => custom_title = text_of("customTitle").map(str::to_string).or(custom_title.take()),
            _ => {}
        }
        if kind != "user" && kind != "assistant" {
            return;
        }
        let flag = |key: &str| entry.get(key).and_then(Value::as_bool).unwrap_or(false);
        if flag("isSidechain") || flag("isMeta") || flag("isCompactSummary") {
            return;
        }

        if session.id.is_none() {
            session.id = text_of("sessionId").map(str::to_string);
        }
        if session.cwd.is_none() {
            session.cwd = text_of("cwd").map(str::to_string);
        }
        if let Some(branch) = text_of("gitBranch") {
            session.branch = Some(branch.to_string());
        }
        session.touch(text_of("timestamp"));

        let content = entry.get("message").and_then(|m| m.get("content"));
        let single;
        let parts: &[Value] = match content {
            Some(Value::String(text)) => {
                single = [serde_json::json!({ "type": "text", "text": text })];
                &single
            }
            Some(Value::Array(items)) => items,
            _ => &[],
        };
        for part in parts {
            match part.get("type").and_then(Value::as_str) {
                Some("text") => {
                    let Some(text) = part.get("text").and_then(Value::as_str) else { continue };
                    if kind == "user" {
                        session.add(Role::User, &clip(&clean_user_text(text), MAX_MESSAGE));
                    } else {
                        session.add(Role::Assistant, &clip(text, MAX_MESSAGE));
                    }
                }
                Some("tool_use") => {
                    let name = part.get("name").and_then(Value::as_str).unwrap_or("");
                    let input = brief_input(part.get("input").unwrap_or(&Value::Null));
                    session.add(Role::Assistant, &format!("→ {name}: {}", clip(&input, MAX_TOOL_LINE)));
                }
                Some("tool_result") if part.get("is_error").and_then(Value::as_bool).unwrap_or(false) => {
                    let text = match part.get("content") {
                        Some(Value::String(text)) => text.clone(),
                        Some(Value::Array(items)) => items
                            .iter()
                            .map(|item| item.get("text").and_then(Value::as_str).unwrap_or(""))
                            .collect::<Vec<_>>()
                            .join(" "),
                        _ => String::new(),
                    };
                    session.add(Role::Assistant, &format!("← ошибка: {}", clip(&one_line(&text), MAX_TOOL_LINE)));
                }
                _ => {}
            }
        }
    })?;

    session.title = custom_title.or(ai_title);
    if session.id.is_none() {
        session.id = file_stem(path);
    }
    Ok(session)
}

pub fn parse_codex(path: &Path) -> io::Result<Session> {
    let mut session = Session::new(Source::Codex);

    for_each_line(path, |line| {
        if !line.contains("\"type\":\"session_meta\"") && !line.contains("\"type\":\"response_item\"") {
            return;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else { return };
        let empty = Value::Null;
        let payload = entry.get("payload").unwrap_or(&empty);
        let text_in = |value: &Value, key: &str| value.get(key).and_then(Value::as_str).filter(|t| !t.is_empty()).map(str::to_string);
        match entry.get("type").and_then(Value::as_str) {
            Some("session_meta") => {
                if let Some(id) = text_in(payload, "id").or_else(|| text_in(payload, "session_id")) {
                    session.id = Some(id);
                }
                if let Some(cwd) = text_in(payload, "cwd") {
                    session.cwd = Some(cwd);
                }
            }
            Some("response_item") => {
                session.touch(entry.get("timestamp").and_then(Value::as_str));
                let kind = payload.get("type").and_then(Value::as_str).unwrap_or("");
                let role = payload.get("role").and_then(Value::as_str).unwrap_or("");
                if kind == "message" && (role == "user" || role == "assistant") {
                    let text = payload
                        .get("content")
                        .and_then(Value::as_array)
                        .map(|items| {
                            items
                                .iter()
                                .map(|item| item.get("text").and_then(Value::as_str).unwrap_or(""))
                                .collect::<Vec<_>>()
                                .join("\n")
                        })
                        .unwrap_or_default();
                    if role == "user" {
                        session.add(Role::User, &clip(&clean_user_text(&text), MAX_MESSAGE));
                    } else {
                        session.add(Role::Assistant, &clip(&text, MAX_MESSAGE));
                    }
                } else if ["custom_tool_call", "function_call", "local_shell_call"].contains(&kind) {
                    let input = ["input", "arguments", "action"]
                        .iter()
                        .find_map(|key| payload.get(*key).filter(|value| !value.is_null()))
                        .unwrap_or(&empty);
                    let name = payload.get("name").and_then(Value::as_str).unwrap_or(kind);
                    session.add(Role::Assistant, &format!("→ {name}: {}", clip(&brief_input(input), MAX_TOOL_LINE)));
                }
            }
            _ => {}
        }
    })?;

    if session.id.is_none() {
        session.id = file_stem(path);
    }
    Ok(session)
}

#[derive(Debug, Clone, PartialEq)]
pub struct Record {
    pub source: &'static str,
    pub external_id: String,
    pub title: String,
    pub content: String,
    pub project_key: String,
    pub project_name: String,
    pub branch: Option<String>,
    pub started_at: Option<String>,
    pub last_activity_at: Option<String>,
}

#[derive(Debug)]
pub struct Built {
    pub record: Record,
    pub masked: usize,
    pub cwd: String,
}

/// Превращает сессию в запись для отправки; `None` — если отправлять нечего.
pub fn to_record(session: &Session) -> Option<Built> {
    if session.user_turns == 0 {
        return None;
    }
    let project = project_of(session.cwd.as_deref());
    let first_user = session.blocks.iter().find(|block| block.role == Role::User).map(|block| block.text.as_str()).unwrap_or("");
    let raw_title = one_line(session.title.as_deref().filter(|t| !t.is_empty()).unwrap_or(first_user));
    let mut title: String = raw_title.chars().take(200).collect();
    if title.is_empty() {
        title = "Без названия".into();
    }

    let mut header = vec![format!("Проект: {}", project.name), format!("Источник: {}", session.source.label())];
    if let Some(branch) = &session.branch {
        header.push(format!("Ветка: {branch}"));
    }
    if let Some(first) = &session.first {
        let minute = |ts: &str| ts.chars().take(16).collect::<String>();
        header.push(format!("Период: {} — {}", minute(first), minute(session.last.as_deref().unwrap_or(first))));
    }

    let mut body = session
        .blocks
        .iter()
        .map(|block| format!("### {}\n{}", if block.role == Role::User { "Пользователь" } else { "Ассистент" }, block.text))
        .collect::<Vec<_>>()
        .join("\n\n");
    let length = body.chars().count();
    if length > MAX_CONTENT {
        // Итоги и решения обычно в конце, поэтому от длинной сессии остаются начало и хвост.
        let head: String = body.chars().take(HEAD_KEPT).collect();
        let tail: String = body.chars().skip(length - (MAX_CONTENT - HEAD_KEPT - 200)).collect();
        body = format!("{head}\n\n…[середина сессии пропущена: она не поместилась]…\n\n{tail}");
    }

    let (content, masked) = mask_secrets(&format!("{}\n\n{}", header.join(" · "), body));
    if content.chars().count() < 200 {
        return None;
    }

    Some(Built {
        record: Record {
            source: session.source.id(),
            external_id: session.id.clone().unwrap_or_default(),
            title: mask_secrets(&title).0,
            content,
            project_key: project.key,
            project_name: project.name,
            branch: session.branch.clone(),
            started_at: session.first.clone(),
            last_activity_at: session.last.clone(),
        },
        masked,
        cwd: session.cwd.clone().unwrap_or_default(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;
    use tempfile::TempDir;

    fn write_jsonl(dir: &TempDir, name: &str, entries: &[Value]) -> std::path::PathBuf {
        let path = dir.path().join(name);
        let text = entries.iter().map(Value::to_string).collect::<Vec<_>>().join("\n");
        fs::write(&path, text).unwrap();
        path
    }

    const ID: &str = "aaaaaaaa-0000-4000-8000-000000000001";

    fn claude_fixture(dir: &TempDir) -> std::path::PathBuf {
        let cwd = "/work/demo-shop";
        write_jsonl(dir, &format!("{ID}.jsonl"), &[
            json!({ "type": "ai-title", "aiTitle": "Настройка оплаты", "sessionId": ID }),
            json!({ "type": "api-request", "sessionId": ID, "params": { "note": "\"type\":\"user\" внутри служебной записи" } }),
            json!({ "type": "user", "sessionId": ID, "cwd": cwd, "isSidechain": false, "gitBranch": "main", "timestamp": "2026-11-20T10:00:00.000Z",
                "message": { "role": "user", "content": "Подключи оплату. Ключ: PAYMENT_SECRET_KEY=zzTestOnly1234567890 <system-reminder>служебное</system-reminder>" } }),
            json!({ "type": "assistant", "sessionId": ID, "cwd": cwd, "timestamp": "2026-11-20T10:01:00.000Z", "message": { "role": "assistant", "content": [
                { "type": "thinking", "thinking": "скрытые рассуждения" },
                { "type": "text", "text": "Решение: используем вебхуки эквайринга вместо опроса статуса, потому что опрос теряет платежи при перезапуске сервера." },
                { "type": "tool_use", "id": "t1", "name": "Bash", "input": { "command": "npm install payments-sdk" } }
            ] } }),
            json!({ "type": "user", "sessionId": ID, "cwd": cwd, "timestamp": "2026-11-20T10:02:00.000Z", "message": { "role": "user", "content": [
                { "type": "tool_result", "tool_use_id": "t1", "is_error": true, "content": "npm ERR! 404 payments-sdk not found" }
            ] } }),
            json!({ "type": "user", "sessionId": ID, "isSidechain": true, "timestamp": "2026-11-20T10:02:30.000Z", "message": { "role": "user", "content": "текст побочного агента" } }),
            json!({ "type": "user", "sessionId": ID, "isMeta": true, "timestamp": "2026-11-20T10:02:40.000Z", "message": { "role": "user", "content": "служебная запись" } }),
            json!({ "type": "assistant", "sessionId": ID, "cwd": cwd, "timestamp": "2026-11-20T10:03:00.000Z", "message": { "role": "assistant", "content": [
                { "type": "text", "text": "Исправление: пакет называется acquiring-sdk, установил его." }
            ] } }),
        ])
    }

    #[test]
    fn claude_session_keeps_speech_tools_and_errors_and_skips_service_entries() {
        let dir = TempDir::new().unwrap();
        let session = parse_claude(&claude_fixture(&dir)).unwrap();
        assert_eq!(session.id.as_deref(), Some(ID));
        assert_eq!(session.title.as_deref(), Some("Настройка оплаты"));
        assert_eq!(session.branch.as_deref(), Some("main"));
        assert_eq!(session.user_turns, 1);
        assert_eq!(session.first.as_deref(), Some("2026-11-20T10:00:00.000Z"));
        assert_eq!(session.last.as_deref(), Some("2026-11-20T10:03:00.000Z"));
        let text = session.blocks.iter().map(|b| b.text.as_str()).collect::<Vec<_>>().join("\n");
        assert!(text.contains("→ Bash: npm install payments-sdk"));
        assert!(text.contains("← ошибка: npm ERR! 404"));
        for hidden in ["скрытые рассуждения", "побочного агента", "служебная запись", "служебное"] {
            assert!(!text.contains(hidden), "в запись попало лишнее: {hidden}");
        }
    }

    #[test]
    fn record_has_project_title_and_masked_secrets() {
        let dir = TempDir::new().unwrap();
        let built = to_record(&parse_claude(&claude_fixture(&dir)).unwrap()).unwrap();
        assert_eq!(built.record.source, "claude_code");
        assert_eq!(built.record.external_id, ID);
        assert_eq!(built.record.title, "Настройка оплаты");
        assert_eq!((built.record.project_key.as_str(), built.record.project_name.as_str()), ("local/demo-shop", "demo-shop"));
        assert_eq!(built.masked, 1);
        assert!(!built.record.content.contains("zzTestOnly"));
        assert!(built.record.content.starts_with("Проект: demo-shop · Источник: Claude Code · Ветка: main · Период: 2026-11-20T10:00 — 2026-11-20T10:03"));
        assert!(built.record.content.contains("### Пользователь\n"));
        assert!(built.record.content.contains("### Ассистент\n"));
    }

    #[test]
    fn session_without_human_turns_is_not_sent() {
        let dir = TempDir::new().unwrap();
        let path = write_jsonl(&dir, "empty.jsonl", &[json!({
            "type": "assistant", "sessionId": ID, "timestamp": "2026-11-20T10:00:00.000Z",
            "message": { "role": "assistant", "content": [{ "type": "text", "text": "x".repeat(500) }] }
        })]);
        assert!(to_record(&parse_claude(&path).unwrap()).is_none());
    }

    #[test]
    fn very_long_session_keeps_its_beginning_and_end() {
        let dir = TempDir::new().unwrap();
        let turns: Vec<Value> = (0..140)
            .map(|i| {
                let role = if i % 2 == 1 { "assistant" } else { "user" };
                json!({ "type": role, "sessionId": ID, "cwd": "/work/big", "timestamp": format!("2026-10-01T00:{:02}:{:02}.000Z", i / 60, i % 60),
                    "message": { "role": role, "content": format!("Реплика {i}. {}", "слово ".repeat(1200)) } })
            })
            .collect();
        let built = to_record(&parse_claude(&write_jsonl(&dir, "long.jsonl", &turns)).unwrap()).unwrap();
        assert!(built.record.content.chars().count() <= 400_000);
        assert!(built.record.content.contains("середина сессии пропущена"));
        assert!(built.record.content.contains("Реплика 0."));
        assert!(built.record.content.contains("Реплика 139."));
    }

    #[test]
    fn codex_session_gives_folder_speech_and_tool_calls() {
        let dir = TempDir::new().unwrap();
        let path = write_jsonl(&dir, "rollout-2026-08-25T15-00-47-bbbb.jsonl", &[
            json!({ "timestamp": "2026-08-25T15:00:47.000Z", "type": "session_meta", "payload": { "id": "codex-1", "cwd": "/work/parser" } }),
            json!({ "timestamp": "2026-08-25T15:00:48.000Z", "type": "response_item", "payload": { "type": "message", "role": "developer", "content": [{ "type": "input_text", "text": "системные инструкции" }] } }),
            json!({ "timestamp": "2026-08-25T15:00:49.000Z", "type": "response_item", "payload": { "type": "message", "role": "user", "content": [{ "type": "input_text", "text": "<environment_context>cwd</environment_context>" }] } }),
            json!({ "timestamp": "2026-08-25T15:00:50.000Z", "type": "response_item", "payload": { "type": "message", "role": "user", "content": [{ "type": "input_text", "text": "Сделай парсер карточек товаров" }] } }),
            json!({ "timestamp": "2026-08-25T15:00:55.000Z", "type": "response_item", "payload": { "type": "custom_tool_call", "name": "shell", "input": "python parse.py" } }),
            json!({ "timestamp": "2026-08-25T15:01:00.000Z", "type": "response_item", "payload": { "type": "message", "role": "assistant", "content": [{ "type": "output_text", "text": "Парсер готов." }] } }),
        ]);
        let session = parse_codex(&path).unwrap();
        assert_eq!(session.source, Source::Codex);
        assert_eq!(session.id.as_deref(), Some("codex-1"));
        assert_eq!(session.user_turns, 1);
        assert_eq!(session.blocks, vec![
            Block { role: Role::User, text: "Сделай парсер карточек товаров".into() },
            Block { role: Role::Assistant, text: "→ shell: python parse.py\nПарсер готов.".into() },
        ]);
    }

    #[test]
    fn user_text_cleaning_matches_the_cli_collector() {
        assert_eq!(clean_user_text("Сделай отчёт <system-reminder>служебное</system-reminder>"), "Сделай отчёт");
        assert_eq!(clean_user_text("<recommended_plugins> Here is a list"), "");
        assert_eq!(clean_user_text("# Files mentioned by the user:\n## a.py\n## My request for Codex:\nПочини тест"), "Почини тест");
    }

    #[test]
    fn tool_input_is_shown_as_one_line() {
        assert_eq!(brief_input(&json!({ "command": "npm  run\n build" })), "npm run build");
        assert_eq!(brief_input(&json!({ "file_path": "src/a.ts", "other": 1 })), "src/a.ts");
        assert_eq!(brief_input(&json!("  просто  текст ")), "просто текст");
        assert_eq!(brief_input(&Value::Null), "");
        assert_eq!(brief_input(&json!({ "x": 1 })), "{\"x\":1}");
    }
}
