// Обращение к поставщику моделей с повтором при временном отказе.
//
// У ключа поставщика есть предел одновременных запросов: лишний запрос получает 429 и должен прийти чуть позже.
// 503 означает, что модель сейчас перегружена. Оба отказа обычно проходят за секунды.
const RETRYABLE = [429, 503];

export async function fetchRetry(url: string, init: () => RequestInit, waitsMs: number[] = [1_200, 3_000]): Promise<Response> {
  for (let attempt = 0; ; attempt += 1) {
    // init — функция: тело запроса и сигнал отмены у каждой попытки свои.
    const res = await fetch(url, init());
    if (!RETRYABLE.includes(res.status) || attempt >= waitsMs.length) return res;
    await res.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, waitsMs[attempt]));
  }
}
