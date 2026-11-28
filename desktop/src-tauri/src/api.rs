//! Обращения к серверу при входе: проверка пароля и выпуск личных токенов.

use serde_json::{json, Value};
use std::time::Duration;

pub const SUPABASE_URL: &str = "https://zfrtaexjofgxkzhqgrmz.supabase.co";
pub const SITE_URL: &str = "https://second-brain-tau-three.vercel.app";
/// Публичный ключ проекта: он предназначен для клиентских программ,
/// доступ к данным ограничивают правила в базе, а не секретность ключа.
const PUBLISHABLE_KEY: &str = "sb_publishable_BQJ3o50FnF9SZ3oRvunk6w__RVYgrJu";

pub struct Session {
    pub access_token: String,
    pub refresh_token: String,
    pub expires_in: u64,
    pub email: String,
}

fn client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|_| "Не удалось подготовить соединение.".to_string())
}

/// Понятное человеку объяснение отказа сервера входа.
pub fn login_error(status: u16, body: &Value) -> String {
    let code = body.get("error_code").or_else(|| body.get("code")).and_then(Value::as_str).unwrap_or("");
    match (status, code) {
        (_, "invalid_credentials") | (400, "invalid_grant") => "Неверный email или пароль.".into(),
        (_, "email_not_confirmed") => "Email ещё не подтверждён. Обратитесь к администратору.".into(),
        (_, "user_banned") => "Учётная запись отключена администратором.".into(),
        (429, _) => "Слишком много попыток. Подождите минуту и попробуйте снова.".into(),
        (400, _) => "Неверный email или пароль.".into(),
        _ => "Сервер не ответил как ожидалось. Попробуйте позже.".into(),
    }
}

pub fn sign_in(email: &str, password: &str) -> Result<Session, String> {
    let response = client()?
        .post(format!("{SUPABASE_URL}/auth/v1/token?grant_type=password"))
        .header("apikey", PUBLISHABLE_KEY)
        .json(&json!({ "email": email, "password": password }))
        .send()
        .map_err(|_| "Нет связи с сервером. Проверьте интернет.".to_string())?;
    let status = response.status().as_u16();
    let body: Value = response.json().unwrap_or(Value::Null);
    if status != 200 {
        return Err(login_error(status, &body));
    }
    let text = |key: &str| body.get(key).and_then(Value::as_str).map(str::to_string);
    match (text("access_token"), text("refresh_token")) {
        (Some(access_token), Some(refresh_token)) => Ok(Session {
            access_token,
            refresh_token,
            expires_in: body.get("expires_in").and_then(Value::as_u64).unwrap_or(3600),
            email: body.get("user").and_then(|user| user.get("email")).and_then(Value::as_str).unwrap_or(email).to_string(),
        }),
        _ => Err("Сервер не ответил как ожидалось. Попробуйте позже.".into()),
    }
}

/// Выпускает личный токен от имени вошедшего пользователя. Открытое значение возвращается один раз.
pub fn create_token(access_token: &str, name: &str) -> Result<String, String> {
    let response = client()?
        .post(format!("{SUPABASE_URL}/rest/v1/rpc/create_api_token"))
        .header("apikey", PUBLISHABLE_KEY)
        .bearer_auth(access_token)
        .json(&json!({ "p_name": name }))
        .send()
        .map_err(|_| "Нет связи с сервером. Проверьте интернет.".to_string())?;
    let status = response.status().as_u16();
    let body: Value = response.json().unwrap_or(Value::Null);
    match body.as_str() {
        Some(token) if status == 200 && token.starts_with("sbr_") => Ok(token.to_string()),
        _ if body.get("message").and_then(Value::as_str).is_some_and(|m| m.contains("token limit")) => {
            Err("У вас уже 20 токенов. Отзовите лишние на сайте в разделе «Агенты и настройки».".into())
        }
        _ => Err("Не удалось выпустить токен. Попробуйте позже.".into()),
    }
}

/// Отзывает прежние токены с тем же названием, чтобы повторные входы на одном компьютере
/// не копили действующие токены. Ошибка здесь не мешает входу.
pub fn revoke_tokens_named(access_token: &str, name: &str) {
    if let Ok(client) = client() {
        let _ = client
            .delete(format!("{SUPABASE_URL}/rest/v1/api_tokens"))
            .query(&[("name", format!("eq.{name}"))])
            .header("apikey", PUBLISHABLE_KEY)
            .bearer_auth(access_token)
            .send();
    }
}

/// Адрес сайта с одноразовой передачей сессии: сайт забирает её из части после «#»,
/// которая на сервер не отправляется, и сразу убирает из адресной строки.
pub fn dashboard_url(session: Option<&Session>) -> String {
    match session {
        Some(session) => format!(
            "{SITE_URL}/#access_token={}&refresh_token={}&expires_in={}&token_type=bearer&type=magiclink",
            session.access_token, session.refresh_token, session.expires_in
        ),
        None => SITE_URL.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn login_errors_are_explained_in_plain_words() {
        assert_eq!(login_error(400, &json!({ "error_code": "invalid_credentials" })), "Неверный email или пароль.");
        assert_eq!(login_error(400, &json!({})), "Неверный email или пароль.");
        assert!(login_error(400, &json!({ "error_code": "email_not_confirmed" })).contains("не подтверждён"));
        assert!(login_error(429, &json!({})).contains("Слишком много"));
        assert!(login_error(500, &Value::Null).contains("Попробуйте позже"));
    }

    #[test]
    fn dashboard_address_carries_the_session_only_after_the_hash() {
        assert_eq!(dashboard_url(None), SITE_URL);
        let session = Session { access_token: "aaa".into(), refresh_token: "rrr".into(), expires_in: 3600, email: "a@b.c".into() };
        let url = dashboard_url(Some(&session));
        let (before, after) = url.split_once('#').unwrap();
        assert_eq!(before, format!("{SITE_URL}/"));
        assert!(!before.contains("aaa") && after.contains("access_token=aaa") && after.contains("refresh_token=rrr"));
    }
}
