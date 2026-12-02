// Числовые отпечатки смысла (эмбеддинги) для поиска. Без ключа OpenAI возвращает пустые значения:
// текст всё равно сохраняется и находится поиском по словам.
const OPENAI_API_KEY = (Deno.env.get("OPENAI_API_KEY") ?? "").trim();
const EMBEDDING_MODEL = "text-embedding-3-small"; // 1536 измерений, понимает русский
const BATCH = 64;
// У модели предел около 8 тысяч токенов на текст; кусок с запасом короче, но обрезаем на случай длинной строки без пробелов.
const MAX_INPUT_CHARS = 6_000;

export const embeddingsReady = Boolean(OPENAI_API_KEY);

export async function embed(texts: string[]): Promise<(number[] | null)[]> {
  if (!OPENAI_API_KEY || texts.length === 0) return texts.map(() => null);
  const out: (number[] | null)[] = [];
  try {
    for (let i = 0; i < texts.length; i += BATCH) {
      const res = await fetch("https://api.openai.com/v1/embeddings", {
        method: "POST",
        headers: { Authorization: `Bearer ${OPENAI_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: EMBEDDING_MODEL, input: texts.slice(i, i + BATCH).map((text) => text.slice(0, MAX_INPUT_CHARS)) }),
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) throw new Error(`embeddings HTTP ${res.status}`);
      const body = await res.json();
      for (const item of body.data) out.push(item.embedding);
    }
    return out;
  } catch (err) {
    console.error("embedding failed:", (err as Error).message);
    // Частичный результат не отдаём: у куска либо есть отпечаток, либо его досчитает следующий проход.
    return texts.map(() => null);
  }
}
