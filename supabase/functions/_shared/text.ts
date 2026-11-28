// Общая обработка текста для edge-функций. Здесь нет обращений к Deno и к сети,
// поэтому модуль проверяется обычными тестами (tests/shared.test.mjs).

export const MASK = "[СКРЫТО]";

// Тот же список, что в collector/second-brain-collector.mjs: сборщик скрывает секреты
// до отправки, сервер повторяет это на случай устаревшего сборщика.
const SECRET_PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, MASK],
  [/\bsk-ant-[A-Za-z0-9_-]{20,}/g, MASK],
  [/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}/g, MASK],
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g, MASK],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/g, MASK],
  [/\bgithub_pat_[A-Za-z0-9_]{30,}/g, MASK],
  [/\bglpat-[A-Za-z0-9_-]{20,}/g, MASK],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, MASK],
  [/\bAKIA[0-9A-Z]{16}\b/g, MASK],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, MASK],
  [/\bnpm_[A-Za-z0-9]{36}\b/g, MASK],
  [/\bsbr_[0-9a-f]{64}\b/g, MASK],
  [/\bsb_secret_[A-Za-z0-9_-]{20,}/g, MASK],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, MASK],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{20,}/g, `$1 ${MASK}`],
  [/(:\/\/[^\s:@\/]+:)[^\s@\/]{3,}(@)/g, `$1${MASK}$2`],
  [/(\b[A-Z][A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD)[A-Z0-9_]*\s*=\s*["']?)([^\s"',;`]{8,})/g, `$1${MASK}`],
  [/((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|пароль)[A-Za-z0-9_]*["']?\s*[:=]\s*["']?)([^\s"',;`]{8,})/gi, `$1${MASK}`],
];

export function maskSecrets(text: string): { text: string; masked: number } {
  let masked = 0;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    text = text.replace(pattern, (...args) => {
      const match = args[0] as string;
      if (match.includes(MASK)) return match; // уже скрыто сборщиком или прошлым шаблоном
      masked += 1;
      return replacement.replace(/\$(\d)/g, (_, n) => args[Number(n)] ?? "");
    });
  }
  return { text, masked };
}

// Делит текст на фрагменты для поиска: по абзацам, длинные абзацы режутся по границе слова.
export function chunkText(text: string, size = 1_200): string[] {
  const chunks: string[] = [];
  let current = "";
  const push = () => {
    if (current.trim()) chunks.push(current.trim());
    current = "";
  };
  for (const paragraph of text.split(/\n\s*\n/)) {
    let rest = paragraph.trim();
    if (!rest) continue;
    if (current && current.length + rest.length + 2 > size) push();
    while (rest.length > size) {
      push();
      let cut = rest.lastIndexOf(" ", size);
      if (cut < size / 2) cut = size;
      chunks.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    current = current ? `${current}\n\n${rest}` : rest;
  }
  push();
  return chunks;
}
