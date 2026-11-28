// Команды приложения перечислены явно: после этого страница может вызвать только те из них,
// которые разрешены ей в папке capabilities.
const COMMANDS: &[&str] = &["get_status", "sign_in", "sync_now", "set_autostart", "sign_out"];

fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)))
        .expect("не удалось подготовить сборку приложения");
}
