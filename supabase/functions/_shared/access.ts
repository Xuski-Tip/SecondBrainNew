// Две вещи, общие для сервера и тестов:
// что из инструментов доступно инвестору и как коннектор (Claude и другие клиенты MCP) находит страницу входа.

// Инвестор видит всё по назначенным ему проектам: пересказ работы и полный текст записей.
// Остальные проекты, поиск по тексту всей базы, список хранилищ и запись ему не выдаются.
export const INVESTOR_TOOLS = ["list_projects", "project_context", "list_knowledge", "list_documents", "get_document"];

export function toolsFor<T extends { name: string }>(tools: T[], investor: boolean): T[] {
  return investor ? tools.filter((tool) => INVESTOR_TOOLS.includes(tool.name)) : tools;
}

export const INVESTOR_INSTRUCTIONS =
  "База знаний о ходе работы над проектами. Пользователь — инвестор: ему открыты только назначенные проекты. " +
  "На вопросы «как идёт работа» и «какие сейчас задачи» вызывай list_projects, " +
  "затем project_context по нужному проекту; для отбора решений, задач и исправлений — list_knowledge. " +
  "Если нужны подробности, которых нет в пересказе, найди запись через list_documents и прочитай её через get_document: " +
  "длинная запись приходит частями, следующую часть запрашивай с offset из поля next_offset. " +
  "Отвечай простым языком, без технических подробностей, и не выдумывай того, чего нет в ответе базы: " +
  "если по проекту давно нет записей, так и скажи и назови дату последней.";

// Запись сессии бывает в сотни тысяч знаков: целиком она не помещается в чат, поэтому отдаётся частями.
export const RECORD_PART_CHARS = 20_000;
export const RECORD_PART_MAX = 50_000;

export function recordPart(content: string, offset: number, size: number) {
  const start = Math.min(Math.max(offset, 0), content.length);
  const end = Math.min(start + Math.min(Math.max(size, 1), RECORD_PART_MAX), content.length);
  return { content: content.slice(start, end), content_chars_total: content.length, next_offset: end < content.length ? end : null };
}

// Отказ сборщику, когда администратор выключил пользователю синхронизацию. Сборщики узнают отказ
// по этому тексту: останавливаются и не помечают сессии отправленными.
export const SYNC_DISABLED = "sync disabled";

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
