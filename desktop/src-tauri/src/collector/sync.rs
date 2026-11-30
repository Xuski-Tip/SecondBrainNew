//! Поиск файлов сессий, отправка на сервер и учёт уже отправленного.
//!
//! Файл состояния и журнал те же, что у сборщика для командной строки (`~/.second-brain`),
//! поэтому после перехода на приложение уже отправленные сессии не уходят повторно.

use super::parse::{parse_claude, parse_codex, to_record, Record, Session};
use base64::Engine;
use flate2::{write::GzEncoder, Compression};
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

pub const INGEST_URL: &str = "https://zfrtaexjofgxkzhqgrmz.supabase.co/functions/v1/ingest";

/// Текст отказа сервера, когда администратор выключил пользователю синхронизацию.
const SYNC_DISABLED: &str = "sync disabled";
pub const DISABLED_NOTE: &str = "Синхронизация выключена администратором: сессии с этого компьютера не отправляются.";

#[derive(Debug, Default, Clone, Serialize)]
pub struct SyncStats {
    pub sent: usize,
    pub unchanged: usize,
    pub skipped: usize,
    pub excluded: usize,
    pub failed: usize,
    pub masked: usize,
    /// Причина, по которой запуск остановился раньше времени; `None`, если дошёл до конца.
    pub stopped: Option<String>,
    /// Администратор выключил синхронизацию: ничего не отправлено.
    pub disabled: bool,
}

impl SyncStats {
    pub fn summary(&self) -> String {
        format!(
            "Отправлено: {}, без изменений: {}, пустых: {}, исключено: {}, ошибок: {}, скрыто секретов: {}",
            self.sent, self.unchanged, self.skipped, self.excluded, self.failed, self.masked
        )
    }
}

pub struct Paths {
    pub dir: PathBuf,
    pub claude: PathBuf,
    pub codex: PathBuf,
}

impl Paths {
    pub fn for_user() -> Option<Paths> {
        let home = dirs::home_dir()?;
        Some(Paths {
            dir: home.join(".second-brain"),
            claude: home.join(".claude").join("projects"),
            codex: home.join(".codex").join("sessions"),
        })
    }
    fn state(&self) -> PathBuf {
        self.dir.join("state.json")
    }
    fn config(&self) -> PathBuf {
        self.dir.join("config.json")
    }
    pub fn log(&self) -> PathBuf {
        self.dir.join("collector.log")
    }
}

type Parser = fn(&Path) -> io::Result<Session>;

/// Файлы сессий: Claude Code лежат на один уровень вглубь, Codex — в дереве по датам.
pub fn list_files(paths: &Paths) -> Vec<(PathBuf, Parser)> {
    let mut found: Vec<(PathBuf, Parser)> = Vec::new();
    let is_jsonl = |path: &Path| path.extension().is_some_and(|ext| ext == "jsonl");
    if let Ok(projects) = fs::read_dir(&paths.claude) {
        for project in projects.flatten().filter(|entry| entry.path().is_dir()) {
            if let Ok(files) = fs::read_dir(project.path()) {
                for file in files.flatten().map(|entry| entry.path()).filter(|path| path.is_file() && is_jsonl(path)) {
                    found.push((file, parse_claude));
                }
            }
        }
    }
    fn walk(dir: &Path, depth: usize, found: &mut Vec<(PathBuf, Parser)>) {
        let Ok(entries) = fs::read_dir(dir) else { return };
        for path in entries.flatten().map(|entry| entry.path()) {
            if path.is_dir() && depth < 5 {
                walk(&path, depth + 1, found);
            } else if path.is_file() && path.extension().is_some_and(|ext| ext == "jsonl") {
                found.push((path, parse_codex));
            }
        }
    }
    walk(&paths.codex, 0, &mut found);
    found
}

/// Отметка «размер:время изменения» в том же виде, что пишет сборщик на JavaScript.
fn stamp(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    Some(format!("{}:{}", meta.len(), (modified.as_secs_f64() * 1000.0).round() as u64))
}

fn read_json(path: &Path) -> Value {
    fs::read_to_string(path).ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or(Value::Null)
}

fn write_json(path: &Path, value: &Value) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_string_pretty(value)?)?;
    fs::rename(tmp, path)
}

pub fn log_line(paths: &Paths, line: &str) {
    let _ = fs::create_dir_all(&paths.dir);
    let log = paths.log();
    if fs::metadata(&log).is_ok_and(|meta| meta.len() > 1_000_000) {
        let _ = fs::write(&log, "");
    }
    if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(&log) {
        let now = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ");
        let _ = writeln!(file, "{now} {line}");
    }
}

/// Сколько файлов сессий уже обработано и когда была последняя синхронизация (строка из журнала).
pub fn local_status(paths: &Paths) -> (usize, Option<String>) {
    let count = read_json(&paths.state()).get("files").and_then(Value::as_object).map_or(0, Map::len);
    let last = fs::read_to_string(paths.log()).ok().and_then(|text| {
        text.lines().rev().find(|line| line.contains("Отправлено:")).and_then(|line| line.split(' ').next().map(str::to_string))
    });
    (count, last)
}

fn exclusions(paths: &Paths) -> Vec<String> {
    read_json(&paths.config())
        .get("exclude")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_str).map(str::to_lowercase).filter(|s| !s.is_empty()).collect())
        .unwrap_or_default()
}

/// Тело запроса: заголовок и текст уходят сжатыми (gzip + base64), остальное открыто.
pub fn build_payload(record: &Record, machine: &str) -> io::Result<String> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(json!({ "title": record.title, "content": record.content }).to_string().as_bytes())?;
    let packed = base64::engine::general_purpose::STANDARD.encode(encoder.finish()?);
    let mut body = Map::new();
    body.insert("source".into(), json!(record.source));
    body.insert("external_id".into(), json!(record.external_id));
    body.insert("project_key".into(), json!(record.project_key));
    body.insert("project_name".into(), json!(record.project_name));
    body.insert("machine".into(), json!(machine));
    for (key, value) in [("branch", &record.branch), ("started_at", &record.started_at), ("last_activity_at", &record.last_activity_at)] {
        if let Some(value) = value {
            body.insert(key.into(), json!(value));
        }
    }
    body.insert("payload_gz".into(), json!(packed));
    Ok(Value::Object(body).to_string())
}

pub fn machine_name() -> String {
    std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")).unwrap_or_else(|_| "unknown".into())
}

#[derive(Debug, PartialEq)]
enum Outcome {
    Accepted,
    /// Администратор выключил синхронизацию: отправлять дальше нельзя.
    Disabled,
    /// Сервер отказал именно этой записи; повтор не поможет, пока файл не изменится.
    Rejected(String),
    BadToken,
    /// Сервер или сеть недоступны: останавливаемся и пробуем в следующий запуск.
    Unavailable(String),
}

fn send(client: &reqwest::blocking::Client, token: &str, body: String) -> Outcome {
    for _ in 0..3 {
        let response = client
            .post(INGEST_URL)
            .header("Content-Type", "application/json")
            .bearer_auth(token)
            .body(body.clone())
            .send();
        let response = match response {
            Ok(response) => response,
            Err(err) => return Outcome::Unavailable(format!("нет связи с сервером ({})", err.without_url())),
        };
        let status = response.status().as_u16();
        if status == 429 {
            std::thread::sleep(Duration::from_secs(20));
            continue;
        }
        let detail = response
            .json::<Value>()
            .ok()
            .and_then(|body| body.get("error").and_then(Value::as_str).map(str::to_string));
        return classify(status, detail);
    }
    Outcome::Unavailable("сервер просит подождать".into())
}

fn classify(status: u16, detail: Option<String>) -> Outcome {
    match status {
        200 => Outcome::Accepted,
        401 => Outcome::BadToken,
        403 if detail.as_deref() == Some(SYNC_DISABLED) => Outcome::Disabled,
        // 403 без нашего текста ошибки — ответ защитного фильтра перед сервером.
        403 if detail.is_none() => Outcome::Rejected("не принято защитным фильтром перед сервером".into()),
        400 | 403 | 413 => Outcome::Rejected(format!("{status} {}", detail.unwrap_or_default())),
        other => Outcome::Unavailable(format!("ошибка сервера {other}")),
    }
}

/// Ответ сервера на вопрос «включена ли синхронизация». Запрет — только явный ответ `sync: false`:
/// если сервер не ответил или ответил непонятно, решение остаётся за ним при самой отправке.
fn allowed_by(status: u16, body: &Value) -> bool {
    !(status == 200 && body.get("sync").and_then(Value::as_bool) == Some(false))
}

/// Спрашивает сервер до отправки, чтобы при выключенной синхронизации текст сессий не покидал компьютер.
fn sync_allowed(client: &reqwest::blocking::Client, token: &str) -> bool {
    match client.get(INGEST_URL).bearer_auth(token).send() {
        Ok(response) => {
            let status = response.status().as_u16();
            allowed_by(status, &response.json::<Value>().unwrap_or(Value::Null))
        }
        Err(_) => true,
    }
}

/// Пока синхронизация выключена, сессии помечаются просмотренными без отправки:
/// сделанное в это время не уйдёт в базу и после того, как синхронизацию снова включат.
fn skip_all(paths: &Paths, state: &mut Value) {
    for (file, _) in list_files(paths) {
        if let Some(current) = stamp(&file) {
            state["files"][file.to_string_lossy().as_ref()] = json!(current);
        }
    }
    let _ = write_json(&paths.state(), state);
}

fn finish_disabled(paths: &Paths, state: &mut Value, mut stats: SyncStats) -> SyncStats {
    skip_all(paths, state);
    stats.disabled = true;
    stats.stopped = Some(DISABLED_NOTE.into());
    // Запуск повторяется каждые 15 минут: одну и ту же строку в журнал подряд не пишем.
    let already = fs::read_to_string(paths.log())
        .is_ok_and(|text| text.lines().last().is_some_and(|line| line.ends_with(DISABLED_NOTE)));
    if !already {
        log_line(paths, DISABLED_NOTE);
    }
    stats
}

/// Отправляет всё новое и изменившееся. Состояние сохраняется после каждого файла,
/// поэтому прерванный запуск продолжится с того же места.
pub fn run(paths: &Paths, token: &str) -> SyncStats {
    let mut stats = SyncStats::default();
    let client = match reqwest::blocking::Client::builder().timeout(Duration::from_secs(90)).build() {
        Ok(client) => client,
        Err(err) => {
            stats.stopped = Some(format!("не удалось подготовить соединение: {err}"));
            return stats;
        }
    };
    let state_path = paths.state();
    let mut state = read_json(&state_path);
    if !state.get("files").is_some_and(Value::is_object) {
        state = json!({ "files": {} });
    }
    if !sync_allowed(&client, token) {
        return finish_disabled(paths, &mut state, stats);
    }
    let excluded = exclusions(paths);
    let machine = machine_name();
    let mut disabled = false;

    for (file, parse) in list_files(paths) {
        let key = file.to_string_lossy().into_owned();
        let Some(current) = stamp(&file) else { continue };
        if state["files"].get(&key).and_then(Value::as_str) == Some(current.as_str()) {
            stats.unchanged += 1;
            continue;
        }
        let mark_done = |state: &mut Value| {
            state["files"][&key] = json!(current);
            let _ = write_json(&state_path, state);
        };

        let Some(built) = parse(&file).ok().and_then(|session| to_record(&session)) else {
            stats.skipped += 1;
            mark_done(&mut state);
            continue;
        };
        let haystack = format!("{} {} {}", built.cwd, built.record.project_key, built.record.project_name).to_lowercase();
        if excluded.iter().any(|needle| haystack.contains(needle)) {
            stats.excluded += 1;
            mark_done(&mut state);
            continue;
        }
        stats.masked += built.masked;

        let Ok(body) = build_payload(&built.record, &machine) else {
            stats.failed += 1;
            continue;
        };
        let name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        match send(&client, token, body) {
            Outcome::Accepted => {
                stats.sent += 1;
                mark_done(&mut state);
            }
            // Выключили, пока шла отправка: останавливаемся, эта и остальные сессии не уходят.
            Outcome::Disabled => {
                disabled = true;
                break;
            }
            Outcome::Rejected(reason) => {
                stats.failed += 1;
                mark_done(&mut state);
                log_line(paths, &format!("Отклонено ({reason}): {name}"));
            }
            Outcome::BadToken => {
                stats.failed += 1;
                stats.stopped = Some("Сервер не принял токен. Войдите в приложение заново.".into());
                break;
            }
            Outcome::Unavailable(reason) => {
                stats.failed += 1;
                stats.stopped = Some(format!("Остановлено: {reason}. Остальное отправится при следующем запуске."));
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(300));
    }

    if disabled {
        return finish_disabled(paths, &mut state, stats);
    }
    if let Some(reason) = &stats.stopped {
        log_line(paths, reason);
    }
    log_line(paths, &stats.summary());
    stats
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::read::GzDecoder;
    use std::io::Read;

    fn paths_in(root: &Path) -> Paths {
        Paths { dir: root.join("home"), claude: root.join("claude"), codex: root.join("codex") }
    }

    #[test]
    fn finds_claude_and_codex_session_files_and_ignores_the_rest() {
        let root = tempfile::tempdir().unwrap();
        let paths = paths_in(root.path());
        fs::create_dir_all(paths.claude.join("proj-a").join("subagents")).unwrap();
        fs::write(paths.claude.join("proj-a").join("one.jsonl"), "").unwrap();
        fs::write(paths.claude.join("proj-a").join("notes.txt"), "").unwrap();
        fs::write(paths.claude.join("proj-a").join("subagents").join("nested.jsonl"), "").unwrap();
        fs::create_dir_all(paths.codex.join("2026").join("08").join("25")).unwrap();
        fs::write(paths.codex.join("2026").join("08").join("25").join("rollout-x.jsonl"), "").unwrap();

        let mut names: Vec<String> =
            list_files(&paths).iter().map(|(path, _)| path.file_name().unwrap().to_string_lossy().into_owned()).collect();
        names.sort();
        assert_eq!(names, ["one.jsonl", "rollout-x.jsonl"]);
    }

    #[test]
    fn payload_hides_title_and_text_inside_gzip_and_keeps_routing_fields_open() {
        let record = Record {
            source: "claude_code",
            external_id: "abc".into(),
            title: "Заголовок <script>".into(),
            content: "Текст с кодом: select * from users".into(),
            project_key: "local/demo".into(),
            project_name: "demo".into(),
            branch: None,
            started_at: Some("2026-11-20T10:00:00.000Z".into()),
            last_activity_at: None,
        };
        let body: Value = serde_json::from_str(&build_payload(&record, "pc-1").unwrap()).unwrap();
        assert_eq!(body["source"], "claude_code");
        assert_eq!(body["external_id"], "abc");
        assert_eq!(body["machine"], "pc-1");
        assert_eq!(body["started_at"], "2026-11-20T10:00:00.000Z");
        assert!(body.get("branch").is_none() && body.get("title").is_none() && body.get("content").is_none());

        let packed = base64::engine::general_purpose::STANDARD.decode(body["payload_gz"].as_str().unwrap()).unwrap();
        let mut unpacked = String::new();
        GzDecoder::new(&packed[..]).read_to_string(&mut unpacked).unwrap();
        let inner: Value = serde_json::from_str(&unpacked).unwrap();
        assert_eq!(inner["title"], "Заголовок <script>");
        assert_eq!(inner["content"], "Текст с кодом: select * from users");
    }

    #[test]
    fn status_reads_the_state_and_log_written_by_either_collector() {
        let root = tempfile::tempdir().unwrap();
        let paths = paths_in(root.path());
        assert_eq!(local_status(&paths), (0, None));
        fs::create_dir_all(&paths.dir).unwrap();
        fs::write(paths.state(), r#"{"files":{"a.jsonl":"1:2","b.jsonl":"3:4"}}"#).unwrap();
        fs::write(paths.log(), "2026-11-27T07:12:42.221Z Отправлено: 1, без изменений: 35\n2026-11-27T07:30:00.000Z Отклонено (403): x.jsonl\n").unwrap();
        assert_eq!(local_status(&paths), (2, Some("2026-11-27T07:12:42.221Z".into())));
    }

    #[test]
    fn server_refusals_are_told_apart() {
        assert_eq!(classify(200, None), Outcome::Accepted);
        assert_eq!(classify(401, Some("unauthorized".into())), Outcome::BadToken);
        assert_eq!(classify(403, Some("sync disabled".into())), Outcome::Disabled);
        assert!(matches!(classify(403, None), Outcome::Rejected(reason) if reason.contains("фильтром")));
        assert!(matches!(classify(403, Some("no write access to this space".into())), Outcome::Rejected(_)));
        assert!(matches!(classify(413, Some("request too large".into())), Outcome::Rejected(_)));
        assert!(matches!(classify(500, None), Outcome::Unavailable(_)));
    }

    #[test]
    fn only_an_explicit_answer_turns_sync_off() {
        assert!(!allowed_by(200, &json!({ "sync": false })));
        assert!(allowed_by(200, &json!({ "sync": true })));
        // Прежний сервер не знает такого запроса, а сбой связи не повод молча перестать собирать.
        assert!(allowed_by(405, &Value::Null));
        assert!(allowed_by(500, &json!({ "sync": false })));
        assert!(allowed_by(200, &json!({ "sync": "false" })));
    }

    #[test]
    fn disabled_sync_marks_sessions_seen_without_sending_and_logs_once() {
        let root = tempfile::tempdir().unwrap();
        let paths = paths_in(root.path());
        fs::create_dir_all(paths.claude.join("proj-a")).unwrap();
        let file = paths.claude.join("proj-a").join("one.jsonl");
        fs::write(&file, "{}").unwrap();

        let mut state = json!({ "files": {} });
        let stats = finish_disabled(&paths, &mut state, SyncStats::default());
        assert!(stats.disabled && stats.sent == 0);
        assert_eq!(stats.stopped.as_deref(), Some(DISABLED_NOTE));
        let saved = read_json(&paths.state());
        assert_eq!(saved["files"][file.to_string_lossy().as_ref()], json!(stamp(&file).unwrap()));

        finish_disabled(&paths, &mut state, SyncStats::default());
        let log = fs::read_to_string(paths.log()).unwrap();
        assert_eq!(log.matches(DISABLED_NOTE).count(), 1);
        // Строки «Отправлено» нет: время последней настоящей синхронизации в меню не меняется.
        assert!(!log.contains("Отправлено:"));
    }

    #[test]
    fn exclusions_come_from_the_shared_config_file() {
        let root = tempfile::tempdir().unwrap();
        let paths = paths_in(root.path());
        assert!(exclusions(&paths).is_empty());
        fs::create_dir_all(&paths.dir).unwrap();
        fs::write(paths.config(), r#"{"token":"x","exclude":["FoodFlow",""]}"#).unwrap();
        assert_eq!(exclusions(&paths), ["foodflow"]);
    }
}
