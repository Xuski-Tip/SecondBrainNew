// В готовой сборке под Windows не открывать окно консоли.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agents;
mod api;
mod bridge;
mod collector;
mod store;

use collector::sync::{self, Paths, SyncStats};
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, RunEvent, State, Url, WebviewUrl, WebviewWindowBuilder, Wry};
use tauri_plugin_autostart::ManagerExt;

const SYNC_EVERY: Duration = Duration::from_secs(15 * 60);

/// Адрес встроенной страницы входа: на Windows встроенные страницы отдаются по http, на остальных системах по своей схеме.
#[cfg(windows)]
const LOGIN_PAGE: &str = "http://tauri.localhost/index.html";
#[cfg(not(windows))]
const LOGIN_PAGE: &str = "tauri://localhost/index.html";

#[derive(Default)]
struct AppState {
    syncing: AtomicBool,
    /// Сессия, полученная при входе: один раз передаётся окну с сайтом, чтобы не входить дважды.
    pending_session: Mutex<Option<api::Session>>,
    status_item: Mutex<Option<MenuItem<Wry>>>,
    sync_item: Mutex<Option<MenuItem<Wry>>>,
}

#[derive(Serialize)]
struct Status {
    signed_in: bool,
    email: String,
    sessions: usize,
    last_sync: Option<String>,
    syncing: bool,
    claude: String,
    codex: String,
    chat: String,
    autostart: bool,
}

fn outcome_text(outcome: agents::Outcome) -> &'static str {
    match outcome {
        agents::Outcome::Connected => "connected",
        agents::Outcome::NotInstalled => "not_installed",
        agents::Outcome::Failed => "failed",
    }
}

fn status_of(app: &AppHandle) -> Status {
    let state = app.state::<AppState>();
    let paths = Paths::for_user();
    let (sessions, last_sync) = paths.as_ref().map(sync::local_status).unwrap_or((0, None));
    let profile = paths.as_ref().map(|p| store::load_profile(&p.dir)).unwrap_or_default();
    Status {
        signed_in: store::load_secret(store::COLLECTOR_TOKEN).is_some(),
        email: profile.email,
        sessions,
        last_sync,
        syncing: state.syncing.load(Ordering::SeqCst),
        claude: profile.claude,
        codex: profile.codex,
        chat: profile.chat,
        autostart: app.autolaunch().is_enabled().unwrap_or(false),
    }
}

fn tray_status_text(status: &Status) -> String {
    if !status.signed_in {
        return "Вход не выполнен".into();
    }
    match &status.last_sync {
        // Время в журнале записано по Гринвичу; в меню показываем местное.
        Some(stamp) => match chrono::DateTime::parse_from_rfc3339(stamp) {
            Ok(time) => format!("Сессий в базе: {} · {}", status.sessions, time.with_timezone(&chrono::Local).format("%d.%m %H:%M")),
            Err(_) => format!("Сессий в базе: {}", status.sessions),
        },
        None => "Синхронизаций ещё не было".into(),
    }
}

fn refresh_tray(app: &AppHandle) {
    let state = app.state::<AppState>();
    let status = status_of(app);
    if let Some(item) = state.status_item.lock().unwrap().as_ref() {
        let _ = item.set_text(tray_status_text(&status));
    }
    if let Some(item) = state.sync_item.lock().unwrap().as_ref() {
        let _ = item.set_text(if status.syncing { "Синхронизация идёт…" } else { "Синхронизировать сейчас" });
        let _ = item.set_enabled(status.signed_in && !status.syncing);
    };
}

/// Отправляет новые сессии. Возвращает `None`, если вход не выполнен или отправка уже идёт.
fn run_sync(app: &AppHandle) -> Option<SyncStats> {
    let state = app.state::<AppState>();
    let (Some(token), Some(paths)) = (store::load_secret(store::COLLECTOR_TOKEN), Paths::for_user()) else { return None };
    if state.syncing.swap(true, Ordering::SeqCst) {
        return None;
    }
    refresh_tray(app);
    let stats = sync::run(&paths, &token);
    state.syncing.store(false, Ordering::SeqCst);
    refresh_tray(app);
    Some(stats)
}

fn sync_in_background(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || run_sync(&app));
}

/// Окно приложения ходит только по своим страницам и по сайту базы: чужой сайт в нём не откроется.
fn allowed_navigation(url: &Url) -> bool {
    match url.scheme() {
        "tauri" | "about" => true,
        "http" | "https" if url.host_str() == Some("tauri.localhost") => true,
        "https" => Url::parse(api::SITE_URL).is_ok_and(|site| site.origin() == url.origin()),
        _ => false,
    }
}

/// Единственное окно. Пока вход не выполнен, в нём форма входа; после входа — сайт базы целиком.
/// Окно создаётся по требованию и уничтожается при закрытии: пока оно закрыто,
/// встроенный браузерный движок не работает и приложение занимает в памяти только себя.
fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        return;
    }
    // На Windows создание окна прямо из обработчика нажатия или команды подвешивает приложение
    // (окно остаётся пустым), поэтому окно создаётся из отдельного потока.
    let app = app.clone();
    std::thread::spawn(move || {
        if app.get_webview_window("main").is_some() {
            return;
        }
        let url = if store::load_secret(store::COLLECTOR_TOKEN).is_some() {
            let session = app.state::<AppState>().pending_session.lock().unwrap().take();
            match api::dashboard_url(session.as_ref()).parse() {
                Ok(url) => WebviewUrl::External(url),
                Err(_) => WebviewUrl::App("index.html".into()),
            }
        } else {
            WebviewUrl::App("index.html".into())
        };
        let _ = WebviewWindowBuilder::new(&app, "main", url)
            .title("SBRezat")
            .inner_size(1280.0, 860.0)
            .min_inner_size(720.0, 520.0)
            .on_navigation(allowed_navigation)
            .build();
    });
}

/// После входа то же окно переходит с формы входа на сайт базы. Сессия передаётся сайту один раз,
/// в той части адреса, которая не уходит на сервер, чтобы не вводить пароль второй раз.
fn open_base(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else { return show_main(app) };
    let session = app.state::<AppState>().pending_session.lock().unwrap().take();
    if let Ok(url) = api::dashboard_url(session.as_ref()).parse() {
        let _ = window.navigate(url);
    }
}

/// Прежний сборщик для командной строки отправлял бы те же сессии второй раз:
/// убираем его задачу из планировщика и его значок.
#[cfg(windows)]
fn disable_cli_collector() {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let quiet = |program: &str, args: &[&str]| {
        let _ = Command::new(program).args(args).creation_flags(CREATE_NO_WINDOW).output();
    };
    quiet("schtasks", &["/Delete", "/F", "/TN", "SecondBrainCollector"]);
    quiet("reg", &["delete", r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run", "/v", "SecondBrainTray", "/f"]);
    quiet(
        "powershell",
        &[
            "-NoProfile",
            "-Command",
            "Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { $_.CommandLine -like '*.second-brain*tray.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }",
        ],
    );
}

#[cfg(not(windows))]
fn disable_cli_collector() {
    use std::process::{Command, Stdio};
    // Убираем строку сборщика из расписания cron, остальные строки не трогаем.
    let Ok(output) = Command::new("crontab").arg("-l").output() else { return };
    let current = String::from_utf8_lossy(&output.stdout);
    if !current.contains("# second-brain-collector") {
        return;
    }
    let kept: String = current.lines().filter(|line| !line.contains("# second-brain-collector")).map(|line| format!("{line}\n")).collect();
    if let Ok(mut child) = Command::new("crontab").arg("-").stdin(Stdio::piped()).spawn() {
        if let Some(stdin) = child.stdin.as_mut() {
            let _ = std::io::Write::write_all(stdin, kept.as_bytes());
        }
        let _ = child.wait();
    }
}

/// Подключает обычный чат приложения Claude: он запускает это же приложение в режиме моста.
fn connect_chat() -> String {
    let outcome = match std::env::current_exe().ok().and_then(|path| path.to_str().map(str::to_string)) {
        Some(command) => agents::connect_chat(&agents::chat_dirs(), &command),
        None => agents::Outcome::Failed,
    };
    outcome_text(outcome).into()
}

/// Приложение Claude сохраняет свои настройки целиком и может стереть запись о базе; после переустановки
/// SBRezat меняется и путь к нему. Поэтому запись проверяется при запуске и перед каждой отправкой сессий.
fn keep_chat_connected() {
    if store::load_secret(store::AGENT_TOKEN).is_none() {
        return;
    }
    let Some(paths) = Paths::for_user() else { return };
    let mut profile = store::load_profile(&paths.dir);
    let chat = connect_chat();
    if profile.chat != chat {
        profile.chat = chat;
        store::save_profile(&paths.dir, &profile);
    }
}

/// Вход: проверка пароля, выпуск токенов, сохранение и подключение агентов.
fn sign_in_blocking(email: &str, password: &str) -> Result<api::Session, String> {
    let paths = Paths::for_user().ok_or("Не удалось найти домашнюю папку пользователя.")?;
    let home = dirs::home_dir().ok_or("Не удалось найти домашнюю папку пользователя.")?;
    let session = api::sign_in(email, password)?;

    let host = sync::machine_name();
    let collector_name = format!("Приложение на {host}: сборщик");
    let agent_name = format!("Приложение на {host}: агенты");
    api::revoke_tokens_named(&session.access_token, &collector_name);
    api::revoke_tokens_named(&session.access_token, &agent_name);
    let collector_token = api::create_token(&session.access_token, &collector_name)?;
    let agent_token = api::create_token(&session.access_token, &agent_name)?;

    store::save_secret(store::COLLECTOR_TOKEN, &collector_token)?;
    store::save_secret(store::AGENT_TOKEN, &agent_token)?;
    store::save_profile(
        &paths.dir,
        &store::Profile {
            email: session.email.clone(),
            claude: outcome_text(agents::connect_claude(&home, &agent_token)).into(),
            codex: outcome_text(agents::connect_codex(&home, &agent_token)).into(),
            chat: connect_chat(),
        },
    );
    disable_cli_collector();
    Ok(session)
}

#[tauri::command]
fn get_status(app: AppHandle) -> Status {
    status_of(&app)
}

#[tauri::command]
async fn sign_in(app: AppHandle, state: State<'_, AppState>, email: String, password: String) -> Result<(), String> {
    let email = email.trim().to_string();
    if email.is_empty() || password.is_empty() {
        return Err("Введите email и пароль.".into());
    }
    // Сетевые обращения блокирующие, поэтому выполняются в отдельном потоке, а не в потоке интерфейса.
    let session = tauri::async_runtime::spawn_blocking(move || sign_in_blocking(&email, &password))
        .await
        .map_err(|_| "Вход прервался. Попробуйте ещё раз.".to_string())??;
    *state.pending_session.lock().unwrap() = Some(session);
    let _ = app.autolaunch().enable();
    refresh_tray(&app);
    sync_in_background(&app);
    open_base(&app);
    Ok(())
}

/// Отправка по кнопке: отвечает, когда отправка закончилась. `None` значит, что она уже шла.
#[tauri::command]
async fn sync_now(app: AppHandle) -> Result<Option<SyncStats>, String> {
    tauri::async_runtime::spawn_blocking(move || run_sync(&app))
        .await
        .map_err(|_| "Синхронизация прервалась. Попробуйте ещё раз.".to_string())
}

#[tauri::command]
fn set_autostart(app: AppHandle, enabled: bool) -> Status {
    let _ = if enabled { app.autolaunch().enable() } else { app.autolaunch().disable() };
    status_of(&app)
}

#[tauri::command]
fn sign_out(app: AppHandle, state: State<'_, AppState>) {
    store::delete_secret(store::COLLECTOR_TOKEN);
    store::delete_secret(store::AGENT_TOKEN);
    *state.pending_session.lock().unwrap() = None;
    if let Some(home) = dirs::home_dir() {
        agents::disconnect(&home);
    }
    agents::disconnect_chat(&agents::chat_dirs());
    if let Some(paths) = Paths::for_user() {
        store::save_profile(&paths.dir, &store::Profile::default());
    }
    refresh_tray(&app);
    // Окно возвращается с сайта базы на форму входа.
    if let (Some(window), Ok(url)) = (app.get_webview_window("main"), LOGIN_PAGE.parse()) {
        let _ = window.navigate(url);
    }
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let status = MenuItem::with_id(app, "status", "SBRezat", false, None::<&str>)?;
    let sync = MenuItem::with_id(app, "sync", "Синхронизировать сейчас", true, None::<&str>)?;
    let window = MenuItem::with_id(app, "window", "Открыть SBRezat", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Выйти из приложения", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[&status, &PredefinedMenuItem::separator(app)?, &window, &sync, &PredefinedMenuItem::separator(app)?, &quit],
    )?;

    let state = app.state::<AppState>();
    *state.status_item.lock().unwrap() = Some(status);
    *state.sync_item.lock().unwrap() = Some(sync);

    let mut tray = TrayIconBuilder::with_id("main")
        .tooltip("SBRezat")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "sync" => sync_in_background(app),
            "window" => show_main(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                show_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

fn main() {
    // Запуск чатом Claude в режиме моста: без окна, значка и второго экземпляра.
    if std::env::args().any(|arg| arg == bridge::FLAG) {
        return bridge::run();
    }
    tauri::Builder::default()
        // Повторный запуск не создаёт второй значок, а показывает окно уже работающего приложения.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_main(app)))
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, Some(vec!["--hidden"])))
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![get_status, sign_in, sync_now, set_autostart, sign_out])
        .setup(|app| {
            let handle = app.handle().clone();
            // При запуске вместе с системой окно не показывается: приложение сидит в значке.
            let hidden = std::env::args().any(|arg| arg == "--hidden") && store::load_secret(store::COLLECTOR_TOKEN).is_some();
            if !hidden {
                show_main(&handle);
            }

            build_tray(&handle)?;
            refresh_tray(&handle);

            // Расписание: первая отправка вскоре после запуска, дальше каждые 15 минут.
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(20));
                loop {
                    keep_chat_connected();
                    run_sync(&handle);
                    std::thread::sleep(SYNC_EVERY);
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("приложение не смогло запуститься")
        .run(|_app, event| {
            // Закрытие последнего окна не завершает приложение: сборщик продолжает работать из значка.
            // Явный выход через меню значка приходит с кодом и проходит.
            if let RunEvent::ExitRequested { api, code, .. } = event {
                if code.is_none() {
                    api.prevent_exit();
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn status(signed_in: bool, sessions: usize, last_sync: Option<&str>) -> Status {
        Status {
            signed_in,
            email: String::new(),
            sessions,
            last_sync: last_sync.map(str::to_string),
            syncing: false,
            claude: String::new(),
            codex: String::new(),
            chat: String::new(),
            autostart: false,
        }
    }

    #[test]
    fn window_opens_only_its_own_pages_and_the_base_site() {
        let allowed = |address: &str| allowed_navigation(&Url::parse(address).unwrap());
        assert!(allowed(LOGIN_PAGE));
        assert!(allowed("tauri://localhost/index.html"));
        assert!(allowed(api::SITE_URL));
        assert!(allowed(&format!("{}/records/abc#access_token=x", api::SITE_URL)));
        assert!(!allowed("https://example.com/"));
        assert!(!allowed(&format!("{}.example.com/", api::SITE_URL)));
        assert!(!allowed(&api::SITE_URL.replace("https://", "http://")));
        assert!(!allowed("file:///C:/Windows/win.ini"));
    }

    #[test]
    fn tray_line_describes_each_state() {
        assert_eq!(tray_status_text(&status(false, 5, None)), "Вход не выполнен");
        assert_eq!(tray_status_text(&status(true, 0, None)), "Синхронизаций ещё не было");
        let line = tray_status_text(&status(true, 36, Some("2026-11-27T07:12:42.221Z")));
        assert!(line.starts_with("Сессий в базе: 36 · "), "{line}");
        assert_eq!(tray_status_text(&status(true, 3, Some("не дата"))), "Сессий в базе: 3");
    }
}
