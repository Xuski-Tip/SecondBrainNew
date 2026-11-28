import { createClient } from "@supabase/supabase-js";

// Публичные значения. Publishable-ключ предназначен для браузера:
// доступ к данным ограничивают правила RLS в базе, а не секретность ключа.
export const SUPABASE_URL = "https://zfrtaexjofgxkzhqgrmz.supabase.co";
const SUPABASE_KEY = "sb_publishable_BQJ3o50FnF9SZ3oRvunk6w__RVYgrJu";

export const MCP_URL = `${SUPABASE_URL}/functions/v1/mcp`;
export const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

export const SHARED_SPACE_ID = "00000000-0000-0000-0000-000000000001";

// Действия администратора. Право на них проверяет сервер, а не интерфейс.
export async function adminCall<T>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
  const { data } = await supabase.auth.getSession();
  if (!data.session) throw new Error("Сессия истекла, войдите заново.");
  const res = await fetch(`${SUPABASE_URL}/functions/v1/admin`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${data.session.access_token}` },
    body: JSON.stringify({ action, ...payload }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || "Сервер недоступен, попробуйте позже.");
  return body as T;
}

let rpcId = 0;

const KNOWN_ERRORS: Record<string, string> = {
  "no write access to this space": "Нет прав на запись в это хранилище.",
  "document not found": "Запись не найдена.",
};

// Вызов инструмента на сервере: тот же эндпоинт, что и у агентов,
// но с сессией вошедшего пользователя вместо личного токена.
export async function tool<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const { data } = await supabase.auth.getSession();
  if (!data.session) throw new Error("Сессия истекла, войдите заново.");
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${data.session.access_token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  });
  if (res.status === 401) throw new Error("Сессия истекла, войдите заново.");
  if (res.status === 429) throw new Error("Слишком много запросов, подождите минуту.");
  if (res.status === 403) throw new Error("Запрос отклонён защитным фильтром сервера. Попробуйте убрать из текста фрагменты кода.");
  const body = await res.json().catch(() => null);
  const text = body?.result?.content?.[0]?.text;
  if (!res.ok || typeof text !== "string") throw new Error("Сервер недоступен, попробуйте позже.");
  if (body.result.isError) throw new Error(KNOWN_ERRORS[text] || text);
  return JSON.parse(text) as T;
}
