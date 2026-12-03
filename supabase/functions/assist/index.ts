// Ассистент на сайте. На вопрос человека подбирает материалы базы и просит модель ответить только по ним.
//
// Материалы подбираются теми же функциями, что и поиск, с правами спрашивающего: текст из закрытого ему
// раздела в запрос к модели не попадает, поэтому и в ответе его быть не может. У ассистента нет инструментов:
// всё, на что способна подсказка, спрятанная в документе, — испортить текст ответа.
//
// Модель — та же, что пишет пересказы записей (LLM_API_KEY, LLM_BASE_URL, LLM_MODEL).
// Отдельную можно задать секретами ASSIST_API_KEY, ASSIST_BASE_URL, ASSIST_MODEL.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import {
  buildContext, buildMessages, buildSources, citedSources, type Hit, MAX_QUESTION_CHARS, NO_DATA, parseStream,
  searchQuery, type Source, type Turn,
} from "../_shared/assist.ts";
import { embed } from "../_shared/embed.ts";
import { fetchRetry } from "../_shared/llm.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!SUPABASE_URL || !SERVICE_KEY) {
  throw new Error("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not configured");
}
const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

const env = (name: string) => (Deno.env.get(name) ?? "").trim();
const API_KEY = env("ASSIST_API_KEY") || env("LLM_API_KEY");
const BASE_URL = (env("ASSIST_BASE_URL") || env("LLM_BASE_URL")).replace(/\/+$/, "");
const MODEL = env("ASSIST_MODEL") || env("LLM_MODEL");
const READY = Boolean(API_KEY && MODEL) && /^https:\/\//.test(BASE_URL);
// Сколько модели думать перед ответом. Здесь ответ собирается из готовых материалов, долгое раздумье только
// задерживает первые слова. «off» отключает параметр совсем.
// Замер 2026-12-03, по одному запросу за раз: нынешняя модель с none даёт первые слова за 3 с, весь ответ за 5 с.
// Замеры 2026-12-02 (17–53 с) шли по несколько запросов разом и мерили очередь у поставщика, а не модель:
// у его ключа есть предел одновременных запросов.
const EFFORT = env("ASSIST_EFFORT") || "none";
// Модель параметр не приняла: в этом запуске функции больше его не шлём.
let effortRejected = false;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RATE_LIMIT_PER_MIN = 12;
const MAX_HITS = 6;
const MODEL_TIMEOUT_MS = 110_000;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
  "Access-Control-Max-Age": "86400",
};

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...CORS } });
}

class Refused extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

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

async function rpc<T>(fn: string, params: Record<string, unknown> = {}): Promise<T> {
  const { data, error } = await db.rpc(fn, params);
  if (error) {
    // Отказы, которые база сообщает нарочно, превращаются в понятный ответ; остальное — внутренняя ошибка.
    if (error.message.includes("not a member")) throw new Refused("Ассистент доступен только участникам общей базы.", 403);
    if (error.message.includes("chat not found")) throw new Refused("Такого диалога нет.", 404);
    if (error.message.includes("daily limit")) throw new Refused("На сегодня вопросов достаточно: предел 300 в сутки.", 429);
    console.error(`rpc ${fn} failed:`, error.message);
    throw new Error("database error");
  }
  return data as T;
}

// Материалы для ответа: записи, найденные поиском с правами человека, и лучшие фрагменты каждой.
async function retrieve(userId: string, question: string, history: Turn[]): Promise<{ sources: Source[]; context: string }> {
  const query = searchQuery(question, history);
  const [vector] = await embed([query]);
  const found = await rpc<Hit[]>("agent_search", {
    p_user_id: userId, p_query: query, p_embedding: vector ? JSON.stringify(vector) : null,
    p_space_id: null, p_limit: MAX_HITS, p_project: null,
  });
  if (found.length === 0) return { sources: [], context: "" };
  const ids = found.map((hit) => hit.document_id);
  const [pieces, sectionRows] = await Promise.all([
    rpc<{ document_id: string; content: string }[]>("assist_chunks", { p_user_id: userId, p_document_ids: ids, p_query: query, p_per_doc: 3 }),
    rpc<{ document_id: string; section_id: number | null }[]>("assist_sections", { p_user_id: userId, p_document_ids: ids }),
  ]);
  const chunks = new Map<string, string[]>();
  for (const piece of pieces) chunks.set(piece.document_id, [...(chunks.get(piece.document_id) ?? []), piece.content]);
  const sections = new Map(sectionRows.map((row) => [row.document_id, row.section_id]));
  return { sources: buildSources(found, sections), context: buildContext(found, chunks) };
}

// Пробные значения из служебной проверки: другая модель и другая глубина раздумий. Обычные вопросы идут с настроенными.
type Trial = { model?: string; effort?: string };

async function callModel(messages: { role: string; content: string }[], stream: boolean, trial: Trial | null = null): Promise<Response> {
  if (trial !== null) {
    return await fetch(`${BASE_URL}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${API_KEY}` },
      body: JSON.stringify({
        model: trial.model || MODEL, messages, ...(stream ? { stream: true } : {}),
        ...(trial.effort ? { reasoning_effort: trial.effort } : {}),
      }),
      signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
    });
  }
  // Занятый ключ или перегруженная модель обычно освобождаются за секунды: повтор незаметнее отказа.
  const request = (effort: boolean) => fetchRetry(`${BASE_URL}/chat/completions`, () => ({
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${API_KEY}` },
    // Без temperature и прочих необязательных полей: часть моделей их отклоняет.
    body: JSON.stringify({ model: MODEL, messages, ...(stream ? { stream: true } : {}), ...(effort ? { reasoning_effort: EFFORT } : {}) }),
    signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
  }));
  const withEffort = EFFORT !== "off" && !effortRejected;
  const res = await request(withEffort);
  if (withEffort && res.status === 400) {
    // Непонятно, что именно не понравилось модели; пробуем тот же запрос без необязательного параметра.
    await res.body?.cancel();
    const plain = await request(false);
    if (plain.ok) effortRejected = true;
    return plain;
  }
  return res;
}

// Ответ модели по кусочкам. Если поток модель не поддерживает, ответ запрашивается целиком и отдаётся одним куском.
async function* answer(messages: { role: string; content: string }[], trial: Trial | null = null): AsyncGenerator<string> {
  let res = await callModel(messages, true, trial);
  if (!res.ok && [400, 404, 422].includes(res.status)) {
    await res.body?.cancel();
    res = await callModel(messages, false);
    if (!res.ok) throw new Error(`model HTTP ${res.status}`);
    const text = (await res.json())?.choices?.[0]?.message?.content;
    if (typeof text !== "string" || !text.trim()) throw new Error("model returned no text");
    yield text;
    return;
  }
  if (!res.ok || !res.body) throw new Error(`model HTTP ${res.status}`);

  // Часть сервисов на просьбу о потоке отвечает обычным JSON.
  if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const text = (await res.json())?.choices?.[0]?.message?.content;
    if (typeof text !== "string" || !text.trim()) throw new Error("model returned no text");
    yield text;
    return;
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let got = false;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    const parsed = parseStream(buffer + value);
    buffer = parsed.rest;
    for (const delta of parsed.deltas) {
      got = true;
      yield delta;
    }
    if (parsed.done) break;
  }
  if (!got) throw new Error("model returned no text");
}

const encoder = new TextEncoder();
const event = (name: string, data: unknown) => encoder.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);

// Ход диалога потоком событий: meta (диалог и источники), delta (кусочки ответа), done или error.
function converse(userId: string, chatId: string, question: string, history: Turn[]): Response {
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      // Человек мог закрыть страницу: писать ему уже некуда, но ответ всё равно дописывается и сохраняется.
      const send = (name: string, data: unknown) => {
        try {
          controller.enqueue(event(name, data));
        } catch {
          // поток закрыт получателем
        }
      };
      let text = "";
      let sources: Source[] = [];
      try {
        const found = await retrieve(userId, question, history);
        sources = found.sources;
        send("meta", { chat_id: chatId, sources });
        if (sources.length === 0) {
          // Модель без материалов не спрашиваем: отвечать ей было бы не по чему.
          text = NO_DATA;
          send("delta", { text });
        } else {
          for await (const delta of answer(buildMessages(question, history, found.context))) {
            text += delta;
            send("delta", { text: delta });
          }
        }
        const used = citedSources(text, sources);
        const messageId = await rpc<number>("assist_finish", { p_user_id: userId, p_chat_id: chatId, p_content: text, p_sources: used });
        send("done", { message_id: messageId, sources: used });
      } catch (err) {
        console.error("assist failed:", (err as Error).message);
        const partial = text.trim();
        // Оборванный ответ сохраняется как есть, с пометкой: вопрос в диалоге не должен остаться без пары.
        const saved = partial ? `${partial}\n\n(Ответ оборвался.)` : "Ответить не получилось. Попробуйте задать вопрос ещё раз.";
        await rpc("assist_finish", { p_user_id: userId, p_chat_id: chatId, p_content: saved, p_sources: sources }).catch(() => undefined);
        send("error", { error: partial ? "Ответ оборвался. Попробуйте задать вопрос ещё раз." : "Ответить не получилось. Попробуйте ещё раз." });
      } finally {
        try {
          controller.close();
        } catch {
          // уже закрыт
        }
      }
    },
  });
  return new Response(body, {
    headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no", ...CORS },
  });
}

// Проверка без участия человека: вопрос задаётся от имени одного из администраторов, в диалоги ничего не пишется.
// Проба сервиса эмбеддингов у поставщика: отвечает ли модель, сколько чисел возвращает и принимает ли пачку текстов.
async function embedProbe(body: Record<string, unknown>): Promise<unknown> {
  const model = typeof body.model === "string" && /^[\w./-]{1,80}$/.test(body.model) ? body.model : "";
  const texts = ["Договор поставки оборудования до 15 января", "Shartnoma bo'yicha to'lov 30 kun ichida", "Контракт на отгрузку техники"];
  const call = async (input: string | string[]) => {
    const started = Date.now();
    const res = await fetch(`${BASE_URL}/embeddings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${API_KEY}` },
      body: JSON.stringify({ model, input }),
      signal: AbortSignal.timeout(60_000),
    });
    const raw = await res.text();
    let vectors: number[][] = [];
    try {
      vectors = (JSON.parse(raw).data ?? []).map((item: { embedding: number[] }) => item.embedding);
    } catch {
      // не JSON
    }
    return { status: res.status, ms: Date.now() - started, vectors, error: res.ok ? null : raw.replace(/\s+/g, " ").slice(0, 200) };
  };
  const cosine = (a: number[], b: number[]) => {
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i += 1) {
      dot += a[i] * b[i];
      na += a[i] * a[i];
      nb += b[i] * b[i];
    }
    return Math.round((dot / Math.sqrt(na * nb)) * 1000) / 1000;
  };
  const single = await call(texts[0]);
  const batch = await call(texts);
  const v = batch.vectors;
  return {
    model,
    single: { status: single.status, ms: single.ms, dims: single.vectors[0]?.length ?? null, error: single.error },
    batch: { status: batch.status, ms: batch.ms, count: v.length, dims: v[0]?.length ?? null, error: batch.error },
    // Близкие по смыслу русские фразы должны быть ближе друг к другу, чем к узбекской про оплату.
    similar_ru_ru: v.length === 3 ? cosine(v[0], v[2]) : null,
    different_ru_uz: v.length === 3 ? cosine(v[0], v[1]) : null,
  };
}

// Замер нескольких моделей по очереди на одном вопросе. По очереди, а не разом: у ключа поставщика есть предел
// одновременных запросов, и параллельный замер меряет очередь, а не модель.
async function bench(body: Record<string, unknown>): Promise<unknown> {
  const models = (Array.isArray(body.models) ? body.models : []).filter((m): m is string => typeof m === "string" && /^[\w./-]{1,80}$/.test(m)).slice(0, 8);
  const question = typeof body.question === "string" ? body.question.slice(0, MAX_QUESTION_CHARS) : "Что сейчас лежит в базе?";
  const { data: admin } = await db.from("space_members").select("user_id")
    .eq("space_id", "00000000-0000-0000-0000-000000000001").eq("role", "admin").limit(1).single();
  if (!admin) return { error: "no admin" };
  const found = await retrieve(admin.user_id as string, question, []);
  const messages = buildMessages(question, [], found.context);
  const deadline = Date.now() + 120_000;
  const results: Record<string, unknown>[] = [];
  for (const model of models) {
    if (Date.now() > deadline) {
      results.push({ model, skipped: "no time left" });
      continue;
    }
    const started = Date.now();
    let text = "";
    let firstMs: number | null = null;
    try {
      for await (const delta of answer(messages, { model, effort: typeof body.effort === "string" ? body.effort : undefined })) {
        firstMs ??= Date.now() - started;
        text += delta;
      }
      results.push({ model, first_ms: firstMs, total_ms: Date.now() - started, chars: text.length, cited: citedSources(text, found.sources).map((s) => s.n), answer: text.slice(0, 260) });
    } catch (err) {
      results.push({ model, ms: Date.now() - started, error: (err as Error).message });
    }
  }
  return { context_chars: found.context.length, results };
}

async function selftest(body: Record<string, unknown>): Promise<unknown> {
  if (body.action === "embed_probe") return await embedProbe(body);
  if (body.action === "bench") return await bench(body);
  // Отпечаток смысла для произвольного текста: по нему в базе видно, насколько далеки от запроса разные записи,
  // и можно подобрать порог расстояния на живых данных.
  if (body.action === "embed_query") {
    const text = typeof body.text === "string" ? body.text.slice(0, MAX_QUESTION_CHARS) : "";
    const [embedding] = await embed([text]);
    return { text, embedding };
  }
  const question = typeof body.question === "string" ? body.question.slice(0, MAX_QUESTION_CHARS) : "Что сейчас лежит в базе?";
  const { data: admin } = await db.from("space_members").select("user_id")
    .eq("space_id", "00000000-0000-0000-0000-000000000001").eq("role", "admin").limit(1).single();
  if (!admin) return { error: "no admin" };
  const started = Date.now();
  const found = await retrieve(admin.user_id as string, question, []);
  const out: Record<string, unknown> = {
    model: MODEL, ready: READY, effort: EFFORT, effort_rejected: effortRejected, sources: found.sources.map((source) => `${source.n}. ${source.title}`), context_chars: found.context.length,
    retrieve_ms: Date.now() - started,
  };
  if (found.sources.length === 0) return { ...out, answer: NO_DATA };
  let text = "";
  let pieces = 0;
  let firstMs: number | null = null;
  try {
    const effort = typeof body.effort === "string" && /^[a-z]{0,12}$/.test(body.effort) ? body.effort : undefined;
    const model = typeof body.model === "string" && /^[\w./-]{1,80}$/.test(body.model) ? body.model : undefined;
    const trial: Trial | null = effort !== undefined || model !== undefined ? { model, effort } : null;
    out.tried = trial;
    for await (const delta of answer(buildMessages(question, [], found.context), trial)) {
      firstMs ??= Date.now() - started;
      pieces += 1;
      text += delta;
    }
  } catch (err) {
    return { ...out, error: (err as Error).message };
  }
  return { ...out, first_piece_ms: firstMs, total_ms: Date.now() - started, pieces, answer: text.slice(0, 1_500), cited: citedSources(text, found.sources).map((s) => s.n) };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST, OPTIONS", ...CORS } });

  const raw = await req.text();
  if (raw.length > 10_000) return reply({ error: "Запрос слишком большой." }, 413);
  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    body = parsed;
  } catch {
    return reply({ error: "Некорректный запрос." }, 400);
  }

  const secret = req.headers.get("x-cron-secret");
  if (secret !== null) {
    if (!/^[0-9a-f]{64}$/.test(secret)) return reply({ error: "unauthorized" }, 401);
    const { data: ok, error } = await db.rpc("cards_check_secret", { p_secret: secret });
    if (error || !ok) return reply({ error: "unauthorized" }, 401);
    try {
      return reply(await selftest(body));
    } catch (err) {
      return reply({ error: (err as Error).message }, 500);
    }
  }

  const auth = req.headers.get("Authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token) || token.length > 4096) return reply({ error: "Войдите заново." }, 401);
  const { data: session, error: sessionError } = await db.auth.getUser(token);
  const userId = session?.user?.id;
  if (sessionError || !userId) return reply({ error: "Войдите заново." }, 401);
  if (rateLimited(userId)) return reply({ error: "Слишком много вопросов подряд, подождите минуту." }, 429);

  try {
    if (!READY) throw new Refused("Ассистент ещё не настроен: на сервере не задана модель.", 503);
    const question = typeof body.message === "string" ? body.message.trim() : "";
    if (!question || question.length > MAX_QUESTION_CHARS) throw new Refused(`Вопрос должен быть от 1 до ${MAX_QUESTION_CHARS} знаков.`);
    const chatId = body.chat_id ?? null;
    if (chatId !== null && (typeof chatId !== "string" || !UUID_RE.test(chatId))) throw new Refused("Некорректный запрос.");

    const begun = await rpc<{ chat_id: string; history: Turn[] }>("assist_begin", { p_user_id: userId, p_chat_id: chatId, p_message: question });
    return converse(userId, begun.chat_id, question, begun.history);
  } catch (err) {
    if (err instanceof Refused) return reply({ error: err.message }, err.status);
    console.error("assist failed:", (err as Error).message);
    return reply({ error: "Не получилось выполнить действие. Попробуйте позже." }, 500);
  }
});
