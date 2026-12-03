// Числовые отпечатки смысла (эмбеддинги) для поиска. Если сервис недоступен, возвращает пустые значения:
// текст всё равно сохраняется и находится поиском по словам.
//
// Считает их тот же поставщик, через которого пишутся пересказы записей (LLM_API_KEY и LLM_BASE_URL):
// текст записей туда уходит и так, новый получатель не появляется. Отдельный вход можно задать
// секретами EMBED_API_KEY и EMBED_BASE_URL, другую модель — EMBED_MODEL.
import { fetchRetry } from "./llm.ts";

const env = (name: string) => (Deno.env.get(name) ?? "").trim();
const KEY = env("EMBED_API_KEY") || env("LLM_API_KEY");
const BASE = (env("EMBED_BASE_URL") || env("LLM_BASE_URL")).replace(/\/+$/, "");
// Многоязычная модель: русский, узбекский и английский в одном пространстве смыслов.
const MODEL = env("EMBED_MODEL") || "embed/bge-m3";
// Столько чисел хранит база (chunks.embedding, миграция 0019). Ответ другой длины не подходит и отбрасывается:
// сменить модель на другую по размеру можно только вместе с колонкой.
export const EMBED_DIMENSIONS = 1024;
// Поставщик принимает от 1 до 16 непустых текстов за запрос.
const BATCH = 16;
// Кусок с запасом короче предела модели, но обрезаем на случай длинной строки без пробелов.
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
      // Всегда список, даже из одного текста: одиночную строку часть моделей поставщика не принимает.
      const input = texts.slice(i, i + BATCH).map((text) => text.slice(0, MAX_INPUT_CHARS).trim() || "-");
      const res = await fetchRetry(`${BASE}/embeddings`, () => ({
        method: "POST",
        headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: MODEL, input }),
        signal: AbortSignal.timeout(60_000),
      }));
      if (!res.ok) {
        // Пояснение поставщика нужно, чтобы понять причину отказа; ключа и текста записей в нём нет.
        const detail = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 240);
        if ([401, 403, 404].includes(res.status)) offUntil = Date.now() + 15 * 60_000;
        throw new Error(`embeddings HTTP ${res.status} for ${input.length} texts, longest ${Math.max(...input.map((t) => t.length))} chars: ${detail}`);
      }
      const body = await res.json();
      // Поставщик возвращает отпечатки с номером исходного текста; порядок в ответе не гарантирован.
      const batch: (number[] | null)[] = input.map(() => null);
      for (const item of body.data ?? []) {
        if (!Array.isArray(item.embedding) || item.embedding.length !== EMBED_DIMENSIONS) throw new Error("embeddings of unexpected size");
        const index = typeof item.index === "number" ? item.index : batch.indexOf(null);
        if (index >= 0 && index < batch.length) batch[index] = item.embedding;
      }
      if (batch.some((vector) => vector === null)) throw new Error("embeddings missing for some texts");
      out.push(...batch);
    }
    return out;
  } catch (err) {
    console.error("embedding failed:", (err as Error).message);
    // Частичный результат не отдаём: у куска либо есть отпечаток, либо его досчитает следующий проход.
    return texts.map(() => null);
  }
}
