//! Хранение на компьютере: токены — в защищённом хранилище системы
//! (Диспетчер учётных данных Windows, Связка ключей macOS), прочее — в обычном файле.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;

const SERVICE: &str = "second-brain-desktop";
pub const COLLECTOR_TOKEN: &str = "collector-token";
pub const AGENT_TOKEN: &str = "agent-token";

pub fn save_secret(name: &str, value: &str) -> Result<(), String> {
    keyring::Entry::new(SERVICE, name)
        .and_then(|entry| entry.set_password(value))
        .map_err(|_| "Не удалось сохранить токен в защищённом хранилище системы.".to_string())
}

pub fn load_secret(name: &str) -> Option<String> {
    keyring::Entry::new(SERVICE, name).ok()?.get_password().ok().filter(|value| !value.is_empty())
}

pub fn delete_secret(name: &str) {
    if let Ok(entry) = keyring::Entry::new(SERVICE, name) {
        let _ = entry.delete_credential();
    }
}

/// Несекретные сведения о входе: чтобы показать их в окне без обращения к серверу.
#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq)]
pub struct Profile {
    #[serde(default)]
    pub email: String,
    #[serde(default)]
    pub claude: String,
    #[serde(default)]
    pub codex: String,
    /// Обычный чат приложения Claude.
    #[serde(default)]
    pub chat: String,
}

pub fn load_profile(dir: &Path) -> Profile {
    fs::read_to_string(dir.join("desktop.json"))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

pub fn save_profile(dir: &Path, profile: &Profile) {
    let _ = fs::create_dir_all(dir);
    if let Ok(text) = serde_json::to_string_pretty(profile) {
        let _ = fs::write(dir.join("desktop.json"), text);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_survives_a_round_trip_and_defaults_when_missing_or_broken() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(load_profile(dir.path()), Profile::default());
        let profile = Profile { email: "a@b.c".into(), claude: "connected".into(), codex: "not_installed".into(), chat: "connected".into() };
        save_profile(dir.path(), &profile);
        assert_eq!(load_profile(dir.path()), profile);
        fs::write(dir.path().join("desktop.json"), "{ сломано").unwrap();
        assert_eq!(load_profile(dir.path()), Profile::default());
    }
}
