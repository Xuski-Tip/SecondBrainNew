import { type ChatSource, parseEvents } from "./assist";
import { SUPABASE_URL, supabase } from "./supabase";

const ASSIST_URL = `${SUPABASE_URL}/functions/v1/assist`;

type Handlers = {
  onMeta: (chatId: string, sources: ChatSource[]) => void;
  onDelta: (text: string) => void;
  onDone: (sources: ChatSource[]) => void;
};

// Задаёт вопрос и читает ответ по мере его появления. Отказ сервера и обрыв потока становятся исключением.
export async function ask(chatId: string | null, message: string, handlers: Handlers): Promise<void> {
  const { data } = await supabase.auth.getSession();
  if (!data.session) throw new Error("Сессия истекла, войдите заново.");
  const res = await fetch(ASSIST_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${data.session.access_token}` },
    body: JSON.stringify({ chat_id: chatId, message }),
  });
  if (!res.ok || !res.body) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || "Сервер недоступен, попробуйте позже.");
  }

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let finished = false;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    const parsed = parseEvents(buffer + value);
    buffer = parsed.rest;
    for (const event of parsed.events) {
      if (event.name === "meta") handlers.onMeta(String(event.data.chat_id), (event.data.sources as ChatSource[]) ?? []);
      else if (event.name === "delta") handlers.onDelta(String(event.data.text ?? ""));
      else if (event.name === "done") {
        finished = true;
        handlers.onDone((event.data.sources as ChatSource[]) ?? []);
      } else if (event.name === "error") throw new Error(String(event.data.error ?? "Ответить не получилось."));
    }
  }
  if (!finished) throw new Error("Ответ оборвался. Попробуйте задать вопрос ещё раз.");
}
