// MCP-сервер Second Brain (Streamable HTTP, JSON-ответы без SSE).
// Аутентификация: заголовок Authorization: Bearer с одним из двух значений:
//   sbr_...  — личный токен (выпускается функцией public.create_api_token), так ходят Claude Code и Codex;
//   JWT      — сессия Supabase: сайт и коннекторы (Claude и другие клиенты), вошедшие через Supabase Auth.
// JWT-проверка Supabase на уровне платформы отключена, потому что функция проверяет токен сама.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import {
  type InvestorLevel, investorInstructions, investorLevel, investorTools, METADATA_PATH, RECORD_PART_CHARS, RECORD_PART_MAX,
  recordPart, resourceMetadata, toolsFor, wwwAuthenticate,
} from "../_shared/access.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!SUPABASE_URL || !SERVICE_KEY) {
  throw new Error("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not configured");
}
// Необязательно: без ключа поиск работает только по словам (полнотекстовый).
const OPENAI_API_KEY = Deno.env.get("OPENAI_API_KEY");
const EMBEDDING_MODEL = "text-embedding-3-small"; // 1536 измерений, понимает русский

const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

const MAX_BODY_BYTES = 1_000_000;
const MAX_CONTENT_CHARS = 400_000;
const MAX_QUERY_CHARS = 1_000;
const CHUNK_CHARS = 1_200;
const RATE_LIMIT_PER_MIN = 120;
const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// Вспомогательное
// ---------------------------------------------------------------------------

class ToolError extends Error {}

// Ограничение частоты в памяти экземпляра: защита от зацикленного агента,
// а не от распределённой атаки (экземпляров функции может быть несколько).
const hits = new Map<string, { count: number; resetAt: number }>();
function rateLimited(key: string): boolean {
  const now = Date.now();
  const entry = hits.get(key);
  if (!entry || entry.resetAt < now) {
    if (hits.size > 5_000) hits.clear();
    hits.set(key, { count: 1, resetAt: now + 60_000 });
    return false;
  }
  entry.count += 1;
  return entry.count > RATE_LIMIT_PER_MIN;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

// Доступ определяется заголовком Authorization, а не cookie, поэтому любой Origin
// безопасен: без токена чужой сайт ничего не получит.
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info, mcp-protocol-version",
  "Access-Control-Expose-Headers": "WWW-Authenticate",
  "Access-Control-Max-Age": "86400",
};

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS, ...extra },
  });
}

// Агенты приходят с личным токеном sbr_..., веб-интерфейс — с JWT сессии Supabase.
async function authenticate(token: string): Promise<string | null> {
  if (/^sbr_[0-9a-f]{64}$/.test(token)) {
    return await rpc<string | null>("agent_resolve_token", { p_token_hash: await sha256Hex(token) });
  }
  if (/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token) && token.length < 4096) {
    const { data, error } = await db.auth.getUser(token);
    return error ? null : data.user?.id ?? null;
  }
  return null;
}

function rpcResult(id: unknown, result: unknown): Response {
  return json({ jsonrpc: "2.0", id, result });
}

function rpcError(id: unknown, code: number, message: string, status = 200, extra: Record<string, string> = {}): Response {
  return json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }, status, extra);
}

function chunkText(text: string): string[] {
  const chunks: string[] = [];
  let current = "";
  const push = () => {
    if (current.trim()) chunks.push(current.trim());
    current = "";
  };
  for (const paragraph of text.split(/\n\s*\n/)) {
    let rest = paragraph.trim();
    if (!rest) continue;
    if (current && current.length + rest.length + 2 > CHUNK_CHARS) push();
    while (rest.length > CHUNK_CHARS) {
      push();
      // Режем по границе слова, если она есть во второй половине окна.
      let cut = rest.lastIndexOf(" ", CHUNK_CHARS);
      if (cut < CHUNK_CHARS / 2) cut = CHUNK_CHARS;
      chunks.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    current = current ? `${current}\n\n${rest}` : rest;
  }
  push();
  return chunks;
}

// Возвращает null, если ключ не настроен или сервис недоступен:
// документ всё равно сохраняется и находится полнотекстовым поиском.
async function embed(texts: string[]): Promise<(number[] | null)[]> {
  if (!OPENAI_API_KEY || texts.length === 0) return texts.map(() => null);
  const out: (number[] | null)[] = [];
  try {
    for (let i = 0; i < texts.length; i += 64) {
      const res = await fetch("https://api.openai.com/v1/embeddings", {
        method: "POST",
        headers: { Authorization: `Bearer ${OPENAI_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: EMBEDDING_MODEL, input: texts.slice(i, i + 64) }),
      });
      if (!res.ok) throw new Error(`embeddings HTTP ${res.status}`);
      const body = await res.json();
      for (const item of body.data) out.push(item.embedding);
    }
    return out;
  } catch (err) {
    console.error("embedding failed:", (err as Error).message);
    return texts.map(() => null);
  }
}

function str(args: Record<string, unknown>, key: string, max: number, required = true): string | null {
  const value = args[key];
  if (value === undefined || value === null || value === "") {
    if (required) throw new ToolError(`Не указан параметр "${key}".`);
    return null;
  }
  if (typeof value !== "string") throw new ToolError(`Параметр "${key}" должен быть строкой.`);
  if (value.length > max) throw new ToolError(`Параметр "${key}" длиннее ${max} символов.`);
  return value;
}

function uuid(args: Record<string, unknown>, key: string, required = false): string | null {
  const value = str(args, key, 36, required);
  if (value !== null && !UUID_RE.test(value)) throw new ToolError(`Параметр "${key}" должен быть UUID.`);
  return value;
}

function int(args: Record<string, unknown>, key: string, fallback: number, max: number): number {
  const value = args[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new ToolError(`Параметр "${key}" должен быть положительным целым числом.`);
  }
  return Math.min(value, max);
}

async function rpc<T>(fn: string, params: Record<string, unknown>): Promise<T> {
  const { data, error } = await db.rpc(fn, params);
  if (error) {
    // Сообщения из raise exception наших функций безопасны для показа; остальное скрываем.
    const known = ["no write access to this space", "document not found"];
    if (known.includes(error.message)) throw new ToolError(error.message);
    console.error(`rpc ${fn} failed:`, error.message);
    throw new Error("database error");
  }
  return data as T;
}

// ---------------------------------------------------------------------------
// Инструменты
// ---------------------------------------------------------------------------

const SPACE_ID_PROP = {
  type: "string",
  description: "UUID пространства из list_spaces. Если не указан: поиск идёт по всем доступным, запись — в общую базу знаний.",
};

const PROJECT_PROP = {
  type: "string",
  description: "Название проекта из list_projects (или часть адреса его репозитория).",
};

const TOOLS = [
  {
    name: "list_projects",
    description: "Все проекты команды, по которым есть записи: название, число записей, дата последней активности. Вызывай в начале работы, чтобы понять, что уже известно.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "project_context",
    description: "Сводка по проекту: последние записи с пересказом, принятые решения, открытые задачи и исправления. Вызывай, когда начинаешь работать над проектом или пользователь спрашивает о нём.",
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT_PROP,
        limit: { type: "integer", minimum: 1, maximum: 30, description: "Сколько последних записей вернуть (по умолчанию 10)." },
      },
      required: ["project"],
      additionalProperties: false,
    },
  },
  {
    name: "list_knowledge",
    description: "Атомы знаний из записей: решения (decision), задачи (task), исправления ошибок (fix). Можно отобрать по виду, проекту и словам. Подходит для вопросов вроде «какие задачи остались» или «что мы решили про X».",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["decision", "task", "fix"], description: "Вид знания; без него — все виды." },
        project: PROJECT_PROP,
        query: { type: "string", description: "Слова для отбора." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "По умолчанию 30." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_spaces",
    description: "Список хранилищ знаний, доступных пользователю: личное и общая база, с ролью и числом документов.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "search",
    description: "Поиск по базе знаний. Возвращает самые подходящие фрагменты документов с id документа. Вызывай перед ответом на вопрос, который может опираться на сохранённые знания.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Вопрос или ключевые слова." },
        project: PROJECT_PROP,
        space_id: SPACE_ID_PROP,
        limit: { type: "integer", minimum: 1, maximum: 30, description: "Сколько фрагментов вернуть (по умолчанию 8)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "save_note",
    description: "Сохранить новую заметку или документ, либо перезаписать существующий (если указан document_id). Без space_id пишет в общую базу знаний, которую видит вся команда; для личной заметки укажи id личного хранилища из list_spaces.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Короткий заголовок." },
        content: { type: "string", description: "Текст в Markdown." },
        space_id: SPACE_ID_PROP,
        document_id: { type: "string", description: "UUID документа для перезаписи." },
      },
      required: ["title", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "get_document",
    description: "Полный текст документа по id (id приходит из search или list_documents).",
    inputSchema: {
      type: "object",
      properties: { document_id: { type: "string", description: "UUID документа." } },
      required: ["document_id"],
      additionalProperties: false,
    },
  },
  {
    name: "list_documents",
    description: "Последние изменённые документы: заголовок, пространство, источник, дата.",
    inputSchema: {
      type: "object",
      properties: {
        space_id: SPACE_ID_PROP,
        limit: { type: "integer", minimum: 1, maximum: 100, description: "По умолчанию 30." },
      },
      additionalProperties: false,
    },
  },
];

// Инвестору список записей описывается иначе: у него нет хранилищ, зато есть отбор по проекту.
type Tool = { name: string; description: string; inputSchema: Record<string, unknown> };
const INVESTOR_TOOL_OVERRIDES: Record<string, Tool> = {
  list_documents: {
    name: "list_documents",
    description: "Записи назначенных проектов, сначала свежие: id, заголовок, проект, пересказ, дата. Полный текст — через get_document.",
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT_PROP,
        limit: { type: "integer", minimum: 1, maximum: 100, description: "По умолчанию 30." },
      },
      additionalProperties: false,
    },
  },
  get_document: {
    name: "get_document",
    description: "Текст записи по id из list_documents. Длинная запись приходит частями: в ответе есть общий размер " +
      "content_chars_total и next_offset для следующей части (null, если это конец).",
    inputSchema: {
      type: "object",
      properties: {
        document_id: { type: "string", description: "UUID записи." },
        offset: { type: "integer", minimum: 0, description: "С какого знака читать (по умолчанию 0)." },
        max_chars: { type: "integer", minimum: 1, maximum: RECORD_PART_MAX, description: `Размер части (по умолчанию ${RECORD_PART_CHARS}).` },
      },
      required: ["document_id"],
      additionalProperties: false,
    },
  },
};

function toolList(level: InvestorLevel): Tool[] {
  const tools: Tool[] = toolsFor(TOOLS, level);
  return level === null ? tools : tools.map((tool) => INVESTOR_TOOL_OVERRIDES[tool.name] ?? tool);
}

// Инструменты инвестора: те же названия, но данные только по назначенным проектам.
// Полный текст записей — только на уровне "records"; базовые функции проверяют его ещё раз.
async function callInvestorTool(
  userId: string,
  level: InvestorLevel,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  if (!investorTools(level).includes(name)) {
    throw new ToolError("Этот инструмент недоступен для вашей учётной записи.");
  }
  switch (name) {
    case "list_projects":
      return await rpc("investor_list_projects", { p_user_id: userId });

    case "project_context":
      return await rpc("investor_project_context", {
        p_user_id: userId,
        p_project: str(args, "project", 200)!,
        p_limit: int(args, "limit", 10, 30),
      });

    case "list_knowledge": {
      const kind = str(args, "kind", 20, false);
      if (kind !== null && !["decision", "task", "fix"].includes(kind)) {
        throw new ToolError('Параметр "kind" должен быть decision, task или fix.');
      }
      return await rpc("investor_list_atoms", {
        p_user_id: userId,
        p_kind: kind,
        p_project: str(args, "project", 200, false),
        p_query: str(args, "query", MAX_QUERY_CHARS, false),
        p_limit: int(args, "limit", 30, 100),
      });
    }

    case "list_documents":
      return await rpc("investor_list_documents", {
        p_user_id: userId,
        p_project: str(args, "project", 200, false),
        p_limit: int(args, "limit", 30, 100),
      });

    case "get_document": {
      const offset = args.offset ?? 0;
      if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) {
        throw new ToolError('Параметр "offset" должен быть целым числом от нуля.');
      }
      const size = int(args, "max_chars", RECORD_PART_CHARS, RECORD_PART_MAX);
      const rows = await rpc<({ content: string } & Record<string, unknown>)[]>("investor_get_document", {
        p_user_id: userId,
        p_document_id: uuid(args, "document_id", true),
      });
      if (!rows || rows.length === 0) throw new ToolError("document not found");
      return { ...rows[0], ...recordPart(rows[0].content ?? "", offset, size) };
    }

    default:
      throw new ToolError("Этот инструмент недоступен для вашей учётной записи.");
  }
}

async function callTool(userId: string, name: string, args: Record<string, unknown>): Promise<unknown> {
  switch (name) {
    case "list_spaces":
      return await rpc("agent_list_spaces", { p_user_id: userId });

    case "list_projects":
      return await rpc("agent_list_projects", { p_user_id: userId });

    case "project_context":
      return await rpc("agent_project_context", {
        p_user_id: userId,
        p_project: str(args, "project", 200)!,
        p_limit: int(args, "limit", 10, 30),
      });

    case "list_knowledge": {
      const kind = str(args, "kind", 20, false);
      if (kind !== null && !["decision", "task", "fix"].includes(kind)) {
        throw new ToolError('Параметр "kind" должен быть decision, task или fix.');
      }
      return await rpc("agent_list_atoms", {
        p_user_id: userId,
        p_kind: kind,
        p_project: str(args, "project", 200, false),
        p_query: str(args, "query", MAX_QUERY_CHARS, false),
        p_limit: int(args, "limit", 30, 100),
      });
    }

    case "search": {
      const query = str(args, "query", MAX_QUERY_CHARS)!;
      const [embedding] = await embed([query]);
      return await rpc("agent_search", {
        p_user_id: userId,
        p_query: query,
        p_embedding: embedding ? JSON.stringify(embedding) : null,
        p_space_id: uuid(args, "space_id"),
        p_limit: int(args, "limit", 8, 30),
        p_project: str(args, "project", 200, false),
      });
    }

    case "save_note": {
      const title = str(args, "title", 500)!;
      const content = str(args, "content", MAX_CONTENT_CHARS)!;
      const pieces = chunkText(`${title}\n\n${content}`);
      const embeddings = await embed(pieces);
      const documentId = await rpc<string>("agent_save_document", {
        p_user_id: userId,
        p_title: title,
        p_content: content,
        p_chunks: pieces.map((piece, i) => ({ content: piece, embedding: embeddings[i] })),
        p_space_id: uuid(args, "space_id"),
        p_document_id: uuid(args, "document_id"),
      });
      return { document_id: documentId, chunks: pieces.length, semantic_index: embeddings.some((e) => e !== null) };
    }

    case "get_document": {
      const rows = await rpc<unknown[]>("agent_get_document", {
        p_user_id: userId,
        p_document_id: uuid(args, "document_id", true),
      });
      if (!rows || rows.length === 0) throw new ToolError("document not found");
      return rows[0];
    }

    case "list_documents":
      return await rpc("agent_list_documents", {
        p_user_id: userId,
        p_space_id: uuid(args, "space_id"),
        p_limit: int(args, "limit", 30, 100),
      });

    default:
      throw new ToolError(`Неизвестный инструмент: ${name}`);
  }
}

// ---------------------------------------------------------------------------
// HTTP / JSON-RPC
// ---------------------------------------------------------------------------

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS });
  }
  // Описание для коннектора: где выполнять вход. Отдаётся без токена, секретов в нём нет.
  if (req.method === "GET" && new URL(req.url).pathname.endsWith(METADATA_PATH)) {
    return json(resourceMetadata(SUPABASE_URL), 200, { "Cache-Control": "public, max-age=3600" });
  }
  if (req.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "POST, OPTIONS", ...CORS } });
  }

  // Ответ 401 с этим заголовком запускает у коннектора вход через Supabase Auth.
  const unauthorized = () => rpcError(null, -32001, "Unauthorized", 401, { "WWW-Authenticate": wwwAuthenticate(SUPABASE_URL) });

  const auth = req.headers.get("Authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!token) {
    return unauthorized();
  }
  if (rateLimited(await sha256Hex(token))) {
    return rpcError(null, -32002, "Too many requests", 429);
  }

  let userId: string | null;
  try {
    userId = await authenticate(token);
  } catch {
    return rpcError(null, -32603, "Internal error", 500);
  }
  if (!userId) return unauthorized();

  const raw = await req.text();
  if (raw.length > MAX_BODY_BYTES) return rpcError(null, -32600, "Request too large", 413);

  let message: { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> };
  try {
    message = JSON.parse(raw);
  } catch {
    return rpcError(null, -32700, "Parse error", 400);
  }
  if (!message || Array.isArray(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return rpcError(null, -32600, "Invalid request", 400);
  }

  const { id, method } = message;
  const params = message.params ?? {};

  // Уведомления (без id) ответа не требуют.
  if (id === undefined) return new Response(null, { status: 202, headers: CORS });

  // Уровень доступа проверяется при каждом запросе: смена его администратором действует сразу.
  let level: InvestorLevel = null;
  if (method === "initialize" || method === "tools/list" || method === "tools/call") {
    try {
      level = investorLevel(await rpc<string | null>("investor_level", { p_user_id: userId }));
    } catch {
      return rpcError(id, -32603, "Internal error", 500);
    }
  }

  switch (method) {
    case "initialize": {
      const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      return rpcResult(id, {
        protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "second-brain", version: "1.4.0" },
        instructions: level !== null ? investorInstructions(level) :
          "Второй мозг команды: записи сессий Claude Code и Codex по всем проектам, заметки и документы. " +
          "В начале работы над проектом вызови project_context, чтобы узнать прошлые решения и открытые задачи. " +
          "Перед ответом на вопрос о прошлой работе ищи через search или list_knowledge. " +
          "Важные новые факты и решения сохраняй через save_note: по умолчанию они попадают в общую базу, видимую всей команде.",
      });
    }

    case "ping":
      return rpcResult(id, {});

    case "tools/list":
      return rpcResult(id, { tools: toolList(level) });

    case "tools/call": {
      const name = typeof params.name === "string" ? params.name : "";
      const args = (params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments))
        ? params.arguments as Record<string, unknown>
        : {};
      try {
        const result = level !== null ? await callInvestorTool(userId, level, name, args) : await callTool(userId, name, args);
        return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] });
      } catch (err) {
        const text = err instanceof ToolError ? err.message : "Внутренняя ошибка сервера.";
        return rpcResult(id, { content: [{ type: "text", text }], isError: true });
      }
    }

    default:
      return rpcError(id, -32601, "Method not found");
  }
});
