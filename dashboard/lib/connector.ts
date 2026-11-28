// Подключение базы к Claude как коннектора и страница, на которой человек разрешает доступ.

// Куда человек вернётся после разрешения. null — адрес не годится: с такой страницы уходить нельзя.
// Зашифрованное соединение обязательно; исключение — возврат в программу на этом же компьютере
// (так входит Claude Code).
export function returnHost(redirect: string): string | null {
  try {
    const url = new URL(redirect);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (url.protocol === "https:" || (url.protocol === "http:" && local)) return url.host;
    return null;
  } catch {
    return null;
  }
}

// Адреса, на которые возвращает сам Claude. Для остальных страница показывает предупреждение.
const CLAUDE_HOSTS = ["claude.ai", "claude.com"];
export const isClaudeHost = (host: string) => CLAUDE_HOSTS.some((known) => host === known || host.endsWith(`.${known}`));
