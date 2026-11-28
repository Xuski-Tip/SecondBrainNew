// Разбор ответа модели в карточку записи. Без обращений к Deno и к сети: проверяется тестами.

const HEAD_CHARS = 8_000;
const TAIL_CHARS = 16_000;

// Длинную запись целиком модель не читает: начало задаёт тему, конец содержит итог.
export function excerpt(content: string): string {
  if (content.length <= HEAD_CHARS + TAIL_CHARS) return content;
  return `${content.slice(0, HEAD_CHARS)}\n\n…[середина пропущена]…\n\n${content.slice(-TAIL_CHARS)}`;
}

function strings(value: unknown, maxItems: number, maxChars: number): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim().slice(0, maxChars))
    .filter((item) => item.length > 0)
    .slice(0, maxItems);
}

// Ответ модели не считается доверенным: берём только ожидаемые поля и ограничиваем размеры.
export function parseCard(raw: string, fallbackTitle: string): Record<string, unknown> {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("model returned no JSON");
  const data = JSON.parse(raw.slice(start, end + 1));
  const summary = typeof data.summary === "string" ? data.summary.trim().slice(0, 1500) : "";
  if (!summary) throw new Error("model returned no summary");
  const title = typeof data.title === "string" && data.title.trim() ? data.title.trim().slice(0, 200) : fallbackTitle;
  return {
    title,
    summary,
    questions: strings(data.questions, 8, 200),
    keywords: strings(data.keywords, 15, 60),
    decisions: strings(data.decisions, 10, 400),
    tasks: strings(data.tasks, 10, 400),
    fixes: strings(data.fixes, 10, 400),
  };
}
