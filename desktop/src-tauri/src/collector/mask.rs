//! Маскировка секретов перед отправкой сессии.
//!
//! Тот же список шаблонов, что в `collector/second-brain-collector.mjs` и в
//! `supabase/functions/_shared/text.ts`. Совпадение трёх реализаций проверяется общим
//! набором строк `collector/test/mask-fixtures.json`.

use regex::{Captures, Regex};
use std::sync::OnceLock;

pub const MASK: &str = "[СКРЫТО]";

/// Шаблон и то, чем заменяется совпадение: `Whole` — всё совпадение целиком,
/// `Keep1` — первая группа остаётся, `Keep12` — остаются первая и вторая группы вокруг маски.
enum Replace {
    Whole,
    Keep1,
    Keep1Space,
    Keep12,
}

// `(?-u:\b)` — граница слова по правилам ASCII, как в JavaScript: иначе ключ сразу после
// кириллической буквы не считался бы началом слова.
fn patterns() -> &'static Vec<(Regex, Replace)> {
    static PATTERNS: OnceLock<Vec<(Regex, Replace)>> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        let b = r"(?-u:\b)";
        let list: Vec<(String, Replace)> = vec![
            (r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----".into(), Replace::Whole),
            (format!(r"{b}sk-ant-[A-Za-z0-9_-]{{20,}}"), Replace::Whole),
            (format!(r"{b}sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{{20,}}"), Replace::Whole),
            (format!(r"{b}(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{{16,}}"), Replace::Whole),
            (format!(r"{b}gh[pousr]_[A-Za-z0-9]{{30,}}"), Replace::Whole),
            (format!(r"{b}github_pat_[A-Za-z0-9_]{{30,}}"), Replace::Whole),
            (format!(r"{b}glpat-[A-Za-z0-9_-]{{20,}}"), Replace::Whole),
            (format!(r"{b}xox[abprs]-[A-Za-z0-9-]{{10,}}"), Replace::Whole),
            (format!(r"{b}AKIA[0-9A-Z]{{16}}{b}"), Replace::Whole),
            (format!(r"{b}AIza[0-9A-Za-z_-]{{35}}{b}"), Replace::Whole),
            (format!(r"{b}npm_[A-Za-z0-9]{{36}}{b}"), Replace::Whole),
            (format!(r"{b}sbr_[0-9a-f]{{64}}{b}"), Replace::Whole),
            (format!(r"{b}sb_secret_[A-Za-z0-9_-]{{20,}}"), Replace::Whole),
            (format!(r"{b}eyJ[A-Za-z0-9_-]{{10,}}\.eyJ[A-Za-z0-9_-]{{10,}}\.[A-Za-z0-9_-]{{10,}}"), Replace::Whole),
            (format!(r"{b}(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{{20,}}"), Replace::Keep1Space),
            (r"(://[^\s:@/]+:)[^\s@/]{3,}(@)".into(), Replace::Keep12),
            (
                format!(r#"({b}[A-Z][A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD)[A-Z0-9_]*\s*=\s*["']?)([^\s"',;`]{{8,}})"#),
                Replace::Keep1,
            ),
            (
                r#"(?i)((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|пароль)[A-Za-z0-9_]*["']?\s*[:=]\s*["']?)([^\s"',;`]{8,})"#.into(),
                Replace::Keep1,
            ),
        ];
        list.into_iter()
            .map(|(source, replace)| (Regex::new(&source).expect("шаблон секрета должен разбираться"), replace))
            .collect()
    })
}

/// Возвращает текст со скрытыми секретами и число скрытых мест.
pub fn mask_secrets(text: &str) -> (String, usize) {
    let mut current = text.to_string();
    let mut masked = 0;
    for (pattern, replace) in patterns() {
        let next = pattern.replace_all(&current, |caps: &Captures| {
            let whole = &caps[0];
            // Уже скрыто сборщиком или предыдущим шаблоном: не трогаем и не считаем.
            if whole.contains(MASK) {
                return whole.to_string();
            }
            masked += 1;
            match replace {
                Replace::Whole => MASK.to_string(),
                Replace::Keep1 => format!("{}{}", &caps[1], MASK),
                Replace::Keep1Space => format!("{} {}", &caps[1], MASK),
                Replace::Keep12 => format!("{}{}{}", &caps[1], MASK, &caps[2]),
            }
        });
        current = next.into_owned();
    }
    (current, masked)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn matches_shared_fixtures() {
        let fixtures: Value =
            serde_json::from_str(include_str!("../../../../collector/test/mask-fixtures.json")).unwrap();
        let cases = fixtures["cases"].as_array().unwrap();
        assert!(cases.len() >= 10);
        for case in cases {
            let input: String = case["parts"].as_array().unwrap().iter().map(|p| p.as_str().unwrap()).collect();
            let (text, masked) = mask_secrets(&input);
            let name = case["name"].as_str().unwrap();
            assert_eq!(text, case["expected"].as_str().unwrap(), "случай: {name}");
            assert_eq!(masked as u64, case["masked"].as_u64().unwrap(), "случай: {name}");
        }
    }

    #[test]
    fn masking_twice_changes_nothing() {
        let (once, count) = mask_secrets("DB_PASSWORD=zyxwvuts87654321 и пароль: qwerty12345");
        assert_eq!(count, 2);
        assert_eq!(mask_secrets(&once), (once.clone(), 0));
    }
}
