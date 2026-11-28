//! Определение проекта по рабочей папке сессии.
//! Ключ одинаков у всех участников: адрес git-репозитория, а если его нет — имя папки.

use regex::Regex;
use std::fs;
use std::path::Path;
use std::sync::OnceLock;

#[derive(Debug, Clone, PartialEq)]
pub struct Project {
    pub key: String,
    pub name: String,
}

fn no_project() -> Project {
    Project { key: "local/без-проекта".into(), name: "Без проекта".into() }
}

/// git-адрес → "host/owner/repo" без протокола, логина и токена.
pub fn normalize_remote(url: &str) -> String {
    static SSH: OnceLock<Regex> = OnceLock::new();
    static SCHEME: OnceLock<Regex> = OnceLock::new();
    static USER: OnceLock<Regex> = OnceLock::new();
    static GIT: OnceLock<Regex> = OnceLock::new();
    let git = GIT.get_or_init(|| Regex::new(r"(?i)\.git$").unwrap());
    let mut value = git.replace(url.trim(), "").into_owned();
    let ssh = SSH.get_or_init(|| Regex::new(r"^[^@\s]+@([^:\s]+):(.+)$").unwrap());
    if let Some(caps) = ssh.captures(&value) {
        value = format!("{}/{}", &caps[1], &caps[2]);
    }
    let scheme = SCHEME.get_or_init(|| Regex::new(r"(?i)^[a-z+]+://").unwrap());
    value = scheme.replace(&value, "").into_owned();
    let user = USER.get_or_init(|| Regex::new(r"^[^@/]*@").unwrap());
    user.replace(&value, "").to_lowercase()
}

pub fn project_of(cwd: Option<&str>) -> Project {
    static ROOT: OnceLock<Regex> = OnceLock::new();
    static ORIGIN: OnceLock<Regex> = OnceLock::new();
    let Some(cwd) = cwd else { return no_project() };
    // Нет папки или сессия запущена из корня диска: проекта у неё нет.
    if ROOT.get_or_init(|| Regex::new(r"(?i)^([a-z]:)?[\\/]*$").unwrap()).is_match(cwd) {
        return no_project();
    }

    let origin = ORIGIN.get_or_init(|| Regex::new(r#"\[remote "origin"\][^\[]*?url\s*=\s*(\S+)"#).unwrap());
    let mut dir = Some(Path::new(cwd));
    for _ in 0..8 {
        let Some(current) = dir else { break };
        if let Ok(config) = fs::read_to_string(current.join(".git").join("config")) {
            if let Some(caps) = origin.captures(&config) {
                let key = normalize_remote(&caps[1]);
                let name = key.rsplit('/').next().filter(|s| !s.is_empty()).unwrap_or(&key).to_string();
                return Project { key, name };
            }
        }
        dir = current.parent();
    }

    // Имя папки берём из строки, а не через Path: сессия могла быть записана на другой системе.
    let trimmed = cwd.trim_end_matches(['/', '\\']);
    let name = trimmed.rsplit(['/', '\\']).next().filter(|s| !s.is_empty()).unwrap_or("Без проекта");
    Project { key: format!("local/{}", name.to_lowercase()), name: name.to_string() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn different_spellings_of_one_repository_give_one_key() {
        for url in ["https://github.com/Acme/Shop.git", "git@github.com:Acme/Shop.git", "ssh://git@github.com/Acme/Shop"] {
            assert_eq!(normalize_remote(url), "github.com/acme/shop", "{url}");
        }
    }

    #[test]
    fn login_and_token_are_dropped_from_the_address() {
        let url = format!("https://user:{}@github.com/acme/shop.git", "x".repeat(40));
        assert_eq!(normalize_remote(&url), "github.com/acme/shop");
    }

    #[test]
    fn no_folder_or_drive_root_means_no_project() {
        for cwd in [None, Some(""), Some("C:\\"), Some("/"), Some("e:")] {
            assert_eq!(project_of(cwd).key, "local/без-проекта", "{cwd:?}");
        }
    }

    #[test]
    fn project_comes_from_git_remote_even_from_a_nested_folder() {
        let root = tempfile::tempdir().unwrap();
        let deep = root.path().join("src").join("deep");
        fs::create_dir_all(&deep).unwrap();
        fs::create_dir_all(root.path().join(".git")).unwrap();
        fs::write(
            root.path().join(".git").join("config"),
            "[core]\n\tbare = false\n[remote \"origin\"]\n\turl = git@github.com:Acme/Shop.git\n",
        )
        .unwrap();
        assert_eq!(
            project_of(deep.to_str()),
            Project { key: "github.com/acme/shop".into(), name: "shop".into() }
        );
    }

    #[test]
    fn folder_name_is_used_without_a_repository() {
        assert_eq!(
            project_of(Some("C:\\Users\\me\\Documents\\Мой Проект\\")),
            Project { key: "local/мой проект".into(), name: "Мой Проект".into() }
        );
        assert_eq!(project_of(Some("/work/demo-shop")).name, "demo-shop");
    }
}
