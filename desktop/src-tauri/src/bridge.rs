//! Мост для обычного чата приложения Claude.
//!
//! Чат Claude умеет подключать только локальные серверы: программу, которую он запускает сам и с которой
//! переписывается через ввод и вывод. Сервер базы работает в интернете и требует токен. Мост — это само
//! приложение, запущенное с ключом `--mcp-stdio`: оно читает запросы чата построчно, пересылает их серверу
//! базы с токеном из защищённого хранилища системы и возвращает ответы. Токен в настройки Claude не попадает.

use crate::{agents, store};
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
use std::time::Duration;

/// Ключ запуска, по которому приложение работает мостом и не открывает окно.
pub const FLAG: &str = "--mcp-stdio";

const NOT_SIGNED_IN: &str = "Вход в приложение SBRezat не выполнен. Откройте SBRezat, войдите и перезапустите Claude.";

fn error_reply(id: Value, code: i64, text: &str) -> String {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": text } }).to_string()
}

/// Ответ без обращения к серверу, пока вход в приложение не выполнен: чат видит сервер без инструментов,
/// а не ошибку запуска. `None` — сообщение не требует ответа.
pub fn offline_reply(request: &Value) -> Option<String> {
    let id = request.get("id")?.clone();
    let result = match request.get("method").and_then(Value::as_str).unwrap_or_default() {
        "initialize" => json!({
            "protocolVersion": request.pointer("/params/protocolVersion").and_then(Value::as_str).unwrap_or("2024-11-05"),
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "second-brain", "version": env!("CARGO_PKG_VERSION") },
            "instructions": NOT_SIGNED_IN,
        }),
        "ping" => json!({}),
        "tools/list" => json!({ "tools": [] }),
        _ => return Some(error_reply(id, -32001, NOT_SIGNED_IN)),
    };
    Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string())
}

/// Что передать чату в ответ на запрос, когда сервер базы ответил. `None` — ответа не нужно.
pub fn reply_line(request: &Value, status: u16, body: &str) -> Option<String> {
    let id = request.get("id").cloned();
    // Правильный ответ сервера передаётся как есть, одной строкой.
    if let Ok(reply) = serde_json::from_str::<Value>(body) {
        if reply.get("jsonrpc").is_some() || reply.is_array() {
            return Some(reply.to_string());
        }
    }
    // Уведомления ответа не требуют; на запрос без внятного ответа отвечаем ошибкой, иначе чат будет ждать.
    let id = id?;
    let text = match status {
        401 | 403 => "База отклонила токен приложения. Откройте SBRezat, выйдите и войдите заново.".to_string(),
        429 => "Слишком много запросов к базе, подождите минуту.".to_string(),
        200..=299 => "Сервер базы прислал пустой ответ.".to_string(),
        other => format!("Сервер базы недоступен (ответ {other}). Попробуйте позже."),
    };
    Some(error_reply(id, -32000, &text))
}

fn forward(client: &reqwest::blocking::Client, token: &str, line: &str, request: &Value) -> Option<String> {
    let sent = client
        .post(agents::MCP_URL)
        .bearer_auth(token)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json, text/event-stream")
        .body(line.to_string())
        .send();
    match sent {
        Ok(response) => {
            let status = response.status().as_u16();
            let body = response.text().unwrap_or_default();
            reply_line(request, status, &body)
        }
        Err(_) => request.get("id").cloned().map(|id| error_reply(id, -32000, "Нет связи с сервером базы. Проверьте интернет.")),
    }
}

/// Работает, пока чат не закроет ввод. В вывод попадают только ответы: чат читает его как протокол.
pub fn run() {
    let Ok(client) = reqwest::blocking::Client::builder().timeout(Duration::from_secs(60)).build() else { return };
    let mut output = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let reply = match serde_json::from_str::<Value>(line) {
            Err(_) => Some(error_reply(Value::Null, -32700, "Сообщение не разобрано.")),
            // Токен читается при каждом запросе: вход в SBRezat подхватывается без перезапуска моста.
            Ok(request) => match store::load_secret(store::AGENT_TOKEN) {
                Some(token) => forward(&client, &token, line, &request),
                None => offline_reply(&request),
            },
        };
        if let Some(text) = reply {
            if writeln!(output, "{text}").and_then(|_| output.flush()).is_err() {
                break;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parsed(line: Option<String>) -> Value {
        serde_json::from_str(&line.expect("ожидался ответ")).unwrap()
    }

    #[test]
    fn server_reply_is_passed_through_on_one_line() {
        let request = json!({ "jsonrpc": "2.0", "id": 7, "method": "tools/list" });
        let body = "{\n  \"jsonrpc\": \"2.0\",\n  \"id\": 7,\n  \"result\": { \"tools\": [] }\n}";
        let line = reply_line(&request, 200, body).unwrap();
        assert!(!line.contains('\n'));
        assert_eq!(parsed(Some(line))["result"]["tools"], json!([]));
    }

    #[test]
    fn notifications_get_no_reply() {
        let notification = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
        assert_eq!(reply_line(&notification, 202, ""), None);
        assert_eq!(offline_reply(&notification), None);
    }

    #[test]
    fn a_request_never_stays_unanswered() {
        let request = json!({ "jsonrpc": "2.0", "id": "a", "method": "tools/call" });
        let rejected = parsed(reply_line(&request, 401, "{\"error\":\"unauthorized\"}"));
        assert_eq!(rejected["id"], "a");
        assert!(rejected["error"]["message"].as_str().unwrap().contains("войдите заново"));
        assert!(parsed(reply_line(&request, 502, "<html>Bad gateway</html>"))["error"]["message"].as_str().unwrap().contains("502"));
        assert!(parsed(reply_line(&request, 200, ""))["error"]["message"].as_str().unwrap().contains("пустой"));
    }

    #[test]
    fn without_sign_in_the_chat_sees_a_server_with_no_tools() {
        let init = json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-06-18" } });
        let reply = parsed(offline_reply(&init));
        assert_eq!(reply["result"]["protocolVersion"], "2025-06-18");
        assert_eq!(reply["result"]["serverInfo"]["name"], "second-brain");
        assert_eq!(parsed(offline_reply(&json!({ "id": 2, "method": "tools/list" })))["result"]["tools"], json!([]));
        let call = parsed(offline_reply(&json!({ "id": 3, "method": "tools/call" })));
        assert!(call["error"]["message"].as_str().unwrap().contains("SBRezat"));
    }
}
