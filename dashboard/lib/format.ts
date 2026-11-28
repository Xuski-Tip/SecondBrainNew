// Источники записей: подпись и место в фиксированном порядке цветов графика.
// Цвет закреплён за источником, а не за его местом в списке: фильтр не перекрашивает остальных.
export const SOURCES: Record<string, { label: string; slot: number }> = {
  claude_code: { label: "Claude Code", slot: 1 },
  codex: { label: "Codex", slot: 2 },
  agent: { label: "Заметки агентов", slot: 3 },
  manual: { label: "Заметки вручную", slot: 4 },
  gdrive: { label: "Google Drive", slot: 5 },
  github: { label: "GitHub", slot: 6 },
  gmail: { label: "Почта", slot: 7 },
  notion: { label: "Notion", slot: 8 },
};

export const sourceLabel = (source: string) => SOURCES[source]?.label ?? source;
// Источник без своего цвета рисуется нейтральным «прочим».
export const sourceColor = (source: string) =>
  SOURCES[source] ? `var(--series-${SOURCES[source].slot})` : "var(--series-other)";

export const KIND_LABEL: Record<string, string> = { decision: "Решения", task: "Задачи", fix: "Исправления" };

const dateTime = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "short" });
const dateOnly = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium" });
const numbers = new Intl.NumberFormat("ru-RU");

export const formatDateTime = (iso: string | null | undefined) => (iso ? dateTime.format(new Date(iso)) : "—");
export const formatDate = (iso: string | null | undefined) => (iso ? dateOnly.format(new Date(iso)) : "—");
export const formatNumber = (value: number) => numbers.format(value);

export function ago(iso: string | null | undefined): string {
  if (!iso) return "никогда";
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (minutes < 1) return "только что";
  if (minutes < 60) return `${minutes} мин назад`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} ч назад`;
  return `${Math.round(hours / 24)} дн назад`;
}

// «1 запись», «3 записи», «5 записей».
export function plural(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  const word = mod10 === 1 && mod100 !== 11 ? one : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? few : many;
  return `${formatNumber(n)} ${word}`;
}
