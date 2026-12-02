// Числовые отпечатки смысла (эмбеддинги) для поиска. Если сервис недоступен, возвращает пустые значения:
// текст всё равно сохраняется и находится поиском по словам.
//
// Свой ключ — OPENAI_API_KEY. Если его нет, берётся тот же вход, через который пишутся пересказы записей
// (LLM_API_KEY и LLM_BASE_URL): текст записей туда уходит и так, новый получатель не появляется.
const OPENAI_API_KEY = (Deno.env.get("OPENAI_API_KEY") ?? "").trim();
const LLM_API_KEY = (Deno.env.get("LLM_API_KEY") ?? "").trim();
const LLM_BASE_URL = (Deno.env.get("LLM_BASE_URL") ?? "").trim().replace(/\/+$/, "");

const KEY = OPENAI_API_KEY || LLM_API_KEY;
const BASE = OPENAI_API_KEY ? "https://api.openai.com/v1" : LLM_BASE_URL;
const EMBEDDING_MODEL = "text-embedding-3-small"; // понимает русский
// Столько чисел хранит база (chunks.embedding). Ответ другой длины не подходит и отбрасывается.
const DIMENSIONS = 1536;
const BATCH = 64;
// У модели предел около 8 тысяч токенов на текст; кусок с запасом короче, но обрезаем на случай длинной строки без пробелов.
const MAX_INPUT_CHARS = 6_000;

export const embeddingsReady = Boolean(KEY) && /^https:\/\//.test(BASE);

// Сервис отказал так, что повтор не поможет (нет такого адреса, модели или права): четверть часа его не трогаем,
// чтобы каждый поиск не ждал заведомо бесполезного ответа.
let offUntil = 0;

export async function embed(texts: string[]): Promise<(number[] | null)[]> {
  if (!embeddingsReady || texts.length === 0 || Date.now() < offUntil) return texts.map(() => null);
  const out: (number[] | null)[] = [];
  try {
    for (let i = 0; i < texts.length; i += BATCH) {
      const res = await fetch(`${BASE}/embeddings`, {
        method: "POST",
        headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: EMBEDDING_MODEL, input: texts.slice(i, i + BATCH).map((text) => text.slice(0, MAX_INPUT_CHARS)) }),
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) {
        await res.body?.cancel();
        if ([400, 401, 403, 404].includes(res.status)) offUntil = Date.now() + 15 * 60_000;
        throw new Error(`embeddings HTTP ${res.status}`);
      }
      const body = await res.json();
      for (const item of body.data) {
        if (!Array.isArray(item.embedding) || item.embedding.length !== DIMENSIONS) throw new Error("embeddings of unexpected size");
        out.push(item.embedding);
      }
    }
    return out;
  } catch (err) {
    console.error("embedding failed:", (err as Error).message);
    // Частичный результат не отдаём: у куска либо есть отпечаток, либо его досчитает следующий проход.
    return texts.map(() => null);
  }
}
