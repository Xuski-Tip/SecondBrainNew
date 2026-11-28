// Две вещи, общие для сервера и тестов:
// что из инструментов доступно инвестору и как коннектор (Claude и другие клиенты MCP) находит страницу входа.

// Инвестор видит только пересказ работы по назначенным ему проектам.
// Полный текст, поиск по тексту, список хранилищ и запись ему не выдаются.
export const INVESTOR_TOOLS = ["list_projects", "project_context", "list_knowledge"];

export function toolsFor<T extends { name: string }>(tools: T[], investor: boolean): T[] {
  return investor ? tools.filter((tool) => INVESTOR_TOOLS.includes(tool.name)) : tools;
}

export const INVESTOR_INSTRUCTIONS =
  "База знаний о ходе работы над проектами. Пользователь — инвестор: ему открыты только назначенные проекты " +
  "и только пересказ работы по ним. На вопросы «как идёт работа» и «какие сейчас задачи» вызывай list_projects, " +
  "затем project_context по нужному проекту; для отбора решений, задач и исправлений — list_knowledge. " +
  "Отвечай простым языком, без технических подробностей, и не выдумывай того, чего нет в ответе базы: " +
  "если по проекту давно нет записей, так и скажи и назови дату последней.";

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
