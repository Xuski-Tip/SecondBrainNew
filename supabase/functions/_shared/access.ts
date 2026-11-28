// Две вещи, общие для сервера и тестов:
// что из инструментов доступно инвестору и как коннектор (Claude и другие клиенты MCP) находит страницу входа.

// Инвестор видит только пересказ работы по назначенным ему проектам.
// Поиск по тексту, список хранилищ и запись ему не выдаются никогда.
export const INVESTOR_TOOLS = ["list_projects", "project_context", "list_knowledge"];
// Полный текст записей назначенных проектов: только если администратор разрешил это отдельной настройкой.
export const INVESTOR_RECORD_TOOLS = ["list_documents", "get_document"];

// null — участник команды, "summary" — инвестор с пересказом, "records" — инвестор с полным текстом записей.
export type InvestorLevel = "summary" | "records" | null;

// Значение из базы. Всё непонятное считается самым узким уровнем инвестора, а не полным доступом.
export function investorLevel(value: unknown): InvestorLevel {
  if (value === null || value === undefined) return null;
  return value === "records" ? "records" : "summary";
}

export function investorTools(level: InvestorLevel): string[] {
  return level === "records" ? [...INVESTOR_TOOLS, ...INVESTOR_RECORD_TOOLS] : level === "summary" ? INVESTOR_TOOLS : [];
}

export function toolsFor<T extends { name: string }>(tools: T[], level: InvestorLevel): T[] {
  if (level === null) return tools;
  const allowed = investorTools(level);
  return tools.filter((tool) => allowed.includes(tool.name));
}

// Запись сессии бывает в сотни тысяч знаков: целиком она не помещается в чат, поэтому отдаётся частями.
export const RECORD_PART_CHARS = 20_000;
export const RECORD_PART_MAX = 50_000;

export function recordPart(content: string, offset: number, size: number) {
  const start = Math.min(Math.max(offset, 0), content.length);
  const end = Math.min(start + Math.min(Math.max(size, 1), RECORD_PART_MAX), content.length);
  return { content: content.slice(start, end), content_chars_total: content.length, next_offset: end < content.length ? end : null };
}

export function investorInstructions(level: InvestorLevel): string {
  return "База знаний о ходе работы над проектами. Пользователь — инвестор: ему открыты только назначенные проекты" +
    (level === "records" ? ". " : " и только пересказ работы по ним. ") +
    "На вопросы «как идёт работа» и «какие сейчас задачи» вызывай list_projects, " +
    "затем project_context по нужному проекту; для отбора решений, задач и исправлений — list_knowledge. " +
    (level === "records"
      ? "Если нужны подробности, которых нет в пересказе, найди запись через list_documents и прочитай её через get_document: " +
        "длинная запись приходит частями, следующую часть запрашивай с offset из поля next_offset. "
      : "") +
    "Отвечай простым языком, без технических подробностей, и не выдумывай того, чего нет в ответе базы: " +
    "если по проекту давно нет записей, так и скажи и назови дату последней.";
}

// Адрес сервера в том виде, в каком его вставляют в коннектор. Клиент сверяет его с полем resource буква в букву.
export function mcpUrl(supabaseUrl: string): string {
  return `${supabaseUrl.replace(/\/+$/, "")}/functions/v1/mcp`;
}

export const METADATA_PATH = "/.well-known/oauth-protected-resource";

// Описание сервера для клиента (RFC 9728): где входить. Вход выполняет Supabase Auth на тех же учётных записях.
export function resourceMetadata(supabaseUrl: string) {
  return {
    resource: mcpUrl(supabaseUrl),
    authorization_servers: [`${supabaseUrl.replace(/\/+$/, "")}/auth/v1`],
    bearer_methods_supported: ["header"],
    scopes_supported: ["email"],
    resource_name: "Second Brain",
  };
}

// Заголовок ответа 401: по нему клиент понимает, что нужен вход, и узнаёт адрес описания.
export function wwwAuthenticate(supabaseUrl: string): string {
  return `Bearer resource_metadata="${mcpUrl(supabaseUrl)}${METADATA_PATH}"`;
}
